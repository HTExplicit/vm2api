/**
 * Keyset-paginated camelCase view over `usage_logs` for the scrolling log page
 * and its side panels (`GET /api/panel/usage-logs*`).
 *
 * Kept apart from `usage-logs-repo.mjs`: that module serves the offset +
 * snake_case `/request-logs` surface (error collection, export). Nothing here
 * runs COUNT(*) or an unbounded scan — the table grows without bound.
 *
 * Shape: `web/src/types/panel-usage-logs.ts`.
 */

import { createHash } from 'node:crypto'
import { BoundedLruCache } from '../../cache/cache-client.mjs'
import { getDb } from '../database.mjs'
import { REQUEST_ATTEMPT_COLUMNS, USAGE_LOG_COLUMNS } from '../pg/pg-log-writer.mjs'
import { isPrimaryDb, resolveRepoPgPool } from '../pg/repo-helper.mjs'
import { createSnapshotCache, getCacheRuntime } from '../../cache/index.mjs'
import {
  DEFAULT_MUTED_ERROR_CLASSES,
  classifyRequestError,
  enrichLogRow,
  excludeErrorClassSql,
  isErrorRow,
} from '../../admin/error-class.mjs'
import { parseErrorDetails, parseFailureDiagnostics } from '../../transport/failure-diagnostics.mjs'
import { reportTimezone, zonedDayStartMs } from '../../core/timezone.mjs'
import { THIRD_PARTY_CLIENT_SESSION_ID, clientSessionIdOf, modelMismatch } from '../../protocol/log-fields.mjs'
import { BATCH_MEMBER_MARK } from '../../pool/batch-group.mjs'
import { evidenceSummaryBelongsToOwner, getRefusalEvidence } from './refusal-evidence-logs-repo.mjs'
import {
  attemptElapsedMsSql,
  ERROR_PRED,
  PROMPT_TOKENS_SQL,
  SIWC_PREWARM_PRED,
  SUCCESS_PRED,
  allowsSiwcCompletion,
  ownerPred,
  ownerPredPg,
  totalTokens as rowTotalTokens,
} from './usage-log-preds.mjs'
import { decodeSlotIdentityRow, listSlotIdentitiesByIdsPgAsync } from './slot-identities-repo.mjs'
import { rawIdFromSlotId } from '../../vm/slot-code.mjs'
import { normalizeUsage } from '../../admin/pricing.mjs'
import { disjointOpenaiUsage } from '../../protocol/openai-usage.mjs'

// Paginated display reads do not need accounting payloads or selection
// notes. Raw worker responses, exports and the frozen SQLite schema keep *.
const OMIT_FROM_PAGE = new Set([
  'api_key_kind', 'workspace', 'usage_account_id', 'web_search_requests', 'web_search_cost',
  'price_source', 'price_version', 'group_id', 'image_model', 'image_usage', 'image_input_tokens',
  'image_output_tokens', 'image_cost', 'advisor_usage', 'advisor_cost', 'scheduler_session_id', 'vm_owner_user_id',
])
const PAGE_COLUMNS = USAGE_LOG_COLUMNS.filter(column => !OMIT_FROM_PAGE.has(column)).join(', ')
const CHAIN_COLUMNS = REQUEST_ATTEMPT_COLUMNS.filter(column =>
  column !== 'selection_notes_json' && column !== 'cooldown_until').join(', ')

const LIST_LIMIT_DEFAULT = 50
const LIST_LIMIT_MAX = 100
/** Rows read per round trip when classes must be filtered in JS. */
const SCAN_CHUNK = 500
/** Rows one list call may read before handing the cursor back to the client. */
const INFLIGHT_CURSOR = '~inflight:'
const PAGE_TTL_MS = 900_000
const localPages = new BoundedLruCache(128)

function cursorExpired() {
  return Object.assign(new Error('日志游标已过期，请刷新列表'), { code: 'cursor_expired' })
}

const SCAN_CAP = 2000
/** Most recent rows a JS-classified summary aggregates. */
const SUMMARY_SCAN_CAP = 5000
/** Recent rows mined for distinct filter values / empty-prefix session suggestions. */
const RECENT_SCAN = 5000
const CLIENT_SESSION_SQL = `NULLIF(NULLIF(session_id, ''), '${THIRD_PARTY_CLIENT_SESSION_ID}')`
/**
 * One conversation = the caller's session id, else the scheduler's, else the outbound id (column
 * meanings: log-fields.mjs). A batch member's scheduler key is shared by unrelated conversations.
 */
const CONVERSATION_KEY_SQL = `COALESCE(${CLIENT_SESSION_SQL}, CASE WHEN scheduler_session_id NOT LIKE '%${BATCH_MEMBER_MARK}%' THEN scheduler_session_id END, outbound_session_id)`
const OPTION_LIMIT = 200
const sourceAccountOptionsCte = (postgres) => `sources AS (
  SELECT source_account_id, source_email, created_at FROM recent
  UNION ALL
  SELECT a.source_account_id, a.source_email, a.started_at AS created_at
  FROM request_attempts a JOIN recent l ON l.request_id = a.request_id
  WHERE ${sourceAttemptWindow('a', 'l', postgres)}
)`
const SOURCE_ACCOUNT_OPTIONS_SQL = `
  SELECT source_account_id AS id, COALESCE(MAX(NULLIF(source_email, '')), source_account_id) AS name,
    MAX(created_at) AS max_at
  FROM sources WHERE source_account_id IS NOT NULL AND source_account_id <> ''
  GROUP BY source_account_id ORDER BY max_at DESC LIMIT ${OPTION_LIMIT}
`

// An absent owner and a literal user id must remain distinct in both SQL
// and cache inputs. Never turn a malformed, nonempty scope into a global one.
function dashboardOwner(value) {
  if (value == null || value === '') return null
  const id = String(value).trim()
  if (!id) throw new TypeError('Expected a nonblank dashboard owner')
  return id
}

const RECENT_KEYS = ['model', 'requested_model', 'protocol', 'path', 'status', 'vm_id']
function optionQueries(ownerId, postgres, native) {
  const own = native ? ownerPredPg(ownerId) : ownerPred(ownerId)
  const param = native ? '$1' : '?'
  const columns = ownerId ? [...RECENT_KEYS, 'final_account_id', 'account_id'] : RECENT_KEYS
  const branches = columns.map(col => `SELECT * FROM (
        SELECT '${col}' AS kind, CAST(${col} AS TEXT) AS v, NULL AS name, MAX(created_at) AS max_at
        FROM recent WHERE ${col} IS NOT NULL${col === 'status' ? '' : ` AND ${col} <> ''`}
        GROUP BY ${col} ORDER BY MAX(created_at) DESC LIMIT ${OPTION_LIMIT}
      ) AS choices`)
  branches.push(`SELECT 'source_account_id' AS kind, id AS v, name, max_at FROM (${SOURCE_ACCOUNT_OPTIONS_SQL}) AS source_options`)
  const recent = `
      WITH recent AS MATERIALIZED (
        SELECT created_at, model, requested_model, protocol, path, status, vm_id, account_id, final_account_id,
          request_id, duration_ms, source_account_id, source_email
        FROM usage_logs ${own.sql ? 'WHERE ' + own.sql : ''}
        ORDER BY created_at DESC LIMIT ${RECENT_SCAN}
      ), ${sourceAccountOptionsCte(postgres)}
      SELECT kind, v, name FROM (
        ${branches.join('\n        UNION ALL\n        ')}
      ) AS opts ORDER BY kind, max_at DESC`
  const params = ownerId ? [ownerId] : []
  const tables = ownerId ? {
    users: `SELECT id, username, email FROM users WHERE id = ${param}`,
    keys: `SELECT id, name, user_id FROM api_keys WHERE user_id = ${param} AND deleted_at IS NULL ORDER BY name`,
    slots: `SELECT env_id FROM gemini_environment_owners WHERE owner_user_id = ${param}`,
    vms: `SELECT id FROM vms WHERE owner_user_id = ${param}`,
  } : {
    users: 'SELECT id, username, email FROM users WHERE deleted_at IS NULL ORDER BY username',
    keys: 'SELECT id, name, user_id FROM api_keys WHERE deleted_at IS NULL ORDER BY name',
    slots: 'SELECT slot_id, active FROM slot_identities ORDER BY provider ASC, slot_seq ASC',
    vms: 'SELECT id FROM vms ORDER BY id',
    accounts: 'SELECT id FROM accounts WHERE deleted_at IS NULL ORDER BY id',
  }
  return [...Object.entries(tables).map(([key, sql]) => ({ key, sql, params })),
    { key: 'recent', sql: recent, params: own.params }]
}

function filterOptionRows(ownerId, { users, keys, slots, vms, accounts, recent }) {
  const buckets = Object.fromEntries([...RECENT_KEYS, 'final_account_id', 'account_id'].map(col => [col, []]))
  const sourceAccounts = []
  for (const { kind, v, name } of recent) {
    if (kind === 'source_account_id') sourceAccounts.push({ id: v, name })
    else if (v != null) buckets[kind].push(v)
  }
  let vmIds
  let accountIds
  const tableVms = vms.map(row => row.id)
  if (ownerId) {
    const owned = slots.filter(row => row?.env_id).map(row => 'gemini:' + row.env_id)
    // Pool slots that served the tenant are visible even when not owned.
    vmIds = uniq([...tableVms, ...owned, ...buckets.vm_id])
    accountIds = uniq([...buckets.final_account_id, ...buckets.account_id])
  } else {
    const active = []
    const inactive = new Set()
    for (const row of slots) {
      if (!row?.slot_id) continue
      if (Number(row.active) === 1) active.push(row.slot_id)
      else inactive.add(String(row.slot_id))
    }
    const aliases = buckets.vm_id.filter(id => isGeminiRawId(id) && !inactive.has(String(id)))
    vmIds = uniq([...active, ...tableVms, ...aliases])
    accountIds = accounts.map(row => row.id)
  }
  return {
    _rawRows: true,
    users: users.map(u => ({ id: String(u.id), name: u.username || u.email || String(u.id) })),
    keys: keys.map(k => ({ id: String(k.id), name: k.name || String(k.id), userId: k.user_id ?? null })),
    sourceAccounts,
    models: uniq([...buckets.model, ...buckets.requested_model]).sort(),
    protocols: buckets.protocol.sort(),
    endpoints: buckets.path.sort(),
    statusCodes: buckets.status.map(Number).sort((a, b) => a - b),
    vmIds,
    accountIds,
  }
}

function namedFilterOptions(raw, names) {
  const { users, keys, vmIds, accountIds, sourceAccounts, models, protocols, endpoints, statusCodes } = raw
  return {
    users,
    keys,
    vms: buildVmFilterOptions(vmIds, names),
    accounts: (accountIds || []).map(id => ({ id: String(id), name: names.accounts.get(String(id)) ?? String(id) })),
    sourceAccounts,
    models,
    protocols,
    endpoints,
    statusCodes,
  }
}

function sourceAttemptWindow(attempt, log, postgres) {
  const elapsedMs = attemptElapsedMsSql(attempt, log, postgres)
  return `${elapsedMs} >= -1000 AND (${log}.duration_ms IS NULL OR ${elapsedMs} - 1000 <= ${log}.duration_ms)`
}

const EXPORT_LIMIT_DEFAULT = 2000
const EXPORT_LIMIT_MAX = 5000
/** Newest rows an export reads when classes must be filtered in JS. */
const EXPORT_SCAN_CAP = 10000
const DEFAULT_VIA = 'go-worker-pool'
const FAILED_ONLY_PRED = `(NOT ${SIWC_PREWARM_PRED} AND ((status IS NULL OR status < 200 OR status >= 300) OR (final_state IS NOT NULL AND final_state != '' AND final_state != 'verified') OR ${ERROR_PRED}))`
const ENTITY_NAMES_TTL_MS = 60_000
const OWNER_KEYS_TTL_MS = 30_000
const OWNER_KEYS_L1_TTL_MS = 15_000
// Kept <= 3 colons (MAX_AUTO_PREFIX_DEPTH); mirrors `OWNER_KEYS_PREFIX` in `entity-cache.mjs`.
const OWNER_KEYS_KEY_PREFIX = 'entity:ownerkeys:'
const OWNER_KEYS_INVALIDATION_PREFIXES = ['entity:', 'entity:ownerkeys:']
const ACTIVE_SESSIONS_FRESH_TTL_MS = 5_000
const ACTIVE_SESSIONS_HARD_TTL_MS = 15_000
const OVERVIEW_FRESH_TTL_MS = 5_000
const OVERVIEW_HARD_TTL_MS = 15_000
const FILTER_OPTIONS_FRESH_TTL_MS = 60_000
const FILTER_OPTIONS_HARD_TTL_MS = 180_000
const UPSTREAM_RISK_STATUSES = new Set([400, 401, 403, 422])
const GENERIC_LIVE_PROVIDERS = new Set(['claude', 'anthropic', 'openai', 'codex', 'gemini'])

const BLOCKED_STATES = {
  distill_blocked: 'distill',
  refusal_guard: 'refusal_guard',
  refusal_similar: 'refusal_guard',
  refusal_device: 'refusal_guard',
  refusal_session: 'refusal_guard',
  policy_blocked: 'policy',
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function nullableNum(v) {
  if (v == null) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function clampInt(v, min, max, fallback) {
  const n = Math.trunc(Number(v))
  if (v == null || v === '' || !Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function isoOrNull(v) {
  if (v == null || v === '') return null
  const ms = Date.parse(String(v))
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function uniq(values) {
  return [...new Set(values.filter((v) => v != null && v !== ''))]
}

function placeholders(list) {
  return list.map(() => '?').join(', ')
}

const ACCOUNT_NAMES_SQL = `SELECT id, email, name FROM (
  SELECT id, email, name FROM accounts
  UNION ALL
  SELECT k.id, NULL AS email, ep.name AS name
  FROM api_endpoint_keys k JOIN api_endpoints ep ON ep.id = k.endpoint_id
  WHERE k.source_account_id <> ''
) AS account_names`

const NAME_TABLE_QUERIES = {
  users: {
    sql: 'SELECT id, username, email FROM users WHERE id IN ($IN)',
    pgSql: 'SELECT id, username, email FROM users WHERE id = ANY($1::text[])',
    nameOf: (r) => r.username || r.email || r.id,
  },
  api_keys: {
    sql: 'SELECT id, name FROM api_keys WHERE id IN ($IN)',
    pgSql: 'SELECT id, name FROM api_keys WHERE id = ANY($1::text[])',
    nameOf: (r) => r.name || r.id,
  },
  vms: {
    sql: 'SELECT id, name FROM vms WHERE id IN ($IN)',
    pgSql: 'SELECT id, name FROM vms WHERE id = ANY($1::text[])',
    nameOf: (r) => r.name || r.id,
  },
  accounts: {
    sql: `${ACCOUNT_NAMES_SQL} WHERE id IN ($IN)`,
    pgSql: `${ACCOUNT_NAMES_SQL} WHERE id = ANY($1::text[])`,
    nameOf: (r) => r.email || r.name || r.id,
  },
}

function resolveCacheRuntime(explicitCache = null) {
  if (explicitCache) return explicitCache
  try {
    return getCacheRuntime()
  } catch {
    return null
  }
}

/**
 * Only share the process-global L1/L2 cache for the live singleton DB
 * or an explicitly injected cache runtime — prevents isolated unit-test DBs
 * with identical fixture IDs (`u1`/`k1`/`vm-a`) from cross-polluting each other.
 */
function shouldUseSharedCache(db, explicitCache = null) {
  return !db?.isTransaction && (Boolean(explicitCache) || isPrimaryDb(db))
}

function dbLoadEntityNames(db, table, ids) {
  const cfg = NAME_TABLE_QUERIES[table]
  const map = new Map()
  const list = uniq(ids)
  if (!cfg || !list.length || !db?.prepare) return map
  for (const r of db.prepare(cfg.sql.replace('$IN', placeholders(list))).all(...list)) {
    map.set(String(r.id), cfg.nameOf(r))
  }
  return map
}

async function dbLoadEntityNamesAsync(db, table, ids, { pgPool = null } = {}) {
  const cfg = NAME_TABLE_QUERIES[table]
  const list = uniq(ids)
  if (!cfg || !list.length) return new Map()
  const pool = resolveRepoPgPool(db, pgPool)
  if (pool) {
    const map = new Map()
    const res = await pool.query(cfg.pgSql, [list.map(String)])
    for (const r of res?.rows || []) {
      map.set(String(r.id), cfg.nameOf(r))
    }
    return map
  }
  return dbLoadEntityNames(db, table, list)
}

const PROVIDER_SORT_ORDER = { anthropic: 0, openai: 1, gemini: 2 }

function isGeminiRawId(val) {
  if (val == null) return false
  const s = String(val).trim()
  return s.startsWith('gemini:') || s.startsWith('gemini-') || s.startsWith('gmock-')
}

function expandSlotLookupIds(ids = []) {
  const out = []
  const seen = new Set()
  const add = (val) => {
    if (val == null) return
    const s = String(val).trim()
    if (!s || seen.has(s)) return
    seen.add(s)
    out.push(s)
  }
  for (const id of ids || []) {
    if (id == null) continue
    const s = String(id).trim()
    if (!s) continue
    add(s)
    if (s.startsWith('gemini:')) {
      add(rawIdFromSlotId(s))
    } else if (!s.includes(':')) {
      add(`gemini:${s}`)
    }
  }
  return out
}

export function loadSlotIdentitiesMap(db, ids = []) {
  const map = new Map()
  const list = expandSlotLookupIds(ids)
  if (!list.length || !db?.prepare) return map
  try {
    const ph = placeholders(list)
    const rows = db
      .prepare(
        `SELECT slot_id, raw_id, provider, slot_seq, slot_code, email, display_name, active, created_at, updated_at FROM slot_identities WHERE slot_id IN (${ph}) OR raw_id IN (${ph}) ORDER BY active DESC, updated_at DESC`,
      )
      .all(...list, ...list)
    for (const raw of rows) {
      const decoded = decodeSlotIdentityRow(raw)
      if (!decoded) continue
      if (!map.has(decoded.slot_id)) map.set(decoded.slot_id, decoded)
      if (!map.has(decoded.raw_id)) map.set(decoded.raw_id, decoded)
    }
  } catch {}
  return map
}

export async function loadSlotIdentitiesMapAsync(db, ids = [], { pgPool = null } = {}) {
  const list = expandSlotLookupIds(ids)
  if (!list.length) return new Map()
  const pool = resolveRepoPgPool(db, pgPool)
  if (pool) {
    try {
      return await listSlotIdentitiesByIdsPgAsync(pool, list)
    } catch {
      return new Map()
    }
  }
  return loadSlotIdentitiesMap(db, list)
}

export function lookupSlotFromMap(slotsMap, vmId, accountId = null) {
  if (!(slotsMap instanceof Map) || !slotsMap.size) return null
  const tryKey = (val) => {
    if (val == null) return null
    const s = String(val).trim()
    if (!s) return null
    const direct = slotsMap.get(s)
    if (direct) return direct
    if (s.startsWith('gemini:')) {
      return slotsMap.get(rawIdFromSlotId(s)) || null
    }
    return slotsMap.get(`gemini:${s}`) || null
  }
  const fromVm = tryKey(vmId)
  if (fromVm) return fromVm
  if (accountId != null && isGeminiRawId(accountId)) {
    return tryKey(accountId)
  }
  return null
}

function resolveLogSlotView(vmId, accountId, names) {
  const slot = lookupSlotFromMap(names?.slots, vmId, accountId)
  const vmCode = slot?.slot_code || null
  const rawVmName = vmId ? (names?.vms?.get(String(vmId)) ?? null) : null
  const rawAccountName = accountId ? (names?.accounts?.get(String(accountId)) ?? null) : null
  const vmDisplayName = slot?.display_name || (rawVmName && !isGeminiRawId(rawVmName) ? rawVmName : null)
  const vmEmail =
    slot?.email || (rawAccountName && String(rawAccountName).includes('@') ? String(rawAccountName) : null) || null
  const vmName = vmId ? (vmCode ?? rawVmName ?? String(vmId)) : vmCode
  let providerName = null
  if (accountId) {
    if (rawAccountName) {
      providerName = rawAccountName
    } else if (slot?.email) {
      providerName = slot.email
    } else if (isGeminiRawId(accountId) && vmCode) {
      providerName = vmCode
    } else {
      providerName = String(accountId)
    }
  } else if (slot?.email) {
    providerName = slot.email
  }
  return { vmCode, vmEmail, vmDisplayName, vmName, providerName }
}

function buildVmFilterOptions(vmIds, names) {
  const items = (vmIds || []).map((rawId) => {
    const id = String(rawId)
    const slot = lookupSlotFromMap(names?.slots, id)
    const rawVmName = names?.vms?.get(id) ?? null
    const code = slot?.slot_code || null
    const email = slot?.email || null
    const provider = slot?.provider || (isGeminiRawId(id) ? 'gemini' : null)
    const name = code || rawVmName || id
    return {
      id,
      name,
      code,
      email,
      provider,
      _seq: slot?.slot_seq ?? null,
    }
  })
  items.sort((a, b) => {
    const pa = a.provider && a.provider in PROVIDER_SORT_ORDER ? PROVIDER_SORT_ORDER[a.provider] : 99
    const pb = b.provider && b.provider in PROVIDER_SORT_ORDER ? PROVIDER_SORT_ORDER[b.provider] : 99
    if (pa !== pb) return pa - pb
    const sa = Number.isFinite(a._seq) ? a._seq : Number.POSITIVE_INFINITY
    const sb = Number.isFinite(b._seq) ? b._seq : Number.POSITIVE_INFINITY
    if (sa !== sb) return sa - sb
    return a.id.localeCompare(b.id)
  })
  return items.map(({ _seq, ...rest }) => rest)
}

export function enrichExportRows(db, items = [], { cache = null } = {}) {
  if (!Array.isArray(items) || !items.length) return items || []
  const names = lookupNames(
    db,
    {
      vmIds: items.map((r) => r?.vm_id),
      accountIds: items.map((r) => r?.final_account_id || r?.account_id),
    },
    { cache },
  )
  return items.map((row) => {
    const accountId = row?.final_account_id || row?.account_id || null
    const slotView = resolveLogSlotView(row?.vm_id, accountId, names)
    return {
      ...row,
      vm_code: slotView.vmCode,
      account_email: slotView.vmEmail,
    }
  })
}

/**
 * Batched display names for one page / one aggregate. Uses `EntityCache` L1
 * (60s TTL, auto-invalidated on table mutations) when backed by the shared DB
 * or an explicit cache runtime, falling back to one IN query per missing entity kind.
 */
export function lookupNames(
  db,
  { userIds = [], keyIds = [], vmIds = [], accountIds = [] } = {},
  { cache = null, bypass = false } = {},
) {
  const useCache = !bypass && shouldUseSharedCache(db, cache)
  const entity = useCache ? resolveCacheRuntime(cache)?.entity : null
  const resolve = (table, ids) => {
    const list = uniq(ids)
    if (!list.length) return new Map()
    if (entity && typeof entity.getEntityNamesSync === 'function') {
      return entity.getEntityNamesSync(table, list, (missing) => dbLoadEntityNames(db, table, missing), {
        ttlMs: ENTITY_NAMES_TTL_MS,
      })
    }
    return dbLoadEntityNames(db, table, list)
  }
  const slotQueryIds = [...(vmIds || []), ...(accountIds || []).filter(isGeminiRawId)]
  return {
    users: resolve('users', userIds),
    keys: resolve('api_keys', keyIds),
    vms: resolve('vms', vmIds),
    accounts: resolve('accounts', accountIds),
    slots: loadSlotIdentitiesMap(db, slotQueryIds),
  }
}

/**
 * Async L1 + Redis L2 batched entity name resolver (`EntityCache.getEntityNames`).
 * Collapses repeated 5s log polling name lookups from 4 PG queries down to 0 on cache hits.
 */
export async function lookupNamesAsync(
  db,
  { userIds = [], keyIds = [], vmIds = [], accountIds = [] } = {},
  { cache = null, bypass = false, pgPool = null } = {},
) {
  if (db?.isTransaction) return lookupNames(db, { userIds, keyIds, vmIds, accountIds }, { bypass: true })
  const useCache = !bypass && shouldUseSharedCache(db, cache)
  const entity = useCache ? resolveCacheRuntime(cache)?.entity : null
  const resolve = async (table, ids) => {
    const list = uniq(ids)
    if (!list.length) return new Map()
    if (entity && typeof entity.getEntityNames === 'function') {
      return entity.getEntityNames(table, list, (missing) => dbLoadEntityNamesAsync(db, table, missing, { pgPool }), {
        ttlMs: ENTITY_NAMES_TTL_MS,
      })
    }
    return dbLoadEntityNamesAsync(db, table, list, { pgPool })
  }
  const slotQueryIds = [...(vmIds || []), ...(accountIds || []).filter(isGeminiRawId)]
  const [users, keys, vms, accounts, slots] = await Promise.all([
    resolve('users', userIds),
    resolve('api_keys', keyIds),
    resolve('vms', vmIds),
    resolve('accounts', accountIds),
    loadSlotIdentitiesMapAsync(db, slotQueryIds, { pgPool }),
  ])
  return { users, keys, vms, accounts, slots }
}

function cacheTtlApplied(row) {
  if (row.subscription_billing_tier != null || row.siwc_allowance_multiplier != null) {
    if (row.cache_write_12h_tokens == null || !num(row.cache_creation_tokens)) return null
    if (!num(row.cache_write_12h_tokens)) return '30m'
    return num(row.cache_write_12h_tokens) === num(row.cache_creation_tokens) ? '12h' : 'mixed'
  }
  const short = num(row.cache_creation_5m_tokens)
  const long = num(row.cache_creation_1h_tokens)
  if (short > 0 && long > 0) return 'mixed'
  if (long > 0) return '1h'
  if (short > 0) return '5m'
  return null
}

function costBreakdown(row) {
  if (
    [row.input_cost, row.output_cost, row.cache_read_cost, row.cache_creation_cost, row.total_cost].every(
      (v) => v == null,
    )
  )
    return null
  return {
    input: nullableNum(row.input_cost),
    output: nullableNum(row.output_cost),
    cacheRead: nullableNum(row.cache_read_cost),
    cacheCreation: nullableNum(row.cache_creation_cost),
    baseTotal: nullableNum(row.total_cost),
    groupMultiplier: nullableNum(row.rate_multiplier),
    pricingModel: row.pricing_model ?? null,
  }
}

/** Re-evaluate stored mismatch=1 rows so legacy Gemini tier-suffix rows do not falsely flag as redirected. */
function effectiveModelMismatch(row) {
  if (row.model_mismatch == null) return null
  const stored = Number(row.model_mismatch)
  if (stored !== 1) return stored
  return modelMismatch(row.requested_model || row.model, row.upstream_model) ?? stored
}

/** Switches that changed how this request was served. Fixed order; the UI does not sort. */
function specialSettings(row, mismatch) {
  const out = []
  if (row.stream) out.push({ key: 'stream', label: '流式' })
  if (row.has_tools) out.push({ key: 'tools', label: '工具调用' })
  if (row.log_mode === 'debug') out.push({ key: 'debug', label: '调试采样' })
  if (mismatch === 1)
    out.push({ key: 'mismatch', label: '模型重定向', value: `${row.requested_model} → ${row.upstream_model}` })
  if (row.openai_speed_trace) {
    try {
      const trace = JSON.parse(row.openai_speed_trace)
      if (trace?.target) {
        out.push({ key: 'client_tier', label: '客户端档位', value: trace.client || '未指定' })
        out.push({ key: 'key_tier', label: '密钥目标档位', value: trace.target })
        out.push({ key: 'sent_tier', label: '发送档位', value: trace.sent })
        if (trace.fallback) out.push({ key: 'speed_fallback', label: '降档原因',
          value: trace.fallback === 'capacity' ? '目标档位暂时繁忙' : '无可用的兼容账号' })
      }
    } catch { /* Older or incomplete telemetry must not break log views. */ }
  }
  if (row.speed === 'fast') out.push({ key: 'fast', label: 'Fast 模式', value: row.speed })
  if (row.via === 'codex-siwc' || row.subscription_billing_tier != null) {
    out.push({ key: 'service_tier', label: '请求档位', value: row.service_tier || '未指定' })
    if (row.upstream_service_tier)
      out.push({ key: 'upstream_service_tier', label: '上游最近回显', value: row.upstream_service_tier })
    if (row.pricing_model && row.pricing_model !== 'unpriced')
      out.push({
        key: 'billing_tier',
        label: row.subscription_billing_tier == null && row.completed_billing_tier ? '计价档位（完成回显）' : '计价档位（按请求）',
        value: row.subscription_billing_tier || row.completed_billing_tier || (row.service_tier === 'auto' ? 'standard' : row.service_tier) || 'standard',
      })
  } else {
    if (row.service_tier === 'priority') out.push({ key: 'priority', label: 'Priority', value: row.service_tier })
    if (row.service_tier === 'ultrafast') out.push({ key: 'ultrafast', label: 'Ultrafast', value: row.service_tier })
    if (['priority', 'fast', 'ultrafast'].includes(row.service_tier) && row.upstream_service_tier)
      out.push({ key: 'upstream_service_tier', label: '上游档位回显', value: row.upstream_service_tier })
  }
  if (row.long_context === 1) out.push({ key: 'context1m', label: '1M 上下文' })
  if (row.via && row.via !== DEFAULT_VIA) out.push({ key: 'via', label: '路由', value: row.via })
  return out
}

function blockedBy(row) {
  if (BLOCKED_STATES[row.final_state]) return BLOCKED_STATES[row.final_state]
  if (row.error_class === 'distill') return 'distill'
  return null
}

function parseToolContinuations(recordJson) {
  if (!recordJson) return []
  try {
    const rec = typeof recordJson === 'string' ? JSON.parse(recordJson) : recordJson
    const raw = rec?.hop_meta?.tool_continuations
    if (!Array.isArray(raw) || !raw.length) return []
    const out = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const tools = Array.isArray(item.tools)
        ? item.tools.map((t) => (typeof t === 'string' ? t.trim() : '')).filter(Boolean)
        : []
      out.push({
        requestId: typeof item.request_id === 'string' && item.request_id.trim() ? item.request_id.trim() : null,
        ts: isoOrNull(item.ts),
        durationMs: nullableNum(item.duration_ms),
        conversationId:
          typeof item.conversation_id === 'string' && item.conversation_id.trim() ? item.conversation_id.trim() : null,
        tools,
      })
    }
    return out
  } catch {
    return []
  }
}

// Only the CRAGGemini route folds 0-token local tool drains into a parent row (`merge_into_request_id`),
// and those parent rows always record `via = 'craggemini'`. Querying every `has_tools` row would pull and
// JSON-parse multi-MB `record_json` debug payloads on the main thread for non-Gemini tool turns on every poll.
function candidateToolContinuationRequestIds(rows) {
  return uniq((rows || []).filter((r) => r?.request_id && r.via === 'craggemini').map((r) => String(r.request_id)))
}

const TOOL_CONTINUATIONS_LIKE = '%"tool_continuations"%'

function loadToolContinuations(db, rows) {
  const map = new Map()
  const ids = candidateToolContinuationRequestIds(rows)
  if (!ids.length || !db?.prepare) return map
  try {
    const dbgRows = db
      .prepare(
        `SELECT request_id, record_json FROM request_log_debug WHERE request_id IN (${placeholders(ids)}) AND record_json LIKE ?`,
      )
      .all(...ids, TOOL_CONTINUATIONS_LIKE)
    for (const r of dbgRows) {
      const list = parseToolContinuations(r?.record_json)
      if (list.length) map.set(String(r.request_id), list)
    }
  } catch {}
  return map
}

async function loadToolContinuationsAsync(db, rows, { pgPool = null } = {}) {
  const map = new Map()
  const ids = candidateToolContinuationRequestIds(rows)
  if (!ids.length) return map
  const pool = resolveRepoPgPool(db, pgPool)
  if (pool) {
    try {
      const res = await pool.query(
        'SELECT request_id, record_json FROM request_log_debug WHERE request_id = ANY($1::text[]) AND record_json LIKE $2',
        [ids, TOOL_CONTINUATIONS_LIKE],
      )
      for (const r of res?.rows || []) {
        const list = parseToolContinuations(r?.record_json)
        if (list.length) map.set(String(r.request_id), list)
      }
      return map
    } catch {
      return map
    }
  }
  return loadToolContinuations(db, rows)
}

function isMissingPgTableError(err) {
  if (!err) return false
  if (err.code === '42P01') return true
  return /no such table|does not exist/i.test(String(err.message || ''))
}

async function getRefusalEvidencePgAsync(pgPool, requestId) {
  if (!pgPool || !requestId) return null
  try {
    const res = await pgPool.query(
      'SELECT request_id, summary_json, attempts_json FROM refusal_evidence_logs WHERE request_id = $1',
      [requestId],
    )
    const row = res?.rows?.[0]
    if (!row) return null
    const summary = parseErrorDetails(row.summary_json)
    let attempts = []
    if (row.attempts_json) {
      try {
        const parsed = typeof row.attempts_json === 'string' ? JSON.parse(row.attempts_json) : row.attempts_json
        if (Array.isArray(parsed)) attempts = parsed
      } catch {}
    }
    return { request_id: row.request_id, summary, attempts }
  } catch (err) {
    if (isMissingPgTableError(err)) return null
    throw err
  }
}

async function evidenceSummaryBelongsToOwnerPgAsync(pgPool, summaryRow, ownerUserId) {
  if (!summaryRow || typeof summaryRow !== 'object') return false
  const owner = String(ownerUserId || '').trim()
  if (!owner) return true
  if (summaryRow.user_id != null && String(summaryRow.user_id) === owner) return true
  if (summaryRow.vm_owner_user_id != null && String(summaryRow.vm_owner_user_id) === owner) return true
  if (summaryRow.api_key_id && pgPool) {
    try {
      const res = await pgPool.query(
        'SELECT 1 AS ok FROM api_keys WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL LIMIT 1',
        [String(summaryRow.api_key_id), owner],
      )
      if (res?.rows?.length) return true
    } catch {}
  }
  return false
}

function rawAttemptInputTokens(attempts) {
  if (!Array.isArray(attempts) || !attempts.length) return null
  let chosen = null
  for (let i = attempts.length - 1; i >= 0; i--) {
    const a = attempts[i]
    if (!a?.usage_json) continue
    if (a.downstream_committed) {
      chosen = a
      break
    }
    if (!chosen) chosen = a
  }
  if (!chosen) return null
  try {
    const parsed = typeof chosen.usage_json === 'string' ? JSON.parse(chosen.usage_json) : chosen.usage_json
    if (!parsed || typeof parsed !== 'object') return null
    const u = normalizeUsage(disjointOpenaiUsage(parsed) || parsed)
    const input = Math.max(0, Number(u.input_tokens) || 0)
    const cacheRead = Math.max(0, Number(u.cache_read_tokens ?? u.cache_read_input_tokens) || 0)
    const cacheWrite = Math.max(0, Number(u.cache_creation_tokens ?? u.cache_creation_input_tokens) || 0)
    const total = input + cacheRead + cacheWrite
    return total > 0 ? total : null
  } catch {
    return null
  }
}

/** Raw `usage_logs` row (already `enrichLogRow`-ed) + batched names → `UsageLogRow`. */
export function toUsageLogRow(row, names, chain = [], toolContinuations = [], rawAttempts = []) {
  const accountId = row.final_account_id || row.account_id || null
  const inputTokens = num(row.input_tokens)
  const outputTokens = num(row.output_tokens)
  const cacheCreation = nullableNum(row.cache_creation_tokens)
  const cacheRead = num(row.cache_read_tokens)
  const billedInputTotal = inputTokens + (cacheCreation ?? 0) + cacheRead
  const fromLiveRaw = nullableNum(row.actual_input_tokens)
  const fromAttemptRaw = rawAttemptInputTokens(rawAttempts)
  const actualInputTokens = Math.max(billedInputTotal, fromLiveRaw ?? 0, fromAttemptRaw ?? 0)
  const mismatch = effectiveModelMismatch(row)
  const blocked = blockedBy(row)
  const errorDetails = parseErrorDetails(row.error_details)
  const slotView = resolveLogSlotView(row.vm_id, accountId, names)
  return {
    id: row.id,
    requestId: row.request_id ?? null,
    createdAt: row.created_at,
    userId: row.user_id ?? null,
    userName: row.user_id ? (names.users.get(row.user_id) ?? null) : null,
    keyId: row.api_key_id ?? null,
    keyName: row.api_key_id ? (names.keys.get(row.api_key_id) ?? null) : null,
    sessionId: row.outbound_session_id ?? null,
    /** What the caller sent; differs from sessionId whenever the gateway rebuilt it. */
    clientSessionId: clientSessionIdOf(row.session_id),
    providerName: row.source_email || slotView.providerName,
    accountId,
    sourceAccountId: row.source_account_id || null,
    sourceVmId: row.source_vm_id || null,
    sourceEmail: row.source_email || null,
    vmId: row.vm_id ?? null,
    vmName: slotView.vmName,
    vmCode: slotView.vmCode,
    vmEmail: slotView.vmEmail,
    vmDisplayName: slotView.vmDisplayName,
    model: row.model ?? null,
    originalModel: row.requested_model ?? null,
    sentModel: row.sent_model ?? null,
    actualResponseModel: row.upstream_response_model ?? null,
    modelMismatch: mismatch,
    endpoint: row.path ?? null,
    protocol: row.protocol ?? null,
    method: row.method ?? null,
    statusCode: nullableNum(row.status),
    logMode: row.log_mode === 'debug' || row.log_mode === 'normal' ? row.log_mode : null,
    inputTokens,
    actualInputTokens,
    outputTokens,
    cacheCreationInputTokens: cacheCreation,
    cacheReadInputTokens: cacheRead,
    cacheCreation5mInputTokens: num(row.cache_creation_5m_tokens),
    cacheCreation1hInputTokens: num(row.cache_creation_1h_tokens),
    cacheTtlApplied: cacheTtlApplied(row),
    totalTokens: rowTotalTokens(row),
    costUsd: nullableNum(row.total_cost),
    actualCostUsd: nullableNum(row.actual_cost),
    groupCostMultiplier: nullableNum(row.rate_multiplier),
    costBreakdown: costBreakdown(row),
    durationMs: nullableNum(row.duration_ms),
    ttftMs: nullableNum(row.first_token_ms),
    firstByteMs: nullableNum(row.first_byte_ms),
    generationMs: nullableNum(row.generation_ms),
    stopReason: row.stop_reason ?? null,
    attemptCount: nullableNum(row.attempt_count),
    finalState: row.final_state ?? null,
    via: row.via ?? null,
    stream: row.stream == null ? null : !!row.stream,
    hasTools: row.has_tools == null ? null : !!row.has_tools,
    serviceTier: row.service_tier ?? null,
    upstreamServiceTier: row.upstream_service_tier ?? null,
    completedBillingTier: row.completed_billing_tier ?? null,
    subscriptionBillingTier: row.subscription_billing_tier ?? null,
    subscriptionAllowanceMultiplier: nullableNum(row.subscription_allowance_multiplier ?? row.siwc_allowance_multiplier),
    siwcAllowanceMultiplier: nullableNum(row.siwc_allowance_multiplier ??
      (row.via === 'codex-siwc' ? row.subscription_allowance_multiplier : null)),
    cacheWrite12hTokens: nullableNum(row.cache_write_12h_tokens),
    speed: row.speed ?? null,
    context1mApplied: row.long_context == null ? null : row.long_context === 1,
    reasoningEffort: row.reasoning_effort ?? null,
    actualReasoningEffort: row.actual_reasoning_effort ?? null,
    inboundDeviceId: row.inbound_device_id ?? null,
    upstreamStatus: nullableNum(row.upstream_status),
    upstream400Message: row.upstream_400_message ?? null,
    intercept: parseErrorDetails(row.intercept),
    jevState: row.jev_state || null,
    errorClass: row.error_class ?? null,
    errorLabel: row.error_label ?? null,
    errorOwner: row.error_owner ?? null,
    errorCode: row.error_code || null,
    errorMessage: row.error_message || null,
    failureDiagnostics: parseFailureDiagnostics(row.failure_diagnostics_json),
    upstreamType: row.upstream_type ?? errorDetails?.upstream_type ?? null,
    errorDetails,
    blockedBy: blocked,
    blockedReason: blocked ? row.error_message || row.error_label || null : null,
    userAgent: row.user_agent || null,
    clientIp: row.ip_address || null,
    apiKeyPresented: row.api_key_presented || null,
    specialSettings: specialSettings(row, mismatch),
    providerChain: chain,
    ...(Array.isArray(toolContinuations) && toolContinuations.length > 0 ? { toolContinuations } : {}),
  }
}

const ATTEMPT_CLOCK_SLACK_MS = 1000

/**
 * request_id can come from the client's `x-request-id`, so an id can be reused
 * across requests (and tenants) once one side's rows are purged. Only attach
 * attempts that started inside this row's own request lifetime:
 * [created_at - duration_ms, created_at], created_at being completion time.
 */
function attemptWithinRow(attempt, row) {
  const started = Date.parse(attempt.started_at)
  const finished = Date.parse(row.created_at)
  if (!Number.isFinite(started) || !Number.isFinite(finished)) return false
  if (started > finished + ATTEMPT_CLOCK_SLACK_MS) return false
  const duration = Number(row.duration_ms)
  if (row.duration_ms == null || !Number.isFinite(duration)) return true
  return started >= finished - duration - ATTEMPT_CLOCK_SLACK_MS
}

async function liveSourceAttempts(db, pool, source, entries) {
  const valid = id => !id.includes('\0') && id.isWellFormed()
  const ids = uniq(entries.filter(e => e?.request_id && e.source_account_id !== source)
    .map(e => String(e.request_id))).filter(valid)
  if (!ids.length || !valid(source) || (!pool && !db?.prepare)) return null
  const sql = 'SELECT request_id, started_at FROM request_attempts WHERE source_account_id = '
  const rows = pool
    ? (await pool.query(sql + '$1 AND request_id = ANY($2::text[])', [source, ids])).rows
    : db.prepare(sql + `? AND request_id IN (${placeholders(ids)})`).all(source, ...ids)
  return Map.groupBy(rows, a => a.request_id)
}

function toProviderChainItem(r, names) {
  const errorDetails = parseErrorDetails(r.error_details_json)
  const slotView = resolveLogSlotView(r.vm_id, r.account_id, names)
  return {
    attemptNumber: num(r.attempt_no),
    vmId: r.vm_id ?? null,
    vmName: slotView.vmName,
    vmCode: slotView.vmCode,
    vmEmail: slotView.vmEmail,
    vmDisplayName: slotView.vmDisplayName,
    accountId: r.account_id ?? null,
    providerName: r.source_email || slotView.providerName,
    sourceAccountId: r.source_account_id || null,
    sourceVmId: r.source_vm_id || null,
    sourceEmail: r.source_email || null,
    model: r.model ?? null,
    selectionReason: r.selection_reason ?? null,
    upstreamStatus: nullableNum(r.upstream_status),
    errorScope: r.error_scope ?? null,
    errorCode: r.error_code ?? null,
    errorMessage: r.error_message || null,
    upstreamType: r.upstream_type ?? errorDetails?.upstream_type ?? null,
    errorDetails,
    terminalState: r.terminal_state ?? null,
    action: r.action ?? null,
    downstreamCommitted: !!r.downstream_committed,
    hopRequestId: r.hop_request_id ?? null,
    providerRunId: r.provider_run_id ?? null,
    providerTurnId: r.provider_turn_id ?? null,
    providerAttemptId: nullableNum(r.provider_attempt_id),
    providerRequestId: r.provider_request_id ?? null,
    waitMs: nullableNum(r.wait_ms),
    queueWaitMs: nullableNum(r.queue_wait_ms),
    schedulingMs: nullableNum(r.scheduling_ms),
    ttftMs: nullableNum(r.ttft_ms),
    latencyMs: nullableNum(r.latency_ms),
    startedAt: r.started_at ?? null,
    completedAt: r.completed_at ?? null,
  }
}

function splitClasses(raw) {
  return uniq(
    String(raw || '')
      .split(',')
      .map((s) => s.trim()),
  )
}

/**
 * Same muting rules as `RequestLogStore._mutedExclude`: an explicit error_class
 * or include_muted disables muting; an explicit exclude list replaces the
 * settings default; otherwise the settings default applies.
 */
function mutedClasses(filters, defaults) {
  if (filters.error_class || filters.include_muted) return []
  const explicit = splitClasses(filters.exclude_error_class)
  return explicit.length ? explicit : defaults.slice()
}

/**
 * Query-string filters (snake_case, see `UsageLogFilters`) → SQL fragment +
 * the JS predicate for what SQL cannot express (read-time error classes).
 */
/** A session filter may list several ids: an active session's `filterId` names every account's outbound id. */
function sessionFilterIds(value) {
  if (Array.isArray(value)) return uniq(value)
  const raw = String(value)
  return uniq([raw, ...raw.split(',').map((id) => id.trim())])
}

function sessionSelector(filters) {
  return filters.session_ids?.length ? filters.session_ids : filters.session_id ?? filters.session_key
}

// A VM owner can see multiple users. Keep learned aliases scoped to the request
// principal even when the caller is an admin or owns the shared VM.
const SESSION_SCOPE_SQL = `COALESCE('u:' || NULLIF(user_id, ''), 'k:' || NULLIF(api_key_id, ''), 'v:' || NULLIF(vm_owner_user_id, ''), 'platform')`

function sessionScope(row) {
  if (row.user_id) return `u:${row.user_id}`
  if (row.api_key_id) return `k:${row.api_key_id}`
  if (row.vm_owner_user_id) return `v:${row.vm_owner_user_id}`
  if (row.owner_user_id) return `u:${row.owner_user_id}`
  return 'platform'
}

function liveClientId(row) {
  return row.session_id ?? (row.in_flight && row.session_key !== row.outbound_session_id ? row.session_key : null)
}

function resolveSessions(filters, history, live = [], ownerKeys = null) {
  const direct = new Set(sessionFilterIds(sessionSelector(filters)))
  const clients = new Map()
  const outbound = new Map()
  const learn = (aliases, id, row) => {
    if (!aliases.has(id)) aliases.set(id, new Set())
    aliases.get(id).add(sessionScope(row))
  }
  for (const rows of [history, live]) {
    for (const row of rows) {
      if (rows === live && (!row?.request_id || !entryBelongsToOwner(row, filters.owner_user_id, ownerKeys)))
        continue
      const client = liveClientId(row)
      const out = row.outbound_session_id
      if (!clientSessionIdOf(client) || !clientSessionIdOf(out) || client === out) continue
      // Never re-parse a learned id as a comma-separated list or expand it transitively.
      if (direct.has(out)) learn(clients, client, row)
      if (direct.has(client)) learn(outbound, out, row)
    }
  }
  return { direct, clients, outbound }
}

function sessionLookup(filters, pg) {
  const { where, params } = buildFilter(
    { owner_user_id: filters.owner_user_id, session_id: sessionSelector(filters) },
    [],
    { pg },
  )
  const sql = `SELECT user_id, api_key_id, vm_owner_user_id, session_id, outbound_session_id
    FROM usage_logs ${whereSql(where)} AND session_id IS NOT NULL AND outbound_session_id IS NOT NULL
    AND session_id <> outbound_session_id AND session_id NOT IN ('', '第三方') AND outbound_session_id NOT IN ('', '第三方')
    GROUP BY user_id, api_key_id, vm_owner_user_id, session_id, outbound_session_id
    ORDER BY MAX(created_at) DESC, session_id, outbound_session_id, user_id, api_key_id, vm_owner_user_id LIMIT ${SCAN_CAP}`
  return { sql, params }
}

// The sync PG bridge uses question-mark binds but still needs PostgreSQL time arithmetic.
function buildFilter(filters, defaultMuted, { splitOr = false, pg = false, postgres = pg } = {}) {
  const where = []
  const params = []
  // A numbered PostgreSQL parameter can be reused. Each anonymous
  // placeholder on the synchronous bridge needs its own value.
  const bind = (value, uses = 1) => {
    if (pg) return '$' + params.push(value)
    for (let i = 0; i < uses; i++) params.push(value)
    return '?'
  }
  if (filters._pinned?.length) {
    const ids = filters._pinned
    const exclude = pg ? `<> ALL(${bind(ids)}::text[])` : `NOT IN (${ids.map((id) => bind(id)).join(',')})`
    where.push(`(request_id IS NULL OR request_id ${exclude})`)
  }
  let orSplit = null
  const either = (colA, colB, value) => {
    if (!value) return
    if (splitOr && !orSplit) orSplit = { colA, colB, value: String(value) }
    else {
      const p = bind(pg ? String(value) : value, 2)
      where.push(`(${colA} = ${p} OR ${colB} = ${p})`)
    }
  }
  const own = pg ? ownerPredPg(filters.owner_user_id, params.length + 1) : ownerPred(filters.owner_user_id)
  if (own.sql) {
    where.push(own.sql)
    params.push(...own.params)
  }
  const eq = (col, val) => {
    if (val == null || val === '') return
    where.push(`${col} = ${bind(String(val))}`)
  }
  eq('user_id', filters.user_id)
  eq('api_key_id', filters.key_id)
  eq('vm_id', filters.vm_id)
  if (sessionSelector(filters)) {
    // Either side of the mapping finds the conversation.
    const ids = sessionFilterIds(sessionSelector(filters))
    // An explicit selector emptied by normalization matches no session.
    if (!ids.length) where.push('FALSE')
    else {
      let match
      if (ids.length === 1) match = `= ${bind(ids[0], 2)}`
      else if (pg) match = `= ANY(${bind(ids)}::text[])`
      else {
        match = `IN (${placeholders(ids)})`
        params.push(...ids, ...ids)
      }
      const terms = [`outbound_session_id ${match} OR session_id ${match}`]
      const sessions = filters._sessions
      for (const [column, aliases] of [
        ['session_id', sessions?.clients],
        ['outbound_session_id', sessions?.outbound],
      ]) {
        if (!aliases?.size) continue
        const keys = [...aliases.keys()]
        const match = pg ? `= ANY(${bind(keys)}::text[])` : `IN (${keys.map(key => bind(key)).join(',')})`
        const scopes = Object.fromEntries([...aliases].map(([key, values]) => [key, [...values]]))
        const pairs = bind(JSON.stringify(scopes))
        terms.push(`(${column} ${match} AND jsonb_exists(${pairs}::jsonb -> ${column}, ${SESSION_SCOPE_SQL}))`)
      }
      where.push(`(${terms.join(' OR ')})`)
    }
  }
  eq('path', filters.endpoint)
  eq('protocol', filters.protocol)
  eq('via', filters.via)
  eq('final_state', filters.final_state)
  if (filters.upstream_risk_errors) where.push('upstream_status IN (400, 401, 403, 422)')
  else if (filters.upstream_400) where.push('upstream_status = 400')
  eq('request_id', filters.request_id)
  either('account_id', 'final_account_id', filters.account_id)
  if (filters.source_account_id) {
    const p = bind(pg ? String(filters.source_account_id) : filters.source_account_id, 2)
    where.push(`(source_account_id = ${p} OR EXISTS (
      SELECT 1 FROM request_attempts source_attempt
      WHERE source_attempt.request_id = usage_logs.request_id AND source_attempt.source_account_id = ${p}
        AND ${sourceAttemptWindow('source_attempt', 'usage_logs', postgres)}
    ))`)
  }
  either('model', 'requested_model', filters.model)
  const statusCode = clampInt(filters.status_code, 0, 999, null)
  if (statusCode != null) {
    where.push(`status = ${bind(statusCode)}`)
  } else if (filters.status === 'ok' || filters.status === 'success') {
    where.push(SUCCESS_PRED)
  } else if (filters.exclude_status_200) {
    where.push('(status IS NULL OR status < 200 OR status >= 300)')
  }
  if (filters.model_mismatch) where.push('model_mismatch = 1')
  if (filters.response_model_mismatch) {
    where.push("sent_model <> '' AND upstream_response_model <> '' AND sent_model <> upstream_response_model")
  }
  const minAttempts = clampInt(filters.min_attempt_count, 0, 1000, null)
  if (minAttempts != null) {
    where.push(`COALESCE(attempt_count, 0) >= ${bind(minAttempts)}`)
  }
  if (filters.debug_only) where.push("log_mode = 'debug'")
  // The error shortcut and legacy export `status=error` include stream errors
  // even when downstream HTTP 200 was already committed.
  if (filters.errors_only) where.push(ERROR_PRED)
  if (filters.failed_only) where.push(FAILED_ONLY_PRED)
  const start = isoOrNull(filters.start_time)
  if (start) {
    where.push(`created_at >= ${bind(start)}`)
  }
  const end = isoOrNull(filters.end_time)
  if (end) {
    where.push(`created_at < ${bind(end)}`)
  }
  if (filters.q) {
    const columns = ['path', 'error_code', 'error_message', 'request_id', 'upstream_type']
    const p = bind(`%${String(filters.q).slice(0, 100).toLowerCase()}%`, columns.length)
    where.push('(' + columns.map(k => `LOWER(${k}) LIKE ${p}`).join(' OR ') + ')')
  }
  const errorClass = filters.error_class ? String(filters.error_class) : null
  if (errorClass) where.push(ERROR_PRED)
  const muted = mutedClasses(filters, defaultMuted)
  // SQL can only pre-drop ingress auth; every other class is decided per row.
  const excludeSql = excludeErrorClassSql(muted, { usageLog: true })
  if (excludeSql) where.push(excludeSql)
  const blocked = new Set(muted)
  const predicates = []
  if (errorClass) predicates.push((row) => row.error_class === errorClass)
  else if (blocked.size) predicates.push((row) => !row.error_class || !blocked.has(row.error_class))
  if (filters.model_mismatch) predicates.push((row) => effectiveModelMismatch(row) === 1)
  const keep = predicates.length ? (row) => predicates.every((fn) => fn(row)) : null
  return {
    where,
    params,
    orSplit,
    bind,
    keep,
    sqlOnlySummary: !errorClass && !filters.model_mismatch && muted.every((c) => c === 'auth'),
  }
}

function exportRow(raw) {
  return enrichLogRow({
    ...raw,
    failure_diagnostics: parseFailureDiagnostics(raw.failure_diagnostics_json),
    model_mismatch: effectiveModelMismatch(raw),
    ts: raw.created_at,
    ip: raw.ip_address,
    stream: !!raw.stream,
    has_tools: raw.has_tools == null ? null : !!raw.has_tools,
    upstream_type: raw.upstream_type ?? null,
    error_details: parseErrorDetails(raw.error_details),
  })
}

function whereSql(where) {
  return where.length ? `WHERE ${where.join(' AND ')}` : ''
}

function sessionSuggestionQuery({ q = '', limit = 20, owner_user_id = null }, pg) {
  const n = clampInt(limit, 1, 50, 20)
  const prefix = String(q || '').trim()
  if (prefix.includes('\0')) return null
  const own = pg ? ownerPredPg(owner_user_id, prefix ? 2 : 1) : ownerPred(owner_user_id)
  const params = prefix ? [prefix, ...own.params] : own.params
  const match = pg ? 'starts_with(outbound_session_id, $1)' : 'instr(outbound_session_id, ?) = 1'
  const where = [prefix ? match : 'outbound_session_id IS NOT NULL', own.sql].filter(Boolean).join(' AND ')
  const recent = `SELECT outbound_session_id AS sid, created_at FROM usage_logs WHERE ${where} ORDER BY created_at DESC`
  const probeSize = Math.max(16, 2 * n + 1)
  const all = prefix ? `SELECT outbound_session_id AS sid FROM usage_logs WHERE ${where} GROUP BY outbound_session_id`
    : `SELECT sid FROM (${recent} LIMIT ${RECENT_SCAN}) _recent GROUP BY sid`
  const exact = `${all} ORDER BY MAX(created_at) DESC LIMIT ${pg ? '$' + (params.length + 1) : '?'}`
  return { probe: recent + ' LIMIT ' + probeSize, exact, params, n, probeSize }
}

// In descending order, a strictly older observation after N distinct winners
// closes the prefix even when it repeats one of those winners. Ties between
// distinct winners and incomplete samples must use the exact database order.
function certainSessionIds(rows, { n, probeSize }) {
  const ids = new Set()
  let cutoff
  for (const { sid, created_at } of rows) {
    if (ids.size === n && created_at !== cutoff) return [...ids]
    if (ids.has(sid)) continue
    if (created_at === cutoff) return null
    ids.add(sid)
    cutoff = created_at
  }
  return rows.length < probeSize ? [...ids] : null
}

function logPageNameIds(rows, attempts = null, live = []) {
  const entries = live.map(({ entry }) => entry)
  const summaries = live.length ? rows.concat(entries) : rows
  const vmIds = rows.map(r => r.vm_id)
  const accountIds = attempts ? rows.map(r => r.final_account_id || r.account_id) : rows.map(r => r.account)
  for (const attempt of attempts ?? []) {
    vmIds.push(attempt.vm_id)
    accountIds.push(attempt.account_id)
  }
  for (const entry of entries) {
    vmIds.push(entry._live?.vm_id ?? entry.vm_id)
    accountIds.push(entry._live?.account_id ?? entry.final_account_id ?? entry.account_id)
  }
  return { userIds: summaries.map(r => r.user_id), keyIds: summaries.map(r => r.api_key_id), vmIds, accountIds }
}

function comparePageRows(a, b) {
  const ta = a.created_at ?? a.createdAt
  const tb = b.created_at ?? b.createdAt
  if (ta !== tb) return ta > tb ? -1 : 1
  const flight = Number(Boolean(b.in_flight)) - Number(Boolean(a.in_flight))
  if (flight || a.id === b.id) return flight
  return a.id > b.id ? -1 : 1
}

function conversationKeyOf(entry) {
  const clientSess = clientSessionIdOf(entry?.session_id)
  if (clientSess) return clientSess
  const outSess = entry?.outbound_session_id != null ? String(entry.outbound_session_id).trim() : ''
  if (outSess) return outSess
  return clientSessionIdOf(entry?.session_key)
}

function queryOwnerKeyIdsSync(db, owner, ids = null) {
  if (!owner || !db?.prepare) return []
  try {
    const subset = ids ? ` AND id IN (${placeholders(ids)})` : ''
    const rows = db.prepare('SELECT id FROM api_keys WHERE user_id = ? AND deleted_at IS NULL' + subset).all(owner, ...(ids ?? []))
    return rows.filter(row => row?.id != null).map(row => String(row.id))
  } catch {
    return ids ? undefined : []
  }
}

async function queryOwnerKeyIdsAsync(db, owner, { pgPool = null, ids = null } = {}) {
  if (!owner) return []
  const pool = resolveRepoPgPool(db, pgPool)
  if (pool) {
    try {
      const subset = ids ? ' AND id = ANY($2::text[])' : ''
      const result = await pool.query('SELECT id FROM api_keys WHERE user_id = $1 AND deleted_at IS NULL' + subset,
        ids ? [owner, ids] : [owner])
      return (result?.rows || []).filter(row => row?.id != null).map(row => String(row.id))
    } catch {
      return ids ? undefined : []
    }
  }
  return queryOwnerKeyIdsSync(db, owner, ids)
}

/**
 * Load active API key IDs owned by `ownerUserId`, backed by the shared L1/L2 cache
 * (30s L2 / 15s L1) under the `entity:ownerkeys:` invalidation prefix so any
 * structural `api_keys` write invalidates it immediately across instances.
 */
function loadOwnerKeyIds(db, ownerUserId, { cache = null, bypass = false } = {}) {
  const owner = String(ownerUserId || '').trim()
  if (!owner) return new Set()
  const useCache = !bypass && shouldUseSharedCache(db, cache)
  const client = useCache ? resolveCacheRuntime(cache)?.client : null
  const cacheKey = `${OWNER_KEYS_KEY_PREFIX}${owner}`
  if (client?.enabled) {
    const hit = client.getL1(cacheKey)
    if (hit?.hit) {
      const list = Array.isArray(hit.value?.v) ? hit.value.v : Array.isArray(hit.value) ? hit.value : []
      return new Set(list)
    }
  }
  const ids = queryOwnerKeyIdsSync(db, owner)
  if (client?.enabled) {
    const wrapped = { v: ids }
    client.setL1(cacheKey, wrapped, OWNER_KEYS_L1_TTL_MS, 0, true)
    if (client.hasRedis) {
      client
        .set(cacheKey, wrapped, {
          ttlMs: OWNER_KEYS_TTL_MS,
          l1TtlMs: OWNER_KEYS_L1_TTL_MS,
          jitter: true,
          prefixes: OWNER_KEYS_INVALIDATION_PREFIXES,
        })
        .catch(() => {})
    }
  }
  return new Set(ids)
}

/**
 * Async L1 + Redis L2 cached owner API key IDs loader. Uses native async `pgPool`
 * on cache miss in PostgreSQL mode (0 main-thread `Atomics.wait`) and auto-invalidates
 * whenever `api_keys` is mutated (`entity.invalidateNames('api_keys')`).
 */
export async function loadOwnerKeyIdsAsync(db, ownerUserId, { cache = null, bypass = false, pgPool = null } = {}) {
  const owner = String(ownerUserId || '').trim()
  if (!owner) return new Set()
  const useCache = !bypass && shouldUseSharedCache(db, cache)
  const client = useCache ? resolveCacheRuntime(cache)?.client : null
  const cacheKey = `${OWNER_KEYS_KEY_PREFIX}${owner}`
  if (client?.enabled && typeof client.getOrLoad === 'function') {
    const wrapped = await client.getOrLoad(
      cacheKey,
      async () => ({ v: await queryOwnerKeyIdsAsync(db, owner, { pgPool }) }),
      {
        ttlMs: OWNER_KEYS_TTL_MS,
        l1TtlMs: OWNER_KEYS_L1_TTL_MS,
        jitter: true,
        prefixes: OWNER_KEYS_INVALIDATION_PREFIXES,
        maxL1TtlMs: OWNER_KEYS_L1_TTL_MS,
      },
    )
    const list = Array.isArray(wrapped?.v) ? wrapped.v : Array.isArray(wrapped) ? wrapped : []
    return new Set(list)
  }
  return new Set(await queryOwnerKeyIdsAsync(db, owner, { pgPool }))
}

function entryBelongsToOwner(entry, ownerUserId, ownerKeys) {
  if (!ownerUserId) return true
  const owner = String(ownerUserId).trim()
  if (!owner) return true
  if (!entry || typeof entry !== 'object') return false
  if (entry.user_id != null && String(entry.user_id) === owner) return true
  if (entry.owner_user_id != null && String(entry.owner_user_id) === owner) return true
  if (entry.vm_owner_user_id != null && String(entry.vm_owner_user_id) === owner) return true
  return entry.api_key_id != null && entry.api_key_id !== '' && !!ownerKeys?.has(String(entry.api_key_id))
}

// A page lookup contains only the keys observed on that page. Bind it to the
// same invalidation events as the complete owner list, including remote writes.
const liveKeyPagesByClient = new WeakMap()
const ownerKeyIndexes = new WeakMap()

function memoizeWeak(map, key, create) {
  if (!map.has(key)) map.set(key, create())
  return map.get(key)
}

function liveKeyPageCache(client, reader) {
  if (!reader || !client?.enabled || typeof client.onInvalidate !== 'function') return null
  const databases = memoizeWeak(liveKeyPagesByClient, client, () => {
    client.onInvalidate(({ keys = [], prefixes = [] }) => {
      if (keys.some(key => key.startsWith(OWNER_KEYS_KEY_PREFIX)) ||
          prefixes.some(p => OWNER_KEYS_KEY_PREFIX.startsWith(p) || p.startsWith(OWNER_KEYS_KEY_PREFIX))) {
        // Pending reads can finish for their caller but cannot refill the new cache.
        liveKeyPagesByClient.set(client, new WeakMap())
      }
    })
    return new WeakMap()
  })
  return memoizeWeak(databases, reader, () => createSnapshotCache({ maxEntries: 128, defaultTtlMs: OWNER_KEYS_L1_TTL_MS }))
}

async function liveOwnerKeys(db, entries, owner, cache, pgPool) {
  if (!owner) return null
  const ids = new Set()
  for (const entry of entries) {
    if (entry?.api_key_id == null || entry.api_key_id === '' || entryBelongsToOwner(entry, owner)) continue
    const id = String(entry.api_key_id)
    if (!id.includes('\0') && id.isWellFormed()) ids.add(id)
  }
  if (!ids.size) return null
  const client = shouldUseSharedCache(db, cache) && resolveCacheRuntime(cache)?.client
  const hit = client?.enabled && client.getL1?.(OWNER_KEYS_KEY_PREFIX + owner)
  const list = hit?.hit && (hit.value?.v ?? hit.value)
  // Full L1 refreshes replace the array. Its membership index expires with it.
  if (Array.isArray(list)) return memoizeWeak(ownerKeyIndexes, list, () => new Set(list))
  const keys = [...ids]
  const load = () => queryOwnerKeyIdsAsync(db, owner, { pgPool, ids: keys })
  const pages = liveKeyPageCache(client, pgPool ?? db)
  const value = pages ? (await pages.getOrLoad(JSON.stringify([owner, keys.sort()]), load)).value : await load()
  return new Set(value)
}

function logClockMs(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null
  const ms = Number(value)
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? ms : null
}

function liveStartMs(entry, now) {
  const ms = logClockMs(entry?._live?.started_at ?? entry?.started_at)
  if (ms !== null) return ms
  const stamp = Date.parse(entry?.created_at || entry?.ts || '')
  return Number.isFinite(stamp) ? stamp : now
}

function normalizeLiveRawEntry(entry, now) {
  const live = entry?._live && typeof entry._live === 'object' ? entry._live : null
  const inFlight = entry?.in_flight === true
  const stamp = entry?.created_at || entry?.ts
  const startedAtMs = liveStartMs(entry, now)
  const createdAt = stamp || new Date(inFlight ? startedAtMs : logClockMs(entry?.completed_at) ?? now).toISOString()
  const vmId = live?.vm_id !== undefined ? live.vm_id : (entry?.vm_id ?? null)
  const accountId = live?.account_id !== undefined ? live.account_id : (entry?.account_id ?? null)
  const attemptCount = live?.attempt_count !== undefined ? live.attempt_count : (entry?.attempt_count ?? null)
  const firstTokenMs = live?.ttft_ms !== undefined ? live.ttft_ms : (entry?.first_token_ms ?? entry?.ttft_ms ?? null)
  const pathVal = entry?.path ?? entry?.endpoint ?? null
  const ipVal = entry?.ip_address ?? entry?.ip ?? entry?.client_ip ?? null
  // A finished entry's session_key may be the outbound id, which is not what the caller sent.
  const sessionId = entry?.session_id ?? (inFlight ? entry?.session_key : null) ?? null
  const outboundSessionId = entry?.outbound_session_id ?? null

  const base = {
    ...entry,
    id: entry?.id || `live_${entry?.request_id || ''}`,
    request_id: entry?.request_id != null ? String(entry.request_id) : null,
    created_at: createdAt,
    path: pathVal,
    ip_address: ipVal,
    vm_id: vmId,
    account_id: accountId,
    final_account_id: entry?.final_account_id ?? accountId,
    attempt_count: attemptCount,
    first_token_ms: firstTokenMs,
    session_id: sessionId,
    outbound_session_id: outboundSessionId,
    duration_ms: inFlight ? Math.max(0, now - startedAtMs) : (entry?.duration_ms ?? null),
    status: inFlight ? null : (entry?.status ?? null),
  }
  return inFlight ? { ...base, started_at: startedAtMs, error_class: null, error_owner: null, error_label: null } : enrichLogRow(base)
}

/**
 * Apply tenant isolation and active query filters to a Redis/local live or recent entry.
 * Returns the normalized (and enriched) row on match so callers can reuse it without
 * running `normalizeLiveRawEntry` / `enrichLogRow` twice, or `null` when filtered out.
 */
function matchAndNormalizeLiveEntry(rawEntry, filters, defaultMuted, { now = Date.now(), ownerKeys = null, sessions = filters._sessions, sourceAttempts = [] } = {}) {
  if (!rawEntry || typeof rawEntry !== 'object' || !rawEntry.request_id) return null
  if (!entryBelongsToOwner(rawEntry, filters.owner_user_id, ownerKeys)) return null

  const inFlight = rawEntry.in_flight === true
  const row = normalizeLiveRawEntry(rawEntry, now)
  if (sessions) {
    const direct = [row.outbound_session_id, row.session_id, rawEntry.session_key].some((id) => sessions.direct.has(id))
    const scope = sessionScope(row)
    if (
      !direct &&
      !sessions.clients.get(row.session_id)?.has(scope) &&
      !sessions.outbound.get(row.outbound_session_id)?.has(scope)
    )
      return null
  }


  if (filters.source_account_id && row.source_account_id !== filters.source_account_id) {
    // A live row's created_at is its start. The stored row instead uses completion time.
    const window = inFlight ? { created_at: new Date(now).toISOString(), duration_ms: row.duration_ms } : row
    if (!sourceAttempts.some(a => a.request_id === row.request_id && attemptWithinRow(a, window))) return null
  }

  if (filters.user_id && String(row.user_id || '') !== String(filters.user_id)) return null
  const keyFilter = filters.key_id ?? filters.api_key_id
  if (keyFilter && String(row.api_key_id || '') !== String(keyFilter)) return null
  if (filters.vm_id && String(row.vm_id || '') !== String(filters.vm_id)) return null
  if (filters.account_id) {
    const targetAcc = String(filters.account_id)
    if (String(row.account_id || '') !== targetAcc && String(row.final_account_id || '') !== targetAcc) return null
  }
  if (filters.endpoint && String(row.path || '') !== String(filters.endpoint)) return null
  if (filters.protocol && String(row.protocol || '') !== String(filters.protocol)) return null
  if (filters.via && String(row.via || '') !== String(filters.via)) return null
  if (filters.final_state) {
    if (inFlight || String(row.final_state || '') !== String(filters.final_state)) return null
  }
  if (filters.request_id && String(row.request_id || '') !== String(filters.request_id)) return null
  if (filters.model) {
    const targetModel = String(filters.model)
    if (String(row.model || '') !== targetModel && String(row.requested_model || '') !== targetModel) return null
  }

  const statusCode = clampInt(filters.status_code ?? filters.statusCode, 0, 999, null)
  if (statusCode != null) {
    if (inFlight || row.status == null || Number(row.status) !== statusCode) return null
  } else if (filters.status != null && filters.status !== '') {
    const rawStatus = String(filters.status).trim().toLowerCase()
    if (rawStatus === 'in_flight' || rawStatus === 'inflight') {
      if (!inFlight) return null
    } else if (rawStatus === 'ok' || rawStatus === 'success') {
      if (inFlight || row.status == null || Number(row.status) < 200 || Number(row.status) >= 400 || isErrorRow(row) || !allowsSiwcCompletion(row)) {
        return null
      }
    } else if (rawStatus === 'error') {
      if (inFlight || !isErrorRow(row)) return null
    } else if (/^\d+$/.test(rawStatus)) {
      if (inFlight || row.status == null || Number(row.status) !== Number(rawStatus)) return null
    }
  } else if (filters.exclude_status_200) {
    if (inFlight) return null
    if (row.status != null && Number(row.status) >= 200 && Number(row.status) < 300) return null
  }

  if (filters.upstream_risk_errors) {
    if (inFlight || !UPSTREAM_RISK_STATUSES.has(Number(row.upstream_status))) return null
  } else if (filters.upstream_400) {
    if (inFlight || Number(row.upstream_status) !== 400) return null
  }

  if (filters.model_mismatch) {
    if (inFlight || effectiveModelMismatch(row) !== 1) return null
  }

  if (filters.response_model_mismatch &&
      (!row.sent_model || !row.upstream_response_model || row.sent_model === row.upstream_response_model)) return null

  const minAttempts = clampInt(filters.min_attempt_count, 0, 1000, null)
  if (minAttempts != null) {
    if ((Number(row.attempt_count) || 0) < minAttempts) return null
  }

  const rawMinLatency = filters.min_latency ?? filters.minLatency ?? filters.min_duration_ms
  if (rawMinLatency != null && rawMinLatency !== '') {
    const minLatency = Number(rawMinLatency)
    if (Number.isFinite(minLatency) && minLatency > 0) {
      if (inFlight || row.duration_ms == null || Number(row.duration_ms) < minLatency) return null
    }
  }

  if (filters.debug_only && row.log_mode !== 'debug') return null
  if (filters.errors_only && (inFlight || !isErrorRow(row))) return null
  if (filters.failed_only) {
    if (inFlight || row.final_state === 'siwc-prewarm') return null
    const non2xx = row.status == null || Number(row.status) < 200 || Number(row.status) >= 300
    const badFinal = row.final_state != null && row.final_state !== '' && row.final_state !== 'verified'
    if (!non2xx && !badFinal && !isErrorRow(row)) return null
  }

  const start = isoOrNull(filters.start_time)
  const end = isoOrNull(filters.end_time)
  if (start || end) {
    const entryMs = Date.parse(row.created_at)
    if (!Number.isFinite(entryMs)) return null
    if (start && entryMs < Date.parse(start)) return null
    if (end && entryMs >= Date.parse(end)) return null
  }

  if (filters.q) {
    const needle = String(filters.q).slice(0, 100).toLowerCase()
    const hay = [row.path, row.error_code, row.error_message, row.request_id, row.upstream_type]
      .filter((v) => v != null && v !== '')
      .map((v) => String(v).toLowerCase())
    if (!hay.some((s) => s.includes(needle))) return null
  }

  const errorClass = filters.error_class ? String(filters.error_class) : null
  if (errorClass) {
    if (inFlight || row.error_class !== errorClass) return null
  } else {
    const muted = mutedClasses(filters, defaultMuted)
    if (muted.length && !inFlight && row.error_class && muted.includes(row.error_class)) return null
  }

  return row
}

function liveEntryToUsageLogRow(rawEntry, row, names) {
  const inFlight = rawEntry.in_flight === true
  const viewRow = toUsageLogRow(row, names)
  if (inFlight) {
    const live = rawEntry._live && typeof rawEntry._live === 'object' ? rawEntry._live : {}
    const liveVmId = live.vm_id ?? viewRow.vmId ?? null
    const liveAccountId = live.account_id ?? viewRow.accountId ?? null
    const liveSlotView = resolveLogSlotView(liveVmId, liveAccountId, names)
    const resolvedSlotOrAccount =
      liveSlotView.vmCode ||
      (liveVmId ? (names.vms.get(liveVmId) ?? null) : null) ||
      liveSlotView.vmEmail ||
      (liveAccountId ? (names.accounts.get(liveAccountId) ?? null) : null) ||
      null
    const rawActiveProvider = live.active_provider != null ? String(live.active_provider).trim() : ''
    const isGenericProvider =
      rawActiveProvider !== '' &&
      (GENERIC_LIVE_PROVIDERS.has(rawActiveProvider.toLowerCase()) || isGeminiRawId(rawActiveProvider))
    const activeProvider =
      (rawActiveProvider && !isGenericProvider ? rawActiveProvider : null) ||
      resolvedSlotOrAccount ||
      rawActiveProvider ||
      null
    const attemptCount = num(live.attempt_count ?? viewRow.attemptCount ?? 0)
    const ttftMs = nullableNum(live.ttft_ms ?? viewRow.ttftMs)
    viewRow.attemptCount = attemptCount
    viewRow.ttftMs = ttftMs
    viewRow.vmId = liveVmId
    Object.assign(viewRow, liveSlotView)
    viewRow.accountId = liveAccountId
    viewRow.in_flight = true
    viewRow.inFlight = true
    viewRow._live = {
      phase: String(live.phase || rawEntry.phase || 'routing'),
      attempt_count: attemptCount,
      started_at: row.started_at,
      ttft_ms: ttftMs,
      vm_id: liveVmId,
      account_id: liveAccountId,
      active_provider: activeProvider,
    }
    return viewRow
  }
  viewRow.in_flight = false
  viewRow.inFlight = false
  return viewRow
}

function activeSessionRows(minutes, rows) {
  return { _rawRows: true, minutes, total: num(rows[0]?._total), oneOffTotal: num(rows[0]?._one_off_total), rows }
}

function presentActiveSessions(raw, names) {
  return {
    minutes: raw.minutes,
    total: num(raw.total),
    oneOffTotal: num(raw.oneOffTotal),
    sessions: (raw.rows || []).map((r) => mapRawActiveSessionRow(r, names)),
  }
}

function mapRawActiveSessionRow(r, names) {
  const slotView = resolveLogSlotView(r.vm_id, r.account, names)
  const aliases = r.outbound_aliases ? JSON.parse(r.outbound_aliases) : null
  return {
    sessionId: r.sid,
    /** Session filter that finds every request of this conversation. */
    filterId: aliases?.join(',') || r.outbound_ids || r.sid,
    ...(aliases?.length && (aliases.length > 1 || aliases[0].includes(',')) ? { filterIds: aliases } : {}),
    oneOff: r.one_off === 1,
    clientSessionId: clientSessionIdOf(r.client_session_id),
    userName: r.user_id ? (names.users.get(r.user_id) ?? null) : null,
    keyName: r.api_key_id ? (names.keys.get(r.api_key_id) ?? null) : null,
    providerName: slotView.providerName,
    vmId: r.vm_id ?? null,
    vmName: slotView.vmName,
    vmCode: slotView.vmCode,
    vmEmail: slotView.vmEmail,
    vmDisplayName: slotView.vmDisplayName,
    model: r.model ?? null,
    firstAt: r.first_at,
    lastAt: r.last_at,
    requests: num(r.requests),
    lastStatus: nullableNum(r.status),
    lastDurationMs: nullableNum(r.duration_ms),
    totalTokens: num(r.tokens),
    totalCost: num(r.cost),
  }
}

function finalizeListPage(matches, limit, exhausted, lastScanned) {
  let page
  let next
  let hasMore
  if (matches.length > limit) {
    page = matches.slice(0, limit)
    next = page[page.length - 1]
    hasMore = true
  } else if (exhausted) {
    page = matches
    next = null
    hasMore = false
  } else {
    page = matches
    next = lastScanned
    hasMore = true
  }
  return {
    page,
    nextCursor: next ? { createdAt: next.created_at, id: next.id } : null,
    hasMore,
  }
}

// Every persisted input consumed by classifyRequestError. A model mismatch
// depends on other fields, so never infer that predicate from an error.
const ERROR_CONTEXT = ['status', 'error_code', 'error_message', 'error_details', 'final_state', 'vm_id', 'via']

// A message is the most common difference. Check it before looking
// through the rest of the context, without allocating a per-row callback.
function sameErrorContext(a, b) {
  if (a.error_message !== b.error_message) return false
  for (const key of ERROR_CONTEXT) if (a[key] !== b[key]) return false
  return true
}

const PAGE_ORDER = 'ORDER BY created_at DESC, id DESC'

function pageSelect(columns, where, limit, other = null) {
  const branch = terms => `SELECT ${columns} FROM usage_logs ${whereSql(terms)} ${PAGE_ORDER} LIMIT ${limit}`
  if (!other) return branch(where)
  return `SELECT * FROM (${branch(where)}) AS u1 UNION ALL SELECT * FROM (${branch(other)}) AS u2 ${PAGE_ORDER} LIMIT ${limit}`
}

// Each yield describes a read. Both drivers resume the same scan with its
// rows, so the first visible result and the scan budget have one definition.
function* storedPage(filters, muted, { project, postgres, pg = false }) {
  const columns = project ? PAGE_COLUMNS : '*'
  const limit = clampInt(filters.limit, 1, LIST_LIMIT_MAX, LIST_LIMIT_DEFAULT)
  const { where, params, orSplit, keep, sqlOnlySummary } = buildFilter(filters, muted, { splitOr: true, pg, postgres })
  let cursor =
    filters.cursor_created_at && filters.cursor_id
      ? { createdAt: String(filters.cursor_created_at), id: String(filters.cursor_id) }
      : null
  const matches = []
  let scanned = 0
  // Start with just one lookahead, even for an explicit class filter.
  let batch = limit + 1
  let canProbe = !filters.model_mismatch
  let lastScanned = null
  let exhausted = false
  while (matches.length <= limit) {
    const want = Math.min(batch, SCAN_CAP - scanned)
    const w = where.slice()
    const p = params.slice()
    const bind = value => {
      p.push(value)
      return pg ? '$' + p.length : '?'
    }
    if (cursor && !scanned && cursor.id.startsWith(INFLIGHT_CURSOR)) w.push(`created_at <= ${bind(cursor.createdAt)}`)
    else if (cursor) w.push(`(created_at, id) < (${bind(cursor.createdAt)}, ${bind(cursor.id)})`)

    // Numbered binds can be shared across the disjoint branches. The sync
    // bridge needs a value for every '?' in textual order, including LIMIT.
    let query
    if (orSplit) {
      const { colA, colB, value } = orSplit
      const branch = pg ? null : p.slice()
      const v = bind(value)
      const a = [...w, `${colA} = ${v}`]
      const b = [...w, `${colB} = ${v}`, `(${colA} IS NULL OR ${colA} <> ${v})`]
      const sql = pageSelect(columns, a, bind(want), b)
      if (!pg) p.push(...branch, value, value, want, want)
      query = { sql, params: p }
    } else {
      query = { sql: pageSelect(columns, w, bind(want)), params: p }
    }
    const rows = yield query
    let rejected
    for (const raw of rows) {
      scanned++
      lastScanned = raw
      if (rejected && sameErrorContext(raw, rejected)) continue
      const row = project && !raw.error_code && !isErrorRow(raw) ? raw : enrichLogRow(raw)
      if (keep && !keep(row)) {
        if (!filters.model_mismatch) rejected = raw
        continue
      }
      matches.push(row)
      if (matches.length > limit) break
    }
    if (matches.length > limit) break
    if (rows.length < want) {
      exhausted = true
      break
    }
    if (scanned >= SCAN_CAP) break
    const need = limit + 1 - matches.length
    batch = SCAN_CHUNK
    if (scanned === limit + 1 && matches.length && (need === 1 || matches.length >= need)) {
      // Replace a single miss exactly. At half density a second small read
      // is cheaper than finding keys and then loading the full receipts.
      batch = need === 1 ? 1 : 2 * need
    } else if (canProbe) {
      canProbe = false
      const result = yield* scanTail(filters, muted, rows, postgres, keep, scanned, {
        columns, need, partial: matches.length > 0, sqlOnlySummary,
      })
      if (result?.tail) {
        matches.push(...result.tail)
        lastScanned = result.cursor
        exhausted = result.exhausted
        break
      }
      if (!matches.length) {
        scanned += result?.skipped ?? 0
        lastScanned = result ?? lastScanned
        if (scanned >= SCAN_CAP) break
        batch = need
      }
    }
    cursor = { createdAt: lastScanned.created_at, id: lastScanned.id }
  }
  const evidenceId = !matches.length && !cursor && filters.request_id ? String(filters.request_id).trim() : null
  return { matches, limit, exhausted, lastScanned, evidenceId, keep }
}

// Callers have checked the archive's own owner association. All other
// selectors, including the attempt window, still apply to this receipt.
function appendEvidence(evidence, filters, muted, keep, matches) {
  const { summary } = evidence
  const attempts = evidence.attempts || []
  const sourceAttempts = filters.source_account_id
    ? attempts.filter(a => a?.source_account_id === filters.source_account_id)
    : []
  if (!matchAndNormalizeLiveEntry(summary, { ...filters, owner_user_id: null }, muted, { sourceAttempts })) return []
  const row = enrichLogRow(summary)
  if (keep && !keep(row)) return []
  matches.push(row)
  return attempts
}

function* scanTail(filters, muted, rows, pg, keep, spent, { columns, need, partial, sqlOnlySummary }) {
  const last = rows.at(-1)
  const { where, params, bind } = buildFilter(filters, muted, { pg })
  const base = params.slice()
  where.push(`(created_at, id) < (${bind(last.created_at)}, ${bind(last.id)})`)
  const capacity = SCAN_CAP - spent
  const remaining = bind(capacity)
  const sample = `SELECT id, created_at, ${ERROR_CONTEXT.join(', ')} FROM usage_logs ${whereSql(where)} ${PAGE_ORDER} LIMIT ${remaining}`
  // Check classification without transferring the full display and accounting
  // columns. Only a wholly rejected sample can predict an identical prefix.
  function* classifyInOrder() {
    let cursor = last
    let consumed = 0
    let rejected
    const keys = []
    let exhausted = false
    while (consumed < capacity && keys.length < need) {
      const n = consumed ? capacity - consumed : Math.min(SCAN_CHUNK, capacity)
      const part = yield { sql: sample, params: [...base, cursor.created_at, cursor.id, n] }
      for (const row of part) {
        if (!partial || !rejected || !sameErrorContext(row, rejected)) {
          if (keep(classifyRequestError(row) ?? {})) {
            if (!partial) return consumed ? { ...cursor, skipped: consumed } : null
            keys.push(row)
          } else rejected = row
        }
        cursor = row
        consumed++
        if (keys.length === need) break
      }
      if (part.length < n) {
        exhausted = true
        break
      }
    }
    if (!partial) return consumed ? { ...cursor, skipped: consumed } : null
    if (!keys.length) return { tail: [], cursor, exhausted }

    // Reapply every filter, including ownership, when expanding visible keys.
    // If a row moved, vanished or no longer qualifies, resume the ordinary
    // scan from the last full read without consuming any speculative results.
    const ids = keys.map(row => row.id)
    const values = [...base, last.created_at, last.id]
    const byId = pg ? `id = ANY($${values.push(ids)}::text[])` : `id IN (${placeholders(ids)})`
    if (!pg) values.push(...ids)
    const full = yield {
      sql: `SELECT ${columns} FROM usage_logs ${whereSql([...where, byId])} ${PAGE_ORDER}`,
      params: values,
    }
    if (full.length !== keys.length) return null
    const tail = full.map(enrichLogRow)
    for (const [i, row] of tail.entries()) {
      if (row.id !== keys[i].id || row.created_at !== keys[i].created_at || !keep(row)) return null
    }
    return { tail, cursor, exhausted }
  }

  if (partial) return yield* classifyInOrder()

  // Hoist fields shared by all rejected rows. Varying fields must still
  // match one complete observation, never a cross-product of their values.
  const varying = ERROR_CONTEXT.filter(k => rows.some(row => row[k] !== last[k]))
  const fixed = ERROR_CONTEXT.filter(k => !varying.includes(k))
  const budget = 4 * ERROR_CONTEXT.length - fixed.length
  const column = k => pg && k !== 'status' ? k + ' COLLATE "C"' : k
  const match = (row, k) => row[k] == null ? k + ' IS NULL' : column(k) + ' = ' + bind(row[k])
  const known = fixed.map(k => match(last, k))
  if (varying.length === 1) {
    const [key] = varying
    const values = new Set(rows.map(row => row[key]))
    // No repeated context to predict the tail. Read only the fields used
    // by the classifier and let it decide each observation independently.
    if (values.size === rows.length && (values.size > budget || !sqlOnlySummary)) return yield* classifyInOrder()
    const nullable = values.delete(null)
    const type = key === 'status' ? 'integer' : 'text'
    const member = pg
      ? `${column(key)} = ANY(${bind([...values])}::${type}[])`
      : `${key} IN (SELECT value FROM json_each(${bind(JSON.stringify([...values]))}))`
    known.push(nullable ? `(${key} IS NULL OR ${member})` : member)
  } else if (varying.length) {
    const samples = []
    for (const row of rows) {
      if (samples.some(sample => varying.every(k => sample[k] === row[k]))) continue
      if ((samples.length + 1) * varying.length > budget) return yield* classifyInOrder()
      samples.push(row)
    }
    const alternatives = samples.map(row => varying.map(k => match(row, k)).join(' AND '))
    known.push(`(${alternatives.join(' OR ')})`)
  }

  // Stop just before the first unfamiliar successor. The last row has an
  // implicit unknown successor. If the head is unfamiliar, select it first
  // and discard it after LIMIT so no later run can bridge the gap.
  const sql = `WITH sample AS (${sample}), flags AS (
      SELECT id, created_at, CASE WHEN ${known.join(' AND ')} THEN 1 ELSE 0 END AS rejected FROM sample
    ), pairs AS (
      SELECT id, created_at, CAST(ROW_NUMBER() OVER seq AS INTEGER) AS skipped,
        CASE WHEN ROW_NUMBER() OVER seq = 1 THEN rejected ELSE 1 END AS head,
        LEAD(rejected, 1, 0) OVER seq AS following
      FROM flags WINDOW seq AS (${PAGE_ORDER} ROWS UNBOUNDED PRECEDING)
    )
    SELECT id, created_at, skipped FROM (
      SELECT * FROM pairs WHERE head = 0 OR following = 0 ${PAGE_ORDER} LIMIT 1
    ) AS boundary WHERE head = 1`
  const [boundary] = yield { sql, params }
  return boundary
}

// The JS classifier needs the error context, not the wide display payload.
const SUMMARY_SCAN_COLUMNS = `SELECT ${ERROR_CONTEXT.join(', ')},
  model, requested_model, upstream_model, model_mismatch, total_cost, actual_cost, duration_ms, first_token_ms,
  input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, cache_creation_5m_tokens,
  cache_creation_1h_tokens, (${PROMPT_TOKENS_SQL}) AS prompt_tokens`

const SUMMARY_SELECT_COLUMNS = `
        SELECT COUNT(*) AS requests,
               COALESCE(SUM(CASE WHEN ${SUCCESS_PRED} THEN 1 ELSE 0 END), 0) AS success,
               COALESCE(SUM(CASE WHEN ${ERROR_PRED} THEN 1 ELSE 0 END), 0) AS errors,
               COALESCE(SUM(total_cost), 0) AS cost,
               COALESCE(SUM(actual_cost), 0) AS actual_cost,
               COALESCE(SUM(input_tokens), 0) AS input_tokens,
               COALESCE(SUM(output_tokens), 0) AS output_tokens,
               COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
               COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
               COALESCE(SUM(cache_creation_5m_tokens), 0) AS cache_creation_5m_tokens,
               COALESCE(SUM(cache_creation_1h_tokens), 0) AS cache_creation_1h_tokens,
               COALESCE(SUM(${PROMPT_TOKENS_SQL}), 0) AS prompt_tokens,
               AVG(duration_ms) AS avg_duration_ms,
               AVG(first_token_ms) AS avg_ttft_ms`

function aggregateScannedSummaryRows(rawRows, keep) {
  const acc = {
    requests: 0,
    success: 0,
    errors: 0,
    cost: 0,
    actual_cost: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_5m_tokens: 0,
    cache_creation_1h_tokens: 0,
    prompt_tokens: 0,
  }
  let durSum = 0
  let durN = 0
  let ttftSum = 0
  let ttftN = 0
  for (const raw of rawRows || []) {
    const r = enrichLogRow(raw)
    if (!keep(r)) continue
    acc.requests++
    if (r.error_class) acc.errors++
    else if (r.status != null && r.status < 400 && allowsSiwcCompletion(r)) acc.success++
    acc.cost += num(r.total_cost)
    acc.actual_cost += num(r.actual_cost)
    for (const k of [
      'input_tokens',
      'output_tokens',
      'cache_creation_tokens',
      'cache_read_tokens',
      'cache_creation_5m_tokens',
      'cache_creation_1h_tokens',
      'prompt_tokens',
    ])
      acc[k] += num(r[k])
    if (r.duration_ms != null) {
      durSum += num(r.duration_ms)
      durN++
    }
    if (r.first_token_ms != null) {
      ttftSum += num(r.first_token_ms)
      ttftN++
    }
  }
  return toSummary({
    ...acc,
    avg_duration_ms: durN ? durSum / durN : null,
    avg_ttft_ms: ttftN ? ttftSum / ttftN : null,
  })
}

function formatOverviewResult(today, yesterday, activeSessions, rpm) {
  const avg = (v) => (v == null ? null : Math.round(Number(v)))
  const input = num(today?.input_tokens)
  const output = num(today?.output_tokens)
  const cacheRead = num(today?.cache_read_tokens)
  const cacheCreation = num(today?.cache_creation_tokens)
  const prompt = num(today?.prompt_tokens)
  return {
    activeSessions: num(activeSessions),
    rpm: num(rpm),
    todayRequests: num(today?.requests),
    todayCost: num(today?.cost),
    todayActualCost: num(today?.actual_cost),
    todayErrors: num(today?.errors),
    todayTokens: input + output + cacheRead + cacheCreation,
    todayInputTokens: input,
    todayOutputTokens: output,
    todayCacheReadTokens: cacheRead,
    todayCacheCreationTokens: cacheCreation,
    todayCacheCreation5mTokens: num(today?.cache_creation_5m_tokens),
    todayCacheCreation1hTokens: num(today?.cache_creation_1h_tokens),
    todayCacheHitRate: prompt > 0 ? Math.min(1, cacheRead / prompt) : 0,
    todayAvgDurationMs: avg(today?.avg_duration_ms),
    todayAvgTtftMs: avg(today?.avg_ttft_ms),
    yesterdayRequests: num(yesterday?.requests),
    yesterdayCost: num(yesterday?.cost),
    yesterdayAvgDurationMs: avg(yesterday?.avg_duration_ms),
  }
}

export class UsageLogsView {
  /**
   * @param {import('../pg/pg-sync-db.mjs').PgSyncDb} db
   * @param {{ mutedErrorClasses?: string[], cache?: any, pgPool?: any }} [opts] settings default mute list
   */
  constructor(db = getDb(), { mutedErrorClasses = DEFAULT_MUTED_ERROR_CLASSES, cache = null, pgPool = null } = {}) {
    this.db = db
    this.mutedErrorClasses = Array.isArray(mutedErrorClasses) ? mutedErrorClasses.slice() : []
    this._cache = cache
    this._pgPool = pgPool || null
  }

  _resolvePgPool(explicitPgPool = null) {
    return this.db?.isTransaction ? null : resolveRepoPgPool(this.db, explicitPgPool ?? this._pgPool)
  }

  /**
   * One page, newest first, keyset on `(created_at DESC, id DESC)`.
   * When filtering in JS, the cursor advances by at most SCAN_CAP rows. A
   * projected read can overlap the next full read at a visible row. If
   * that cap is hit before `limit` matches, the cursor points at the last
   * scanned row and `hasMore` stays true so the client keeps paging.
   */
  _sessionHistory(filters, pool) {
    const { sql, params } = sessionLookup(filters, Boolean(pool))
    if (pool) return pool.query(sql, params).then((res) => res.rows)
    return this.db.prepare(sql).all(...params)
  }

  _storedFilters(filters) {
    if (!sessionSelector(filters) || filters._sessions || this.db.engine !== 'postgres') return filters
    return { ...filters, _sessions: resolveSessions(filters, this._sessionHistory(filters, null)) }
  }

  async withSessionMappings(filters, { pool = this._resolvePgPool(), cache = this._cache, now = Date.now(), limit = 0 } = {}) {
    if (!sessionSelector(filters) || filters._sessions) return filters
    const [history, { entries, ownerKeys }] = await Promise.all([
      this._sessionHistory(filters, pool),
      this._liveEntries(filters, pool, cache, now, limit),
    ])
    return { ...filters, _sessions: resolveSessions(filters, history, entries, ownerKeys) }
  }

  listBatch(filters = {}) {
    filters = this._storedFilters(filters)
    // Healthy projected rows have no derived error fields. The display mapper
    // supplies explicit nulls, while raw worker callers still need enrichment.
    const project = this.db.engine === 'postgres' && filters._rawRows !== true
    const scan = storedPage(filters, this.mutedErrorClasses, { project, postgres: this.db.engine === 'postgres' })
    let step = scan.next()
    while (!step.done) {
      const { sql, params } = step.value
      step = scan.next(this.db.prepare(sql).all(...params))
    }
    const { matches, limit, exhausted, lastScanned, evidenceId, keep } = step.value
    let evidenceAttempts = []
    if (evidenceId) {
      const evidence = getRefusalEvidence(this.db, evidenceId)
      if (evidence?.summary && (!filters.owner_user_id ||
          evidenceSummaryBelongsToOwner(this.db, evidence.summary, filters.owner_user_id))) {
        evidenceAttempts = appendEvidence(evidence, filters, this.mutedErrorClasses, keep, matches)
      }
    }

    const { page, nextCursor, hasMore } = finalizeListPage(matches, limit, exhausted, lastScanned)
    const requestIds = uniq(page.map((r) => r.request_id))
    const stored = requestIds.length
      ? this.db
          .prepare(
            `SELECT ${project ? CHAIN_COLUMNS : '*'} FROM request_attempts WHERE request_id IN (${placeholders(requestIds)}) ORDER BY request_id, attempt_no`,
          )
          .all(...requestIds)
      : []
    const attempts = stored.length ? stored : evidenceAttempts
    if (filters._rawRows === true) return { _rawRows: true, rows: page, attempts, nextCursor, hasMore }
    if (!page.length) return { logs: [], nextCursor, hasMore }
    const names = lookupNames(this.db, logPageNameIds(page, attempts), { cache: this._cache })
    const logs = this._hydrateWithNames(page, attempts, names, loadToolContinuations(this.db, page))
    return { logs, nextCursor, hasMore }
  }

  async _listBatchPgAsync(pgPool, filters = {}) {
    const scan = storedPage(filters, this.mutedErrorClasses, { project: true, postgres: true, pg: true })
    let step = scan.next()
    while (!step.done) {
      const { sql, params } = step.value
      step = scan.next((await pgPool.query(sql, params))?.rows || [])
    }
    const { matches, limit, exhausted, lastScanned, evidenceId, keep } = step.value
    let evidenceAttempts = []
    if (evidenceId) {
      const evidence = await getRefusalEvidencePgAsync(pgPool, evidenceId)
      if (evidence?.summary && (!filters.owner_user_id ||
          await evidenceSummaryBelongsToOwnerPgAsync(pgPool, evidence.summary, filters.owner_user_id))) {
        evidenceAttempts = appendEvidence(evidence, filters, this.mutedErrorClasses, keep, matches)
      }
    }

    const { page, nextCursor, hasMore } = finalizeListPage(matches, limit, exhausted, lastScanned)
    // The live overlay may displace every stored row. Only load chains after
    // the visible prefix has been determined, preserving archived fallback data.
    return { _rawRows: true, rows: page, attempts: evidenceAttempts, nextCursor, hasMore }
  }

  async _pageAttempts(pool, rows) {
    const ids = uniq(rows.map((row) => row.request_id))
    if (!ids.length) return []
    if (pool) {
      const result = await pool.query(
        `SELECT ${CHAIN_COLUMNS} FROM request_attempts WHERE request_id = ANY($1::text[]) ORDER BY request_id, attempt_no`,
        [ids.map(String)],
      )
      return result.rows
    }
    return this.db
      .prepare(
        `SELECT * FROM request_attempts WHERE request_id IN (${placeholders(ids)}) ORDER BY request_id, attempt_no`,
      )
      .all(...ids)
  }

  async _liveEntries(filters, pool, cache, now, limit, snapshotIds = []) {
    const ownerUserId = filters.owner_user_id ? String(filters.owner_user_id).trim() : null
    const runtime = resolveCacheRuntime(cache)
    const liveLogs = runtime?.liveLogs
    const loadLive = async () => {
      if (!liveLogs || typeof liveLogs.listLiveAndRecent !== 'function') return []
      try {
        // Fetch unscoped live/recent rows and apply authoritative 4-way tenant isolation
        // (`user_id` / `owner_user_id` / `vm_owner_user_id` / `ownerKeyIds`) below so
        // tenant VM-owner and key-owner entries are never dropped by Redis pre-filtering.
        const fetchLimit = ownerUserId
          ? Math.min(500, Math.max(limit * 4, 200))
          : Math.min(500, Math.max(limit * 2, 50))
        const entries = await liveLogs.listLiveAndRecent({
          limit: fetchLimit,
          sessionScan: true,
          snapshotIds,
          ownerUserId: null,
          includeRecent: true,
          now,
        })
        return Array.isArray(entries) ? entries : []
      } catch {
        return []
      }
    }

    const entries = await loadLive()
    const ownerKeys = ownerUserId && await liveOwnerKeys(this.db, entries, ownerUserId, cache, pool)
    return { entries, ownerKeys }
  }

  async listBatchAsync(
    filters = {},
    { baseLoader = null, cache = this._cache, now = Date.now(), pgPool = this._pgPool } = {},
  ) {
    const limit = clampInt(filters.limit, 1, LIST_LIMIT_MAX, LIST_LIMIT_DEFAULT)
    const customLoader = typeof baseLoader === 'function'
    if (this.db?.isTransaction && !customLoader) {
      // Use the writer for the page, attempts, debug details and names together.
      const page = this.listBatch({ ...filters, _rawRows: false })
      for (const log of page.logs) log.in_flight = log.inFlight = false
      return page
    }
    const runtime = resolveCacheRuntime(cache)
    const client = runtime?.client ?? runtime?.liveLogs?.cache
    const token = /^~page:([a-f0-9]{64}):/.exec(filters.cursor_id || '')
    let snapshot = null
    if (token) {
      const key = `log-page:${token[1]}`
      const saved = localPages.get(key).value ?? (await client?.get(key))?.value
      if (!saved) throw cursorExpired()
      snapshot = new Map(saved)
      filters = { ...filters, cursor_id: filters.cursor_id.slice(token[0].length) }
    }
    const cursorId = String(filters.cursor_id || '')
    const cursor =
      filters.cursor_created_at && cursorId
        ? {
            createdAt: filters.cursor_created_at,
            in_flight: cursorId.startsWith(INFLIGHT_CURSOR),
            id: cursorId.startsWith(INFLIGHT_CURSOR) ? cursorId.slice(INFLIGHT_CURSOR.length) : cursorId,
          }
        : null
    const pool = this._resolvePgPool(pgPool)
    const pending = snapshot
      ? [...snapshot.keys()].filter((id) => !cursor || comparePageRows(snapshot.get(id), cursor) > 0)
      : []
    const unresolved = new Set(pending)
    const ownerUserId = filters.owner_user_id || null
    const filtered = Boolean(sessionSelector(filters))
    const [context, history] = await Promise.all([
      cursor && !snapshot && !filtered ? { entries: [] } : this._liveEntries(filters, pool, cache, now, limit, pending),
      filtered && !filters._sessions ? this._sessionHistory(filters, pool) : [],
    ])
    const { entries: live, ownerKeys } = context
    const sessions = filters._sessions || (filtered ? resolveSessions(filters, history, live, ownerKeys) : null)
    const sourceHistory = filters.source_account_id ? await liveSourceAttempts(
      this.db, pool, String(filters.source_account_id), live.filter(e => entryBelongsToOwner(e, ownerUserId, ownerKeys)),
    ) : null
    const candidates = new Map()
    const persistedFilters = { ...filters, owner_user_id: null }
    const add = (entry, persisted = false) => {
      const id = entry?.request_id
      if (!id || (snapshot && !snapshot.has(id))) return
      // A display filter may hide a row, but only a tenant-verified source can
      // resolve a pinned position. The persisted query already applies ownerPred.
      if (snapshot && (persisted || entryBelongsToOwner(entry, filters.owner_user_id, ownerKeys))) {
        unresolved.delete(id)
      }
      const row = matchAndNormalizeLiveEntry(entry, persisted ? persistedFilters : filters, this.mutedErrorClasses, {
        now,
        ownerKeys,
        sourceAttempts: sourceHistory?.get(id),
        sessions,
      })
      if (row && (persisted || !candidates.has(id))) candidates.set(id, { entry, row: persisted ? entry : row, persisted })
    }
    for (const entry of live) add(entry)

    // Probe the tenant's full history before the keyset read. A persisted row wins
    // even when the cursor or a display filter puts it outside the current page.
    const ids = snapshot ? pending : [...candidates.keys()]
    if (ids.length && (pool || (!customLoader && this.db?.prepare))) {
      const owner = pool ? ownerPredPg(filters.owner_user_id, 1) : ownerPred(filters.owner_user_id)
      const params = [...owner.params]
      const predicate = pool ? `= ANY($${params.push(ids)}::text[])` : `IN (${placeholders(ids)})`
      const sql = `SELECT ${snapshot ? '*' : 'request_id'} FROM usage_logs WHERE ${owner.sql ? `(${owner.sql}) AND ` : ''}request_id ${predicate}`
      const persisted = pool ? (await pool.query(sql, params)).rows : this.db.prepare(sql).all(...params, ...ids)
      for (const entry of persisted) {
        candidates.delete(entry.request_id)
        if (snapshot) add(entry, true)
      }
    }
    if (unresolved.size) throw cursorExpired()
    // Freeze positions only. Payloads, status and tenant visibility are evaluated anew on every page.
    const keys =
      snapshot ??
      new Map(
        [...candidates].map(([req, { row }]) => [
          req,
          {
            createdAt: row.created_at,
            in_flight: Boolean(row.in_flight),
            id: row.id,
          },
        ]),
      )
    const rawFilters = { ...filters, _rawRows: true, _sessions: sessions, _pinned: [...keys.keys()] }
    const baseRes =
      typeof baseLoader === 'function'
        ? await baseLoader(rawFilters)
        : pool
          ? await this._listBatchPgAsync(pool, rawFilters)
          : this.listBatch(rawFilters)
    const loadedIds = new Set((baseRes?.rows ?? baseRes?.logs ?? []).map((r) => r.request_id ?? r.requestId))
    let filteredLive = []
    for (const [req, item] of candidates) {
      if (loadedIds.has(req)) continue
      const key = keys.get(req)
      if (cursor && comparePageRows(key, cursor) <= 0) continue
      if (baseRes?.nextCursor && comparePageRows(key, baseRes.nextCursor) > 0) continue
      filteredLive.push({ ...item, key })
    }
    filteredLive.sort((a, b) => comparePageRows(a.key, b.key))
    filteredLive.splice(limit + 1)

    // Hydrate DB rows + deduplicated filtered live/recent entries using ONE batched EntityCache lookup.
    let pgLogs
    if (baseRes && baseRes._rawRows === true) {
      const completed = filteredLive.filter((item) => item.persisted).map((item) => item.row)
      filteredLive = filteredLive.filter((item) => !item.persisted)
      const rows = [...baseRes.rows, ...completed]
      const attempts = [...(baseRes.attempts ?? [])]
      const existing = new Set(attempts.map((row) => row.request_id))
      const needAttempts = pool && !customLoader ? rows.filter((row) => !existing.has(row.request_id)) : completed
      if (needAttempts.length) attempts.push(...(await this._pageAttempts(pool, needAttempts)))
      const [names, continuations] = await Promise.all([
        lookupNamesAsync(this.db, logPageNameIds(rows, attempts, filteredLive), { cache, pgPool: pool }),
        loadToolContinuationsAsync(this.db, rows, { pgPool: pool }),
      ])
      pgLogs = this._hydrateWithNames(rows, attempts, names, continuations).map((row) => ({
        ...row,
        in_flight: false,
        inFlight: false,
      }))
      if (!keys.size) {
        return {
          logs: pgLogs,
          nextCursor: baseRes.nextCursor ?? null,
          hasMore: Boolean(baseRes.hasMore),
        }
      }
      return this._mergePageWithLive({
        keys,
        client,
        pgLogs,
        filteredLive,
        names,
        limit,
        baseRes,
        now,
      })
    }

    // Fallback path when a custom baseLoader returned already-hydrated `{ logs, nextCursor, hasMore }`.
    pgLogs = (Array.isArray(baseRes?.logs) ? baseRes.logs : []).map((row) => ({
      ...row,
      in_flight: row.in_flight === true,
      inFlight: row.in_flight === true || row.inFlight === true,
    }))
    if (!keys.size) {
      return {
        logs: pgLogs,
        nextCursor: baseRes?.nextCursor ?? null,
        hasMore: Boolean(baseRes?.hasMore),
      }
    }
    const liveNames = await lookupNamesAsync(this.db, logPageNameIds([], [], filteredLive), { cache, pgPool: pool })
    return this._mergePageWithLive({
      keys,
      client,
      pgLogs,
      filteredLive,
      names: liveNames,
      limit,
      baseRes,
      now,
    })
  }

  async _mergePageWithLive({ pgLogs, filteredLive, names, limit, baseRes, now, keys, client }) {
    const logs = filteredLive.map(({ entry, row }) => liveEntryToUsageLogRow(entry, row, names))
    logs.push(...pgLogs)
    const keyOf = (row) => keys.get(row.requestId) ?? row
    logs.sort((a, b) => comparePageRows(keyOf(a), keyOf(b)))
    let nextCursor = baseRes?.nextCursor ?? null
    let hasMore = Boolean(baseRes?.hasMore)
    if (logs.length > limit) {
      logs.length = limit
      const last = keyOf(logs.at(-1))
      const id = last.in_flight ? `${INFLIGHT_CURSOR}${last.id}` : last.id
      nextCursor = { createdAt: last.createdAt, id }
      hasMore = true
    }
    if (nextCursor && [...keys.values()].some((key) => key.createdAt <= nextCursor.createdAt)) {
      const positions = [...keys]
      const token = createHash('sha256').update(JSON.stringify(positions)).digest('hex')
      const key = `log-page:${token}`
      localPages.set(key, positions, PAGE_TTL_MS)
      if (client?.hasRedis) await client.set(key, positions, { ttlMs: PAGE_TTL_MS })
      nextCursor = { ...nextCursor, id: `~page:${token}:${nextCursor.id}` }
    }
    return { logs, nextCursor, hasMore }
  }

  _hydrateWithNames(rows, attempts, names, continuations = null) {
    if (!rows.length) return []
    const chains = attempts.length ? Map.groupBy(attempts, a => a.request_id) : null
    return rows.map((row) => {
      const mergedTools = (row.request_id && continuations?.get(String(row.request_id))) || []
      const own = row.request_id && chains?.get(row.request_id)
      if (!own) return toUsageLogRow(row, names, [], mergedTools)
      const ownWithinRow = own.filter((a) => attemptWithinRow(a, row))
      const chain = ownWithinRow.map((a) => toProviderChainItem(a, names))
      return toUsageLogRow(row, names, chain, mergedTools, ownWithinRow)
    })
  }

  /**
   * Totals for the current filters. SQL-only when muting is limited to the
   * SQL-expressible `auth` class; otherwise aggregates the newest
   * SUMMARY_SCAN_CAP rows after JS classification.
   */
  summary(filters = {}) {
    filters = this._storedFilters(filters)
    const { where, params, keep, sqlOnlySummary } = buildFilter(filters, this.mutedErrorClasses, {
      postgres: this.db.engine === 'postgres',
    })
    const cond = whereSql(where)
    if (sqlOnlySummary) {
      const row = this.db.prepare(`${SUMMARY_SELECT_COLUMNS}\n        FROM usage_logs ${cond}\n      `).get(...params)
      return toSummary(row)
    }
    const rawRows = this.db
      .prepare(
        `${SUMMARY_SCAN_COLUMNS} FROM usage_logs ${cond} ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...params, SUMMARY_SCAN_CAP)
    return aggregateScannedSummaryRows(rawRows, keep)
  }

  async _summaryPgAsync(pgPool, filters = {}) {
    const { where, params, keep, sqlOnlySummary } = buildFilter(filters, this.mutedErrorClasses, { pg: true })
    const cond = whereSql(where)
    if (sqlOnlySummary) {
      const res = await pgPool.query(`${SUMMARY_SELECT_COLUMNS}\n        FROM usage_logs ${cond}\n      `, params)
      return toSummary(res?.rows?.[0] || {})
    }
    const pLimit = `$${params.length + 1}`
    const res = await pgPool.query(
      `${SUMMARY_SCAN_COLUMNS} FROM usage_logs ${cond} ORDER BY created_at DESC, id DESC LIMIT ${pLimit}`,
      [...params, SUMMARY_SCAN_CAP],
    )
    return aggregateScannedSummaryRows(res?.rows || [], keep)
  }

  async summaryAsync(filters = {}, { baseLoader = null, pgPool = this._pgPool } = {}) {
    filters = await this.withSessionMappings(filters, { pool: this._resolvePgPool(pgPool) })
    if (typeof baseLoader === 'function') return baseLoader(filters)
    const pool = this._resolvePgPool(pgPool)
    if (pool) return this._summaryPgAsync(pool, filters)
    return this.summary(filters)
  }

  /**
   * Export rows under the same filters as the list, in the snake_case
   * `/request-logs` shape. Muting beyond `auth` is decided per row: then at
   * most EXPORT_SCAN_CAP newest rows are read and `capped` says the scan ended
   * before the table did.
   */
  exportRows(filters = {}) {
    filters = this._storedFilters(filters)
    const limit = clampInt(filters.limit, 1, EXPORT_LIMIT_MAX, EXPORT_LIMIT_DEFAULT)
    const { where, params, keep, sqlOnlySummary } = buildFilter(filters, this.mutedErrorClasses, {
      postgres: this.db.engine === 'postgres',
    })
    const cond = whereSql(where)
    const select = `SELECT * FROM usage_logs ${cond} ORDER BY created_at DESC, id DESC LIMIT ?`
    if (!keep || sqlOnlySummary) {
      const total = this.db.prepare(`SELECT COUNT(*) AS c FROM usage_logs ${cond}`).get(...params).c
      const rawItems = this.db
        .prepare(select)
        .all(...params, limit)
        .map(exportRow)
      return {
        items: enrichExportRows(this.db, rawItems, { cache: this._cache }),
        total,
        capped: false,
      }
    }
    const scanned = this.db.prepare(select).all(...params, EXPORT_SCAN_CAP)
    const matched = scanned.map(exportRow).filter(keep)
    return {
      items: enrichExportRows(this.db, matched.slice(0, limit), { cache: this._cache }),
      total: matched.length,
      capped: scanned.length >= EXPORT_SCAN_CAP,
    }
  }

  /** Lazy dropdown values. Entity lists come from their tables; free-form columns from recent rows. */
  filterOptions({ owner_user_id = null, _rawRows = false } = {}) {
    const ownerId = dashboardOwner(owner_user_id)
    const result = {}
    for (const { key, sql, params } of optionQueries(ownerId, this.db.engine === 'postgres', false)) {
      try {
        result[key] = this.db.prepare(sql).all(...params)
      } catch (error) {
        if (key !== 'slots') throw error
        result.slots = []
      }
    }
    const raw = filterOptionRows(ownerId, result)
    if (_rawRows === true) return raw
    return namedFilterOptions(raw, lookupNames(this.db, raw, { cache: this._cache }))
  }

  async _filterOptionsPgAsync(pgPool, { owner_user_id = null } = {}) {
    const ownerId = dashboardOwner(owner_user_id)
    const result = {}
    await Promise.all(optionQueries(ownerId, true, true).map(async ({ key, sql, params }) => {
      try {
        result[key] = (await pgPool.query(sql, params))?.rows || []
      } catch (error) {
        if (key !== 'slots') throw error
        result.slots = []
      }
    }))
    return filterOptionRows(ownerId, result)
  }

  /**
   * Cached dropdown options (60s fresh / 180s hard SWR TTL, scoped by owner).
   * Eliminates 6×5000-row subqueries + 4 table scans on every page open.
   */
  async filterOptionsAsync(
    { owner_user_id = null, bypass = false } = {},
    { baseLoader = null, cache = this._cache, withMeta = false, pgPool = this._pgPool } = {},
  ) {
    const ownerId = dashboardOwner(owner_user_id)
    const useCache = shouldUseSharedCache(this.db, cache)
    const dashboard = useCache ? resolveCacheRuntime(cache)?.dashboard : null
    const pool = this._resolvePgPool(pgPool)

    const load = async () => {
      const opts = { owner_user_id: ownerId, _rawRows: true }
      let raw
      if (typeof baseLoader === 'function') {
        raw = await baseLoader(opts)
      } else if (pool) {
        raw = await this._filterOptionsPgAsync(pool, opts)
      } else {
        raw = this.filterOptions(opts)
      }
      if (raw && raw._rawRows === true) {
        const names = await lookupNamesAsync(this.db, raw, { cache, pgPool: pool })
        return namedFilterOptions(raw, names)
      }
      return raw
    }

    if (dashboard && typeof dashboard.getOrSetSWR === 'function') {
      return dashboard.getOrSetSWR('filter-options', { ownerId }, load, {
        freshTtlMs: FILTER_OPTIONS_FRESH_TTL_MS,
        ttlMs: FILTER_OPTIONS_HARD_TTL_MS,
        bypass,
        withMeta,
      })
    }
    const value = await load()
    return withMeta ? { value, etag: null, cacheStatus: 'bypass' } : value
  }

  async sessionSuggestionsAsync(
    { q = '', limit = 20, owner_user_id = null } = {},
    { baseLoader = null, pgPool = this._pgPool } = {},
  ) {
    const opts = { q, limit, owner_user_id }
    if (typeof baseLoader === 'function') return baseLoader(opts)
    const pool = this._resolvePgPool(pgPool)
    if (!pool) return this.sessionSuggestions(opts)
    const query = sessionSuggestionQuery(opts, true)
    if (!query) return []
    const { rows } = await pool.query(query.probe, query.params)
    return certainSessionIds(rows, query) ??
      (await pool.query(query.exact, [...query.params, query.n])).rows.map((row) => row.sid)
  }

  /** Outbound session ids starting with `q`, most recently used first. */
  sessionSuggestions(opts = {}) {
    const query = sessionSuggestionQuery(opts, this.db.engine === 'postgres')
    if (!query) return []
    const rows = this.db.prepare(query.probe).all(...query.params)
    return certainSessionIds(rows, query) ??
      this.db.prepare(query.exact).all(...query.params, query.n).map((row) => row.sid)
  }

  _buildActiveSessionsSql({ sinceIso, untilIso, ownerId, ownerKeyIds = [], includeSessionIds = [] }) {
    const columns = 'id, session_id, scheduler_session_id, outbound_session_id, created_at, has_tools, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_cost, user_id, api_key_id, vm_id, model, status, duration_ms, final_account_id, account_id'
    const params = [sinceIso]
    const bind = value => '$' + params.push(value)
    const window = 'created_at >= $1' + (untilIso ? ' AND created_at <= ' + bind(untilIso) : '')
    const scopes = []
    if (ownerId) {
      const owner = bind(ownerId)
      scopes.push('user_id = ' + owner, 'vm_owner_user_id = ' + owner)
      if (ownerKeyIds.length) scopes.push('api_key_id = ANY(' + bind(ownerKeyIds) + '::text[])')
    }
    const scoped = (scopes.length ? scopes : ['']).map(scope =>
      `SELECT ${columns} FROM usage_logs WHERE ${window} AND outbound_session_id IS NOT NULL${scope ? ' AND ' + scope : ''}`)
      .join(' UNION ')
    const historyOwner = scopes.length ? ' AND (' + scopes.map(scope => 'p.' + scope).join(' OR ') + ')' : ''
    const hasEarlier = match => `EXISTS (SELECT 1 FROM usage_logs p WHERE ${match} AND p.created_at < $1${historyOwner})`
    const earlierClient = hasEarlier('p.session_id = agg.sid')
    const earlierOutbound = hasEarlier(`p.outbound_session_id = agg.sid AND
      (p.session_id IS NULL OR p.session_id IN ('', '${THIRD_PARTY_CLIENT_SESSION_ID}'))`)
    const earlierScheduler = hasEarlier('p.scheduler_session_id = agg.scheduler_key')
    const live = includeSessionIds.length ? bind(includeSessionIds) + '::text[]' : null
    const limit = '$' + (params.length + 1)
    const sql = `
      WITH scoped AS (${scoped}), keyed AS (
        SELECT *, COALESCE(${CLIENT_SESSION_SQL}, FIRST_VALUE(outbound_session_id) OVER (
          PARTITION BY ${CONVERSATION_KEY_SQL} ORDER BY created_at DESC, id DESC
        )) AS sid FROM scoped
      ),
      agg AS (
        SELECT sid,
               MAX(created_at) AS last_at,
               MIN(created_at) AS first_at,
               COUNT(*) AS requests,
               SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_creation_tokens, 0)) AS tokens,
               COALESCE(SUM(total_cost), 0) AS cost,
               SUM(COALESCE(has_tools, 0)) AS tool_requests,
               MAX(CASE WHEN ${CLIENT_SESSION_SQL} IS NULL
                         AND scheduler_session_id NOT LIKE '%${BATCH_MEMBER_MARK}%'
                        THEN scheduler_session_id END) AS scheduler_key
        FROM keyed
        GROUP BY sid
      ),
      flagged AS (
        SELECT sid, last_at, first_at, requests, tokens, cost,
               CASE
                 WHEN requests <> 1 OR tool_requests <> 0 THEN 0
                 WHEN ${earlierClient} OR ${earlierOutbound} THEN 0
                 WHEN agg.scheduler_key IS NOT NULL AND ${earlierScheduler} THEN 0
                 ELSE 1
               END AS one_off
        FROM agg
      ),
      totals AS (
        SELECT COUNT(*) AS total,
               COALESCE(SUM(one_off), 0) AS one_off_total
        FROM flagged
      ),
      page_ids AS (
        SELECT sid FROM (SELECT sid FROM agg ORDER BY last_at DESC, sid LIMIT ${limit}) AS head
        ${live ? `UNION SELECT sid FROM keyed WHERE sid = ANY(${live})
          OR (${CLIENT_SESSION_SQL} IS NULL AND outbound_session_id = ANY(${live}))` : ''}
      ),
      page_rows AS (
        SELECT k.* FROM keyed k JOIN page_ids p USING (sid)
      ),
      ranked AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY sid ORDER BY created_at DESC, id DESC) AS rn FROM page_rows
      ),
      outbounds AS (
        SELECT sid, CAST(JSON_AGG(DISTINCT outbound_session_id ORDER BY outbound_session_id) AS TEXT) AS outbound_aliases
        FROM page_rows WHERE ${CLIENT_SESSION_SQL} IS NULL GROUP BY sid
      )
      SELECT a.sid, a.last_at, a.first_at, a.requests, a.tokens, a.cost, a.one_off,
             r.session_id AS client_session_id, o.outbound_aliases, r.user_id, r.api_key_id, r.vm_id, r.model, r.status, r.duration_ms,
             COALESCE(r.final_account_id, r.account_id) AS account,
             t.total AS _total, t.one_off_total AS _one_off_total
      FROM flagged a
      JOIN ranked r ON r.sid = a.sid AND r.rn = 1
      LEFT JOIN outbounds o ON o.sid = a.sid
      CROSS JOIN totals t
      ORDER BY a.last_at DESC, a.sid
    `
    return { sql, params }
  }

  _activeSessionQuery({ minutes = 5, limit = 50, now = Date.now(), owner_user_id, _includeSessionIds = [] }, ownerKeyIds) {
    const mins = clampInt(minutes, 1, 1440, 5)
    const { sql, params } = this._buildActiveSessionsSql({
      sinceIso: new Date(now - mins * 60_000).toISOString(),
      untilIso: new Date(now).toISOString(),
      ownerId: dashboardOwner(owner_user_id),
      ownerKeyIds,
      includeSessionIds: _includeSessionIds,
    })
    return { sql, params: [...params, clampInt(limit, 1, 200, 50)], minutes: mins }
  }

  async _activeSessionsPgAsync(pgPool, opts = {}) {
    const keys = opts.owner_user_id
      ? [...await loadOwnerKeyIdsAsync(this.db, opts.owner_user_id, { cache: opts.cache ?? this._cache, pgPool })] : []
    const { sql, params, minutes } = this._activeSessionQuery(opts, keys)
    const { rows } = await pgPool.query(sql, params)
    return activeSessionRows(minutes, rows)
  }

  activeSessions(opts = {}) {
    const keys = opts.owner_user_id ? [...loadOwnerKeyIds(this.db, opts.owner_user_id, { cache: this._cache })] : []
    const { sql, params, minutes } = this._activeSessionQuery(opts, keys)
    const raw = activeSessionRows(minutes, this.db.prepare(sql).all(...params))
    return opts._rawRows === true
      ? raw
      : presentActiveSessions(raw, lookupNames(this.db, logPageNameIds(raw.rows), { cache: this._cache }))
  }

  /**
   * Active sessions backed by DashboardCache SWR (5s fresh / 15s hard TTL) +
   * real-time `LiveLogCache` overlay (`in_progress`, `inflight_count`, and live-only
   * sessions not yet persisted to PG). Strictly enforces tenant isolation.
   */
  async activeSessionsAsync(
    { minutes = 5, limit = 50, owner_user_id = null, now = Date.now(), bypass = false } = {},
    { baseLoader = null, cache = this._cache, pgPool = this._pgPool } = {},
  ) {
    const mins = clampInt(minutes, 1, 1440, 5)
    const n = clampInt(limit, 1, 200, 50)
    const ownerId = dashboardOwner(owner_user_id)
    if (this.db?.isTransaction) return this.activeSessions({ minutes, limit, owner_user_id, now })
    const runtime = resolveCacheRuntime(cache)
    const pool = this._resolvePgPool(pgPool)
    const dashboard = shouldUseSharedCache(this.db, cache) ? runtime?.dashboard : null
    const liveLogs = runtime?.liveLogs

    const loadBase = async (includeSessionIds = []) => {
      const opts = { minutes: mins, limit: n, owner_user_id: ownerId, now, _rawRows: true }
      if (includeSessionIds.length) opts._includeSessionIds = includeSessionIds
      let raw
      if (typeof baseLoader === 'function') {
        raw = await baseLoader(opts)
      } else if (pool) {
        raw = await this._activeSessionsPgAsync(pool, { ...opts, cache })
      } else {
        raw = this.activeSessions(opts)
      }
      if (raw?._rawRows === true) {
        const rows = Array.isArray(raw.rows) ? raw.rows : []
        return presentActiveSessions(
          { ...raw, rows, minutes: raw.minutes ?? mins },
          await lookupNamesAsync(this.db, logPageNameIds(rows), { cache, pgPool: pool }),
        )
      }
      return raw || { minutes: mins, total: 0, oneOffTotal: 0, sessions: [] }
    }

    const baseRead =
      dashboard && typeof dashboard.getOrSetSWR === 'function'
        ? dashboard.getOrSetSWR(
            'active-sessions',
            { minutes: mins, limit: n, ownerId, aliases: true },
            () => loadBase(),
            { freshTtlMs: ACTIVE_SESSIONS_FRESH_TTL_MS, ttlMs: ACTIVE_SESSIONS_HARD_TTL_MS, bypass },
          )
        : loadBase()
    const liveRead = Promise.resolve()
      .then(() =>
        liveLogs?.listLiveAndRecent?.({
          limit: Math.min(500, Math.max(n * 4, 200)),
          ownerUserId: null,
          includeRecent: false,
          now,
        }),
      )
      .catch(() => [])
    const [snapshot, liveResult] = await Promise.all([baseRead, liveRead])
    const rawLiveInflight = Array.isArray(liveResult) ? liveResult : []

    const ownerKeys = await liveOwnerKeys(this.db, rawLiveInflight, ownerId, cache, pool)

    const observations = []
    const windowCutoff = now - mins * 60_000
    for (const entry of rawLiveInflight) {
      if (entry?.in_flight !== true) continue
      if (!entryBelongsToOwner(entry, ownerId, ownerKeys)) continue
      const sid = conversationKeyOf(entry)
      if (!sid) continue
      const startedMs = liveStartMs(entry, now)
      if (startedMs < windowCutoff || startedMs > now) continue
      observations.push({ sid, first: startedMs, last: startedMs, newest: entry, count: 1 })
    }

    // An in-flight conversation outside the cached top N may already have
    // completed usage. Read its history and the current page in one snapshot.
    const visible = Array.isArray(snapshot?.sessions) ? snapshot.sessions : []
    const onPage = new Set(visible.flatMap((s) => [s.sessionId, s.clientSessionId]))
    // PostgreSQL TEXT cannot contain NUL or unpaired surrogates, including
    // inside jsonb. A live-only ID of that form cannot identify a stored row.
    // External counts are merged into stored sessions only. With no
    // stored history, the observations already give every live count.
    const liveIds = visible.length || num(snapshot?.total) > 0 ? uniq(observations.map(o => o.sid)) : []
    const searchable = liveIds.filter(id => !id.includes('\0') && id.isWellFormed())
    const expand = num(snapshot?.total) > visible.length && searchable.some((id) => !onPage.has(id))
    const countIds = ownerId || (!visible.length && !expand) ? [] : uniq([...onPage, ...liveIds])
    const [base, counts] = await Promise.all([
      expand ? loadBase(searchable) : snapshot,
      countIds.length
        ? Promise.resolve()
            .then(() => liveLogs?.getActiveSessionCounts?.(countIds))
            .catch(() => null)
        : null,
    ])
    const baseSessions = Array.isArray(base?.sessions) ? base.sessions : []

    // Outbound IDs can change with the account. A shared alias cannot attribute
    // a live entry to two conversations. An exact displayed ID takes priority.
    const aliasOwners = new Map()
    for (const s of baseSessions) {
      for (const id of s.filterIds || []) {
        const previous = aliasOwners.get(id)
        aliasOwners.set(id, previous === undefined || previous === s.sessionId ? s.sessionId : null)
      }
    }
    for (const s of baseSessions) {
      if (s.clientSessionId) aliasOwners.set(s.clientSessionId, s.sessionId)
      aliasOwners.set(s.sessionId, s.sessionId)
    }
    // Reuse the newest observation as the accumulator. Equal timestamps
    // prefer the later entry without changing group insertion order.
    const groups = new Map()
    for (const observation of observations) {
      const id = aliasOwners.get(observation.sid) ?? observation.sid
      const group = groups.get(id)
      if (!group) groups.set(id, observation)
      else {
        const latest = group.last > observation.last ? group : observation
        latest.count = group.count + 1
        latest.first = Math.min(group.first, observation.first)
        groups.set(id, latest)
      }
    }
    const concurrency = new Map()
    for (const [id, count] of counts instanceof Map ? counts : []) {
      const sid = aliasOwners.get(id) ?? id
      concurrency.set(sid, (concurrency.get(sid) || 0) + Number(count || 0))
    }
    const candidates = baseSessions.map(session => {
      const group = groups.get(session.sessionId)
      groups.delete(session.sessionId)
      const count = Math.max(concurrency.get(session.sessionId) || 0, group?.count ?? 0)
      const observedAt = group && new Date(group.last).toISOString()
      const lastAt = observedAt && (!session.lastAt || observedAt > session.lastAt) ? observedAt : session.lastAt
      return { session, lastAt, count }
    })
    // Stable sort keeps completed rows ahead on an exact tie and retains first-observed group order.
    for (const [sid, group] of groups) {
      candidates.push({ sid, group, lastAt: new Date(group.last).toISOString(), count: group.count })
    }
    candidates.sort((a, b) => Number(b.count > 0) - Number(a.count > 0) ||
      String(b.lastAt || '').localeCompare(String(a.lastAt || '')))
    const page = candidates.slice(0, n)
    const liveOnly = page.filter(item => item.group)
    if (liveOnly.length) {
      const rows = liveOnly.map(({ sid, group, lastAt }) => {
        const entry = group.newest
        return {
          sid,
          client_session_id: entry.session_id,
          requests: group.count,
          first_at: new Date(group.first).toISOString(),
          last_at: lastAt,
          duration_ms: now - group.last,
          user_id: entry.user_id && String(entry.user_id),
          api_key_id: entry.api_key_id && String(entry.api_key_id),
          vm_id: entry._live?.vm_id ?? entry.vm_id,
          account: entry._live?.account_id ?? entry.final_account_id ?? entry.account_id,
          model: entry.model ?? entry.requested_model,
        }
      })
      const names = await lookupNamesAsync(this.db, logPageNameIds(rows), { cache, pgPool: pool })
      liveOnly.forEach((item, index) => {
        item.session = mapRawActiveSessionRow(rows[index], names)
      })
    }
    return {
      minutes: base?.minutes ?? mins,
      total: num(base?.total) + groups.size,
      oneOffTotal: num(base?.oneOffTotal),
      sessions: page.map(({ session, lastAt, count }) => ({
        ...session,
        lastAt,
        in_progress: count > 0,
        inProgress: count > 0,
        inflight_count: count,
        inflightCount: count,
      })),
    }
  }

  /**
   * Header cards. "Today" = local midnight in `tz` → now; "yesterday" = the
   * same elapsed span starting at yesterday's local midnight.
   */
  _overviewQueries({ tz = 'UTC', owner_user_id = null, now = Date.now() } = {}) {
    const zone = reportTimezone(tz)
    const todayStart = zonedDayStartMs(now, zone)
    const yesterdayStart = zonedDayStartMs(now, zone, -1)
    const yesterdayEnd = Math.min(todayStart, yesterdayStart + (now - todayStart))
    const activeStart = now - 5 * 60_000
    const minuteStart = now - 60_000
    const recentStart = Math.min(todayStart, activeStart)

    // +1ms so a row stamped exactly `now` still counts.
    const recentParams = [
      new Date(recentStart).toISOString(),
      new Date(now + 1).toISOString(),
      new Date(todayStart).toISOString(),
      new Date(activeStart).toISOString(),
      new Date(minuteStart).toISOString(),
    ]
    const aggregate = (params, select) => {
      const own = ownerPredPg(dashboardOwner(owner_user_id), params.length + 1)
      const where = ['created_at >= $1', 'created_at < $2', own.sql].filter(Boolean)
      return { sql: `${select} FROM usage_logs WHERE ${where.join(' AND ')}`, params: [...params, ...own.params] }
    }

    // One statement observes the day, five-minute and minute windows at
    // the same instant, including the part of a rolling window before midnight.
    const recent = aggregate(recentParams, `
      SELECT COUNT(*) FILTER (WHERE created_at >= $3) AS requests,
             COUNT(*) FILTER (WHERE created_at >= $3 AND ${ERROR_PRED}) AS errors,
             COALESCE(SUM(total_cost) FILTER (WHERE created_at >= $3), 0) AS cost,
             COALESCE(SUM(actual_cost) FILTER (WHERE created_at >= $3), 0) AS actual_cost,
             COALESCE(SUM(input_tokens) FILTER (WHERE created_at >= $3), 0) AS input_tokens,
             COALESCE(SUM(output_tokens) FILTER (WHERE created_at >= $3), 0) AS output_tokens,
             COALESCE(SUM(cache_read_tokens) FILTER (WHERE created_at >= $3), 0) AS cache_read_tokens,
             COALESCE(SUM(cache_creation_tokens) FILTER (WHERE created_at >= $3), 0) AS cache_creation_tokens,
             COALESCE(SUM(cache_creation_5m_tokens) FILTER (WHERE created_at >= $3), 0) AS cache_creation_5m_tokens,
             COALESCE(SUM(cache_creation_1h_tokens) FILTER (WHERE created_at >= $3), 0) AS cache_creation_1h_tokens,
             COALESCE(SUM(${PROMPT_TOKENS_SQL}) FILTER (WHERE created_at >= $3), 0) AS prompt_tokens,
             AVG(duration_ms) FILTER (WHERE created_at >= $3) AS avg_duration_ms,
             AVG(first_token_ms) FILTER (WHERE created_at >= $3) AS avg_ttft_ms,
             COUNT(DISTINCT CASE WHEN outbound_session_id IS NOT NULL THEN ${CONVERSATION_KEY_SQL} END)
               FILTER (WHERE created_at >= $4) AS active_sessions,
             COUNT(*) FILTER (WHERE created_at >= $5) AS rpm
    `)
    if (yesterdayEnd <= yesterdayStart) return [recent]
    const yesterday = aggregate(
      [new Date(yesterdayStart).toISOString(), new Date(yesterdayEnd).toISOString()],
      `SELECT COUNT(*) AS requests, COALESCE(SUM(total_cost), 0) AS cost, AVG(duration_ms) AS avg_duration_ms`,
    )
    return [recent, yesterday]
  }

  overview(opts = {}) {
    const [recent, yesterday] = this._overviewQueries(opts).map(({ sql, params }) => {
      const statement = this.db.prepare(sql)
      if (this.db.engine === 'postgres') return statement.get(...params)
      // Frozen SQLite fixtures bind the same numbered parameters by name.
      return statement.get(Object.fromEntries(params.map((value, i) => ['$' + (i + 1), value])))
    })
    return formatOverviewResult(recent, yesterday, recent.active_sessions, recent.rpm)
  }

  async _overviewPgAsync(pgPool, opts = {}) {
    const [recent, yesterday] = await Promise.all(this._overviewQueries(opts).map(async ({ sql, params }) => {
      const result = await pgPool.query(sql, params)
      return result?.rows?.[0] || {}
    }))
    return formatOverviewResult(recent, yesterday, recent.active_sessions, recent.rpm)
  }

  /**
   * Overview cards backed by DashboardCache SWR (5s fresh / 15s hard TTL, scoped by
   * tz + owner) with real-time `LiveLogCache` in-flight count overlaid on every read.
   */
  async overviewAsync(
    { tz = 'UTC', owner_user_id = null, now = Date.now(), bypass = false } = {},
    { baseLoader = null, cache = this._cache, pgPool = this._pgPool } = {},
  ) {
    const zone = reportTimezone(tz)
    const ownerId = dashboardOwner(owner_user_id)
    const runtime = resolveCacheRuntime(cache)
    const useCache = shouldUseSharedCache(this.db, cache)
    const dashboard = useCache ? runtime?.dashboard : null
    const liveLogs = runtime?.liveLogs
    const pool = this._resolvePgPool(pgPool)

    const loadBase = async () => {
      const opts = { tz: zone, owner_user_id: ownerId, now }
      if (typeof baseLoader === 'function') return baseLoader(opts)
      if (pool) return this._overviewPgAsync(pool, opts)
      return this.overview(opts)
    }

    const loadInflight = async () => {
      if (!liveLogs) return 0
      try {
        if (!ownerId && typeof liveLogs.getInflightCount === 'function') {
          return Math.max(0, Number(await liveLogs.getInflightCount({ now })) || 0)
        }
        if (typeof liveLogs.listLiveAndRecent === 'function') {
          const entries = await liveLogs.listLiveAndRecent({ limit: 500, ownerUserId: null, includeRecent: false, now })
          const active = (entries || []).filter((e) => e?.in_flight === true)
          const ownerKeys = await liveOwnerKeys(this.db, active, ownerId, cache, pool)
          return active.filter((e) => entryBelongsToOwner(e, ownerId, ownerKeys)).length
        }
      } catch {
        return 0
      }
      return 0
    }

    const [base, inflightCount] = await Promise.all([
      dashboard && typeof dashboard.getOrSetSWR === 'function'
        ? dashboard.getOrSetSWR('overview', { tz: zone, ownerId }, loadBase, {
            freshTtlMs: OVERVIEW_FRESH_TTL_MS,
            ttlMs: OVERVIEW_HARD_TTL_MS,
            bypass,
          })
        : loadBase(),
      loadInflight(),
    ])

    return {
      ...base,
      inflightCount,
      inflight_count: inflightCount,
    }
  }
}

function toSummary(row) {
  const input = num(row.input_tokens)
  const output = num(row.output_tokens)
  const cacheCreation = num(row.cache_creation_tokens)
  const cacheRead = num(row.cache_read_tokens)
  const prompt = num(row.prompt_tokens)
  return {
    totalRequests: num(row.requests),
    successRequests: num(row.success),
    errorRequests: num(row.errors),
    totalCost: num(row.cost),
    totalActualCost: num(row.actual_cost),
    totalTokens: rowTotalTokens(row),
    totalInputTokens: input,
    totalOutputTokens: output,
    totalCacheCreationTokens: cacheCreation,
    totalCacheReadTokens: cacheRead,
    totalCacheCreation5mTokens: num(row.cache_creation_5m_tokens),
    totalCacheCreation1hTokens: num(row.cache_creation_1h_tokens),
    cacheHitRate: prompt > 0 ? Math.min(1, cacheRead / prompt) : 0,
    avgDurationMs: row.avg_duration_ms == null ? null : Math.round(Number(row.avg_duration_ms)),
    avgTtftMs: row.avg_ttft_ms == null ? null : Math.round(Number(row.avg_ttft_ms)),
  }
}

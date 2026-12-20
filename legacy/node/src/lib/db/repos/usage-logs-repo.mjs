/**
 * Repository for `usage_logs` and `request_log_debug`.
 * Normal summaries (always, unless mode=off) and full redacted debug records.
 *
 * Usage log columns include created_at, ip_address, user_id/group_id,
 * actual_cost, and rate_multiplier. Records returned to callers keep the
 * historical `ts` / `ip` aliases so the panel API shape is unchanged; writers
 * may pass either name.
 */

import { DB_INSTANCE_ID, getDb, getPgPool, isDbOpen } from '../database.mjs'
import { resolveRepoPgPool } from '../pg/repo-helper.mjs'
import { readAll, usagePoolEnabled } from '../sqlite-pool.mjs'
import { sanitizePgParams, translateSqliteToPg } from '../pg/sql-compat.mjs'
import {
  FABLE_PRED_SQL,
  OUTCOME_CANDIDATES_SQL,
  LEGACY_FABLE_FALLBACK_SQL,
  GEMINI_USAGE_VIA_LIST_SQL,
  LIFETIME_ACCOUNT_SQL,
  UNPRICED_PRED_SQL,
  VALID_ISO_TS_SQL,
  canonicalUsageVmIdSql,
  markDashboardUsageDirty,
  readDashboardRollupStateAsync,
  resetWatermarkBefore,
  runDashboardAggregation,
} from '../pg/dashboard-aggregator.mjs'
import { USAGE_LOG_COLUMNS, USAGE_LOG_COLUMN_TYPES, syncUsageLogToRow } from '../pg/pg-log-writer.mjs'
import {
  archiveReferencedRefusalEvidence,
  evidenceSummaryBelongsToOwner,
  getRefusalEvidenceDebug,
  getRefusalEvidenceSummary,
  pruneOrphanedRefusalEvidence,
} from './refusal-evidence-logs-repo.mjs'
import { getCacheRuntime } from '../../cache/index.mjs'
import { parseErrorDetails, parseFailureDiagnostics } from '../../transport/failure-diagnostics.mjs'
import { collectErrors, enrichLogRow, excludeErrorClassSql, ingressAuthSql } from '../../admin/error-class.mjs'
import {
  costColumnsFromUsage,
  emptyCostBucket,
  positiveAmount,
  round8,
  shanghaiDayStartIso,
  sumCostBuckets as sumCostColumns,
  UNPRICED_MODEL,
} from '../../admin/pricing.mjs'
import { pagePriceLookup } from '../../admin/price-catalog.mjs'
import { cacheHitStats } from '../../admin/cache-metrics.mjs'
import { extraWindowSince, WINDOW_5H_MS, WINDOW_7D_MS } from '../../pool/quota-window.mjs'
import {
  attemptElapsedMsSql,
  ERROR_PRED,
  SIWC_COMPLETION_PRED,
  SUCCESS_PRED,
  SLA_ERROR_PRED,
  SLA_SUCCESS_PRED,
  SIWC_PREWARM_PRED,
  ownerPred,
  ownerPredPg,
  PROMPT_TOKENS_SQL,
  TOTAL_TOKENS_SQL,
  totalTokens,
} from './usage-log-preds.mjs'
import { foldInterceptRows } from '../../protocol/intercept-stats.mjs'
import { reportTimezone, zonedDayStartMs } from '../../core/timezone.mjs'
import { isStickySelectionReason } from '../../protocol/log-fields.mjs'

// Key self-service rows name the model the client sent; mapping targets stay internal.
const CLIENT_MODEL_SQL = "COALESCE(NULLIF(model, ''), NULLIF(requested_model, ''), NULLIF(upstream_model, ''))"
const KEY_SELF_MODELS = 50
const KEY_SELF_RECENT_MAX = 100

function emptyKeyUsage() {
  return {
    requests: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    total_tokens: 0,
    cost: 0,
  }
}

function addKeyUsage(into, row) {
  for (const k of ['requests', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens', 'cost']) {
    into[k] += Number(row[k] || 0)
  }
  into.total_tokens = into.input_tokens + into.output_tokens + into.cache_read_tokens + into.cache_creation_tokens
  into.cost = Math.round(into.cost * 1e6) / 1e6
}

/** settings key: ISO instant before which usage_logs rows may have been pruned. Monotonic. */
const DB_CREATED_AT_KEY = 'usage_logs_db_created_at'
const PRUNED_THROUGH_KEY = 'usage_logs_pruned_through'
const BILLING_STATS_CACHE_TTL_MS = 10_000
const FULL_ROLLUP_RECHECK_MS = 60_000
const BILLING_HEALTH_KEY = Symbol('billing-health')
const BILLING_BACKFILL_INTERVAL_MS = 60_000
// An ordinary response with no error code and no failure state can
// bypass the full cancellation and SLA classification.
const CLEAN_HTTP_SUCCESS = "(status < 400 AND COALESCE(error_code, '') = '' AND COALESCE(final_state, '') IN ('', 'verified'))"
const BILLING_SLA_COUNTS = `
        COUNT(*) FILTER (WHERE ${CLEAN_HTTP_SUCCESS} OR ${SLA_SUCCESS_PRED}) AS success,
        COUNT(*) FILTER (WHERE CASE WHEN ${CLEAN_HTTP_SUCCESS} THEN FALSE ELSE ${SLA_ERROR_PRED} END) AS errors`
const MAX_INLINE_ALIGNED_WINDOWS = 250
const ROLLUP_HOUR_MS = 3_600_000

function buildAlignedWindowValuesCte(name, cols, rows, params, { pgNative = false } = {}) {
  if (!rows.length) return null
  const tuples = rows.map((row, idx) => {
    const placeholders = row.map((val) => {
      params.push(val)
      const ph = pgNative ? `$${params.length}` : '?'
      return idx === 0 ? `CAST(${ph} AS TEXT)` : ph
    })
    return `(${placeholders.join(', ')})`
  })
  return `${name}(${cols.join(', ')}) AS MATERIALIZED (VALUES ${tuples.join(', ')})`
}

function buildAlignedWindowJoins(windows, { fiveHStart, sevenDStart, pgNative = false, params = null }) {
  const exactRules = []
  const exactSeen = new Set()
  const accRules = []
  const accSeen = new Set()
  const vmRules = []
  const vmSeen = new Set()
  // A dashboard can repeat the same reset across hundreds of accounts.
  // The split-hour query also needs each distinct instant only once.
  const stamps = new Map()
  const stamp = ms => {
    if (!stamps.has(ms)) stamps.set(ms, new Date(ms).toISOString())
    return stamps.get(ms)
  }
  const fiveHMs = Date.parse(fiveHStart)
  const sevenDMs = Date.parse(sevenDStart)
  let hasCustomW5 = false
  let hasCustomW7 = false
  let earliestFableMs = Infinity

  for (const w of windows || []) {
    const w5 = stamp(w.since5h ?? fiveHMs)
    const w7 = stamp(w.since7d ?? sevenDMs)
    const wfMs = w.sinceFable === undefined ? null : w.sinceFable ?? sevenDMs
    const wf = wfMs == null ? null : stamp(wfMs)
    if (wfMs != null) earliestFableMs = Math.min(earliestFableMs, wfMs)
    if (w5 !== fiveHStart) hasCustomW5 = true
    if (w7 !== sevenDStart) hasCustomW7 = true

    const acc = w?.account_id || ''
    const vm = w?.vm_id || ''
    const exactKey = `${acc}\0${vm}`
    if (!exactSeen.has(exactKey)) {
      exactSeen.add(exactKey)
      exactRules.push([acc, vm, w5, w7, wf])
    }
    if (acc && !accSeen.has(acc)) {
      accSeen.add(acc)
      accRules.push([acc, w5, w7, wf])
    }
    if (vm && !vmSeen.has(vm)) {
      vmSeen.add(vm)
      vmRules.push([vm, w5, w7, wf])
    }
  }

  const boundaryInstantsMs = stamps.keys()
  const pushTextParam = (target, val) => {
    target.push(val)
    return pgNative ? `CAST($${target.length} AS TEXT)` : 'CAST(? AS TEXT)'
  }

  const hasCustomFable = Number.isFinite(earliestFableMs)
  if (!hasCustomW5 && !hasCustomW7 && !hasCustomFable) {
    const w5Target = pgNative && params ? params : []
    const w7Target = pgNative && params ? params : []
    return {
      ctes: [],
      joins: [],
      cteParams: [],
      w5Expr: pushTextParam(w5Target, fiveHStart),
      w5Params: pgNative && params ? [] : w5Target,
      w7Expr: pushTextParam(w7Target, sevenDStart),
      w7Params: pgNative && params ? [] : w7Target,
      wfExpr: null,
      wantFable: false,
      boundaryInstantsMs,
    }
  }

  const ctes = []
  const joins = []
  const cteParams = pgNative && params ? params : []
  // One distinct pair per nonempty account makes every exact rule equal
  // to its first account fallback. The hourly plan keeps its split-hour joins.
  const overrides = exactRules.length > accRules.length
  const exactCte = (pgNative || overrides) && buildAlignedWindowValuesCte('win_exact', ['acc', 'vm', 'w5', 'w7', 'wf'], exactRules, cteParams, {
    pgNative,
  })
  if (exactCte) {
    ctes.push(exactCte)
    joins.push("LEFT JOIN win_exact we ON we.acc = base.account_id AND we.vm = COALESCE(base.vm_id, '')")
  }
  const accCte = buildAlignedWindowValuesCte('win_acc', ['acc', 'w5', 'w7', 'wf'], accRules, cteParams, { pgNative })
  if (accCte) {
    ctes.push(accCte)
    joins.push('LEFT JOIN win_acc wa ON wa.acc = base.account_id')
  }
  const vmCte = buildAlignedWindowValuesCte('win_vm', ['vm', 'w5', 'w7', 'wf'], vmRules, cteParams, { pgNative })
  if (vmCte) {
    ctes.push(vmCte)
    joins.push('LEFT JOIN win_vm wv ON wv.vm = base.vm_id')
  }

  const w5Target = pgNative && params ? params : []
  const w7Target = pgNative && params ? params : []
  const w5Fallback = pushTextParam(w5Target, fiveHStart)
  const w7Fallback = pushTextParam(w7Target, sevenDStart)
  const w5Parts = [exactCte && 'we.w5', accCte && 'wa.w5', vmCte && 'wv.w5', w5Fallback].filter(Boolean)
  const w7Parts = [exactCte && 'we.w7', accCte && 'wa.w7', vmCte && 'wv.w7', w7Fallback].filter(Boolean)
  const wfBranches = [
    exactCte && 'WHEN we.w5 IS NOT NULL THEN we.wf',
    accCte && 'WHEN wa.w5 IS NOT NULL THEN wa.wf',
    vmCte && 'WHEN wv.w5 IS NOT NULL THEN wv.wf',
  ].filter(Boolean)

  return {
    ctes,
    joins,
    cteParams: pgNative && params ? [] : cteParams,
    w5Expr: `COALESCE(${w5Parts.join(', ')})`,
    w5Params: pgNative && params ? [] : w5Target,
    w7Expr: `COALESCE(${w7Parts.join(', ')})`,
    w7Params: pgNative && params ? [] : w7Target,
    wfExpr: hasCustomFable ? `CASE ${wfBranches.join(' ')} ELSE CAST(NULL AS TEXT) END` : null,
    overrides,
    wantFable: hasCustomFable,
    earliestFableMs,
    boundaryInstantsMs,
  }
}

// Hourly rollup rows replaced by their raw `usage_logs` rows (`split_keys`) are excluded from the
// rollup branch by their full primary key.
const SPLIT_KEY_ANTI_JOIN_SQL =
  'NOT EXISTS (SELECT 1 FROM split_keys k WHERE k.k_bucket = r.bucket_start AND k.k_acc = r.account_id AND k.k_vm = r.vm_id AND k.k_life = r.lifetime_account_id AND k.k_fable = r.is_fable)'

// A raw `usage_logs u` row of hour `sh` belongs to a replaced rollup tuple; the key expressions are
// the aggregator's (`dashboard-aggregator.mjs` hourly accounts insert), so every raw row maps onto
// exactly the rollup row that summed it.
const SPLIT_KEY_MATCH_SQL = `EXISTS (SELECT 1 FROM split_keys k WHERE k.k_bucket = sh.bucket_start \
AND k.k_acc = COALESCE(NULLIF(u.final_account_id, ''), NULLIF(u.account_id, ''), u.vm_id, '—') \
AND k.k_vm = COALESCE(${canonicalUsageVmIdSql('u.vm_id', 'u.via')}, '') \
AND k.k_life = COALESCE(${LIFETIME_ACCOUNT_SQL}, '') \
AND k.k_fable = CASE WHEN ${FABLE_PRED_SQL} THEN 1 ELSE 0 END)`

const hourIsoSql = (e) => `to_char(${e} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`

/**
 * `split_keys` / `split_hours` / `split_hours_novm`: the hourly rollup tuples whose own effective
 * window boundary (resolved through the same `win_exact` / `win_acc` / `win_vm` joins as `scoped`)
 * falls strictly inside their hour, plus aligned negative tuples. Only those tuples are recomputed
 * from `usage_logs`; every other account keeps its hourly row, so one account's mid-hour reset no
 * longer re-reads the whole hour of every account. Mirrors Rust `billing_stats::split_ctes`.
 */
function buildSplitCtes({ splitHoursPh, negative, sealedTsPh, unprunedTsPh, winJoinSql, bounds, repairLegacy }) {
  const scope = []
  const keep = []
  if (splitHoursPh) {
    scope.push(`r.bucket_start = ANY(${splitHoursPh}::timestamptz[])`)
    const inside = (e) => `((${e}) > base.lo_iso AND (${e}) < base.hi_iso)`
    const [today, w5, w7, wf] = bounds
    const any = [today, w5, w7].filter(Boolean).map(inside)
    if (wf) any.push(`(base.k_fable = 1 AND ${inside(wf)})`)
    // Every effective boundary is one of the instants the split hours were built from, so a boundary
    // strictly inside a scoped tuple's hour implies that hour is a split hour.
    keep.push(`(${any.join(' OR ')})`)
  }
  if (negative) {
    const c = ['has_negative = 1', `bucket_start < ${sealedTsPh}`]
    if (unprunedTsPh) c.push(`bucket_start >= ${unprunedTsPh}`)
    scope.push(`(${c.map((x) => `r.${x}`).join(' AND ')})`)
    keep.push(`(${c.map((x) => `base.${x}`).join(' AND ')})`)
  }
  return [
    `split_keys(k_bucket, k_acc, k_vm, k_life, k_fable) AS MATERIALIZED (
        SELECT DISTINCT base.bucket_start, base.k_acc, base.k_vm, base.k_life, base.k_fable
        FROM (
          SELECT
            r.bucket_start,
            r.has_negative,
            r.account_id,
            NULLIF(r.vm_id, '') AS vm_id,
            r.account_id AS k_acc,
            r.vm_id AS k_vm,
            r.lifetime_account_id AS k_life,
            r.is_fable AS k_fable,
            ${hourIsoSql('r.bucket_start')} AS lo_iso,
            ${hourIsoSql("(r.bucket_start + INTERVAL '1 hour')")} AS hi_iso
          FROM usage_dashboard_hourly_accounts r
          WHERE (${scope.join(' OR ')})
            ${repairLegacy ? 'AND NOT EXISTS (SELECT 1 FROM legacy_hours lh WHERE lh.b = r.bucket_start)' : ''}
        ) base${winJoinSql}
        WHERE ${keep.join(' OR ')}
      )`,
    `split_hours(bucket_start, lo_iso, hi_iso, vm_ids) AS MATERIALIZED (
        SELECT k.k_bucket, ${hourIsoSql('k.k_bucket')}, ${hourIsoSql("(k.k_bucket + INTERVAL '1 hour')")}, array_agg(DISTINCT v.vm)
        FROM split_keys k
        CROSS JOIN LATERAL (VALUES (k.k_vm), (CASE WHEN k.k_vm LIKE 'gemini:%' THEN substr(k.k_vm, 8) END)) v(vm)
        WHERE v.vm IS NOT NULL AND v.vm <> ''
        GROUP BY k.k_bucket
      )`,
    `split_hours_novm(bucket_start, lo_iso, hi_iso) AS MATERIALIZED (
        SELECT DISTINCT k.k_bucket, ${hourIsoSql('k.k_bucket')}, ${hourIsoSql("(k.k_bucket + INTERVAL '1 hour')")}
        FROM split_keys k
        WHERE k.k_vm = ''
      )`,
  ]
}

// Input projection and decoding share a fixed, ordered list of metrics.
// SQL inputs include signed corrections. Only aligned amounts are clamped.
const TOKEN_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens']
const COST_FIELDS = ['input_cost', 'output_cost', 'cache_read_cost', 'cache_creation_cost', 'total_cost']
const AMOUNT_FIELDS = [...TOKEN_FIELDS, 'prompt_tokens', ...COST_FIELDS]
const sumColumns = fields => fields.map(field => `COALESCE(SUM(${field}), 0) AS ${field}`).join(', ')
const TOKEN_SUMS = `${sumColumns(TOKEN_FIELDS)}, COALESCE(SUM(${PROMPT_TOKENS_SQL}), 0) AS prompt_tokens`
const AMOUNT_SUMS = `${TOKEN_SUMS}, ${sumColumns(COST_FIELDS)}`
const COUNTERS = { success: 'is_success', errors: 'is_error', unpriced: 'is_unpriced' }
const BASE_AMOUNTS = AMOUNT_FIELDS.map(field => 'base.' + field).join(',\n          ')

function amountColumns(source) {
  return AMOUNT_FIELDS.map(field => {
    const cast = field.endsWith('_cost') ? '::double precision' : '::bigint'
    const raw = field === 'prompt_tokens' ? `(${PROMPT_TOKENS_SQL})` : `COALESCE(${source}${field}, 0)`
    const value = source === 'r.' ? 'r.' + field : raw
    return `${value}${source ? cast : ''} AS ${field}`
  }).join(',\n          ')
}

const RAW_AMOUNTS = amountColumns('')
const TAIL_AMOUNTS = amountColumns('u.')
const HOURLY_AMOUNTS = amountColumns('r.')
const BUCKET_COLUMNS = Object.fromEntries(['', 'all', 'today', 'w5', 'w7', 'wf'].map(prefix => {
  const fields = prefix === 'wf' ? [...TOKEN_FIELDS, 'total_cost', 'unpriced'] : ['success', 'errors', ...AMOUNT_FIELDS, 'unpriced']
  return [prefix, fields.map(field => ({ field, key: prefix ? prefix + '_' + field : field, cost: field.endsWith('_cost') }))]
}))

// Compile the fixed part once for each input shape. The raw query counts rows,
// while the hourly query sums the number of receipts represented by each row.
function billingProjection(hourly) {
  const keys = 'account_id, vm_id, lifetime_account_id'
  const bucket = (prefix, clamp = false) => {
    const filter = prefix === 'all' && !hourly ? '' : ` FILTER (WHERE in_${prefix})`
    const sum = value => `COALESCE(SUM(${value})${filter}, 0)`
    const requests = hourly ? sum('req_count') : 'COUNT(*)' + filter
    const columns = BUCKET_COLUMNS[prefix].map(({ field, key }) => {
      const amount = clamp && field !== 'prompt_tokens' ? `GREATEST(${field}, 0)` : field
      return `${sum(COUNTERS[field] ?? amount)} AS ${key}`
    })
    return [requests + ' AS ' + prefix + '_requests', ...columns].join(',\n      ')
  }
  const totals = [bucket('all'), bucket('today')]
  if (hourly) totals.push(
    'COALESCE(SUM(req_count) FILTER (WHERE in_lifetime), 0) AS lifetime_requests',
    'COALESCE(SUM(total_cost) FILTER (WHERE in_lifetime), 0) AS lifetime_total_cost',
    'COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens) FILTER (WHERE in_lifetime), 0) AS lifetime_total_tokens',
  )
  const windows = [false, true].map(clamp => [...totals, bucket('w5', clamp), bucket('w7', clamp)].join(',\n        '))
  const fable = ',\n      ' + bucket('wf', true)
  return (aligned, wantFable) => `SELECT
        ${hourly ? keys : 'ids[1] AS account_id, ids[2] AS vm_id, ids[3] AS lifetime_account_id'},
        ${windows[Number(aligned)]}${wantFable ? fable : ''}
      FROM scoped
      GROUP BY ${hourly ? keys : 'ids'}
      ORDER BY all_total_cost DESC`
}

// Direct and split-hour reads use the same classification and source keys.
// Split rows join BIGINT rollups, whereas the direct query counts raw rows.
function billingSource(wantFable, where = null, { inAll = true } = {}) {
  const flag = predicate => `CASE WHEN ${predicate} THEN 1 ELSE 0 END`
  const counter = predicate => where ? `(${flag(predicate)})::bigint` : flag(predicate)
  return `SELECT
          COALESCE(NULLIF(final_account_id, ''), NULLIF(account_id, ''), vm_id, '—') AS account_id,
          ${canonicalUsageVmIdSql('vm_id', 'via')} AS vm_id,
          ${LIFETIME_ACCOUNT_SQL} AS lifetime_account_id,
          created_at,
          ${flag(VALID_ISO_TS_SQL)} AS valid_ts,
          ${where ? `${inAll ? 'TRUE' : 'FALSE'} AS in_all, TRUE AS in_lifetime, 1::bigint AS req_count,` : ''}
          ${counter(SLA_SUCCESS_PRED)} AS is_success,
          ${counter(SLA_ERROR_PRED)} AS is_error,
          ${counter(UNPRICED_PRED_SQL)} AS is_unpriced,
          ${wantFable ? flag(FABLE_PRED_SQL) + ' AS is_fable,' : ''}
          ${where ? TAIL_AMOUNTS : RAW_AMOUNTS}
        FROM usage_logs${where ? ' u WHERE ' + where : ''}`
}

function windowColumns(win, wantFable, today, hourly = false) {
  const included = hourly ? 'base.in_all AND ' : ''
  const fable = wantFable
    ? `,\n          (${included}base.valid_ts = 1 AND base.is_fable = 1 AND (${win.wfExpr}) IS NOT NULL AND base.created_at >= (${win.wfExpr})) AS in_wf`
    : ''
  return `base.is_success, base.is_error, base.is_unpriced,
          ${BASE_AMOUNTS},
          (${included}base.valid_ts = 1 AND base.created_at >= ${today}) AS in_today,
          (${included}base.valid_ts = 1 AND base.created_at >= (${win.w5Expr})) AS in_w5,
          (${included}base.valid_ts = 1 AND base.created_at >= (${win.w7Expr})) AS in_w7${fable}
        FROM base${win.joins.length ? '\n        ' + win.joins.join('\n        ') : ''}`
}

const rawBillingProjection = billingProjection(false)
const hourlyBillingProjection = billingProjection(true)

function costAmounts(row) {
  const values = {}
  for (const field of AMOUNT_FIELDS) values[field] = Number(row?.[field] || 0)
  return values
}

function readRollupBucket(row, prefix, { roundCosts = false, emptyWithoutPrompt = false } = {}) {
  const requests = Number(row?.[prefix ? prefix + '_requests' : 'requests'] || 0)
  if (emptyWithoutPrompt && requests === 0) {
    return { ...emptyCostBucket(), unpriced: 0 }
  }
  const bucket = { requests }
  for (const { field, key, cost } of BUCKET_COLUMNS[prefix]) {
    const n = Number(row?.[key] || 0)
    bucket[field] = roundCosts && cost ? round8(n) : n
  }
  return bucket
}

function mergeCostBucketPair(a, b, { roundCosts = false } = {}) {
  if (!a) return b
  // These are partial SQL sums for one slot. A signed correction must survive
  // a split by lifetime identity. Aligned windows already clamp each raw row.
  // The accumulator always belongs to this invocation, never to the caller.
  for (const field of Object.keys(b)) {
    const sum = (a[field] ?? 0) + b[field]
    a[field] = roundCosts && field.endsWith('_cost') ? round8(sum) : sum
  }
  return a
}

function billingWindows(accountWindows, now) {
  if (!Array.isArray(accountWindows) || !accountWindows.length) return null
  return Array.from(accountWindows, (win) => ({
    account_id: win?.account_id,
    vm_id: win?.vm_id || null,
    since5h: extraWindowSince(win?.reset_5h, WINDOW_5H_MS, now),
    since7d: extraWindowSince(win?.reset_7d, WINDOW_7D_MS, now),
    sinceFable: win?.reset_7d_oi ? extraWindowSince(win.reset_7d_oi, WINDOW_7D_MS, now) : undefined,
  }))
}

// Capture the reporting day and the ordered account rules before an async read can yield.
function billingScope(at, { accountWindows, now = at }, cacheable) {
  const windows = billingWindows(accountWindows, now)
  const todayStart = shanghaiDayStartIso(new Date(at))
  const key = cacheable ? todayStart + '|' + (windows ? JSON.stringify(windows) : 'rolling') : null
  return { windows, todayStart, now, key }
}

function cachedBill(cache, key, asOf, at = Date.now()) {
  const entry = cache.get(key)
  if (entry && entry.as_of <= asOf && at < entry.expires_at) return entry.value
}

function rememberBill(cache, key, value, asOf, baseExpiry = Infinity) {
  const at = Date.now()
  if (cache.size > 32) {
    for (const [k, entry] of cache) if (entry.expires_at <= at) cache.delete(k)
  }
  cache.set(key, { value, as_of: asOf, expires_at: Math.min(at + BILLING_STATS_CACHE_TTL_MS, baseExpiry) })
}

// Preserve per-row prompt denominators when aligning account quota windows.
// Do not re-apply a single Anthropic formula on the mixed SUM (homepage/usage
// billing). Database-page PromptCacheMetricsPanel still uses input+read+write.
function sumCostBuckets(rows) {
  return {
    ...sumCostColumns(rows),
    prompt_tokens: rows.reduce((sum, row) => sum + (Number(row.prompt_tokens) || 0), 0),
  }
}

function summarizeCostBuckets(rows) {
  const bucket = sumCostBuckets(rows)
  return { ...bucket, ...cacheHitStats(bucket) }
}

// Frozen SQLite snapshots can be read even when they predate newer summary columns.
const SUMMARY_INSERT = `INTO usage_logs (${USAGE_LOG_COLUMNS.join(', ')})
  VALUES (${USAGE_LOG_COLUMNS.map(() => '?').join(', ')})`

// Read the same recorded inputs for range repricing and both backfill paths.
const REPRICE_COSTS = [
  'input_cost', 'output_cost', 'cache_read_cost', 'cache_creation_cost',
  'web_search_cost', 'image_cost', 'advisor_cost', 'total_cost',
]
const REPRICE_META = ['pricing_model', 'price_source', 'price_version', 'long_context']
const REPRICE_SELECT = `created_at, model, upstream_model, requested_model,
  input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
  cache_creation_5m_tokens, cache_creation_1h_tokens, web_search_requests,
  rate_multiplier, service_tier, completed_billing_tier, siwc_allowance_multiplier, cache_write_12h_tokens,
  subscription_billing_tier, subscription_allowance_multiplier, speed, protocol, via, image_model, image_usage,
  advisor_usage, ${[...REPRICE_COSTS, ...REPRICE_META].join(', ')}`
const PG_PRICE_ROWS = `SELECT id, ${REPRICE_SELECT} FROM usage_logs`
// Legacy SQLite IDs may be NULL, BLOBs or strings containing NUL. Keep the
// exact rowid and check the stored type and bytes in case the rowid is reused.
const SQLITE_ID = 'typeof(id) || hex(id)'
const SQLITE_PRICE_ROWS = `SELECT CAST(rowid AS TEXT) AS _rowid, ${SQLITE_ID} AS id, ${REPRICE_SELECT} FROM usage_logs`
const MISSING_PRICES = ' WHERE pricing_model IS NULL LIMIT '
const REPRICE_PAGE = 2000

function priceUpdate(columns) {
  const keys = ['id', ...columns]
  const casts = keys.map((key, i) => {
    const type = USAGE_LOG_COLUMN_TYPES[USAGE_LOG_COLUMNS.indexOf(key)]
    if (!type) throw new Error(`Missing usage log column type for ${key}`)
    return `$${i + 1}::${type}[]`
  })
  return {
    columns, keys,
    sqlite: `UPDATE usage_logs SET ${columns.map(k => k + ' = ?').join(', ')} WHERE rowid = ? AND ${SQLITE_ID} = ?`,
    postgres: `UPDATE usage_logs AS u SET ${columns.map(k => k + ' = v.' + k).join(', ')}
      FROM UNNEST(${casts.join(', ')}) AS v(${keys.join(', ')}) WHERE u.id = v.id`,
  }
}

const REPRICE = priceUpdate([...REPRICE_COSTS, ...REPRICE_META])
const BACKFILL = priceUpdate([...REPRICE_COSTS, 'actual_cost', ...REPRICE_META])

function pgPriceUpdate(updates, writeActualCost, onlyNullPricing) {
  // Keep the same ID order for every column of the batch.
  updates.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const { keys, postgres } = writeActualCost ? BACKFILL : REPRICE
  const sql = postgres + (onlyNullPricing ? ' AND u.pricing_model IS NULL' : '')
  return { sql, params: keys.map(key => updates.map(row => row[key] ?? null)) }
}

function fromRow(row) {
  if (!row) return null
  const { failure_diagnostics_json, ...summary } = row
  return {
    ...summary,
    failure_diagnostics: parseFailureDiagnostics(failure_diagnostics_json),
    ts: row.created_at,
    ip: row.ip_address,
    stream: !!row.stream,
    has_tools: row.has_tools == null ? null : !!row.has_tools,
    upstream_type: row.upstream_type ?? null,
    error_details: parseErrorDetails(row.error_details),
  }
}

function timeCond(since, until) {
  const where = []
  const params = []
  if (since) {
    where.push('created_at >= ?')
    params.push(new Date(since).toISOString())
  }
  if (until) {
    where.push('created_at <= ?')
    params.push(new Date(until).toISOString())
  }
  return { cond: where.length ? `WHERE ${where.join(' AND ')}` : '', params }
}

function indexAccountWindows(windows) {
  const pairs = new Map(), accounts = new Map(), vms = new Map()
  for (const win of windows) {
    if (!pairs.has(win.account_id)) pairs.set(win.account_id, new Map())
    const byVm = pairs.get(win.account_id)
    if (!byVm.has(win.vm_id)) byVm.set(win.vm_id, win)
    if (win.account_id && !accounts.has(win.account_id)) accounts.set(win.account_id, win)
    if (win.vm_id && !vms.has(win.vm_id)) vms.set(win.vm_id, win)
  }
  return (row) => pairs.get(row.account_id)?.get(row.vm_id || null) ?? accounts.get(row.account_id) ?? vms.get(row.vm_id)
}

function accountEventKey(row) {
  return `${row?.account_id || ''}\0${row?.vm_id || ''}`
}

/**
 * Each account's rows are bucketed up to three times below (5h, 7d, fable), and
 * `Date.parse` on an ISO string is not free. Parse once while grouping and hang
 * the result off the row under a symbol: internal to _computeBillingStats, so it
 * never reaches JSON or a spread (#1497).
 */
const EVENT_AT = Symbol('cost_event_at_ms')

function groupCostEvents(rows = []) {
  const map = new Map()
  for (const row of rows) {
    row[EVENT_AT] = Date.parse(row.created_at)
    const key = accountEventKey(row)
    const list = map.get(key) || []
    list.push(row)
    map.set(key, list)
  }
  return map
}

/** Both flags are decided by _costEventsSince; see the comment on that query. */
function isFableRow(row) {
  return row?.fable === 1
}

/**
 * Sum one account's rows for one window in a single pass.
 *
 * The previous shape was `filter` -> `map` to a 13-field object per row ->
 * `sumCostBuckets` -> `filter` again for the unpriced count: three arrays and a
 * row-shaped object per event, repeated for every window of every account while
 * three settings pages poll `/api/panel/vms` every 5s (#1497). Nothing here is
 * materialised but the bucket itself.
 *
 * Accumulation order, the per-row coercions and the per-row `round8` on costs
 * are unchanged, so the sums are identical -- including the empty bucket, which
 * carries no `prompt_tokens` key.
 *
 * @param {object[]} rows      one account's cost events, in query order
 * @param {number} sinceMs     window start; a non-finite value takes every row
 * @param {((row: object) => boolean)|null} keep extra row test (the Fable window)
 */
function bucketEventsSince(rows = [], sinceMs, keep = null) {
  const since = Number(sinceMs)
  const openEnded = !Number.isFinite(since)
  const out = { ...emptyCostBucket(), prompt_tokens: 0, unpriced: 0 }
  let picked = 0
  for (const row of rows) {
    const at = row[EVENT_AT] ?? Date.parse(row.created_at)
    if (!Number.isFinite(at)) continue
    if (!openEnded && at < since) continue
    if (keep && !keep(row)) continue
    picked += 1
    out.requests += 1
    out.success += positiveAmount(Number(row.success || 0))
    out.errors += positiveAmount(Number(row.errors || 0))
    out.input_tokens += positiveAmount(Number(row.input_tokens || 0))
    out.output_tokens += positiveAmount(Number(row.output_tokens || 0))
    out.cache_read_tokens += positiveAmount(Number(row.cache_read_tokens || 0))
    out.cache_creation_tokens += positiveAmount(Number(row.cache_creation_tokens || 0))
    out.input_cost = round8(out.input_cost + positiveAmount(Number(row.input_cost || 0)))
    out.output_cost = round8(out.output_cost + positiveAmount(Number(row.output_cost || 0)))
    out.cache_read_cost = round8(out.cache_read_cost + positiveAmount(Number(row.cache_read_cost || 0)))
    out.cache_creation_cost = round8(out.cache_creation_cost + positiveAmount(Number(row.cache_creation_cost || 0)))
    out.total_cost = round8(out.total_cost + positiveAmount(Number(row.total_cost || 0)))
    out.prompt_tokens += Number(row.prompt_tokens) || 0
    if (row.unpriced === 1) out.unpriced += 1
  }
  return picked ? out : { ...emptyCostBucket(), unpriced: 0 }
}

function vmIdMatchCond(vmId, { col = 'vm_id', viaCol = 'via' } = {}) {
  const s = String(vmId || '').trim()
  if (s.startsWith('gemini:')) {
    const raw = s.slice('gemini:'.length).trim()
    if (raw) {
      return {
        sql: `(${col} = ? OR (${col} = ? AND LOWER(COALESCE(${viaCol}, '')) IN ${GEMINI_USAGE_VIA_LIST_SQL}))`,
        params: [s, raw],
      }
    }
  }
  return { sql: `${col} = ?`, params: [s] }
}

function filterCond({ since = null, until = null, vmId = null, accountId = null, apiKeyId = null } = {}) {
  const { cond, params } = timeCond(since, until)
  const parts = cond ? [cond.replace(/^WHERE /, '')] : []
  if (vmId) {
    const m = vmIdMatchCond(vmId)
    parts.push(m.sql)
    params.push(...m.params)
  }
  if (apiKeyId) {
    parts.push('api_key_id = ?')
    params.push(apiKeyId)
  }
  if (accountId) {
    parts.push('(account_id = ? OR final_account_id = ?)')
    params.push(accountId, accountId)
  }
  return { cond: parts.length ? `WHERE ${parts.join(' AND ')}` : '', params }
}

/** Select a percentile from sorted values by nearest rank. */
export function percentile(sorted, p) {
  if (!sorted.length) return null
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return sorted[i]
}

function summarizeLatency(values) {
  const s = (values || [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b)
  if (!s.length) {
    return { samples: 0, p50_ms: null, p90_ms: null, p95_ms: null, p99_ms: null, avg_ms: null, max_ms: null }
  }
  return {
    samples: s.length,
    p50_ms: percentile(s, 0.5),
    p90_ms: percentile(s, 0.9),
    p95_ms: percentile(s, 0.95),
    p99_ms: percentile(s, 0.99),
    avg_ms: Math.round(s.reduce((a, b) => a + b, 0) / s.length),
    max_ms: s[s.length - 1],
  }
}

// Both readers report the same request population. Diagnostic collections and
// attempt selection counts have their own filters and intentionally stay separate.
export function windowStatsQueries(cond, native = false) {
  const where = `${cond ? cond + ' AND' : 'WHERE'} NOT ${SIWC_PREWARM_PRED}`
  const minute = native ? 'SUBSTR(created_at, 1, 16)' : "strftime('%Y-%m-%dT%H:%M', created_at)"
  const buckets = `SELECT ${minute} AS minute, COUNT(*) AS requests, COALESCE(SUM(${TOTAL_TOKENS_SQL}), 0) AS tokens
    FROM usage_logs ${where}
    GROUP BY minute`
  const latency = native ? `,
      COUNT(duration_ms) AS dur_samples,
      AVG(duration_ms) AS dur_avg,
      MAX(duration_ms) AS dur_max,
      PERCENTILE_CONT(ARRAY[0.5, 0.9, 0.95, 0.99]) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE duration_ms IS NOT NULL) AS dur_percentiles,
      COUNT(first_token_ms) AS ttft_count,
      AVG(first_token_ms) AS ttft_avg,
      MAX(first_token_ms) AS ttft_max,
      PERCENTILE_CONT(ARRAY[0.5, 0.9, 0.95, 0.99]) WITHIN GROUP (ORDER BY first_token_ms) FILTER (WHERE first_token_ms IS NOT NULL) AS ttft_percentiles` : ''
  return {
    where,
    counts: `SELECT
      COUNT(*) AS requests,
      SUM(CASE WHEN ${SLA_SUCCESS_PRED} THEN 1 ELSE 0 END) AS success,
      SUM(CASE WHEN ${SLA_ERROR_PRED} THEN 1 ELSE 0 END) AS errors,
      SUM(CASE WHEN status = 429 THEN 1 ELSE 0 END) AS status_429,
      SUM(CASE WHEN status = 529 THEN 1 ELSE 0 END) AS status_529,
      SUM(CASE WHEN status = 503 THEN 1 ELSE 0 END) AS status_503,
      SUM(CASE WHEN stream = 1 THEN 1 ELSE 0 END) AS stream_requests,
      SUM(CASE WHEN first_token_ms IS NOT NULL THEN 1 ELSE 0 END) AS ttft_samples,
      ${TOKEN_SUMS},
      COALESCE(SUM(total_cost), 0) AS total_cost${latency}
      FROM usage_logs ${where}`,
    // Each ISO minute occurs once. PostgreSQL compares arrays lexicographically,
    // so the first element alone selects the latest pair without a second scan.
    // Compute the two numeric peaks independently before reducing to one row.
    rates: native
      ? `SELECT latest[2] AS requests, latest[3] AS tokens, peak_requests, peak_tokens FROM (
          SELECT MAX(ARRAY[minute, requests::text, tokens::text]) AS latest,
            MAX(requests) AS peak_requests, MAX(tokens) AS peak_tokens
          FROM (${buckets}) AS minutes
        ) AS stats`
      : `SELECT requests, tokens, MAX(requests) OVER () AS peak_requests, MAX(tokens) OVER () AS peak_tokens
        FROM (${buckets}) AS minutes ORDER BY minute DESC LIMIT 1`,
    byModel: `SELECT COALESCE(NULLIF(upstream_model, ''), NULLIF(model, ''), '—') AS model,
      COUNT(*) AS requests,
      SUM(CASE WHEN ${SLA_ERROR_PRED} THEN 1 ELSE 0 END) AS errors,
      SUM(CASE WHEN first_token_ms IS NOT NULL THEN 1 ELSE 0 END) AS ttft_samples,
      CAST(AVG(first_token_ms) AS INTEGER) AS avg_first_token_ms,
      CAST(AVG(duration_ms) AS INTEGER) AS avg_duration_ms
      FROM usage_logs ${where}
      GROUP BY 1
      ORDER BY requests DESC
      LIMIT 12`,
  }
}

export function stickyWindowStats(rows) {
  let selections = 0, hits = 0
  for (const row of rows) {
    const n = Number(row.n || 0)
    selections += n
    if (isStickySelectionReason(row.selection_reason)) hits += n
  }
  return { selections, hits, rate: selections > 0 ? hits / selections : null }
}

export function windowStatsResult({ since, until, counts, minute, byModel, sticky, duration, ttft, errors: collection }) {
  const requests = Number(counts.requests || 0)
  const success = Number(counts.success || 0)
  const errors = Number(counts.errors || 0)
  const cache = cacheHitStats(counts)
  const output = Number(counts.output_tokens || 0)
  const tokens = cache.input_tokens + output + cache.cache_read_tokens + cache.cache_creation_tokens
  const start = since ? Date.parse(since) : null
  const end = until ? Date.parse(until) : Date.now()
  const seconds = Number.isFinite(start) && Number.isFinite(end) ? Math.max(1, (end - start) / 1000) : Math.max(1, requests)
  const rate = (field, total) => ({
    current: Number(minute?.[field] || 0) / 60,
    peak: Math.max(0, Number(minute?.['peak_' + field] || 0)) / 60,
    avg: total / seconds,
  })
  return {
    since: since ? new Date(since).toISOString() : null,
    until: until ? new Date(until).toISOString() : new Date().toISOString(),
    window_seconds: Math.round(seconds),
    requests,
    success,
    errors,
    sla: requests ? success / requests : 1,
    error_rate: requests ? errors / requests : 0,
    status_429: Number(counts.status_429 || 0),
    status_529: Number(counts.status_529 || 0),
    status_503: Number(counts.status_503 || 0),
    stream_requests: Number(counts.stream_requests || 0),
    input_tokens: cache.input_tokens,
    output_tokens: output,
    cache_read_tokens: cache.cache_read_tokens,
    cache_creation_tokens: cache.cache_creation_tokens,
    prompt_tokens: cache.prompt_tokens,
    cache_hit_rate: cache.cache_hit_rate,
    sticky,
    total_cost: Number(counts.total_cost || 0),
    qps: rate('requests', requests),
    tps: rate('tokens', tokens),
    duration,
    ttft,
    by_model: byModel.map(r => ({
      model: r.model,
      requests: Number(r.requests || 0),
      errors: Number(r.errors || 0),
      ttft_samples: Number(r.ttft_samples || 0),
      avg_first_token_ms: r.avg_first_token_ms == null ? null : Number(r.avg_first_token_ms),
      avg_duration_ms: r.avg_duration_ms == null ? null : Number(r.avg_duration_ms),
    })),
    error_collection: collection,
  }
}

function accountActivitySql(pg) {
  const wanted = pg
    ? 'SELECT ord - 1, id FROM bounds, unnest(ids) WITH ORDINALITY AS input(id, ord)'
    : "SELECT key, CASE type WHEN 'object' THEN unhex(json_extract(value, '$.hex')) ELSE value END FROM bounds, json_each(ids)"
  const exact = `${attemptElapsedMsSql('a', 'l', pg)} - 1000 <= l.duration_ms`
  // In the int32 range the interval is exact even after adding the tolerance.
  // Larger BIGINTs need numeric comparison to avoid overflow in either operation.
  const withinDuration = pg ? `CASE WHEN l.duration_ms BETWEEN -2147483648 AND 2147483647 THEN
    (l.created_at::timestamptz - a.started_at::timestamptz) <= (l.duration_ms + 1000) * INTERVAL '1 millisecond'
    ELSE ${exact} END` : exact
  // Any attributed attempt for this request covers its summary, even on another account.
  const legacy = `NOT EXISTS (
    SELECT 1 FROM request_attempts a WHERE a.request_id = l.request_id AND a.source_account_id IS NOT NULL
      AND a.started_at <= l.created_at AND (l.duration_ms IS NULL OR ${withinDuration})
  )`
  const unpriced = `l.total_cost IS NULL AND (l.input_tokens > 0 OR l.output_tokens > 0 OR l.cache_read_tokens > 0
    OR l.cache_creation_tokens > 0 OR l.image_input_tokens > 0 OR l.image_output_tokens > 0 OR l.web_search_requests > 0)`
  // Group by stored source once. The final join restores all input positions,
  // including distinct bindings that compare equal in the database.
  const selected = pg ? '= ANY(b.ids)' : 'IN (SELECT id FROM wanted)'
  const scan = (table, alias, timestamp) => `FROM bounds b CROSS JOIN ${table} ${alias}
      WHERE ${alias}.source_account_id ${selected} AND ${alias}.${timestamp} BETWEEN b.since AND b.until`
  // PostgreSQL can seek by source and time. Frozen SQLite has no such
  // index, so visit older rows in bulk only when an inactive source exists.
  const history = pg ? `activity AS MATERIALIZED (
      SELECT s.pos, s.id, b.since, c.n, c.latest, CASE WHEN c.latest IS NULL THEN
        (SELECT MAX(started_at) FROM request_attempts WHERE source_account_id = s.id AND started_at < b.since)
      END AS last_attempt
      FROM wanted s CROSS JOIN bounds b LEFT JOIN calls c ON c.owner = s.id
    )` : `inactive AS (SELECT id FROM wanted EXCEPT SELECT owner FROM calls),
    cutoff AS (SELECT since FROM bounds WHERE EXISTS (SELECT 1 FROM inactive)),
    past(owner, last_used) AS (
      SELECT source_account_id, MAX(at) FROM (
        SELECT source_account_id, started_at AS at FROM cutoff CROSS JOIN request_attempts NOT INDEXED
        WHERE source_account_id IN inactive AND started_at < cutoff.since
        UNION ALL
        SELECT l.source_account_id, l.created_at FROM cutoff CROSS JOIN usage_logs l NOT INDEXED
        WHERE l.source_account_id IN inactive AND l.created_at < cutoff.since AND ${legacy}
      ) GROUP BY source_account_id
    ), activity AS (
      SELECT w.pos, w.id, c.n, COALESCE(c.latest, p.last_used) AS latest FROM wanted w
      LEFT JOIN calls c ON c.owner = w.id LEFT JOIN past p ON p.owner = w.id
    )`
  const last = pg ? `COALESCE(s.latest, (SELECT l.created_at FROM usage_logs l WHERE l.source_account_id = s.id
        AND l.created_at >= COALESCE(s.last_attempt, '') AND l.created_at < s.since AND ${legacy}
        ORDER BY l.created_at DESC LIMIT 1), s.last_attempt)` : 's.latest'
  return `
    WITH bounds(ids, since, until) AS NOT MATERIALIZED (VALUES (CAST(? AS ${pg ? 'text[]' : 'text'}), CAST(? AS text), CAST(? AS text))),
    wanted(pos, id) AS (${wanted}), receipts AS MATERIALIZED (
      SELECT l.source_account_id AS owner, l.request_id, l.created_at, l.duration_ms, l.total_cost,
        ${unpriced} AS unpriced ${scan('usage_logs', 'l', 'created_at')}
    ), daily AS (
      SELECT owner, SUM(total_cost) AS cost, COUNT(*) FILTER (WHERE unpriced) AS unpriced FROM receipts GROUP BY owner
    ), calls AS (
      SELECT owner, SUM(n) AS n, MAX(latest) AS latest FROM (
        SELECT a.source_account_id AS owner, COUNT(*) AS n, MAX(a.started_at) AS latest
        ${scan('request_attempts', 'a', 'started_at')} GROUP BY owner
        UNION ALL
        SELECT l.owner, COUNT(*), MAX(l.created_at) FROM receipts l WHERE ${legacy} GROUP BY l.owner
      ) events GROUP BY owner
    ), ${history}
    SELECT CAST(COALESCE(s.n, 0) AS DOUBLE PRECISION) AS today_requests,
      CASE WHEN d.cost IS NULL AND d.unpriced > 0 THEN NULL ELSE COALESCE(d.cost, 0) END AS today_cost,
      ${last} AS last_used_at,
      CAST(COALESCE(d.unpriced, 0) AS DOUBLE PRECISION) AS unpriced_requests
    FROM activity s LEFT JOIN daily d ON d.owner = s.id ORDER BY s.pos
  `
}

export class UsageLogsRepo {
  constructor(db = getDb(), { pgPool = null } = {}) {
    this.db = db
    this._pgPool = pgPool
    // Panel endpoints request the same expensive billing snapshot several times
    // during one refresh. Keep this cache repository-local so it never affects
    // request accounting or persists across processes.
    this._preferFullRollupUntil = 0
    this._billingStatsCache = new Map()
    this._billingStatsInflight = new Map()
    this._billingBackfillAt = 0
    this._billingBackfillInflight = null
    this._coverageMetaCache = { schemaRow: undefined, originRow: null, prunedRow: null, fetchedAt: 0 }
    this._coverageMetaGen = 0
    this._insertDebug = db.prepare(`
      INSERT INTO request_log_debug (request_id, ts, record_json) VALUES (?, ?, ?)
      ON CONFLICT(request_id) DO UPDATE SET ts = excluded.ts, record_json = excluded.record_json
    `)
    this._insertDebugIfAbsent = db.prepare(`
      INSERT OR IGNORE INTO request_log_debug (request_id, ts, record_json) VALUES (?, ?, ?)
    `)
    this._getDebug = db.prepare('SELECT record_json FROM request_log_debug WHERE request_id = ?')
    this._vmOwner = db.prepare('SELECT owner_user_id FROM vms WHERE id = ?')
    this._geminiOwner = null
    try {
      this._geminiOwner = db.prepare('SELECT owner_user_id FROM gemini_environment_owners WHERE env_id = ?')
    } catch {}
    this._listDebug = db.prepare('SELECT record_json FROM request_log_debug ORDER BY ts DESC LIMIT ?')
    this._getByRequestId = db.prepare('SELECT * FROM usage_logs WHERE request_id = ?')
    this._addDurationByRequestId = db.prepare(
      'UPDATE usage_logs SET duration_ms = COALESCE(duration_ms, 0) + ? WHERE request_id = ?',
    )
    // OCTET_LENGTH counts encoded bytes and lets SQLite read TEXT size from metadata without loading each body.
    this._debugBytes = db.prepare('SELECT COALESCE(SUM(OCTET_LENGTH(record_json)), 0) AS n FROM request_log_debug')
    this._debugCount = db.prepare('SELECT COUNT(*) AS n FROM request_log_debug')
    this._deleteOldDebug = db.prepare('DELETE FROM request_log_debug WHERE ts < ?')
    this._selectPruneBatch = db.prepare(
      'SELECT id, created_at FROM usage_logs WHERE created_at < ? ORDER BY created_at ASC, id ASC LIMIT ?',
    )
    this._trimDebugWindow = db.prepare(`
      DELETE FROM request_log_debug
      WHERE request_id IN (
        SELECT request_id FROM (
          SELECT request_id,
                 SUM(OCTET_LENGTH(record_json)) OVER (
                   ORDER BY ts DESC, request_id DESC
                   ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                 ) AS cum_bytes
          FROM request_log_debug
        ) t
        WHERE cum_bytes > ?
      )
    `)
  }

  /** Cheap EXISTS: ≥1 2xx row visible to the caller (same ownerPred as request-log stats). */
  hasSuccessfulRequest({ owner_user_id = null } = {}) {
    const own = ownerPred(owner_user_id)
    const where = own.sql ? `AND ${own.sql}` : ''
    const row = this.db
      .prepare(`SELECT 1 AS ok FROM usage_logs WHERE status >= 200 AND status < 300 AND ${SIWC_COMPLETION_PRED} ${where} LIMIT 1`)
      .get(...own.params)
    return !!row
  }

  _resolvePgPool() {
    return resolveRepoPgPool(this.db, this._pgPool)
  }

  async hasSuccessfulRequestAsync({ owner_user_id = null } = {}) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.hasSuccessfulRequest({ owner_user_id })
    const own = ownerPredPg(owner_user_id, 1)
    const where = own.sql ? `AND ${own.sql}` : ''
    const { rows } = await pgPool.query(
      `SELECT 1 AS ok FROM usage_logs WHERE status >= 200 AND status < 300 AND ${SIWC_COMPLETION_PRED} ${where} LIMIT 1`,
      own.params,
    )
    return rows.length > 0
  }

  belongsToOwner(requestId, ownerUserId) {
    if (!requestId) return false
    if (!ownerUserId) return true
    const own = ownerPred(ownerUserId)
    const row = this.db
      .prepare(`SELECT 1 AS ok FROM usage_logs WHERE request_id = ? AND ${own.sql} LIMIT 1`)
      .get(requestId, ...own.params)
    if (row) return true
    const evidence = getRefusalEvidenceSummary(this.db, requestId)
    return evidence ? evidenceSummaryBelongsToOwner(this.db, evidence, ownerUserId) : false
  }

  getByRequestId(requestId) {
    if (!requestId) return null
    const row = this._getByRequestId.get(requestId)
    if (row) return enrichLogRow(fromRow(row))
    const evidence = getRefusalEvidenceSummary(this.db, requestId)
    return evidence ? enrichLogRow(fromRow(evidence)) : null
  }

  /** Account API calls, including rejected attempts; costs stay on the final summary. */
  accountApiUsage(accountIds, now = Date.now(), timezone = 'UTC') {
    const ids = [...new Set((accountIds || []).filter(Boolean))]
    if (!ids.length) return new Map()
    const since = new Date(zonedDayStartMs(now, reportTimezone(timezone))).toISOString()
    const until = new Date(now).toISOString()
    const pg = this.db.engine === 'postgres'
    this._accountApiUsage ??= this.db.prepare(accountActivitySql(pg))
    const lookupIds = (pg ? sanitizePgParams(ids) : ids).map((id) => {
      // JSON escape decoding differs from binding UTF-8 directly for an unpaired surrogate.
      if (typeof id === 'string') return id.toWellFormed()
      if (pg && typeof id !== 'object') return id
      // Retain the database's original binding semantics for older callers.
      // SQLite compares a bound REAL 23 to TEXT '23.0', and a BLOB only to a BLOB.
      this._accountApiId ??= this.db.prepare(pg
        ? 'SELECT CAST(? AS TEXT) AS id'
        : `SELECT typeof(v) = 'blob' AS binary, CASE typeof(v) WHEN 'blob' THEN hex(v) ELSE CAST(v AS TEXT) END AS id
           FROM (SELECT ? AS v)`)
      const value = this._accountApiId.get(id)
      return value.binary ? { hex: value.id } : value.id
    })
    const rows = this._accountApiUsage.all(pg ? lookupIds : JSON.stringify(lookupIds), since, until)
    // The left join emits exactly one row per input position, including inactive accounts.
    return new Map(rows.map((row, i) => [ids[i], { ...row }]))
  }

  insertSummary(rec) {
    this._insert ??= this.db.prepare('INSERT ' + SUMMARY_INSERT)
    this._insert.run(...syncUsageLogToRow(rec))
    return rec
  }

  vmOwnerOf(vmId) {
    if (!vmId) return null
    const id = String(vmId).trim()
    if (!id) return null
    if (id.startsWith('gemini:') || id.startsWith('gemini-') || id.startsWith('gmock-')) {
      const envId = id.startsWith('gemini:') ? id.slice('gemini:'.length) : id
      if (envId && this._geminiOwner) {
        try {
          const owner = this._geminiOwner.get(envId)?.owner_user_id
          if (owner) return String(owner).trim() || null
        } catch {}
      }
    }
    const vmOwner = this._vmOwner.get(id)?.owner_user_id || null
    if (vmOwner) return vmOwner
    if (this._geminiOwner) {
      try {
        const owner = this._geminiOwner.get(id)?.owner_user_id
        if (owner) return String(owner).trim() || null
      } catch {}
    }
    return null
  }

  /** INSERT OR IGNORE (legacy import path). @returns true when inserted */
  insertSummaryIfAbsent(rec) {
    this._insertIfAbsent ??= this.db.prepare('INSERT OR IGNORE ' + SUMMARY_INSERT)
    return this._insertIfAbsent.run(...syncUsageLogToRow(rec)).changes > 0
  }

  insertDebug(requestId, ts, record) {
    this._insertDebug.run(requestId, ts || new Date().toISOString(), JSON.stringify(record))
  }

  insertDebugIfAbsent(requestId, ts, record) {
    return this._insertDebugIfAbsent.run(requestId, ts || new Date().toISOString(), JSON.stringify(record)).changes > 0
  }

  /**
   * Fold a zero-token local tool-continuation drain turn into its parent
   * token-bearing request row (adding wall time and appending a compact
   * continuation record onto `hop_meta.tool_continuations` in both normal
   * and debug modes so the UI can surface merged tool calls under the parent).
   */
  mergeToolContinuation(parentRequestId, { durationMs = 0, continuation = null } = {}) {
    if (!parentRequestId) return false
    const deltaMs = Number.isFinite(Number(durationMs)) && Number(durationMs) > 0 ? Math.trunc(Number(durationMs)) : 0
    let updated = false
    if (deltaMs > 0) {
      updated = this._addDurationByRequestId.run(deltaMs, parentRequestId).changes > 0
    }
    if (continuation && typeof continuation === 'object') {
      const dbgRow = this._getDebug.get(parentRequestId)
      if (dbgRow?.record_json) {
        try {
          const rec = JSON.parse(dbgRow.record_json)
          if (rec && typeof rec === 'object') {
            if (deltaMs > 0) rec.duration_ms = (Number(rec.duration_ms) || 0) + deltaMs
            const hopMeta = rec.hop_meta && typeof rec.hop_meta === 'object' ? rec.hop_meta : {}
            const list = Array.isArray(hopMeta.tool_continuations) ? [...hopMeta.tool_continuations] : []
            if (list.length < 64) list.push(continuation)
            rec.hop_meta = { ...hopMeta, tool_continuations: list }
            this._insertDebug.run(parentRequestId, rec.ts || new Date().toISOString(), JSON.stringify(rec))
            updated = true
          }
        } catch {}
      } else {
        const parentRow = this._getByRequestId.get(parentRequestId)
        if (parentRow) {
          const ts = parentRow.created_at || continuation.ts || new Date().toISOString()
          const rec = {
            request_id: parentRequestId,
            ts,
            duration_ms: Number(parentRow.duration_ms) || deltaMs,
            hop_meta: { tool_continuations: [continuation] },
          }
          this._insertDebug.run(parentRequestId, ts, JSON.stringify(rec))
          updated = true
        }
      }
    }
    return updated
  }

  getDebug(requestId) {
    const row = this._getDebug.get(requestId)
    if (row) {
      try {
        return enrichLogRow(JSON.parse(row.record_json))
      } catch {
        return null
      }
    }
    const evidence = getRefusalEvidenceDebug(this.db, requestId)
    return evidence ? enrichLogRow(evidence) : null
  }

  listDebug({ limit = 20, owner_user_id = null } = {}) {
    const n = Math.max(1, Math.min(100, Number(limit) || 20))
    const own = ownerPred(owner_user_id)
    if (!own.sql) {
      return this._listDebug
        .all(n)
        .map((r) => {
          try {
            return enrichLogRow(JSON.parse(r.record_json))
          } catch {
            return null
          }
        })
        .filter(Boolean)
    }
    return this.db
      .prepare(`
      SELECT d.record_json
      FROM request_log_debug d
      JOIN usage_logs u ON u.request_id = d.request_id
      WHERE ${own.sql}
      ORDER BY d.ts DESC
      LIMIT ?
    `)
      .all(...own.params, n)
      .map((r) => {
        try {
          return enrichLogRow(JSON.parse(r.record_json))
        } catch {
          return null
        }
      })
      .filter(Boolean)
  }

  /**
   * Filtered, paginated query over summaries (newest first).
   * @returns {{ items: object[], total: number }}
   */
  query({
    limit = 50,
    offset = 0,
    api_key_id = null,
    vm_id = null,
    account_id = null,
    model = null,
    status = null,
    protocol = null,
    since = null,
    until = null,
    q = null,
    error_class = null,
    exclude_error_class = null,
    maxLimit = 500,
    owner_user_id = null,
  } = {}) {
    const where = []
    const params = []
    const own = ownerPred(owner_user_id)
    if (own.sql) {
      where.push(own.sql)
      params.push(...own.params)
    }
    if (api_key_id) {
      where.push('api_key_id = ?')
      params.push(api_key_id)
    }
    if (vm_id) {
      const m = vmIdMatchCond(vm_id)
      where.push(m.sql)
      params.push(...m.params)
    }
    if (account_id) {
      where.push('account_id = ?')
      params.push(account_id)
    }
    if (model) {
      where.push('model = ?')
      params.push(model)
    }
    if (protocol) {
      where.push('protocol = ?')
      params.push(protocol)
    }
    if (error_class && (status == null || status === '')) status = 'error'
    if (status != null && status !== '') {
      if (String(status) === 'error') where.push(ERROR_PRED)
      else if (status === 'ok' || status === 'success') where.push(`(status < 400 AND ${SIWC_COMPLETION_PRED})`)
      else {
        where.push('status = ?')
        params.push(Number(status))
      }
    }
    if (!error_class && exclude_error_class) {
      const excludeSql = excludeErrorClassSql(exclude_error_class, { usageLog: true })
      if (excludeSql) where.push(excludeSql)
    }
    if (since) {
      where.push('created_at >= ?')
      params.push(new Date(since).toISOString())
    }
    if (until) {
      where.push('created_at <= ?')
      params.push(new Date(until).toISOString())
    }
    if (q) {
      where.push(
        '(LOWER(path) LIKE ? OR LOWER(error_code) LIKE ? OR LOWER(error_message) LIKE ? OR LOWER(request_id) LIKE ? OR LOWER(upstream_type) LIKE ?)',
      )
      const like = `%${String(q).slice(0, 100).toLowerCase()}%`
      params.push(like, like, like, like, like)
    }
    const cond = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const cap = Math.max(1, Math.min(5000, Number(maxLimit) || 500))
    const n = Math.max(1, Math.min(cap, Number(limit) || 50))
    const off = Math.max(0, Number(offset) || 0)
    if (error_class) {
      const scan = Math.min(5000, Math.max(n + off, 2000))
      const rows = this.db
        .prepare(`SELECT * FROM usage_logs ${cond} ORDER BY created_at DESC, id DESC LIMIT ?`)
        .all(...params, scan)
        .map(fromRow)
        .map(enrichLogRow)
        .filter((row) => row.error_class === error_class)
      return { items: rows.slice(off, off + n), total: rows.length }
    }
    const total = this.db.prepare(`SELECT COUNT(*) c FROM usage_logs ${cond}`).get(...params).c
    const items = this.db
      .prepare(`SELECT * FROM usage_logs ${cond} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, n, off)
      .map(fromRow)
      .map(enrichLogRow)
    return { items, total }
  }

  /**
   * Aggregate stats bucketed by day or hour (dashboard/usage charts).
   * @returns {Array<{bucket, requests, errors, input_tokens, output_tokens, avg_duration_ms}>}
   */
  _aggregateQueryParts({ since = null, until = null, bucket = 'day', owner_user_id = null } = {}) {
    const fmt = bucket === 'hour' ? '%Y-%m-%dT%H:00' : '%Y-%m-%d'
    const { cond, params } = timeCond(since, until)
    const own = ownerPred(owner_user_id)
    let where = cond
    const allParams = [...params]
    if (own.sql) {
      where = where ? `${where} AND ${own.sql}` : `WHERE ${own.sql}`
      allParams.push(...own.params)
    }
    const isPg = this.db?.engine === 'postgres'
    const avgDurationSql = isPg
      ? 'TRUNC(AVG(duration_ms))::bigint AS avg_duration_ms'
      : 'CAST(AVG(duration_ms) AS INTEGER) AS avg_duration_ms'
    const avgFirstTokenSql = isPg
      ? 'TRUNC(AVG(first_token_ms))::bigint AS avg_first_token_ms'
      : 'CAST(AVG(first_token_ms) AS INTEGER) AS avg_first_token_ms'
    const sql = `
      SELECT strftime('${fmt}', created_at) AS bucket,
             COUNT(*) AS requests,
             SUM(CASE WHEN ${ERROR_PRED} THEN 1 ELSE 0 END) AS errors,
             ${TOKEN_SUMS},
             COALESCE(SUM(total_cost), 0) AS total_cost,
             ${avgDurationSql},
             ${avgFirstTokenSql}
      FROM usage_logs ${where}
      GROUP BY bucket ORDER BY bucket
    `
    return { sql, params: allParams }
  }

  aggregate(opts = {}) {
    const { sql, params } = this._aggregateQueryParts(opts)
    return this.db.prepare(sql).all(...params)
  }

  async aggregateAsync(opts = {}, { pgPool = null } = {}) {
    const { sql, params } = this._aggregateQueryParts(opts)
    let rows
    if (this.db?.engine === 'postgres' && pgPool && typeof pgPool.query === 'function') {
      const translated = translateSqliteToPg(sql)
      const res = await pgPool.query(translated.sql, sanitizePgParams(params))
      rows = res?.rows || []
    } else {
      rows = await this._readRowsAsync(sql, params)
    }
    return (rows || []).map((r) => ({
      bucket: r.bucket,
      requests: Number(r.requests || 0),
      errors: Number(r.errors || 0),
      input_tokens: Number(r.input_tokens || 0),
      output_tokens: Number(r.output_tokens || 0),
      cache_read_tokens: Number(r.cache_read_tokens || 0),
      cache_creation_tokens: Number(r.cache_creation_tokens || 0),
      prompt_tokens: Number(r.prompt_tokens || 0),
      total_cost: Number(r.total_cost || 0),
      avg_duration_ms: r.avg_duration_ms == null ? null : Math.trunc(Number(r.avg_duration_ms)),
      avg_first_token_ms: r.avg_first_token_ms == null ? null : Math.trunc(Number(r.avg_first_token_ms)),
    }))
  }

  /** Grand totals (dashboard db_totals). */
  totals() {
    const row = this.db
      .prepare(`
      SELECT COUNT(*) AS requests,
             SUM(CASE WHEN ${ERROR_PRED} THEN 1 ELSE 0 END) AS errors,
             ${AMOUNT_SUMS}
      FROM usage_logs
    `)
      .get()
    return { ...row, ...cacheHitStats(row) }
  }

  _usageForPrice(row) {
    let advisor_usage = null
    if (row.advisor_usage) {
      try {
        const parsed = typeof row.advisor_usage === 'string' ? JSON.parse(row.advisor_usage) : row.advisor_usage
        if (Array.isArray(parsed) && parsed.length) advisor_usage = parsed
      } catch {}
    }
    return {
      input_tokens: row.input_tokens,
      output_tokens: row.output_tokens,
      cache_read_tokens: row.cache_read_tokens,
      cache_creation_tokens: row.cache_creation_tokens,
      cache_creation_5m_tokens: row.cache_creation_5m_tokens,
      cache_creation_1h_tokens: row.cache_creation_1h_tokens,
      cache_write_12h_tokens: row.cache_write_12h_tokens,
      web_search_requests: row.web_search_requests,
      service_tier: row.service_tier,
      speed: row.speed,
      ...(advisor_usage ? { advisor_usage } : {}),
    }
  }

  /** Stored image generation usage for re-pricing; Images endpoint rows bill it alone. */
  _imageForPrice(row) {
    const only = row.protocol === 'openai.images'
    if (!row.image_usage && !only) return null
    let usage = null
    try {
      usage = row.image_usage ? JSON.parse(row.image_usage) : null
    } catch {}
    return { usage, model: row.image_model, only }
  }

  // Two SQLite updates and up to nine reads per connection. Dates, limits
  // and cursors are bound parameters, so they cannot grow the set of SQL keys.
  _priceStatement(sql) {
    if (this.db.engine === 'postgres') return this.db.prepare(sql)
    if (this._priceStatements?.db !== this.db) this._priceStatements = { db: this.db, bySql: new Map() }
    const { bySql } = this._priceStatements
    if (!bySql.has(sql)) bySql.set(sql, this.db.prepare(sql))
    return bySql.get(sql)
  }

  _computeRepriceBatch(rows, { writeActualCost = false } = {}) {
    let changed = 0
    let still_unpriced = 0
    let delta_usd = 0
    const updates = []
    const lookup = pagePriceLookup()
    for (const r of rows) {
      const model = r.upstream_model || r.model || r.requested_model
      const priced = costColumnsFromUsage(
        this._usageForPrice(r),
        model,
        this._imageForPrice(r),
        Date.parse(r.created_at),
        r,
        lookup,
      )
      const nextPricingModel = priced.pricing_model ?? UNPRICED_MODEL
      const same = REPRICE.columns.every(key => (r[key] ?? null) === (priced[key] ?? null))
      if (priced.pricing_model === UNPRICED_MODEL || priced.total_cost == null) still_unpriced += 1
      if (!same) {
        changed += 1
        delta_usd +=
          (Number(priced.total_cost) || 0) - (Number.isFinite(Number(r.total_cost)) ? Number(r.total_cost) : 0)
      }
      const needsWrite = writeActualCost || !same || (r.pricing_model ?? null) !== nextPricingModel
      if (!needsWrite) continue
      const update = { id: String(r.id), actual_cost: undefined }
      if (r._rowid !== undefined) update._rowid = r._rowid
      for (const key of REPRICE.columns) update[key] = priced[key] ?? null
      update.pricing_model = nextPricingModel
      if (writeActualCost) {
        const rate = Number(r.rate_multiplier ?? 1)
        update.actual_cost = priced.total_cost == null ? null : priced.total_cost * (Number.isFinite(rate) ? rate : 1)
      }
      updates.push(update)
    }
    return { rows: rows.length, changed, still_unpriced, delta_usd, updates }
  }

  _repriceRows(rows, { writeActualCost = false } = {}) {
    const { updates, ...report } = this._computeRepriceBatch(rows, { writeActualCost })
    if (!updates.length) return report
    if (this.db.engine === 'postgres') {
      // One atomic statement, including the guard against a concurrent backfill.
      const { sql, params } = pgPriceUpdate(updates, writeActualCost, writeActualCost)
      this.db.prepare(sql).run(...params)
      return report
    }
    const { columns, sqlite } = writeActualCost ? BACKFILL : REPRICE
    const update = this._priceStatement(sqlite + (writeActualCost ? ' AND pricing_model IS NULL' : ''))
    this.db.exec('BEGIN')
    try {
      for (const row of updates) update.run(...columns.map(key => row[key]), row._rowid, row.id)
      this.db.exec('COMMIT')
    } catch (e) {
      try {
        this.db.exec('ROLLBACK')
      } catch {}
      throw e
    }
    return report
  }

  async _applyPgRepriceUpdatesAsync(pool, updates, { writeActualCost = false, onlyNullPricing = false } = {}) {
    if (!updates.length) return 0
    const { sql, params } = pgPriceUpdate(updates, writeActualCost, onlyNullPricing)
    const res = await pool.query(sql, params)
    return Number(res?.rowCount || 0)
  }

  /**
   * Non-blocking singleflight cost backfill for `pricing_model IS NULL` rows on PostgreSQL.
   * Uses native async `pgPool` + id-sorted `UNNEST` batch `UPDATE` (zero `Atomics.wait`),
   * rewinds the dashboard aggregation watermark when rows change, and invalidates billing cache.
   */
  backfillMissingCostsAsync({ limit = 4000, pgPool = null, awaitAggregation = false, invalidateCache = false } = {}) {
    if (this._billingBackfillInflight) return this._billingBackfillInflight
    const promise = (async () => {
      const isPg = this.db?.engine === 'postgres'
      const pool = pgPool || (isPg ? this._resolvePgPool() : null)
      if (!isPg || !pool || typeof pool.query !== 'function') {
        return this.backfillMissingCosts({ limit })
      }
      const cap = Math.max(1, Math.min(20000, Number(limit) || 4000))
      const res = await pool.query(PG_PRICE_ROWS + MISSING_PRICES + '$1', [cap])
      const rows = res?.rows || []
      if (!rows.length) return 0
      const batch = this._computeRepriceBatch(rows, { writeActualCost: true })
      const affected = await this._applyPgRepriceUpdatesAsync(pool, batch.updates, {
        writeActualCost: true,
        onlyNullPricing: true,
      })
      if (affected > 0) {
        // Every selected row is submitted for backfill. Rewind conservatively
        // if a concurrent writer won a row or a stored timestamp is invalid.
        let earliest = Infinity
        for (const row of rows) earliest = Math.min(earliest, Date.parse(row.created_at))
        const rewindIso = Number.isFinite(earliest) ? new Date(earliest).toISOString() : null
        await resetWatermarkBefore(pool, rewindIso).catch(() => {})
        markDashboardUsageDirty()
        if (invalidateCache) this.invalidateBillingCache()
        if (awaitAggregation) await runDashboardAggregation(pool).catch(() => {})
      }
      return batch.rows
    })().finally(() => {
      if (this._billingBackfillInflight === promise) {
        this._billingBackfillInflight = null
      }
    })
    this._billingBackfillInflight = promise
    return promise
  }

  _scheduleBillingBackfillAsync(cacheNow = Date.now()) {
    if (cacheNow - this._billingBackfillAt < BILLING_BACKFILL_INTERVAL_MS) return null
    if (this._billingBackfillInflight) return this._billingBackfillInflight
    if (this.db?.engine !== 'postgres') return null
    const pool = this._resolvePgPool()
    if (!pool || typeof pool.query !== 'function') return null
    this._billingBackfillAt = cacheNow
    const task = this.backfillMissingCostsAsync({ pgPool: pool }).catch(() => 0)
    return task
  }

  /**
   * Fill official cost on rows that predate the billing columns, re-pricing with the
   * stored completion tier or request tier / speed. Rows the pricer cannot price are marked 'unpriced'
   * (cost stays NULL) so they are never guessed at standard rates. Idempotent.
   * Only `pricing_model IS NULL` rows; those set actual_cost = total_cost × rate_multiplier.
   */
  backfillMissingCosts({ limit = 4000 } = {}) {
    const select = this.db.engine === 'postgres' ? PG_PRICE_ROWS : SQLITE_PRICE_ROWS
    const cap = Math.max(1, Math.min(20000, Number(limit) || 4000))
    const rows = this._priceStatement(select + MISSING_PRICES + '?').all(cap)
    return this._repriceRows(rows, { writeActualCost: true }).rows
  }

  /** Rewrite cost columns in [since, until] without changing actual charges. */
  repriceRange({ since, until } = {}) {
    const { cond, params } = timeCond(since, until)
    const pg = this.db.engine === 'postgres'
    const key = pg ? 'id' : 'rowid'
    const select = (pg ? PG_PRICE_ROWS : SQLITE_PRICE_ROWS) + ' ' + cond
    const order = ` ORDER BY ${key} LIMIT ${REPRICE_PAGE}`
    // Neither an empty ID nor zero is a lower bound for all valid stored keys.
    let rows = this._priceStatement(select + order).all(...params)
    let next
    const out = { rows: 0, changed: 0, still_unpriced: 0, delta_usd: 0 }
    while (rows.length) {
      const part = this._repriceRows(rows)
      out.rows += part.rows
      out.changed += part.changed
      out.still_unpriced += part.still_unpriced
      out.delta_usd += part.delta_usd
      if (rows.length < REPRICE_PAGE) break
      next ??= this._priceStatement(`${select} ${cond ? 'AND' : 'WHERE'} ${key} > ?${order}`)
      const last = rows.at(-1)
      rows = next.all(...params, pg ? last.id : last._rowid)
    }
    out.delta_usd = Math.round(out.delta_usd * 1e8) / 1e8
    if (out.rows) {
      this.invalidateBillingCache()
      const pool = pg && getPgPool()
      if (pool && isDbOpen() && this.db === getDb()) {
        const sinceIso = since ? new Date(since).toISOString() : null
        void resetWatermarkBefore(pool, sinceIso)
          .then(() => runDashboardAggregation(pool))
          .catch(() => {})
      }
    }
    return out
  }

  /**
   * Async non-blocking range reprice for PG using `(created_at, id)` composite
   * keyset pagination (matching `idx_usage_logs_created_id`) and id-sorted
   * `UNNEST` batch `UPDATE`, then rewinding the dashboard aggregation watermark
   * and triggering background re-aggregation so pre-aggregated stats stay fresh.
   */
  async repriceRangeAsync({ since, until, pgPool = null, awaitAggregation = false } = {}) {
    const isPg = this.db?.engine === 'postgres'
    const pool = pgPool || (isPg && isDbOpen() && this.db === getDb() ? getPgPool() : null)
    if (!isPg || !pool || typeof pool.query !== 'function') {
      return this.repriceRange({ since, until })
    }
    const sinceIso = since ? new Date(since).toISOString() : null
    const untilIso = until ? new Date(until).toISOString() : null
    const out = { rows: 0, changed: 0, still_unpriced: 0, delta_usd: 0 }
    let cursorCreatedAt = null
    let cursorId = null

    for (;;) {
      const clauses = []
      const params = []
      if (sinceIso) {
        params.push(sinceIso)
        clauses.push(`created_at >= $${params.length}`)
      }
      if (untilIso) {
        params.push(untilIso)
        clauses.push(`created_at <= $${params.length}`)
      }
      if (cursorCreatedAt !== null && cursorId !== null) {
        params.push(cursorCreatedAt, cursorId)
        clauses.push(`(created_at, id) < ($${params.length - 1}, $${params.length})`)
      }
      params.push(REPRICE_PAGE)
      const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
      const res = await pool.query(
        `
        ${PG_PRICE_ROWS}
        ${whereSql}
        ORDER BY created_at DESC, id DESC
        LIMIT $${params.length}
      `,
        params,
      )
      const rows = res.rows || []
      if (!rows.length) break

      const part = this._computeRepriceBatch(rows, { writeActualCost: false })
      if (part.updates.length) {
        await this._applyPgRepriceUpdatesAsync(pool, part.updates, { writeActualCost: false })
      }

      out.rows += part.rows
      out.changed += part.changed
      out.still_unpriced += part.still_unpriced
      out.delta_usd += part.delta_usd

      if (rows.length < REPRICE_PAGE) break
      const last = rows.at(-1)
      cursorCreatedAt = String(last.created_at)
      cursorId = String(last.id)
    }

    out.delta_usd = Math.round(out.delta_usd * 1e8) / 1e8
    if (out.changed > 0 || out.rows > 0) {
      await resetWatermarkBefore(pool, sinceIso).catch(() => {})
      this.invalidateBillingCache()
      if (awaitAggregation) {
        await runDashboardAggregation(pool).catch(() => {})
      } else {
        void runDashboardAggregation(pool).catch(() => {})
      }
    }
    return out
  }

  unpricedModels({ since } = {}) {
    const where = [`pricing_model = '${UNPRICED_MODEL}'`]
    const params = []
    if (since) {
      where.push('created_at >= ?')
      params.push(new Date(since).toISOString())
    }
    return this.db
      .prepare(`
      SELECT COALESCE(NULLIF(upstream_model, ''), NULLIF(model, ''), NULLIF(requested_model, ''), '') AS model,
             COUNT(*) AS requests,
             MAX(created_at) AS last_seen
      FROM usage_logs
      WHERE ${where.join(' AND ')}
      GROUP BY 1
      ORDER BY requests DESC, last_seen DESC
    `)
      .all(...params)
      .map((r) => ({
        model: r.model,
        requests: Number(r.requests || 0),
        last_seen: r.last_seen || null,
      }))
  }

  _costSelectSql(cond) {
    return `
      SELECT
        COUNT(*) AS requests,
        ${AMOUNT_SUMS},
        COALESCE(SUM(CASE WHEN pricing_model = '${UNPRICED_MODEL}' AND (${TOTAL_TOKENS_SQL}) > 0 THEN 1 ELSE 0 END), 0) AS unpriced
      FROM usage_logs ${cond}
    `
  }

  _formatCostSelectRow(row) {
    const out = {
      requests: Number(row?.requests || 0),
      ...costAmounts(row),
      unpriced: Number(row?.unpriced || 0),
    }
    return { ...out, ...cacheHitStats(out) }
  }

  _costSelect(cond, params) {
    const row = this.db.prepare(this._costSelectSql(cond)).get(...params)
    return this._formatCostSelectRow(row)
  }

  /** Official cost of one slot / credential over a fixed span (a closed quota window). */
  costBetween({ since, until, vmId = null, accountId = null } = {}) {
    const { cond, params } = filterCond({ since, until, vmId, accountId })
    return this._costSelect(cond, params)
  }

  _costByAccountSql({ cond, withLifetime = false }) {
    const vmIdExpr = canonicalUsageVmIdSql('vm_id', 'via')
    return `
      SELECT
        COALESCE(NULLIF(final_account_id, ''), NULLIF(account_id, ''), vm_id, '—') AS account_id,
        ${vmIdExpr} AS vm_id,
        ${withLifetime ? `${LIFETIME_ACCOUNT_SQL} AS lifetime_account_id,` : ''}
        COUNT(*) AS requests,
        ${BILLING_SLA_COUNTS},
        ${AMOUNT_SUMS},
        COALESCE(SUM(CASE WHEN pricing_model = '${UNPRICED_MODEL}' AND (${TOTAL_TOKENS_SQL}) > 0 THEN 1 ELSE 0 END), 0) AS unpriced
      FROM usage_logs ${cond}
      GROUP BY 1, 2${withLifetime ? ', 3' : ''}
      ORDER BY total_cost DESC
    `
  }

  _formatCostByAccountRows(rows, { withLifetime = false } = {}) {
    return (rows || []).map((r) => ({
      account_id: r.account_id,
      vm_id: withLifetime ? r.vm_id : r.vm_id || null,
      ...(withLifetime ? { lifetime_account_id: r.lifetime_account_id } : {}),
      ...readRollupBucket(r, ''),
    }))
  }

  costByAccount({ since = null, until = null, withLifetime = false } = {}) {
    const { cond, params } = timeCond(since, until)
    const rows = this.db.prepare(this._costByAccountSql({ cond, withLifetime })).all(...params)
    return this._formatCostByAccountRows(rows, { withLifetime })
  }

  /**
   * Official cost grouped by upstream model and billing band for one credential / slot.
   * service_tier is folded to fast / flex / other-raw (standard aliases → NULL);
   * speed is 'fast' or NULL. unpriced_requests counts rows left without an estimate.
   */
  costByModel({ vmId = null, accountId = null, since = null, until = null } = {}) {
    const { cond, params } = filterCond({ since, until, vmId, accountId })
    const rows = this.db
      .prepare(`
      SELECT COALESCE(NULLIF(upstream_model, ''), NULLIF(model, ''), NULLIF(requested_model, ''), '—') AS model,
             CASE
               WHEN COALESCE(subscription_billing_tier, completed_billing_tier, service_tier, '') IN ('', 'default', 'auto', 'standard') THEN NULL
               WHEN COALESCE(subscription_billing_tier, completed_billing_tier, service_tier) IN ('priority', 'fast') THEN 'fast'
               ELSE COALESCE(subscription_billing_tier, completed_billing_tier, service_tier)
             END AS service_tier,
             CASE WHEN speed = 'fast' THEN 'fast' ELSE NULL END AS speed,
             COALESCE(long_context, 0) AS long_context,
             COUNT(*) AS requests,
             SUM(CASE WHEN pricing_model = '${UNPRICED_MODEL}' THEN 1 ELSE 0 END) AS unpriced_requests,
             ${AMOUNT_SUMS}
      FROM usage_logs ${cond}
      GROUP BY 1, 2, 3, 4
      ORDER BY total_cost DESC, requests DESC
      LIMIT 24
    `)
      .all(...params)
    return rows.map((r) => ({
      model: r.model,
      service_tier: r.service_tier || null,
      speed: r.speed || null,
      long_context: Number(r.long_context || 0),
      requests: Number(r.requests || 0),
      unpriced_requests: Number(r.unpriced_requests || 0),
      ...costAmounts(r),
    }))
  }

  /**
   * Per-slot usage over the last `days` Shanghai calendar days (stats dialog).
   * Buckets are Shanghai days so the last bucket lines up with billingStats().today.
   * `models` / `endpoints` are ranked by request count and capped; `endpoints`
   * is the inbound request path (usage_logs keeps no separate upstream endpoint).
   */
  vmUsageStats({ vmId, days = 30 } = {}) {
    return this._usageWindow({
      vmId,
      days,
      rankExpr: "COALESCE(NULLIF(path, ''), '—')",
      rankKey: 'endpoints',
      rankLimit: 8,
    })
  }

  /** Same window as vmUsageStats, isolated to one managed key. Third rank is the VM. */
  keyUsageStats({ apiKeyId, days = 30 } = {}) {
    return this._usageWindow({
      apiKeyId,
      days,
      rankExpr: "COALESCE(NULLIF(vm_id, ''), '—')",
      rankKey: 'vms',
      rankLimit: 12,
    })
  }

  /**
   * One managed key's totals for nested periods ending now (GET /v1/me/usage),
   * read in one scan from the earliest `since`. `cost` is actual_cost, the
   * group-rated spend the key quota counts. Only client-facing columns.
   */
  keyUsagePeriods({ apiKeyId, periods = [] } = {}) {
    const list = periods
      .map((p) => ({ name: String(p.name), since: new Date(p.since).toISOString() }))
      .sort((a, b) => b.since.localeCompare(a.since))
    if (!apiKeyId || !list.length) return {}
    const bands = list.map((_, i) => `WHEN created_at >= ? THEN ${i}`).join(' ')
    const rows = this.db
      .prepare(`
      SELECT ${CLIENT_MODEL_SQL} AS model,
             CASE ${bands} END AS band,
             COUNT(*) AS requests,
             COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens,
             COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
             COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
             COALESCE(SUM(actual_cost), 0) AS cost
      FROM usage_logs
      WHERE api_key_id = ? AND created_at >= ?
      GROUP BY 1, 2
    `)
      .all(...list.map((p) => p.since), apiKeyId, list[list.length - 1].since)
    const out = {}
    list.forEach((period, i) => {
      const total = { since: period.since, ...emptyKeyUsage(), models: [] }
      const byModel = new Map()
      for (const row of rows) {
        if (Number(row.band) > i) continue
        addKeyUsage(total, row)
        const name = row.model ?? null
        if (!byModel.has(name)) byModel.set(name, { model: name, ...emptyKeyUsage() })
        addKeyUsage(byModel.get(name), row)
      }
      total.models = [...byModel.values()]
        .sort((a, b) => b.cost - a.cost || b.requests - a.requests)
        .slice(0, KEY_SELF_MODELS)
      out[period.name] = total
    })
    return out
  }

  /**
   * Newest rows of one managed key, keyset on (created_at, id) like the log
   * view. `before` is { created_at, id? }; without id it is a plain time bound.
   */
  keyRecentRequests({ apiKeyId, limit = 20, before = null } = {}) {
    if (!apiKeyId) return { items: [], has_more: false, next: null }
    const n = Math.max(1, Math.min(KEY_SELF_RECENT_MAX, Math.floor(Number(limit)) || 20))
    const where = ['api_key_id = ?']
    const params = [apiKeyId]
    if (before?.created_at && before.id) {
      // the leading bound lets idx_reqlog_key seek instead of skipping newer rows
      where.push('created_at <= ?', '(created_at < ? OR (created_at = ? AND id < ?))')
      params.push(before.created_at, before.created_at, before.created_at, before.id)
    } else if (before?.created_at) {
      where.push('created_at < ?')
      params.push(before.created_at)
    }
    const rows = this.db
      .prepare(`
      SELECT id, request_id, created_at, ${CLIENT_MODEL_SQL} AS model, status, error_code,
             input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, actual_cost, duration_ms
      FROM usage_logs
      WHERE ${where.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `)
      .all(...params, n + 1)
    const page = rows.slice(0, n)
    const last = page[page.length - 1]
    const hasMore = rows.length > n
    return { items: page, has_more: hasMore, next: hasMore ? { created_at: last.created_at, id: last.id } : null }
  }

  async keyUsagePeriodsAsync({ apiKeyId, periods = [] } = {}) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.keyUsagePeriods({ apiKeyId, periods })
    const list = periods
      .map((p) => ({ name: String(p.name), since: new Date(p.since).toISOString() }))
      .sort((a, b) => b.since.localeCompare(a.since))
    if (!apiKeyId || !list.length) return {}
    const params = []
    const bands = list
      .map((p, i) => {
        params.push(p.since)
        return `WHEN created_at >= $${params.length} THEN ${i}`
      })
      .join(' ')
    params.push(apiKeyId)
    const keyIdx = params.length
    params.push(list[list.length - 1].since)
    const earliestIdx = params.length
    const { rows } = await pgPool.query(
      `SELECT ${CLIENT_MODEL_SQL} AS model,
              CASE ${bands} END AS band,
              COUNT(*) AS requests,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
              COALESCE(SUM(actual_cost), 0) AS cost
       FROM usage_logs
       WHERE api_key_id = $${keyIdx} AND created_at >= $${earliestIdx}
       GROUP BY 1, 2`,
      params,
    )
    const out = {}
    list.forEach((period, i) => {
      const total = { since: period.since, ...emptyKeyUsage(), models: [] }
      const byModel = new Map()
      for (const row of rows) {
        if (Number(row.band) > i) continue
        addKeyUsage(total, row)
        const name = row.model ?? null
        if (!byModel.has(name)) byModel.set(name, { model: name, ...emptyKeyUsage() })
        addKeyUsage(byModel.get(name), row)
      }
      total.models = [...byModel.values()]
        .sort((a, b) => b.cost - a.cost || b.requests - a.requests)
        .slice(0, KEY_SELF_MODELS)
      out[period.name] = total
    })
    return out
  }

  async keyRecentRequestsAsync({ apiKeyId, limit = 20, before = null } = {}) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.keyRecentRequests({ apiKeyId, limit, before })
    if (!apiKeyId) return { items: [], has_more: false, next: null }
    const n = Math.max(1, Math.min(KEY_SELF_RECENT_MAX, Math.floor(Number(limit)) || 20))
    const params = [apiKeyId]
    const where = ['api_key_id = $1']
    if (before?.created_at && before.id) {
      params.push(before.created_at)
      const tsIdx = params.length
      params.push(before.id)
      const idIdx = params.length
      where.push(`created_at <= $${tsIdx}`, `(created_at < $${tsIdx} OR (created_at = $${tsIdx} AND id < $${idIdx}))`)
    } else if (before?.created_at) {
      params.push(before.created_at)
      where.push(`created_at < $${params.length}`)
    }
    params.push(n + 1)
    const { rows } = await pgPool.query(
      `SELECT id, request_id, created_at, ${CLIENT_MODEL_SQL} AS model, status, error_code,
              input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, actual_cost, duration_ms
       FROM usage_logs
       WHERE ${where.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length}`,
      params,
    )
    const page = rows.slice(0, n)
    const last = page[page.length - 1]
    const hasMore = rows.length > n
    return { items: page, has_more: hasMore, next: hasMore ? { created_at: last.created_at, id: last.id } : null }
  }

  _usageWindow({ vmId = null, apiKeyId = null, days = 30, rankExpr, rankKey, rankLimit = 8 } = {}) {
    const empty = { days: 0, since: null, history: [], models: [], [rankKey]: [] }
    if (!vmId && !apiKeyId) return empty
    const span = Math.max(1, Math.min(90, Math.floor(Number(days)) || 30))
    const since = new Date(Date.parse(shanghaiDayStartIso()) - (span - 1) * 86400_000).toISOString()
    const { cond, params } = filterCond({ since, vmId, apiKeyId })
    const history = this.db
      .prepare(`
      SELECT strftime('%Y-%m-%d', created_at, '+8 hours') AS day,
             COUNT(*) AS requests,
             SUM(CASE WHEN ${SLA_ERROR_PRED} THEN 1 ELSE 0 END) AS errors,
             ${TOKEN_SUMS},
             COALESCE(SUM(total_cost), 0) AS total_cost,
             COALESCE(SUM(duration_ms), 0) AS duration_ms_sum,
             SUM(CASE WHEN duration_ms IS NOT NULL THEN 1 ELSE 0 END) AS duration_n
      FROM usage_logs ${cond}
      GROUP BY day ORDER BY day
    `)
      .all(...params)
      .map((r) => ({
        day: r.day,
        requests: Number(r.requests || 0),
        errors: Number(r.errors || 0),
        input_tokens: Number(r.input_tokens || 0),
        output_tokens: Number(r.output_tokens || 0),
        cache_read_tokens: Number(r.cache_read_tokens || 0),
        cache_creation_tokens: Number(r.cache_creation_tokens || 0),
        prompt_tokens: Number(r.prompt_tokens || 0),
        total_cost: Number(r.total_cost || 0),
        duration_ms_sum: Number(r.duration_ms_sum || 0),
        duration_n: Number(r.duration_n || 0),
      }))
    const group = (expr, limit) =>
      this.db
        .prepare(`
      SELECT ${expr} AS name,
             COUNT(*) AS requests,
             COALESCE(SUM(${TOTAL_TOKENS_SQL}), 0) AS tokens,
             COALESCE(SUM(total_cost), 0) AS total_cost
      FROM usage_logs ${cond}
      GROUP BY name ORDER BY requests DESC, total_cost DESC LIMIT ${limit}
    `)
        .all(...params)
        .map((r) => ({
          name: r.name,
          requests: Number(r.requests || 0),
          tokens: Number(r.tokens || 0),
          total_cost: Number(r.total_cost || 0),
        }))
    return {
      days: span,
      since,
      history,
      models: group("COALESCE(NULLIF(upstream_model, ''), NULLIF(model, ''), NULLIF(requested_model, ''), '—')", 12),
      [rankKey]: group(rankExpr, rankLimit),
    }
  }

  _protocolEntryStatsSql() {
    // COALESCE: a bare `col = x` on NULL yields NULL, and `NOT NULL` drops the row.
    const block = `(
      COALESCE(error_code, '') = 'policy_blocked'
      OR COALESCE(via, '') IN ('hard-regex', 'jev', 'distill-detect', 'refusal-guard')
      OR COALESCE(final_state, '') IN ('policy_blocked', 'distill_blocked', 'refusal_guard', 'refusal_similar', 'refusal_device', 'refusal_session')
    )`
    const inference = `path IN ('/v1/messages', '/v1/responses', '/v1/chat/completions', '/v1/completions')`
    return `SELECT
       intercept,
       via,
       CASE WHEN ${block} AND COALESCE(intercept, '') = '' THEN error_message ELSE NULL END AS message,
       CASE WHEN ${block} THEN 1 ELSE 0 END AS blocked,
       CASE WHEN COALESCE(attempt_count, 0) > 0 THEN 1 ELSE 0 END AS hopped,
       CASE WHEN ${inference} AND NOT ${block} AND COALESCE(via, '') = 'warmup-intercept' THEN 1 ELSE 0 END AS warmup,
       COUNT(*) AS count,
           SUM(CASE WHEN ${inference}
                     AND NOT ${block}
                     AND COALESCE(attempt_count, 0) > 0
                     AND (
                       COALESCE(error_code, '') IN ('content_filter_refusal', 'refusal_guard')
                       OR COALESCE(stop_reason, '') = 'refusal'
                       OR COALESCE(final_state, '') = 'content_filter'
                     )
                THEN 1 ELSE 0 END) AS upstream_refusals
         FROM usage_logs
         WHERE created_at >= ?
       AND (${inference} OR ${block})
     GROUP BY 1, 2, 3, 4, 5, 6`
  }

  _formatProtocolEntryStats(since, rows) {
    let total = 0
    let blocked = 0
    let passed = 0
    let upstreamRefusals = 0
    const interceptRows = []
    for (const r of rows || []) {
      const count = Number(r?.count || 0)
      if (!count) continue
      const isBlocked = Number(r?.blocked) === 1
      const isWarmup = Number(r?.warmup) === 1
      total += count
      upstreamRefusals += Number(r?.upstream_refusals || 0)
      if (isBlocked) {
        blocked += count
        interceptRows.push(r)
      } else if (!isWarmup) {
        passed += count
        interceptRows.push(r)
      }
    }
    const folded = foldInterceptRows(interceptRows)
    return {
      since,
      total,
      blocked,
      passed,
      upstreamRefusals,
      blocks: folded.blocks,
      passes: folded.passes,
      routes: folded.routes,
    }
  }

  /**
   * Shanghai-day protocol gate: blocks, passes, and the words that blocked.
   * `total` is every inbound inference request (warmup answers included) plus
   * gate blocks on other paths, so each stage's share uses one denominator.
   */
  protocolEntryStats({ since = shanghaiDayStartIso() } = {}) {
    const rows = this.db.prepare(this._protocolEntryStatsSql()).all(since)
    return this._formatProtocolEntryStats(since, rows)
  }

  /**
   * Async variant of `protocolEntryStats`: prefers non-blocking `_readRowsAsync`
   * (`pgPool` on PostgreSQL or worker read pool on SQLite), falling back to the
   * synchronous `protocolEntryStats` when no async backend is active.
   */
  async protocolEntryStatsAsync(opts = {}) {
    const hasAsyncBackend =
      isDbOpen() &&
      this.db === getDb() &&
      ((this.db?.engine === 'postgres' && !!getPgPool()) || (this.db?.engine !== 'postgres' && usagePoolEnabled()))
    if (!hasAsyncBackend && this._readRowsAsync === UsageLogsRepo.prototype._readRowsAsync) {
      return this.protocolEntryStats(opts)
    }
    const { since = shanghaiDayStartIso() } = opts || {}
    const rows = await this._readRowsAsync(this._protocolEntryStatsSql(), [since])
    return this._formatProtocolEntryStats(since, rows)
  }

  /** Clear in-process billing snapshot cache and related DashboardCache namespaces. */
  invalidateBillingCache() {
    this._billingStatsCache.clear()
    this._billingStatsInflight = new Map()
    this._coverageMetaGen += 1
    this._coverageMetaCache = { schemaRow: undefined, originRow: null, prunedRow: null, fetchedAt: 0 }
    getCacheRuntime()
      .dashboard.invalidateNamespaces(['billing-stats', 'panel', 'stats', 'stats-filtered', 'overview', 'logs-summary'])
      .catch(() => {})
  }

  _cacheScope() {
    if (isDbOpen() && this.db === getDb()) {
      return this.db.engine === 'postgres' ? 'pg' : this.db[DB_INSTANCE_ID] || 'sqlite'
    }
    return this.db?.[DB_INSTANCE_ID] || 'isolated'
  }

  /**
   * A billing aggregate read with `jit = off` (Rust `BillingStats::compute`): the aligned rollup's
   * row estimate crosses `jit_*_above_cost`, and PostgreSQL then spends far longer LLVM-compiling
   * the plan than running it. JIT is decided after planning, so rows and sums are unchanged.
   * `SET LOCAL` needs its own client in a read-only transaction; it never leaks into the pool.
   * `sql` is PostgreSQL text with `$n` placeholders (or SQLite text when `translate` is set).
   */
  async _readHeavyRowsAsync(pgPool, sql, params = [], { translate = false } = {}) {
    let text = sql
    if (translate) {
      const translated = translateSqliteToPg(sql)
      if (translated.special?.kind === 'noop') return []
      if (translated.special?.kind === 'static') return translated.special.rows
      text = translated.sql
    }
    const values = translate ? sanitizePgParams(params) : params
    if (typeof pgPool?.connect !== 'function') return (await pgPool.query(text, values)).rows
    const client = await pgPool.connect()
    try {
      await client.query('BEGIN READ ONLY')
      await client.query('SET LOCAL jit = off')
      const res = await client.query(text, values)
      await client.query('COMMIT')
      return res.rows
    } catch (err) {
      try {
        await client.query('ROLLBACK')
      } catch {}
      throw err
    } finally {
      client.release?.()
    }
  }

  async _readRowsAsync(sql, params = []) {
    if (this.db?.engine === 'postgres') {
      const pgPool = this._resolvePgPool()
      if (pgPool) {
        const translated = translateSqliteToPg(sql)
        if (translated.special?.kind === 'noop') return []
        if (translated.special?.kind === 'static') return translated.special.rows
        const res = await pgPool.query(translated.sql, sanitizePgParams(params))
        return res.rows
      }
    } else if (isDbOpen() && this.db === getDb() && usagePoolEnabled()) {
      try {
        return await readAll(sql, params)
      } catch {}
    }
    return this.db.prepare(sql).all(...params)
  }

  async _readRowAsync(sql, params = []) {
    const rows = await this._readRowsAsync(sql, params)
    return rows?.[0] || null
  }

  /** Official-standard totals: all-time + Shanghai calendar today + per account. */
  billingStats(opts = {}) {
    return this._billingStats(opts, true)
  }

  /** Same cached snapshot without historical cost writes (read-only workers). */
  billingStatsReadOnly(opts = {}) {
    return this._billingStats(opts, false)
  }

  maintainBillingCosts(now = Date.now()) {
    if (now - this._billingBackfillAt < BILLING_BACKFILL_INTERVAL_MS) return
    this._billingBackfillAt = now
    try {
      this.backfillMissingCosts()
    } catch {}
  }

  _billingStats(opts, maintain) {
    const cacheNow = Date.now()
    const cacheable = !this.db.isTransaction && !Object.hasOwn(opts, 'now') && opts.bypass !== true
    const { windows, todayStart, now, key } = billingScope(cacheNow, opts, cacheable)
    const cached = cacheable && cachedBill(this._billingStatsCache, key, now, cacheNow)
    if (cached) return cached

    // Historical cost repair is maintenance, not part of rendering a panel.
    // Limit it independently so several panel endpoints cannot repeat the same
    // synchronous scan in a single refresh.
    if (maintain) this.maintainBillingCosts(cacheNow)

    const value = this._computeBillingStats({ windows, now, todayStart, cacheable })
    // A later scope may reuse an older base, but cannot extend its lifetime.
    if (cacheable) rememberBill(this._billingStatsCache, key, value, now, this._billingStatsCache.get(BILLING_HEALTH_KEY)?.expires_at)
    return value
  }

  /**
   * Non-blocking async billingStats with DashboardCache SWR (15s fresh / 60s hard TTL)
   * in a dedicated `billing-stats` namespace (isolated from routine `panel` metadata
   * invalidations like `accounts`/`settings`/`credential_lifecycles`) plus in-process
   * singleflight coalescing (even under `bypass=true` refresh storms).
   */
  async billingStatsAsync(opts = {}) {
    const { bypass = false } = opts
    const cacheable = !Object.hasOwn(opts, 'now')
    const { windows, todayStart, now, key } = billingScope(Date.now(), opts, cacheable)
    // Capture the current group before a dashboard loader can be deferred.
    // Invalidation detaches it, including queued and unfinished reads.
    const pending = this._billingStatsInflight
    const inflightKey = cacheable ? `${this._cacheScope()}:${key}` : null
    const runSingleflightLoad = () => {
      const existing = cacheable ? pending.get(inflightKey) : null
      if (existing) return existing
      const promise = (async () => {
        // Trigger historical NULL-pricing repair off the synchronous GET path via detached
        // singleflight async PG update (zero Atomics.wait / zero added GET latency).
        void this._scheduleBillingBackfillAsync(Date.now())
        const value = await this._computeBillingStatsAsync({ windows, now, todayStart, bypass })
        if (cacheable && pending === this._billingStatsInflight) rememberBill(this._billingStatsCache, key, value, now)
        return value
      })().finally(() => {
        if (cacheable && pending.get(inflightKey) === promise) pending.delete(inflightKey)
      })
      if (cacheable) pending.set(inflightKey, promise)
      return promise
    }
    if (!cacheable) return runSingleflightLoad()
    const dashboard = getCacheRuntime().dashboard
    if (!dashboard?.cache?.enabled) {
      return (!bypass && cachedBill(this._billingStatsCache, key, now)) || runSingleflightLoad()
    }
    return dashboard.getOrSetSWR(
      'billing-stats',
      { ep: 'billing-stats', scope: this._cacheScope(), winKey: key },
      runSingleflightLoad,
      { freshTtlMs: 15_000, ttlMs: 60_000, bypass },
    )
  }

  _billingRollupQuery({ accountWindows, todayStart, fiveHStart, sevenDStart, now, windows = billingWindows(accountWindows, now) }) {
    const aligned = windows !== null
    const win = buildAlignedWindowJoins(windows, { fiveHStart, sevenDStart })
    const wantFable = aligned && win.wantFable

    const winCteSql = win.ctes.length ? `${win.ctes.join(',\n      ')},\n      ` : ''
    // OFFSET 0 evaluates each projection once without a second wide spool.
    // Keep the JIT barrier for plans with distinct account and VM overrides.
    // One text-array key preserves all three nullable identifiers and lets
    // PostgreSQL hash the small number of observed groups without a full sort.
    const sql = `
      WITH ${winCteSql}base AS (
        ${billingSource(wantFable)}
        OFFSET 0
      ),
      scoped AS ${win.overrides ? 'MATERIALIZED ' : ''}(
        SELECT
          ARRAY[base.account_id, base.vm_id, base.lifetime_account_id] AS ids,
          ${windowColumns(win, wantFable, 'CAST(? AS TEXT)')}
        OFFSET 0
      )
      ${rawBillingProjection(aligned, wantFable)}
    `
    const params = [...win.cteParams, todayStart, ...win.w5Params, ...win.w7Params]
    return { sql, params, wantFable }
  }

  /**
   * Native PostgreSQL 18 billing rollup backed by `usage_dashboard_hourly_accounts`
   * for ALL sealed whole-hour UTC buckets (including pre-prune archived hours so 7-day
   * `usage_logs` retention never hides historical account spend), plus narrow `usage_logs`
   * range scans ONLY for:
   *   1. Tail slice `[floorHour(watermark), +inf)`.
   *   2. Surviving mid-hour prune head slice `(-inf, min(ceilHour(pruned_through), sealedHour))`
   *      counted ONLY toward `lifetime_accounts` (preventing double-counting with
   *      `account_lifetime_usage_archive` while preserving the full pre-prune sealed bucket in
   *      `accounts[]` / `total`).
   *   3. Partial UTC hours containing non-whole-hour window boundaries (`reset_5h`,
   *      `reset_7d`, `reset_7d_oi`, rolling `5h`/`7d`, or `todayStart`) at or after
   *      `ceilHour(pruned_through)`, plus any unpruned sealed hour with `has_negative = 1`
   *      when `aligned = true` (preserving exact per-row `GREATEST(col, 0)` clamping).
   *   4. Legacy Fable classifications affecting a requested window or outcome group.
   *
   * Preserves #3285 `VALUES ... AS MATERIALIZED` hash joins and `scoped AS MATERIALIZED`
   * with `FILTER (WHERE ...)` so PG18 LLVM JIT never explodes at 120+ windows.
   */
  _billingRollupFromAccountAggQuery({
    accountWindows = null,
    todayStart,
    fiveHStart,
    sevenDStart,
    now,
    windows = billingWindows(accountWindows, now),
    sealedHourMs,
    prunedThroughMs = null,
    checkPreheader = true,
  }) {
    if (!Number.isFinite(sealedHourMs)) return null
    const unprunedHourMs = prunedThroughMs != null ? Math.ceil(prunedThroughMs / ROLLUP_HOUR_MS) * ROLLUP_HOUR_MS : null

    const aligned = windows !== null
    const params = []
    const addParam = (val) => {
      params.push(val)
      return `$${params.length}`
    }

    const win = buildAlignedWindowJoins(windows, { fiveHStart, sevenDStart, pgNative: true, params })
    const wantFable = aligned && win.wantFable

    const minRollupMs = unprunedHourMs ?? -Infinity
    const splitSet = new Set()
    const candidateMs = [
      Date.parse(todayStart),
      Date.parse(fiveHStart),
      Date.parse(sevenDStart),
      ...win.boundaryInstantsMs,
    ]
    for (const ms of candidateMs) {
      if (!Number.isFinite(ms)) continue
      if (((ms % ROLLUP_HOUR_MS) + ROLLUP_HOUR_MS) % ROLLUP_HOUR_MS === 0) continue
      const h = Math.floor(ms / ROLLUP_HOUR_MS) * ROLLUP_HOUR_MS
      if (h >= minRollupMs && h < sealedHourMs) splitSet.add(h)
    }
    const splitHourIsos = [...splitSet].sort((a, b) => a - b).map((h) => new Date(h).toISOString())

    const sealedHourIso = new Date(sealedHourMs).toISOString()
    const unprunedHourIso = unprunedHourMs != null ? new Date(unprunedHourMs).toISOString() : null
    const headUpperIso = unprunedHourMs != null ? new Date(Math.min(unprunedHourMs, sealedHourMs)).toISOString() : null
    // Separate text vs timestamptz parameters prevent PG 42P08 parameter type deduction conflicts.
    const sealedTsPh = `${addParam(sealedHourIso)}::timestamptz`
    const sealedTextPh = `${addParam(sealedHourIso)}::text`
    const unprunedTsPh = unprunedHourIso ? `${addParam(unprunedHourIso)}::timestamptz` : null
    const headUpperTextPh = headUpperIso ? `${addParam(headUpperIso)}::text` : null
    const todayTextPh = `CAST(${addParam(todayStart)} AS TEXT)`

    const ctes = [...win.ctes]
    const sealedRange = `created_at < ${sealedTextPh}${headUpperTextPh ? ' AND created_at >= ' + headUpperTextPh : ''}`
    const needSplitCte = splitHourIsos.length > 0 || aligned
    const repairLegacy = wantFable || checkPreheader
    // A legacy writer may have used a different Fable flag. Revisit those
    // hours only when the flag matters for a window or a count correction.
    if (repairLegacy) {
      const match = []
      if (wantFable) match.push(`created_at >= ${addParam(new Date(win.earliestFableMs).toISOString())}::text`)
      if (checkPreheader) match.push(OUTCOME_CANDIDATES_SQL)
      ctes.push(`legacy_hours AS MATERIALIZED (SELECT DISTINCT date_trunc('hour', created_at::timestamptz, 'UTC') AS b
        FROM usage_logs WHERE ${LEGACY_FABLE_FALLBACK_SQL} AND (${match.join(' OR ')})
          AND ${sealedRange} AND ${VALID_ISO_TS_SQL} AND pg_input_is_valid(created_at, 'timestamptz'))`)
    }
    const winJoinSql = win.joins.length ? `\n        ${win.joins.join('\n        ')}` : ''
    if (needSplitCte) {
      ctes.push(
        ...buildSplitCtes({
          splitHoursPh: splitHourIsos.length > 0 ? addParam(splitHourIsos) : null,
          negative: aligned,
          sealedTsPh,
          unprunedTsPh,
          winJoinSql,
          bounds: [todayTextPh, win.w5Expr, win.w7Expr, win.wfExpr],
          repairLegacy,
        }),
      )
    }

    const rollupConds = [`r.bucket_start < ${sealedTsPh}`]
    if (needSplitCte) rollupConds.push(SPLIT_KEY_ANTI_JOIN_SQL)

    if (repairLegacy) rollupConds.push('NOT EXISTS (SELECT 1 FROM legacy_hours lh WHERE lh.b = r.bucket_start)')
    const rawSelect = (where, options) => billingSource(wantFable, where, options)

    // Older writers skipped failures before headers. For a sealed group, the
    // gap between requests and outcomes is neutral rows plus omitted failures.
    // The partial index is a superset of neutral rows and pre-header errors.
    // Limit repairs to observed failures, leaving fully classified groups intact.
    if (checkPreheader) ctes.push(`outcome_gaps AS (
      SELECT date_trunc('hour', u.created_at::timestamptz, 'UTC') AS bucket_start,
        COALESCE(NULLIF(u.final_account_id, ''), NULLIF(u.account_id, ''), u.vm_id, '—') AS account_id,
        COALESCE(${canonicalUsageVmIdSql('u.vm_id', 'u.via')}, '') AS vm_id,
        COALESCE(${LIFETIME_ACCOUNT_SQL}, '') AS lifetime_account_id,
        CASE WHEN ${FABLE_PRED_SQL} THEN 1 ELSE 0 END AS is_fable,
        COUNT(*) FILTER (WHERE u.status IS NULL AND ${SLA_ERROR_PRED}) AS preheader,
        COUNT(*) FILTER (WHERE (${SLA_SUCCESS_PRED} OR ${SLA_ERROR_PRED}) IS NOT TRUE) AS neutral
      FROM usage_logs u
      WHERE ${OUTCOME_CANDIDATES_SQL} AND ${sealedRange}
        AND ${VALID_ISO_TS_SQL} AND pg_input_is_valid(created_at, 'timestamptz')
      GROUP BY 1, 2, 3, 4, 5
    )`)
    const baseBranches = [
      `
        SELECT
          r.account_id,
          NULLIF(r.vm_id, '') AS vm_id,
          NULLIF(r.lifetime_account_id, '') AS lifetime_account_id,
          to_char(r.bucket_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
          1 AS valid_ts,
          TRUE AS in_all,
          ${unprunedTsPh ? `(r.bucket_start >= ${unprunedTsPh})` : 'TRUE'} AS in_lifetime,
          r.total_requests::bigint AS req_count,
          r.sla_success::bigint AS is_success,
          r.sla_errors${checkPreheader ? ` + CASE WHEN g.preheader > 0
            THEN LEAST(g.preheader, GREATEST(0, r.total_requests - r.sla_success - r.sla_errors - g.neutral))
            ELSE 0 END` : ''} AS is_error,
          r.unpriced::bigint AS is_unpriced,
          ${wantFable ? 'r.is_fable::int AS is_fable,' : ''}
          ${HOURLY_AMOUNTS}
        FROM usage_dashboard_hourly_accounts r
        ${checkPreheader ? 'LEFT JOIN outcome_gaps g USING (bucket_start, account_id, vm_id, lifetime_account_id, is_fable)' : ''}
        WHERE ${rollupConds.join(' AND ')}`,
    ]
    if (needSplitCte) {
      // Only the raw rows of the replaced `(hour, account, vm, lifetime, fable)` tuples, read
      // through `idx_reqlog_vm (vm_id, created_at)` per replaced (hour, slot).
      for (const [from, vmPred] of [
        ['split_hours sh', 'u.vm_id = ANY(sh.vm_ids)'],
        ['split_hours_novm sh', "(u.vm_id IS NULL OR u.vm_id = '')"],
      ]) {
        baseBranches.push(`
        SELECT s.*
        FROM ${from}
        CROSS JOIN LATERAL (${rawSelect(`u.created_at >= sh.lo_iso AND u.created_at < sh.hi_iso AND ${vmPred} AND ${SPLIT_KEY_MATCH_SQL}`)}
        ) s`)
      }
    }
    // A legacy Fable flag can change the tuple key. Replace the whole affected hour once.
    if (repairLegacy) baseBranches.push(`
      SELECT s.* FROM legacy_hours lh
      CROSS JOIN LATERAL (${rawSelect(`u.created_at >= ${hourIsoSql('lh.b')} AND u.created_at < ${hourIsoSql("(lh.b + INTERVAL '1 hour')")}`)}) s`)
    baseBranches.push(rawSelect(`u.created_at >= ${sealedTextPh}`))
    if (headUpperTextPh) {
      baseBranches.push(rawSelect(`u.created_at < ${headUpperTextPh}`, { inAll: false }))
    }

    const ctePrefix = ctes.length ? `${ctes.join(',\n      ')},\n      ` : ''
    // Keep the JIT barrier for joined per-account rules. Unaligned
    // windows can consume the projection without a second wide spool.
    const sql = `
      WITH ${ctePrefix}base AS (${baseBranches.join('\n        UNION ALL\n        ')}
      ),
      scoped AS ${win.joins.length ? 'MATERIALIZED ' : ''}(
        SELECT
          base.account_id,
          base.vm_id,
          base.lifetime_account_id,
          base.in_all,
          base.in_lifetime,
          base.req_count,
          ${windowColumns(win, wantFable, todayTextPh, true)}
        OFFSET 0
      )
      ${hourlyBillingProjection(aligned, wantFable)}
    `
    // The omission can only exist in a group with an unclassified request.
    // Check for pre-header failures under the same statement snapshot, and
    // skip that index lookup entirely if the counts already partition the group.
    const statement = checkPreheader ? sql : `SELECT result.*,
      CASE WHEN all_requests > all_success + all_errors THEN EXISTS (
        SELECT 1 FROM usage_logs WHERE status IS NULL AND ${SLA_ERROR_PRED} AND ${sealedRange}
      ) ELSE FALSE END AS recheck_outcomes
      FROM (${sql}) AS result`
    return { sql: statement, params, wantFable, splitHours: splitHourIsos.length }
  }

  async _readAccountRollup(pool, options, query) {
    const rows = await this._readHeavyRowsAsync(pool, query.sql, query.params)
    if (options.checkPreheader || !rows.some(row => row.recheck_outcomes !== false)) return rows
    // Keep only a temporary preference for the complete query. Never reuse
    // the probe's amounts, totals or row set after a possible undercount.
    this._preferFullRollupUntil = performance.now() + FULL_ROLLUP_RECHECK_MS
    const full = this._billingRollupFromAccountAggQuery({ ...options, checkPreheader: true })
    return this._readHeavyRowsAsync(pool, full.sql, full.params)
  }

  _unpackBillingRollupRows(rows, { aligned = false, wantFable = false } = {}) {
    const keyOf = (a) => a.account_id + '\0' + (a.vm_id || '')
    const allAccountRows = []
    const todayById = new Map()
    const fiveById = new Map()
    const sevenById = new Map()
    const fableById = wantFable ? new Map() : null

    const options = { roundCosts: aligned, emptyWithoutPrompt: aligned }
    const addWindow = (buckets, key, row, prefix) => {
      const current = buckets.get(key)
      const part = readRollupBucket(row, prefix, options)
      if (current) mergeCostBucketPair(current, part, options)
      else buckets.set(key, part)
    }
    for (const r of rows || []) {
      const baseId = {
        account_id: r.account_id,
        vm_id: r.vm_id || null,
      }
      const key = keyOf(baseId)
      const allBucket = readRollupBucket(r, 'all')
      const hasLifetimeSplit = r.lifetime_requests != null
      allAccountRows.push({
        ...baseId,
        lifetime_account_id: r.lifetime_account_id,
        ...(hasLifetimeSplit
          ? {
              _has_lifetime_split: true,
              _lifetime_requests: Number(r.lifetime_requests || 0),
              _lifetime_cost: Number(r.lifetime_total_cost || 0),
              _lifetime_tokens: Number(r.lifetime_total_tokens || 0),
            }
          : {}),
        ...allBucket,
      })

      const todayBucket = readRollupBucket(r, 'today')
      if (todayBucket.requests > 0) {
        const prior = todayById.get(key)
        if (prior) mergeCostBucketPair(prior, todayBucket)
        else todayById.set(key, { ...baseId, ...todayBucket })
      }

      addWindow(fiveById, key, r, 'w5')
      addWindow(sevenById, key, r, 'w7')
      if (fableById) {
        // This window rounds the accumulated value, not each SQL partial.
        const total = mergeCostBucketPair(fableById.get(key), readRollupBucket(r, 'wf'))
        total.total_cost = round8(total.total_cost)
        fableById.set(key, total)
      }
    }

    const accountsToday = [...todayById.values()]
    const rollingTotal = (byId) => {
      const sum = { ...emptyCostBucket(), prompt_tokens: 0, unpriced: 0 }
      for (const bucket of byId.values()) mergeCostBucketPair(sum, bucket)
      return { ...sum, ...cacheHitStats(sum) }
    }
    const window5hFallback = aligned ? null : rollingTotal(fiveById)
    const window7dFallback = aligned ? null : rollingTotal(sevenById)
    return { allAccountRows, accountsToday, fiveById, sevenById, fableById, window5hFallback, window7dFallback }
  }

  _assembleBillingStats({
    windows,
    todayStart,
    fiveHStart,
    sevenDStart,
    lifetimeRows,
    allAccountRows,
    accountsToday,
    events,
    fiveById,
    sevenById,
    fableById = null,
    health,
    window5hFallback,
    window7dFallback,
    coverage,
  }) {
    const keyOf = (a) => a.account_id + '\0' + (a.vm_id || '')
    const bySlot = new Map()
    const lifetime = new Map(lifetimeRows.map(row => [row.account_id, {
      account_id: row.account_id,
      total_cost: Number(row.total_cost || 0),
      total_tokens: Number(row.total_tokens || 0),
    }]))
    for (const {
      lifetime_account_id,
      _has_lifetime_split,
      _lifetime_requests,
      _lifetime_cost,
      _lifetime_tokens,
      account_id, vm_id, ...costs
    } of allAccountRows) {
      if (lifetime_account_id && (!_has_lifetime_split || _lifetime_requests > 0)) {
        const previous = lifetime.get(lifetime_account_id)
        lifetime.set(lifetime_account_id, {
          account_id: lifetime_account_id,
          total_cost: (previous?.total_cost || 0) + (_has_lifetime_split ? _lifetime_cost : costs.total_cost),
          total_tokens: (previous?.total_tokens || 0) + (_has_lifetime_split ? _lifetime_tokens : totalTokens(costs)),
        })
      }
      if (_has_lifetime_split && costs.requests <= 0 && costs.total_cost === 0) continue
      // Preserve SQL NULL and empty slot groups while folding lifetime splits.
      const key = JSON.stringify([account_id, vm_id])
      const previous = bySlot.get(key)
      if (previous) mergeCostBucketPair(previous, costs)
      else bySlot.set(key, { account_id, ...costs, vm_id: vm_id || null })
    }
    const accountsTotal = [...bySlot.values()].sort((left, right) => right.total_cost - left.total_cost)
    const total = summarizeCostBuckets(accountsTotal)
    const today = summarizeCostBuckets(accountsToday)
    const todayById = new Map(accountsToday.map((a) => [keyOf(a), a]))
    const aligned = windows !== null
    const useSqlAligned = aligned && events == null
    const eventsByKey = aligned && !useSqlAligned ? groupCostEvents(events) : null
    const findWindow = aligned ? indexAccountWindows(windows) : null
    const rolling5h = Date.parse(fiveHStart), rolling7d = Date.parse(sevenDStart)
    const accounts = accountsTotal.map((a) => {
      const k = keyOf(a)
      const t = todayById.get(k) || emptyCostBucket()
      const win = findWindow?.(a)
      const since5 = win?.since5h ?? rolling5h
      const since7 = win?.since7d ?? rolling7d
      const w = useSqlAligned
        ? fiveById?.get(k) || { ...emptyCostBucket(), unpriced: 0 }
        : aligned
          ? bucketEventsSince(eventsByKey.get(k) || [], since5)
          : fiveById.get(k) || emptyCostBucket()
      const w7 = useSqlAligned
        ? sevenById?.get(k) || { ...emptyCostBucket(), unpriced: 0 }
        : aligned
          ? bucketEventsSince(eventsByKey.get(k) || [], since7)
          : sevenById.get(k) || emptyCostBucket()
      let window_fable = null
      if (win?.sinceFable !== undefined) {
        const sinceFable = win.sinceFable ?? rolling7d
        const fable = useSqlAligned
          ? fableById?.get(k) || { ...emptyCostBucket(), unpriced: 0 }
          : bucketEventsSince(eventsByKey.get(k) || [], sinceFable, isFableRow)
        window_fable = {
          cost: Number(fable.total_cost || 0),
          tokens: totalTokens(fable),
          requests: Number(fable.requests || 0),
          unpriced: Number(fable.unpriced || 0),
          start: new Date(sinceFable).toISOString(),
        }
      }
      return {
        ...a,
        today: { ...t },
        window_5h: { ...w },
        window_7d: { ...w7 },
        today_cost: Number(t.total_cost || 0),
        today_requests: Number(t.requests || 0),
        today_input_tokens: Number(t.input_tokens || 0),
        today_output_tokens: Number(t.output_tokens || 0),
        today_cache_read_tokens: Number(t.cache_read_tokens || 0),
        today_cache_creation_tokens: Number(t.cache_creation_tokens || 0),
        today_input_cost: Number(t.input_cost || 0),
        today_output_cost: Number(t.output_cost || 0),
        today_cache_cost: Number(t.cache_read_cost || 0) + Number(t.cache_creation_cost || 0),
        window_5h_cost: Number(w.total_cost || 0),
        window_5h_requests: Number(w.requests || 0),
        window_5h_tokens: totalTokens(w),
        window_5h_unpriced: Number(w.unpriced || 0),
        window_5h_input_tokens: Number(w.input_tokens || 0),
        window_5h_output_tokens: Number(w.output_tokens || 0),
        window_5h_cache_read_tokens: Number(w.cache_read_tokens || 0),
        window_5h_cache_creation_tokens: Number(w.cache_creation_tokens || 0),
        window_5h_input_cost: Number(w.input_cost || 0),
        window_5h_output_cost: Number(w.output_cost || 0),
        window_5h_cache_cost: Number(w.cache_read_cost || 0) + Number(w.cache_creation_cost || 0),
        window_5h_start: aligned ? new Date(since5).toISOString() : fiveHStart,
        window_7d_cost: Number(w7.total_cost || 0),
        window_7d_requests: Number(w7.requests || 0),
        window_7d_success: Number(w7.success || 0),
        window_7d_errors: Number(w7.errors || 0),
        window_7d_tokens: totalTokens(w7),
        window_7d_unpriced: Number(w7.unpriced || 0),
        window_7d_start: aligned ? new Date(since7).toISOString() : sevenDStart,
        window_fable,
        health_24h: health.get(k) || null,
      }
    })
    const window5h = aligned ? summarizeCostBuckets(accounts.map((a) => a.window_5h)) : window5hFallback
    const window7d = aligned ? summarizeCostBuckets(accounts.map((a) => a.window_7d)) : window7dFallback
    return {
      source: 'anthropic-official',
      currency: 'USD',
      today_start: todayStart,
      log_coverage_start: coverage,
      window_5h_start: aligned
        ? accounts.reduce((min, a) => (!min || a.window_5h_start < min ? a.window_5h_start : min), fiveHStart)
        : fiveHStart,
      window_7d_start: aligned
        ? accounts.reduce((min, a) => (!min || a.window_7d_start < min ? a.window_7d_start : min), sevenDStart)
        : sevenDStart,
      today,
      window_5h: window5h,
      window_7d: window7d,
      total,
      accounts,
      lifetime_accounts: [...lifetime.values()],
    }
  }

  _eventsSinceForWindows(windows, sevenDStart) {
    let earliest = Date.parse(sevenDStart)
    for (const win of windows) {
      for (const start of [win.since5h, win.since7d, win.sinceFable]) {
        if (start != null && start < earliest) earliest = start
      }
    }
    return new Date(earliest).toISOString()
  }

  _computeBillingStats({ accountWindows, now = Date.now(), todayStart = shanghaiDayStartIso(),
    windows = billingWindows(accountWindows, now), cacheable = false } = {}) {
    const fiveHStart = new Date(now - WINDOW_5H_MS).toISOString()
    const sevenDStart = new Date(now - WINDOW_7D_MS).toISOString()
    const lifetimeRows = this.db
      .prepare('SELECT account_id, total_cost, total_tokens FROM account_lifetime_usage_archive')
      .all()

    let periods
    if (!windows || windows.length <= MAX_INLINE_ALIGNED_WINDOWS) {
      const rollup = this._billingRollupQuery({ windows, todayStart, fiveHStart, sevenDStart })
      const rawRollupRows = this.db.prepare(rollup.sql).all(...rollup.params)
      periods = this._unpackBillingRollupRows(rawRollupRows, { aligned: windows !== null, wantFable: rollup.wantFable })
    } else {
      periods = {
        allAccountRows: this.costByAccount({ withLifetime: true }),
        accountsToday: this.costByAccount({ since: todayStart }),
        events: this._costEventsSince(this._eventsSinceForWindows(windows, sevenDStart)),
      }
    }

    // This 24-hour chart has no account-window filter. All sync panel scopes
    // share its lifetime and are evicted together by invalidateBillingCache.
    const shared = cacheable && cachedBill(this._billingStatsCache, BILLING_HEALTH_KEY, now)
    const health = shared || this.healthBuckets({ now })
    if (cacheable && !shared) rememberBill(this._billingStatsCache, BILLING_HEALTH_KEY, health, now)
    const coverage = this.logCoverageStart()
    return this._assembleBillingStats({ windows, todayStart, fiveHStart, sevenDStart, lifetimeRows, health, coverage, ...periods })
  }

  async _computeBillingStatsAsync({ accountWindows, now = Date.now(), todayStart = shanghaiDayStartIso(),
    windows = billingWindows(accountWindows, now), bypass = false } = {}) {
    const fiveHStart = new Date(now - WINDOW_5H_MS).toISOString()
    const sevenDStart = new Date(now - WINDOW_7D_MS).toISOString()
    const aligned = windows !== null
    const useSqlRollup = !aligned || windows.length <= MAX_INLINE_ALIGNED_WINDOWS
    const slots = 48
    const slotMin = 30
    const slotMs = slotMin * 60_000
    const healthStart = now - slots * slotMs
    const healthQuery = this._healthBucketsGroupedQuery({ now, slots, slotMin, vmId: null })
    const metaNow = Date.now()
    const metaGen = this._coverageMetaGen
    const metaFresh =
      !bypass && this._coverageMetaCache.fetchedAt > 0 && metaNow - this._coverageMetaCache.fetchedAt < 60_000
    const needSchema =
      bypass || this._coverageMetaCache.schemaRow === undefined || !this._coverageMetaCache.schemaRow?.t
    const readOriginRow = () =>
      metaFresh
        ? Promise.resolve(this._coverageMetaCache.originRow)
        : this._readRowAsync('SELECT value FROM settings WHERE key = ?', [DB_CREATED_AT_KEY])
    const readSchemaRow = () =>
      !needSchema
        ? Promise.resolve(this._coverageMetaCache.schemaRow)
        : this._readRowAsync("SELECT MIN(applied_at) AS t FROM schema_migrations WHERE version = '001'")
    const readPrunedRow = () =>
      metaFresh
        ? Promise.resolve(this._coverageMetaCache.prunedRow)
        : this._readRowAsync('SELECT value FROM settings WHERE key = ?', [PRUNED_THROUGH_KEY])

    let readPeriods
    const pgPool = this.db?.engine === 'postgres' ? this._resolvePgPool() : null
    const readHeavy = (sql, params) => pgPool
      ? this._readHeavyRowsAsync(pgPool, sql, params, { translate: true })
      : this._readRowsAsync(sql, params)
    if (useSqlRollup) {
      const preferFull = this._preferFullRollupUntil > performance.now()
      const rollupState = pgPool ? await readDashboardRollupStateAsync(pgPool, { billing: !preferFull }) : null
      const options = {
        windows, todayStart, fiveHStart, sevenDStart,
        sealedHourMs: rollupState?.sealedHourMs, prunedThroughMs: rollupState?.prunedThroughMs,
        checkPreheader: preferFull || rollupState?.recentGaps === true,
      }
      const aggRollup = pgPool && rollupState?.ready
        ? this._billingRollupFromAccountAggQuery(options) : null
      const rollup = aggRollup || this._billingRollupQuery(options)
      readPeriods = async () => {
        const rows = aggRollup ? await this._readAccountRollup(pgPool, options, rollup)
          : await readHeavy(rollup.sql, rollup.params)
        return this._unpackBillingRollupRows(rows, { aligned, wantFable: rollup.wantFable })
      }
    } else {
      readPeriods = async () => {
        const todayCond = timeCond(todayStart, null)
        const [all, today, events] = await Promise.all([
          this._readRowsAsync(this._costByAccountSql({ cond: '', withLifetime: true })),
          this._readRowsAsync(this._costByAccountSql({ cond: todayCond.cond, withLifetime: false }), todayCond.params),
          this._readRowsAsync(this._costEventsSinceSql(), [this._eventsSinceForWindows(windows, sevenDStart)]),
        ])
        return {
          allAccountRows: this._formatCostByAccountRows(all, { withLifetime: true }),
          accountsToday: this._formatCostByAccountRows(today, { withLifetime: false }),
          events,
        }
      }
    }
    const [lifetimeRows, periods, healthRows, originRow, schemaRow, prunedRow] = await Promise.all([
      this._readRowsAsync('SELECT account_id, total_cost, total_tokens FROM account_lifetime_usage_archive'),
      readPeriods(),
      readHeavy(healthQuery.sql, healthQuery.params),
      readOriginRow(),
      readSchemaRow(),
      readPrunedRow(),
    ])
    if ((!metaFresh || needSchema) && metaGen === this._coverageMetaGen) {
      this._coverageMetaCache = {
        schemaRow: schemaRow?.t
          ? schemaRow
          : this._coverageMetaCache.schemaRow?.t
            ? this._coverageMetaCache.schemaRow
            : schemaRow,
        originRow,
        prunedRow,
        fetchedAt: metaFresh ? this._coverageMetaCache.fetchedAt : metaNow,
      }
    }

    const health = this._formatHealthBuckets(healthRows, { now, slots, slotMs, start: healthStart, vmId: null })
    const parseSetting = (row) => {
      try {
        return row ? JSON.parse(row.value) : null
      } catch {
        return null
      }
    }
    const origin = Date.parse(parseSetting(originRow) || '')
    const schema = Date.parse(schemaRow?.t || '')
    let created = -Infinity
    if (Number.isFinite(origin) && Number.isFinite(schema)) created = Math.min(origin, schema)
    else if (Number.isFinite(origin)) created = origin
    else if (Number.isFinite(schema)) created = schema
    const pruned = Date.parse(parseSetting(prunedRow) || '')
    const covStart = Math.max(created, Number.isFinite(pruned) ? pruned : -Infinity)
    const coverage = Number.isFinite(covStart) ? new Date(covStart).toISOString() : null

    return this._assembleBillingStats({ windows, todayStart, fiveHStart, sevenDStart, lifetimeRows, health, coverage, ...periods })
  }

  /**
   * Earliest instant whose traffic is still fully in usage_logs: the later of the DB's
   * creation (first migration, or preserved SQLite origin across PG migration) and the
   * recorded prune boundary. Neither the oldest surviving row (a quiet hour looks like
   * a gap) nor the current retain_days (raising it does not bring deleted rows back)
   * can stand in for that boundary.
   */
  logCoverageStart() {
    const origin = Date.parse(this._settingJson(DB_CREATED_AT_KEY) || '')
    const schema = Date.parse(
      this.db.prepare("SELECT MIN(applied_at) AS t FROM schema_migrations WHERE version = '001'").get()?.t || '',
    )
    let created = -Infinity
    if (Number.isFinite(origin) && Number.isFinite(schema)) created = Math.min(origin, schema)
    else if (Number.isFinite(origin)) created = origin
    else if (Number.isFinite(schema)) created = schema
    const pruned = Date.parse(this._prunedThrough() || '')
    const start = Math.max(created, Number.isFinite(pruned) ? pruned : -Infinity)
    return Number.isFinite(start) ? new Date(start).toISOString() : null
  }

  _settingJson(key) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
    try {
      return row ? JSON.parse(row.value) : null
    } catch {
      return null
    }
  }

  _prunedThrough() {
    return this._settingJson(PRUNED_THROUGH_KEY)
  }

  /**
   * Request health per slot: `[[success, errors] x slots]`, oldest first, last
   * slot ends at `now`. Success / error use the SLA predicates so the counts
   * agree with window_7d_success / window_7d_errors. Rows with neither are
   * skipped. Keyed like billingStats accounts (`account_id\0vm_id`), or by
   * vm_id when `vmId` is given.
   */
  _healthBucketsGroupedQuery({ now = Date.now(), slots = 48, slotMin = 30, vmId = null } = {}) {
    const slotMs = slotMin * 60_000
    const start = now - slots * slotMs
    const sinceIso = new Date(start).toISOString()
    const nowIso = new Date(now).toISOString()
    const isPg = this.db?.engine === 'postgres'
    // A longer fractional suffix sorts before Z, even for an instant
    // after the boundary. The text index narrows the UTC range to whole
    // seconds. Membership and bucketing then use the timestamp itself.
    const cuts = isPg && Number.isInteger(slots) && slots > 0 && slots <= 256 &&
      Number.isSafeInteger(slotMs) && slotMs > 0 && Number.isSafeInteger(start) &&
      sinceIso[4] === '-' && !sinceIso.startsWith('0000') && nowIso[4] === '-'
    const params = []
    const vmCond = vmId ? vmIdMatchCond(vmId) : null
    const clock = isPg ? "pg_input_is_valid(created_at, 'timestamptz')" : 'julianday(created_at) IS NOT NULL'
    const read = `FROM usage_logs
      WHERE created_at >= ? AND created_at <= ?
        AND (COALESCE(final_state, '') <> 'siwc-prewarm' OR status >= 400 OR NULLIF(error_code, '') IS NOT NULL)
        AND ${VALID_ISO_TS_SQL} AND ${clock}${vmCond ? ' AND ' + vmCond.sql : ''}`
    let source = read
    let slotExpr
    if (cuts) {
      // Keep the array bounded. PostgreSQL timestamps are discrete
      // microseconds. The exclusive final cut includes exactly now.
      const limits = Array.from({ length: slots }, (_, i) => new Date(start + i * slotMs).toISOString())
      limits.push(nowIso.slice(0, -1) + '001Z')
      params.push(limits)
      slotExpr = 'width_bucket(created_at::timestamptz, CAST(? AS timestamptz[])) - 1'
    } else {
      // SQLite's Julian-day parser rounds .999999 into the next second.
      // Split UTC seconds from their fraction before converting to microseconds.
      const micros = isPg ? 'EXTRACT(EPOCH FROM created_at::timestamptz) * 1000000' : `CASE
        WHEN SUBSTR(created_at, 20, 1) = '.' AND SUBSTR(created_at, -1) = 'Z'
          THEN unixepoch(SUBSTR(created_at, 1, 19)) * 1000000
            + CAST(SUBSTR(SUBSTR(created_at, 21, LENGTH(created_at) - 21) || '000000', 1, 6) AS INTEGER)
        ELSE ROUND((julianday(created_at) - 2440587.5) * 86400000) * 1000 END`
      source = `FROM (SELECT account_id, final_account_id, vm_id, via, status, error_code, final_state,
        ${micros} AS at_us ${read}${isPg ? ' OFFSET 0' : ' LIMIT -1 OFFSET 0'}) AS sampled
        WHERE at_us BETWEEN CAST(? AS BIGINT) * 1000 AND CAST(? AS BIGINT) * 1000`
      slotExpr = isPg
        ? 'LEAST(CAST(? AS INTEGER) - 1, FLOOR((at_us - CAST(? AS BIGINT) * 1000) / CAST(? AS NUMERIC))::int)'
        : 'MIN(? - 1, CAST((at_us - ? * 1000) / ? AS INTEGER))'
      params.push(slots, start, slotMs * 1000)
    }
    params.push(sinceIso.slice(0, 19), nowIso.slice(0, 19) + 'Z', ...(vmCond?.params || []))
    if (cuts) params.push(slots)
    else params.push(start, now)
    const sql = `SELECT * FROM (
      SELECT
        COALESCE(NULLIF(final_account_id, ''), NULLIF(account_id, ''), vm_id, '—') AS account_id,
        ${canonicalUsageVmIdSql('vm_id', 'via')} AS vm_id,
        ${slotExpr} AS slot_idx,
        ${BILLING_SLA_COUNTS}
      ${source}
      GROUP BY 1, 2, 3${cuts ? ' OFFSET 0' : ''}
    ) AS buckets WHERE (success > 0 OR errors > 0)${cuts ? ' AND slot_idx >= 0 AND slot_idx < ?' : ''}`
    return { sql, params, slotMs, start }
  }

  _formatHealthBuckets(rows, { now, slots, slotMs, start, vmId = null }) {
    const out = new Map()
    for (const row of rows || []) {
      const ok = Number(row.success || 0)
      const err = Number(row.errors || 0)
      if (!ok && !err) continue
      let i
      if (row.slot_idx != null && row.slot_idx !== '') {
        i = Number(row.slot_idx)
        if (!Number.isInteger(i) || i < 0 || i >= slots) continue
      } else {
        const at = Date.parse(row.created_at)
        if (!Number.isFinite(at) || at < start || at > now) continue
        i = Math.min(slots - 1, Math.floor((at - start) / slotMs))
      }
      const key = vmId ? String(vmId) : row.account_id + '\0' + (row.vm_id || '')
      let buckets = out.get(key)
      if (!buckets) {
        buckets = Array.from({ length: slots }, () => [0, 0])
        out.set(key, buckets)
      }
      buckets[i][0] += ok
      buckets[i][1] += err
    }
    return out
  }

  healthBuckets({ now = Date.now(), slots = 48, slotMin = 30, vmId = null } = {}) {
    const { sql, params, slotMs, start } = this._healthBucketsGroupedQuery({ now, slots, slotMin, vmId })
    const rows = this.db.prepare(sql).all(...params)
    return this._formatHealthBuckets(rows, { now, slots, slotMs, start, vmId })
  }

  /** Failed requests for one slot since `since`, grouped by error code, most frequent first. */
  topErrors({ vmId, since, limit = 5 }) {
    const vmCond = vmIdMatchCond(vmId)
    return this.db
      .prepare(
        `
      SELECT COALESCE(NULLIF(error_code, ''), CAST(status AS TEXT), 'error') AS code,
        MAX(status) AS status, COUNT(*) AS count, MAX(created_at) AS last_at
      FROM usage_logs
      WHERE ${vmCond.sql} AND created_at >= ? AND ${SLA_ERROR_PRED}
      GROUP BY 1 ORDER BY count DESC, last_at DESC LIMIT ?
    `,
      )
      .all(...vmCond.params, since, Math.max(1, Math.min(20, Number(limit) || 5)))
      .map((r) => ({
        code: r.code,
        status: r.status == null ? null : Number(r.status),
        count: Number(r.count),
        last_at: r.last_at,
      }))
  }

  _costEventsSinceSql() {
    return `
      SELECT
        COALESCE(NULLIF(final_account_id, ''), NULLIF(account_id, ''), vm_id, '—') AS account_id,
        ${canonicalUsageVmIdSql('vm_id', 'via')} AS vm_id,
        created_at,
        CASE WHEN ${FABLE_PRED_SQL} THEN 1 ELSE 0 END AS fable,
        CASE WHEN ${UNPRICED_PRED_SQL} THEN 1 ELSE 0 END AS unpriced,
        CASE WHEN ${CLEAN_HTTP_SUCCESS} OR ${SLA_SUCCESS_PRED} THEN 1 ELSE 0 END AS success,
        CASE WHEN ${CLEAN_HTTP_SUCCESS} THEN 0 WHEN ${SLA_ERROR_PRED} THEN 1 ELSE 0 END AS errors,
        COALESCE(input_tokens, 0) AS input_tokens,
        COALESCE(output_tokens, 0) AS output_tokens,
        COALESCE(cache_read_tokens, 0) AS cache_read_tokens,
        COALESCE(cache_creation_tokens, 0) AS cache_creation_tokens,
        (${PROMPT_TOKENS_SQL}) AS prompt_tokens,
        COALESCE(input_cost, 0) AS input_cost,
        COALESCE(output_cost, 0) AS output_cost,
        COALESCE(cache_read_cost, 0) AS cache_read_cost,
        COALESCE(cache_creation_cost, 0) AS cache_creation_cost,
        COALESCE(total_cost, 0) AS total_cost
      FROM usage_logs
      WHERE created_at >= ?
    `
  }

  /**
   * Cost events for the aligned per-account windows. `fable` and `unpriced` are
   * the two row tests the JS buckets used to run themselves; deciding them here
   * keeps three model/pricing strings per row out of the heap, which matters at
   * ~7 days of detail rows (#1497). `unpriced` is the same expression
   * costByAccount already uses.
   */
  _costEventsSince(since) {
    return this.db.prepare(this._costEventsSinceSql()).all(since)
  }

  _ownerBillingQueryParts({ ownerUserId = null, since = null, until = null, groupBy = 'vm' } = {}) {
    const where = []
    const params = []
    const own = ownerPred(ownerUserId)
    if (own.sql) {
      where.push(own.sql)
      params.push(...own.params)
    }
    const sinceIso = since ? new Date(since).toISOString() : null
    const untilIso = until ? new Date(until).toISOString() : null
    if (sinceIso) {
      where.push('created_at >= ?')
      params.push(sinceIso)
    }
    if (untilIso) {
      where.push('created_at <= ?')
      params.push(untilIso)
    }
    const cond = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const grouped = groupBy === 'key' ? 'key' : 'vm'
    const groupExpr = grouped === 'key' ? 'api_key_id' : canonicalUsageVmIdSql('vm_id', 'via')
    const itemsSql = `
      SELECT ${groupExpr} AS id,
             COUNT(*) AS requests,
             SUM(CASE WHEN ${SUCCESS_PRED} THEN 1 ELSE 0 END) AS ok,
             SUM(CASE WHEN ${ERROR_PRED} THEN 1 ELSE 0 END) AS fail,
             COALESCE(SUM(${PROMPT_TOKENS_SQL}), 0) AS tokens_in,
             COALESCE(SUM(output_tokens), 0) AS tokens_out,
             COALESCE(SUM(COALESCE(actual_cost, total_cost, 0)), 0) AS cost_usd,
             COALESCE(SUM(COALESCE(total_cost, 0)), 0) AS official_cost_usd
      FROM usage_logs ${cond}
      GROUP BY 1
      ORDER BY cost_usd DESC
    `
    return { grouped, sinceIso, untilIso, params, itemsSql }
  }

  _formatOwnerBilling({ items, grouped, sinceIso, untilIso }) {
    const num = (row, key) => Number(row?.[key] || 0)
    const formattedItems = (items || []).map((row) => ({
      vm_id: grouped === 'vm' ? row.id || null : undefined,
      api_key_id: grouped === 'key' ? row.id || null : undefined,
      requests: num(row, 'requests'),
      ok: num(row, 'ok'),
      fail: num(row, 'fail'),
      tokens_in: num(row, 'tokens_in'),
      tokens_out: num(row, 'tokens_out'),
      cost_usd: num(row, 'cost_usd'),
      official_cost_usd: num(row, 'official_cost_usd'),
    }))
    const totals = formattedItems.reduce(
      (acc, item) => {
        acc.requests += item.requests
        acc.ok += item.ok
        acc.fail += item.fail
        acc.tokens_in += item.tokens_in
        acc.tokens_out += item.tokens_out
        acc.cost_usd += item.cost_usd
        acc.official_cost_usd += item.official_cost_usd
        return acc
      },
      {
        requests: 0,
        ok: 0,
        fail: 0,
        tokens_in: 0,
        tokens_out: 0,
        cost_usd: 0,
        official_cost_usd: 0,
      },
    )
    return {
      group_by: grouped,
      since: sinceIso,
      until: untilIso,
      totals,
      items: formattedItems,
    }
  }

  ownerBilling({ ownerUserId = null, since = null, until = null, groupBy = 'vm' } = {}) {
    const { grouped, sinceIso, untilIso, params, itemsSql } = this._ownerBillingQueryParts({
      ownerUserId,
      since,
      until,
      groupBy,
    })
    const items = this.db.prepare(itemsSql).all(...params)
    return this._formatOwnerBilling({ items, grouped, sinceIso, untilIso })
  }

  async ownerBillingAsync({
    ownerUserId = null,
    since = null,
    until = null,
    groupBy = 'vm',
    bypass = false,
    withMeta = false,
  } = {}) {
    const { grouped, sinceIso, untilIso, params, itemsSql } = this._ownerBillingQueryParts({
      ownerUserId,
      since,
      until,
      groupBy,
    })
    const load = async () => {
      const items = await this._readRowsAsync(itemsSql, params)
      return this._formatOwnerBilling({ items, grouped, sinceIso, untilIso })
    }
    return getCacheRuntime().dashboard.getOrSetSWR(
      'stats',
      {
        ep: 'owner-billing',
        scope: this._cacheScope(),
        ownerUserId: ownerUserId == null ? null : String(ownerUserId),
        since: sinceIso,
        until: untilIso,
        groupBy: grouped,
      },
      load,
      { freshTtlMs: 15_000, ttlMs: 60_000, bypass, withMeta },
    )
  }

  /**
   * Windowed operational metrics:
   * SLA / error / 429 / 503, QPS·TPS, duration + first_token percentiles, per-model.
   */
  windowStats({ since = null, until = null, owner_user_id = null } = {}) {
    const { cond, params } = timeCond(since, until)
    const own = ownerPred(owner_user_id)
    const scope = own.sql ? `${cond ? cond + ' AND' : 'WHERE'} ${own.sql}` : cond
    const args = [...params, ...own.params]
    const sql = windowStatsQueries(scope)
    const counts = this.db.prepare(sql.counts).get(...args) || {}
    const minute = this.db.prepare(sql.rates).get(...args)
    const latency = field => summarizeLatency(this.db
      .prepare(`SELECT ${field} AS v FROM usage_logs ${sql.where} AND ${field} IS NOT NULL`)
      .all(...args).map(row => row.v))
    return windowStatsResult({
      since, until, counts, minute,
      duration: latency('duration_ms'),
      ttft: latency('first_token_ms'),
      byModel: this.db.prepare(sql.byModel).all(...args),
      sticky: this._stickyWindow({ since, until, owner_user_id }),
      errors: this.errorCollection({ since, until, owner_user_id }),
    })
  }

  _stickyWindow({ since = null, until = null, owner_user_id = null } = {}) {
    const empty = { selections: 0, hits: 0, rate: null }
    try {
      const parts = []
      const params = []
      if (since) {
        parts.push('started_at >= ?')
        params.push(since)
      }
      if (until) {
        parts.push('started_at <= ?')
        params.push(until)
      }
      const own = ownerPred(owner_user_id)
      if (own.sql) {
        parts.push(`request_id IN (SELECT request_id FROM usage_logs WHERE ${own.sql})`)
        params.push(...own.params)
      }
      const where = parts.length ? `WHERE ${parts.join(' AND ')}` : ''
      const rows = this.db
        .prepare(`
        SELECT selection_reason, COUNT(*) AS n
        FROM request_attempts ${where}
        GROUP BY 1
      `)
        .all(...params)
      return stickyWindowStats(rows)
    } catch {
      return empty
    }
  }

  errorCollection({ since = null, until = null, owner_user_id = null } = {}) {
    const { cond, params } = timeCond(since, until)
    const own = ownerPred(owner_user_id)
    const errCond = `${cond ? `${cond} AND ` : 'WHERE '}${ERROR_PRED}${own.sql ? ` AND ${own.sql}` : ''}`
    const rows = this.db
      .prepare(`
      SELECT created_at AS ts, request_id, status, error_code, error_message, model, upstream_model, vm_id, ip_address AS ip, api_key_presented
      FROM usage_logs ${errCond}
      ORDER BY created_at DESC, id DESC
      LIMIT 2000
    `)
      .all(...params, ...own.params)
    return {
      ...collectErrors(rows, { db: this.db }),
      ingress_hits: this.ingressHits({ since, until, owner_user_id }),
    }
  }

  /** Invalid-key 401s grouped by presented token + IP (still counted when muted). */
  ingressHits({ since = null, until = null, owner_user_id = null } = {}) {
    const { cond, params } = timeCond(since, until)
    const own = ownerPred(owner_user_id)
    const authPred = own.sql ? `${ingressAuthSql()} AND ${own.sql}` : ingressAuthSql()
    const where = cond ? `${cond} AND ${authPred}` : `WHERE ${authPred}`
    try {
      return this.db
        .prepare(`
        SELECT
          COALESCE(api_key_presented, '') AS api_key_presented,
          COALESCE(ip_address, '') AS ip,
          COUNT(*) AS count,
          MAX(created_at) AS last_ts,
          MAX(error_code) AS error_code
        FROM usage_logs
        ${where}
        GROUP BY 1, 2
        ORDER BY count DESC
        LIMIT 40
      `)
        .all(...params, ...own.params)
        .map((row) => ({
          api_key_presented: row.api_key_presented || '',
          ip: row.ip || '',
          count: Number(row.count || 0),
          last_ts: row.last_ts || null,
          error_code: row.error_code || null,
        }))
    } catch {
      return []
    }
  }

  /**
   * Age out summaries/debug independently, then trim debug blobs to maxBytes.
   * Number form `cleanup(7)` keeps the old retainDays-only call.
   */
  cleanup(opts = {}) {
    const cfg = this._cleanupOpts(opts)
    const refusal_evidence_archived = archiveReferencedRefusalEvidence(this.db)
    const usage_logs = this._pruneUsage(cfg.usageCutoff)
    if (usage_logs > 0) this.invalidateBillingCache()
    const debug_by_age = this._deleteOldDebug.run(cfg.debugCutoff).changes
    const debug_by_size = this.trimDebugToMaxBytes(cfg.maxBytes)
    const refusal_evidence_pruned = pruneOrphanedRefusalEvidence(this.db)
    if (this.db?.engine !== 'postgres') {
      if (usage_logs + debug_by_age + debug_by_size + refusal_evidence_pruned > 0) {
        try {
          // PASSIVE checkpoints without blocking concurrent main-thread writers on HDD fsyncs.
          this.db.exec('PRAGMA wal_checkpoint(PASSIVE)')
        } catch {}
      }
      try {
        this.db.exec('PRAGMA optimize')
      } catch {}
    }
    return {
      usage_logs,
      request_log_debug: debug_by_age + debug_by_size,
      debug_by_age,
      debug_by_size,
      refusal_evidence_archived,
      refusal_evidence_pruned,
    }
  }

  /** Delete summaries before `cutoff` in bounded transactional batches and advance the prune boundary. */
  _pruneUsage(cutoff, { batchSize = 500 } = {}) {
    this._coverageMetaGen += 1
    this._coverageMetaCache.fetchedAt = 0
    const size = Math.max(1, Math.min(2000, Number(batchSize) || 500))
    const upsertPruned = this.db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES ('${PRUNED_THROUGH_KEY}', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `)
    let totalDeleted = 0
    for (;;) {
      const batch = this._selectPruneBatch.all(cutoff, size)
      if (!batch.length) break
      const ids = batch.map((r) => r.id)
      const ph = ids.map(() => '?').join(', ')
      const isFinalBatch = batch.length < size
      const boundary = isFinalBatch ? cutoff : String(batch[batch.length - 1].created_at || cutoff)
      this.db.exec('BEGIN')
      try {
        this.db
          .prepare(`
        INSERT INTO account_lifetime_usage_archive (account_id, total_cost, total_tokens)
        SELECT ${LIFETIME_ACCOUNT_SQL}, COALESCE(SUM(total_cost), 0), COALESCE(SUM(${TOTAL_TOKENS_SQL}), 0)
        FROM usage_logs
          WHERE id IN (${ph}) AND (${LIFETIME_ACCOUNT_SQL}) IS NOT NULL
        GROUP BY 1
        ON CONFLICT(account_id) DO UPDATE SET
          total_cost = account_lifetime_usage_archive.total_cost + excluded.total_cost,
          total_tokens = account_lifetime_usage_archive.total_tokens + excluded.total_tokens
      `)
          .run(...ids)
        const deleted = this.db.prepare(`DELETE FROM usage_logs WHERE id IN (${ph})`).run(...ids).changes
        if (deleted > 0) {
          totalDeleted += deleted
          const prev = this._prunedThrough()
          if (!prev || prev < boundary) {
            upsertPruned.run(JSON.stringify(boundary), new Date().toISOString())
          }
        }
        this.db.exec('COMMIT')
        if (deleted === 0 || isFinalBatch) break
      } catch (e) {
        try {
          this.db.exec('ROLLBACK')
        } catch {}
        throw e
      }
    }
    if (totalDeleted > 0) {
      const prev = this._prunedThrough()
      if (!prev || prev < cutoff) {
        upsertPruned.run(JSON.stringify(cutoff), new Date().toISOString())
      }
    }
    return totalDeleted
  }

  _cleanupOpts(opts) {
    const raw = typeof opts === 'number' ? { retainDays: opts } : opts || {}
    const retainDays = Math.max(1, Number(raw.retainDays) || 7)
    let debugDays = Math.max(1, Number(raw.debugRetainDays) || 3)
    if (debugDays > retainDays) debugDays = retainDays
    return {
      usageCutoff: new Date(Date.now() - retainDays * 86400_000).toISOString(),
      debugCutoff: new Date(Date.now() - debugDays * 86400_000).toISOString(),
      maxBytes: Math.max(0, Number(raw.maxBytes) || 0),
    }
  }

  debugBytes() {
    return Number(this._debugBytes.get().n || 0)
  }

  countDebug() {
    return Number(this._debugCount.get().n || 0)
  }

  /** Delete oldest debug rows until the stored JSON bytes fit maxBytes in a single window scan. */
  trimDebugToMaxBytes(maxBytes) {
    const cap = Math.max(0, Number(maxBytes) || 0)
    if (cap <= 0) return 0
    return this._trimDebugWindow.run(cap).changes
  }

  count() {
    return this.db.prepare('SELECT COUNT(*) c FROM usage_logs').get().c
  }
}

/**
 * Dedicated Codex slot runtime repository (`codex_slot_runtime`).
 *
 * Stores high-frequency Codex quota/window/park/restriction/refresh-health state
 * and non-secret identity metadata (`chatgpt_account_id`, `email`, `plan_type`).
 * OAuth `access_token`, `refresh_token`, and `id_token` are NEVER persisted here.
 */
import { getDb, withTransaction } from '../database.mjs'

// Keep sync and batch writes in the same column order as the read projection.
const columnTypes = {
  vm_id: 'text',
  chatgpt_account_id: 'text',
  email: 'text',
  plan_type: 'text',
  chatgpt_plan_type: 'text',
  subscription_active_until: 'text',
  extra_json: 'text',
  credits_json: 'text',
  reset_credits_json: 'text',
  window_history_json: 'text',
  used_5h_pct: 'double precision',
  used_7d_pct: 'double precision',
  reset_5h_at: 'text',
  reset_7d_at: 'text',
  limited_until_ms: 'bigint',
  temp_unschedulable_until_ms: 'bigint',
  temp_unschedulable_reason: 'text',
  refresh_error: 'text',
  refresh_error_at: 'text',
  usage_updated_at: 'text',
  updated_at: 'text',
  quota_sample_json: 'text',
}
const columns = Object.keys(columnTypes)
const columnList = columns.join(', ')
const select = `SELECT ${columnList} FROM codex_slot_runtime`
const insert = `INSERT INTO codex_slot_runtime (${columnList})`
const updates = columns.filter((column) => column !== 'vm_id').map((column) => `${column} = excluded.${column}`)
const onConflict = `ON CONFLICT (vm_id) DO UPDATE SET ${updates.join(', ')}
  WHERE codex_slot_runtime.updated_at <= excluded.updated_at`
const SELECT_ALL_SQL = `${select} ORDER BY vm_id`
const SELECT_ONE_SQL = `${select} WHERE vm_id = ?`
const UPSERT_SQL = `${insert} VALUES (${columns.map(() => '?').join(', ')}) ${onConflict}`
const arrayParameters = columns.map((column, i) => `$${i + 1}::${columnTypes[column]}[]`)
const PG_UNNEST_UPSERT_SQL = `${insert} SELECT * FROM UNNEST(${arrayParameters.join(', ')}) ${onConflict}`

const SECRET_KEYS = new Set(['access_token', 'refresh_token', 'id_token', 'accessToken', 'refreshToken', 'idToken'])

function cleanStr(val) {
  if (val == null) return null
  const s = String(val).trim()
  return s || null
}

function cleanPct(val) {
  if (val == null || val === '' || typeof val === 'boolean') return null
  const n = Number(val)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10))
}

function cleanMs(val) {
  if (val == null || val === '' || typeof val === 'boolean') return null
  const n = Number(val)
  if (Number.isFinite(n) && n > 0) return Math.floor(n)
  if (typeof val === 'string') {
    const parsed = Date.parse(val)
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return null
}

const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_JSON_SANITIZE_DEPTH = 12

function sanitizeJsonValue(val, depth = 0, seen = new WeakSet()) {
  if (depth > MAX_JSON_SANITIZE_DEPTH) return null
  if (val == null || typeof val !== 'object') return val
  if (seen.has(val)) return null
  seen.add(val)
  try {
    if (Array.isArray(val)) {
      return val.map((item) => sanitizeJsonValue(item, depth + 1, seen))
    }
    const out = {}
    for (const [k, v] of Object.entries(val)) {
      if (SECRET_KEYS.has(k) || FORBIDDEN_JSON_KEYS.has(k)) continue
      out[k] = sanitizeJsonValue(v, depth + 1, seen)
    }
    return out
  } finally {
    seen.delete(val)
  }
}

function sanitizeJsonObject(value, fallback = null) {
  if (value == null) return fallback
  let obj = value
  if (typeof value === 'string') {
    try {
      obj = JSON.parse(value)
    } catch {
      return fallback
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return fallback
  return sanitizeJsonValue(obj, 0)
}

function parseJson(raw, fallback = null) {
  if (raw == null || raw === '') return fallback
  if (typeof raw === 'object') return sanitizeJsonObject(raw, fallback)
  try {
    return sanitizeJsonObject(JSON.parse(String(raw)), fallback)
  } catch {
    return fallback
  }
}

export function decodeCodexRuntimeRow(row) {
  if (!row?.vm_id) return null
  // SQL NULL identifies a legacy row. JSON null records that the current
  // windows reconstruct the last sample, including after a pending flag clears.
  const sample = Object.hasOwn(row, 'quota_sample') ? row.quota_sample : (row.quota_sample_json ?? undefined)
  return {
    vm_id: String(row.vm_id),
    chatgpt_account_id: cleanStr(row.chatgpt_account_id),
    email: cleanStr(row.email),
    plan_type: cleanStr(row.plan_type),
    chatgpt_plan_type: cleanStr(row.chatgpt_plan_type),
    subscription_active_until: cleanStr(row.subscription_active_until),
    extra: parseJson(row.extra_json ?? row.extra, {}),
    ...(sample !== undefined && { quota_sample: parseJson(sample) }),
    credits: parseJson(row.credits_json ?? row.credits, null),
    reset_credits: parseJson(row.reset_credits_json ?? row.reset_credits, null),
    window_history: parseJson(row.window_history_json ?? row.window_history, null),
    used_5h_pct: cleanPct(row.used_5h_pct),
    used_7d_pct: cleanPct(row.used_7d_pct),
    reset_5h_at: cleanStr(row.reset_5h_at),
    reset_7d_at: cleanStr(row.reset_7d_at),
    limited_until_ms: cleanMs(row.limited_until_ms),
    temp_unschedulable_until_ms: cleanMs(row.temp_unschedulable_until_ms),
    temp_unschedulable_reason: cleanStr(row.temp_unschedulable_reason),
    refresh_error: cleanStr(row.refresh_error),
    refresh_error_at: cleanStr(row.refresh_error_at),
    usage_updated_at: cleanStr(row.usage_updated_at),
    updated_at: cleanStr(row.updated_at) || new Date().toISOString(),
  }
}

export function normalizeCodexRuntimeRecord(record, nowIso = new Date().toISOString()) {
  if (!record?.vm_id) return null
  const decoded = decodeCodexRuntimeRow({
    ...record,
    updated_at: record.updated_at || nowIso,
  })
  if (!decoded) return null
  return {
    ...decoded,
    extra_json: JSON.stringify(decoded.extra),
    quota_sample_json: Object.hasOwn(decoded, 'quota_sample') ? JSON.stringify(decoded.quota_sample) : null,
    credits_json: decoded.credits ? JSON.stringify(decoded.credits) : null,
    reset_credits_json: decoded.reset_credits ? JSON.stringify(decoded.reset_credits) : null,
    window_history_json: decoded.window_history ? JSON.stringify(decoded.window_history) : null,
  }
}

/**
 * Async PostgreSQL loader for Codex runtime records (`0 Atomics.wait`).
 * @param {import('pg').Pool|null} pgPool
 * @param {string[]|null} [ids] limit a conflict readback to the submitted batch
 * @returns {Promise<Map<string, object>>}
 */
export async function listAllCodexRuntimeAsync(pgPool, ids = null) {
  const map = new Map()
  if (!pgPool || typeof pgPool.query !== 'function') return map
  const res = ids
    ? await pgPool.query(`${select} WHERE vm_id = ANY($1::text[])`, [ids])
    : await pgPool.query(SELECT_ALL_SQL)
  for (const row of res?.rows || []) {
    const decoded = decodeCodexRuntimeRow(row)
    if (decoded?.vm_id) map.set(decoded.vm_id, decoded)
  }
  return map
}

/**
 * Fixed-parameter PostgreSQL `UNNEST` batch upsert for `codex_slot_runtime`.
 * Deduplicates by `vm_id` keeping the latest entry in the batch.
 * @param {import('pg').Pool|null} pgPool
 * @param {object[]} records
 * @returns {Promise<number>}
 */
export async function upsertCodexRuntimeBatchPgAsync(pgPool, records = []) {
  if (!pgPool || typeof pgPool.query !== 'function') return 0
  const byId = new Map()
  const nowIso = new Date().toISOString()
  for (const rec of records || []) {
    const norm = normalizeCodexRuntimeRecord(rec, nowIso)
    if (!norm) continue
    const prev = byId.get(norm.vm_id)
    if (!prev || prev.updated_at <= norm.updated_at) {
      byId.set(norm.vm_id, norm)
    }
  }
  if (!byId.size) return 0
  const cols = columns.map((column) => Array.from(byId.values(), (row) => row[column]))
  const result = await pgPool.query(PG_UNNEST_UPSERT_SQL, cols)
  // PostgreSQL excludes rows skipped by ON CONFLICT ... WHERE. Some pool
  // adapters omit the command tag, so keep their previous submitted count.
  return result?.rowCount ?? byId.size
}

export async function deleteCodexRuntimePgAsync(pgPool, vmId) {
  if (!pgPool || typeof pgPool.query !== 'function' || !vmId) return false
  const res = await pgPool.query('DELETE FROM codex_slot_runtime WHERE vm_id = $1', [String(vmId)])
  return Number(res?.rowCount || 0) > 0
}

export class CodexRuntimeRepo {
  constructor(db = getDb()) {
    this.db = db
    this._all = db.prepare(SELECT_ALL_SQL)
    this._one = db.prepare(SELECT_ONE_SQL)
    this._upsert = db.prepare(UPSERT_SQL)
    this._delete = db.prepare('DELETE FROM codex_slot_runtime WHERE vm_id = ?')
  }

  get(vmId) {
    if (!vmId) return null
    const row = this._one.get(String(vmId))
    return decodeCodexRuntimeRow(row)
  }

  list() {
    return this._all.all().map(decodeCodexRuntimeRow).filter(Boolean)
  }

  listMap() {
    const map = new Map()
    for (const row of this.list()) map.set(row.vm_id, row)
    return map
  }

  upsert(record) {
    const norm = normalizeCodexRuntimeRecord(record)
    if (!norm) return null
    const result = this._upsert.run(...columns.map((column) => norm[column]))
    return Number(result.changes) === 0 ? this.get(norm.vm_id) : decodeCodexRuntimeRow(norm)
  }

  upsertBatch(records = []) {
    const list = []
    const nowIso = new Date().toISOString()
    for (const rec of records || []) {
      const norm = normalizeCodexRuntimeRecord(rec, nowIso)
      if (norm) list.push(norm)
    }
    if (!list.length) return 0
    withTransaction(this.db, () => {
      for (const norm of list) {
        this._upsert.run(...columns.map((column) => norm[column]))
      }
    })
    return list.length
  }

  delete(vmId) {
    if (!vmId) return false
    const info = this._delete.run(String(vmId))
    return Number(info?.changes || 0) > 0
  }
}

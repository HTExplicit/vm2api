/**
 * Dual-DB (SQLite + PostgreSQL) repository for notification delivery audit logs
 * (`notify_deliveries`) and persistent active incident state (`notify_incident_state`).
 *
 * Uses ANSI-compatible SQL (`?` placeholders translated automatically by `pg-sync-db`)
 * and groups deliveries by UTC bucket and visible dimensions. JavaScript validates
 * calendar dates and assigns imported offsets to their actual UTC buckets.
 */
import { createHash, randomUUID } from 'node:crypto'
import pg from 'pg'
import { getDb } from '../database.mjs'
import { translateSqliteToPg } from '../pg/sql-compat.mjs'
import { notifyPrimaryTablesMutated, resolveRepoPgPool } from '../pg/repo-helper.mjs'

export const NOTIFY_DECISIONS = Object.freeze([
  'sent',
  'suppressed_debounce',
  'suppressed_dedup',
  'suppressed_cooldown',
  'suppressed_quiet_hours',
  'merged',
  'skipped_healthy',
  'failed',
])

const SUPPRESSED_DECISIONS = NOTIFY_DECISIONS.filter((value) => value.startsWith('suppressed_'))
const REPORT_CATEGORIES = new Set(['daily', 'weekly', 'monthly'])

const DELIVERY_COLUMNS = [
  'id',
  'created_at',
  'category',
  'event_type',
  'severity',
  'platform',
  'fingerprint',
  'decision',
  'channel',
  'merged_count',
  'reason',
  'title',
  'payload_preview',
  'latency_ms',
  'error_message',
]
const DELIVERY_FIELDS = DELIVERY_COLUMNS.join(', ')
const DELIVERY_POS = Object.fromEntries(DELIVERY_COLUMNS.map((key, index) => [key, index]))
const INSERT_DELIVERY = `INSERT INTO notify_deliveries (${DELIVERY_FIELDS})
  VALUES (${DELIVERY_COLUMNS.map(() => '?').join(', ')})`
const INCIDENT_COLUMNS = [
  'fingerprint',
  'event_type',
  'severity',
  'platform',
  'state',
  'first_seen_at',
  'last_seen_at',
  'last_sent_at',
  'last_sent_value',
  'sent_count',
  'resolved_at',
  'meta_json',
]
const INCIDENT_FIELDS = INCIDENT_COLUMNS.join(', ')

const RANGE_SPECS = Object.freeze({
  '24h': { hours: 24, bucketMs: 3600_000, bucketCount: 24, mode: 'hour' },
  '7d': { hours: 24 * 7, bucketMs: 86_400_000, bucketCount: 7, mode: 'day' },
  '30d': { hours: 24 * 30, bucketMs: 86_400_000, bucketCount: 30, mode: 'day' },
})

function safeStr(value, maxLen = 500) {
  if (value == null) return null
  const s = String(value)
  return s.length > maxLen ? s.slice(0, maxLen) : s
}

function parseJsonSafe(raw) {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function normalizeFiniteNumber(raw) {
  if (raw == null || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

function mapIncidentRow(row) {
  if (!row) return null
  return {
    fingerprint: row.fingerprint,
    event_type: row.event_type,
    severity: row.severity,
    platform: row.platform || 'all',
    state: row.state,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    last_sent_at: row.last_sent_at || null,
    last_sent_value: normalizeFiniteNumber(row.last_sent_value),
    sent_count: Number(row.sent_count || 0),
    resolved_at: row.resolved_at || null,
    meta: parseJsonSafe(row.meta_json),
  }
}

function mapDeliveryRow(row, pos) {
  const latency = pos ? row[pos.latency_ms] : row.latency_ms
  return {
    id: pos ? row[pos.id] : row.id,
    created_at: pos ? row[pos.created_at] : row.created_at,
    category: pos ? row[pos.category] : row.category,
    event_type: pos ? row[pos.event_type] : row.event_type,
    severity: pos ? row[pos.severity] : row.severity,
    platform: (pos ? row[pos.platform] : row.platform) || 'all',
    fingerprint: pos ? row[pos.fingerprint] : row.fingerprint,
    decision: pos ? row[pos.decision] : row.decision,
    channel: pos ? row[pos.channel] : row.channel,
    merged_count: Number((pos ? row[pos.merged_count] : row.merged_count) || 1),
    reason: (pos ? row[pos.reason] : row.reason) || null,
    title: (pos ? row[pos.title] : row.title) || null,
    payload_preview: (pos ? row[pos.payload_preview] : row.payload_preview) || null,
    latency_ms: latency == null ? null : Number(latency),
    error_message: (pos ? row[pos.error_message] : row.error_message) || null,
  }
}

export function computeEfficiencyKpi(rows = [], activeIncidentsCount = 0) {
  const counts = Object.fromEntries(NOTIFY_DECISIONS.map((decision) => [decision, 0]))
  let incidentEvaluated = 0,
    sentHighValue = 0
  for (const row of rows) {
    if (typeof row.decision === 'string' && Object.hasOwn(counts, row.decision)) counts[row.decision]++
    if (row.category === 'incident') incidentEvaluated += 1
    if (
      row.decision === 'sent' &&
      (row.severity === 'p0' ||
        row.severity === 'p1' ||
        REPORT_CATEGORIES.has(row.category) ||
        row.category === 'recovery')
    ) {
      sentHighValue++
    }
  }
  return efficiencyKpi(counts, incidentEvaluated, sentHighValue, activeIncidentsCount)
}

function efficiencyKpi(counts, incidentEvaluated, sentHighValue, activeIncidentsCount) {
  const { sent, failed, merged, skipped_healthy: skippedHealthy } = counts
  const suppressed = SUPPRESSED_DECISIONS.reduce((sum, decision) => sum + counts[decision], 0)
  const noiseReduced = suppressed + merged + skippedHealthy
  const totalEvaluated = sent + failed + noiseReduced
  const attemptedDeliveries = sent + failed
  const noiseReductionRate = totalEvaluated > 0 ? noiseReduced / totalEvaluated : 0
  const deliverySuccessRate = attemptedDeliveries > 0 ? sent / attemptedDeliveries : 1
  const effectiveSignalRate = attemptedDeliveries > 0 ? sentHighValue / attemptedDeliveries : 0
  const debounceSuppressionRate = incidentEvaluated > 0 ? counts.suppressed_debounce / incidentEvaluated : 0

  return {
    total_evaluated: totalEvaluated,
    sent,
    failed,
    suppressed,
    suppressed_debounce: counts.suppressed_debounce,
    suppressed_dedup: counts.suppressed_dedup,
    suppressed_cooldown: counts.suppressed_cooldown,
    suppressed_quiet_hours: counts.suppressed_quiet_hours,
    merged,
    skipped_healthy: skippedHealthy,
    noise_reduced: noiseReduced,
    noise_reduction_rate: Number(noiseReductionRate.toFixed(4)),
    delivery_success_rate: Number(deliverySuccessRate.toFixed(4)),
    effective_signal_rate: Number(effectiveSignalRate.toFixed(4)),
    debounce_suppression_rate: Number(debounceSuppressionRate.toFixed(4)),
    active_incidents: Number(activeIncidentsCount || 0),
  }
}

// The exceptional-clock index finds imported timestamps whose UTC interval
// cannot be determined lexically. Aggregate ordinary UTC records directly in
// the database, and keep the original clock for each exceptional group.
const DAY_MS = 86_400_000
const UTC_SHAPE = 'dddd-dd-ddTdd:md:md.dddZ'
const UTC_GLOB = UTC_SHAPE.replaceAll('d', '[0-9]').replaceAll('m', '[0-5]')
const UTC_REGEX = '^' + UTC_SHAPE.replace('.', '[.]').replaceAll('d', '[0-9]').replaceAll('m', '[0-5]') + '$'

function exceptionalClock(postgres) {
  const nonstandard = postgres ? `created_at COLLATE "C" !~ '${UTC_REGEX}'` : `created_at NOT GLOB '${UTC_GLOB}'`
  return `(${nonstandard} OR substr(created_at, 12, 2) > '23')`
}

const DECISION_GROUP = "CASE WHEN decision IN ('" + NOTIFY_DECISIONS.join("','") + "') THEN decision END"
const MEASURES = `COUNT(*) AS hits, COUNT(*) FILTER (WHERE category = 'incident') AS incidents,
  COUNT(*) FILTER (WHERE decision = 'sent' AND (severity IN ('p0','p1') OR category IN ('daily','weekly','monthly','recovery'))) AS high_value`

function reportSql(postgres, spec) {
  // GLOB counts characters in every SQLite text encoding, but stops at NUL.
  // Never let a truncated prefix turn an invalid timestamp into a valid one.
  const history = postgres
    ? 'notify_deliveries'
    : '(SELECT * FROM notify_deliveries WHERE instr(created_at, char(0)) = 0)'
  // The summary needs no event order. Count the indexed range by written day,
  // then correct exceptional groups for the difference between clock and text.
  if (!spec)
    return `WITH totals AS (
    SELECT substr(created_at, 1, 10) AS utc_day, NULL AS created_at, ${DECISION_GROUP} AS decision, ${MEASURES}
    FROM ${history} WHERE created_at BETWEEN ? AND ? GROUP BY 1, 3
    UNION ALL
    SELECT CASE WHEN created_at BETWEEN ? AND ? THEN substr(created_at, 1, 10) END, created_at, ${DECISION_GROUP}, ${MEASURES}
    FROM ${history} WHERE created_at >= ? AND created_at < ? AND ${exceptionalClock(postgres)}
    GROUP BY 1, 2, 3
  ) SELECT totals.*, firing.active FROM (SELECT COUNT(*) AS active FROM notify_incident_state WHERE state = 'firing') firing
    LEFT JOIN totals ON TRUE`
  const dims = 'event_type, platform, decision'
  const unit = spec.mode === 'hour' ? 13 : 10
  const groups = `WITH unusual AS (
    SELECT created_at, ${dims}, ${MEASURES}
    FROM ${history} WHERE created_at >= ? AND created_at < ? AND ${exceptionalClock(postgres)}
    GROUP BY created_at, ${dims}
  ), totals AS (
    SELECT MIN(d.created_at) AS created_at, ${dims}, ${MEASURES}
    FROM ${history} d
    WHERE d.created_at BETWEEN ? AND ? AND NOT EXISTS (SELECT 1 FROM unusual u WHERE u.created_at = d.created_at)
    GROUP BY substr(d.created_at, 1, ${unit}), ${dims}
    UNION ALL SELECT * FROM unusual
  )`
  // Counts and incident details must come from the same statement snapshot.
  const asJson = postgres
    ? 'CAST(to_jsonb(s) AS TEXT)'
    : `json_object(${INCIDENT_COLUMNS.map((c) => `'${c}', s.${c}`).join(', ')})`
  return (
    groups +
    `
    SELECT totals.*, NULL AS incident, NULL AS incident_at FROM totals
    UNION ALL SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, ${asJson}, s.last_seen_at
      FROM (SELECT ${INCIDENT_FIELDS} FROM notify_incident_state WHERE state = 'firing') s
    ORDER BY created_at ASC, incident_at DESC, event_type, platform, decision`
  )
}

// The three report shapes (summary, hourly, daily) have fixed SQL. Keep only
// text and identity here. node-postgres prepares it separately on each connection.
const pgReports = new Map()
const unnamedPools = new WeakSet()

async function queryPgReport(pool, sql, values) {
  let report = pgReports.get(sql)
  if (!report) {
    const { sql: text } = translateSqliteToPg(sql)
    const name = 'vm2api_audit_' + createHash('sha256').update(text).digest('hex').slice(0, 32)
    report = { name, text }
    pgReports.set(sql, report)
  }
  if (pool instanceof pg.Pool && !unnamedPools.has(pool)) {
    try {
      return await pool.query({ ...report, values })
    } catch (error) {
      // A proxy or a session reset can lose a statement or reuse its name.
      // Retry this read once without a name. Leave other errors to the caller.
      if (error?.code !== '26000' && error?.code !== '42P05') throw error
      unnamedPools.add(pool)
    }
  }
  return pool.query(report.text, values)
}

function guardDay(ms, fallback) {
  const date = new Date(ms)
  return date.getUTCFullYear() >= 0 && date.getUTCFullYear() <= 9999 ? date.toISOString().slice(0, 10) : fallback
}

function reportQuery(postgres, detailed, { range = '24h', now = Date.now() } = {}) {
  const normRange = Object.hasOwn(RANGE_SPECS, range) ? range : '24h'
  const spec = RANGE_SPECS[normRange]
  const endMs = new Date(now).getTime()
  const startMs = detailed
    ? (Math.floor(endMs / spec.bucketMs) + 1 - spec.bucketCount) * spec.bucketMs
    : endMs - spec.hours * 3600_000
  const startIso = new Date(startMs).toISOString()
  const endIso = new Date(endMs).toISOString()
  const guard = [guardDay(startMs - DAY_MS, ''), guardDay(endMs + 2 * DAY_MS, '9999-99')]
  const params = detailed ? [...guard, startIso, endIso] : [startIso, endIso, startIso, endIso, ...guard]
  return {
    sql: reportSql(postgres, detailed && spec),
    params,
    normRange,
    spec,
    startMs,
    endMs,
    startIso,
    endIso,
    detailed,
  }
}

// Date.parse rolls some nonexistent dates into the next month. Validate
// the written date before applying an offset that may cross midnight.
function validDay(day) {
  const ms = Date.parse(day + 'T00:00:00Z')
  return Number.isFinite(ms) && new Date(ms).getUTCDate() === Number(day.slice(8))
}

function auditInstant(stamp) {
  if (!/^\d{4}-\d{2}-\d{2}(?:$|[Tt ])/.test(stamp) || !validDay(stamp.slice(0, 10))) return NaN
  const time = stamp.slice(10)
  return Date.parse(time && !/z|[+-]/i.test(time) ? stamp + 'Z' : stamp)
}

// PostgreSQL has non-null text keys. SQLite's legacy primary key can also
// contain BLOBs or repeated NULLs. A decimal rowid preserves all 64 bits.
function deliveryCursor(raw, sqlite) {
  const text = String(raw || '')
  const separator = text.indexOf('|')
  if (separator > 0) return [text.slice(0, separator).trimStart(), text.slice(separator + 1)]
  const stamp = text.trim()
  if (stamp.startsWith('~')) {
    try {
      const key = JSON.parse(Buffer.from(stamp.slice(1), 'base64url').toString('utf8'))
      // Earlier SQLite writers emitted [stamp, null, null]. Without a tie
      // position only the timestamp boundary can be reconstructed.
      if (
        sqlite &&
        Array.isArray(key) &&
        key.length === 3 &&
        typeof key[0] === 'string' &&
        key[1] === null &&
        key[2] === null
      )
        return [key[0]]
      const valid = (value) =>
        typeof value === 'string' ||
        (sqlite &&
          Array.isArray(value) &&
          value.length === 2 &&
          (value[0] === 'blob' || value[0] === 'text') &&
          typeof value[1] === 'string' &&
          /^(?:[a-f0-9]{2})*$/i.test(value[1]))
      if (
        Array.isArray(key) &&
        valid(key[0]) &&
        ((key.length === 2 && valid(key[1])) ||
          (key.length === 3 && key[1] === null && typeof key[2] === 'string' && /^-?\d{1,19}$/.test(key[2])))
      )
        return key
    } catch {}
  }
  return stamp ? [stamp] : []
}

function encodeDeliveryCursor(item, rawStamp, rawId, rowid) {
  // Retain original bytes even for imported text which cannot round-trip through UTF-8.
  function part(value, raw) {
    if (value instanceof Uint8Array) return ['blob', Buffer.from(value).toString('hex')]
    return rowid != null && value?.includes('\ufffd') ? ['text', raw] : value
  }
  const stamp = part(item.created_at, rawStamp)
  const id = part(item.id, rawId)
  if (
    typeof id === 'string' &&
    id === id.trimEnd() &&
    typeof stamp === 'string' &&
    stamp &&
    stamp === stamp.trimStart() &&
    !stamp.includes('|') &&
    !stamp.includes('\0') &&
    !id.includes('\0')
  )
    return stamp + '|' + id
  const key = id === null ? [stamp, null, rowid] : [stamp, id]
  return '~' + Buffer.from(JSON.stringify(key)).toString('base64url')
}

// At most 3 decision modes x 2 category states x 2 channel states x 8 cursor forms.
// Only SQL fragments enter the cache. Statements and bound values stay connection-local.
const SQLITE_PAGE_SQL = new Map()

function deliveryPageQuery({ decision, category, channel, cursor, limit } = {}, sqlite = false) {
  const clauses = [],
    params = []
  let suppressed = false
  for (const [column, raw] of [
    ['decision', decision],
    ['category', category],
    ['channel', channel],
  ]) {
    const value = String(raw || '').trim()
    if (!value) continue
    if (column === 'decision' && value === 'suppressed') {
      if (sqlite) suppressed = true
      else clauses.push(`decision IN ('${SUPPRESSED_DECISIONS.join("','")}')`)
    } else {
      clauses.push(column + ' = ?')
      params.push(value)
    }
  }
  const key = deliveryCursor(cursor, sqlite)
  if (key.length === 1 || (!sqlite && key[1] === null)) {
    clauses.push('created_at < ?')
    params.push(key[0])
  } else if (key.length && sqlite) {
    const bind = (value) => {
      params.push(Array.isArray(value) ? Buffer.from(value[1], 'hex') : value)
      return Array.isArray(value) && value[0] === 'text' ? 'CAST(? AS TEXT)' : '?'
    }
    // A non-null ID already uniquely determines its row. Within a NULL tie
    // use the rowid instead, so no tuple comparison can evaluate to UNKNOWN.
    const stamp = bind(key[0])
    const missing = key[1] === null
    const tail = missing ? `CAST(${bind(key[2])} AS INTEGER)` : bind(key[1])
    clauses.push(`(created_at, id IS NOT NULL, ifnull(id, rowid)) < (${stamp}, ${missing ? 0 : 1}, ${tail})`)
  } else if (key.length) {
    clauses.push('(created_at, id) < (?, ?)')
    params.push(...key)
  }
  const size = Math.max(1, Math.min(200, Math.round(Number(limit) || 50)))
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''
  const order = 'ORDER BY created_at DESC, id DESC'
  if (!sqlite) {
    const sql = `SELECT ${DELIVERY_FIELDS} FROM notify_deliveries
    ${where}
    ${order} LIMIT ?`
    return { sql, params: [...params, size + 1], size }
  }

  const shape = suppressed ? 'suppressed ' + where : where
  let sql = SQLITE_PAGE_SQL.get(shape)
  if (!sql) {
    // Merge the four ordered decision scans before applying the page limit.
    const scan = `SELECT rowid AS pos, created_at, id FROM notify_deliveries ${where}`
    const entries = suppressed
      ? SUPPRESSED_DECISIONS.map((value) => `${scan} ${where ? 'AND' : 'WHERE'} decision = '${value}'`).join(
          ' UNION ALL ',
        )
      : scan
    sql = `SELECT ${SQLITE_DELIVERY_FIELDS} FROM (
    ${entries} ${order}, pos DESC LIMIT ?
  ) k CROSS JOIN notify_deliveries d ON d.rowid = k.pos ORDER BY k.created_at DESC, k.id DESC, k.pos DESC`
    SQLITE_PAGE_SQL.set(shape, sql)
  }
  const bindings = suppressed && params.length ? SUPPRESSED_DECISIONS.flatMap(() => params) : params
  bindings.push(size + 1)
  return { sql, params: bindings, size }
}

// Pass ordinary SQLite text directly to the driver. Protect embedded NUL
// and non-ASCII text with JSON escaping and retain its original database bytes.
// A literal U+0001 also takes this branch, so the tag cannot collide with an ID.
const SQLITE_DELIVERY_FIELDS = [
  ...['id', 'created_at'].map(
    (k) => `CASE WHEN typeof(d.${k}) = 'text'
    AND (instr(d.${k}, char(0)) OR d.${k} GLOB '*[^ -~]*')
    THEN char(1) || json_array(d.${k}, hex(d.${k})) ELSE d.${k} END AS ${k}`,
  ),
  ...DELIVERY_COLUMNS.slice(2),
  'CAST(d.rowid AS TEXT) AS _rowid',
].join(', ')

function deliveryPage(rows, size, sqlite = false) {
  const more = rows.length > size
  const items = []
  let next_cursor = null
  for (let i = 0; i < Math.min(size, rows.length); i++) {
    const row = rows[i]
    const pos = Array.isArray(row) ? DELIVERY_POS : null
    const item = mapDeliveryRow(row, pos)
    let stamp, id
    if (sqlite) {
      if (item.created_at?.[0] === '\x01') [item.created_at, stamp] = JSON.parse(item.created_at.slice(1))
      if (item.id?.[0] === '\x01') [item.id, id] = JSON.parse(item.id.slice(1))
    }
    if (more && i === size - 1) {
      const rowid = sqlite ? (pos ? row[DELIVERY_COLUMNS.length] : row._rowid) : null
      next_cursor = encodeDeliveryCursor(item, stamp, id, rowid)
    }
    items.push(item)
  }
  return { items, next_cursor, has_more: more }
}

function incidentListSql(filtered) {
  return `SELECT ${INCIDENT_FIELDS} FROM notify_incident_state${filtered ? ' WHERE state = ?' : ''} ORDER BY last_seen_at DESC`
}

function deliveryRecord(entry) {
  return {
    id: entry.id || randomUUID(),
    created_at: entry.created_at || new Date().toISOString(),
    category: String(entry.category || 'incident').slice(0, 40),
    event_type: String(entry.event_type || 'unknown').slice(0, 80),
    severity: String(entry.severity || 'info').slice(0, 16),
    platform: String(entry.platform || 'all').slice(0, 32),
    fingerprint: String(entry.fingerprint || entry.event_type || 'default').slice(0, 160),
    decision: String(entry.decision || 'sent').slice(0, 40),
    channel: String(entry.channel || 'all').slice(0, 32),
    merged_count: Math.max(1, Number(entry.merged_count || 1) || 1),
    reason: safeStr(entry.reason, 400),
    title: safeStr(entry.title, 240),
    payload_preview: safeStr(entry.payload_preview, 2000),
    latency_ms: entry.latency_ms == null ? null : Math.max(0, Math.round(Number(entry.latency_ms) || 0)),
    error_message: safeStr(entry.error_message, 400),
  }
}

const GET_INCIDENT = `SELECT ${INCIDENT_FIELDS} FROM notify_incident_state WHERE fingerprint = ?`
const INCIDENT_UPDATES = INCIDENT_COLUMNS.slice(1).map((column) =>
  column === 'first_seen_at'
    ? 'first_seen_at = COALESCE(?, notify_incident_state.first_seen_at)'
    : `${column} = excluded.${column}`,
)
const UPSERT_INCIDENT = `INSERT INTO notify_incident_state (${INCIDENT_FIELDS})
  VALUES (${INCIDENT_COLUMNS.map(() => '?').join(', ')})
  ON CONFLICT (fingerprint) DO UPDATE SET ${INCIDENT_UPDATES.join(', ')}
  RETURNING ${INCIDENT_FIELDS}`

function incidentValues(state, fingerprint) {
  const nowIso = new Date().toISOString()
  const firstSeen = state.first_seen_at ? String(state.first_seen_at) : null
  const metaJson =
    state.meta == null ? (typeof state.meta_json === 'string' ? state.meta_json : null) : JSON.stringify(state.meta)
  return [
    fingerprint,
    String(state.event_type || 'unknown'),
    String(state.severity || 'p1'),
    String(state.platform || 'all'),
    String(state.state || 'pending_debounce'),
    firstSeen || nowIso,
    state.last_seen_at || nowIso,
    state.last_sent_at || null,
    normalizeFiniteNumber(state.last_sent_value),
    Math.max(0, Math.round(Number(state.sent_count || 0) || 0)),
    state.resolved_at || null,
    metaJson,
    firstSeen,
  ]
}

function reportResult(records, window) {
  const { detailed, normRange, spec, startMs, startIso, endIso } = window
  const buckets = Array.from({ length: detailed ? spec.bucketCount : 0 }, (_, idx) => {
    const bucket = new Date(startMs + idx * spec.bucketMs).toISOString()
    const [day, time] = bucket.split('T')
    return {
      bucket,
      label: spec.mode === 'hour' ? time.slice(0, 2) + ':00' : day.slice(-5),
      sent: 0,
      suppressed: 0,
      merged: 0,
      skipped_healthy: 0,
      failed: 0,
    }
  })

  const eventMap = new Map()
  const platformMap = new Map()

  const counts = Object.fromEntries(NOTIFY_DECISIONS.map((d) => [d, 0]))
  const activeIncidents = []
  let incidents = 0,
    highValue = 0
  for (const row of records) {
    if (row.incident != null) {
      activeIncidents.push(mapIncidentRow(JSON.parse(row.incident)))
      continue
    }
    let weight = Number(row.utc_day != null && validDay(row.utc_day))
    const ts = row.created_at == null ? null : auditInstant(row.created_at)
    if (ts !== null) weight = Number(ts >= window.startMs && ts <= window.endMs) - weight
    if (!weight) continue
    const hits = weight * Number(row.hits)
    const known = Object.hasOwn(counts, row.decision)
    if (known) counts[row.decision] += hits
    incidents += weight * Number(row.incidents)
    highValue += weight * Number(row.high_value)
    if (!detailed) continue
    const { decision } = row
    const bucket = buckets[Math.floor((ts - startMs) / spec.bucketMs)]
    if (SUPPRESSED_DECISIONS.includes(decision)) bucket.suppressed += hits
    else if (known) bucket[decision] += hits

    const evKey = row.event_type || 'unknown'
    const ev = eventMap.get(evKey) || { event_type: evKey, sent: 0, suppressed: 0, merged: 0, failed: 0, total: 0 }
    ev.total += hits
    const direct = decision === 'sent' || decision === 'failed'
    ev[direct || decision === 'merged' ? decision : 'suppressed'] += hits
    eventMap.set(evKey, ev)

    const pKey = row.platform || 'all'
    const pf = platformMap.get(pKey) || { platform: pKey, sent: 0, suppressed: 0, failed: 0, total: 0 }
    pf.total += hits
    pf[direct ? decision : 'suppressed'] += hits
    platformMap.set(pKey, pf)
  }

  const active = detailed ? activeIncidents.length : Number(records[0]?.active || 0)
  const kpi = efficiencyKpi(counts, incidents, highValue, active)
  if (!detailed) return kpi
  const total = Math.max(1, kpi.total_evaluated)
  const byDecision = NOTIFY_DECISIONS.map((decision) => {
    const count = counts[decision]
    return { decision, count, pct: Number((count / total).toFixed(4)) }
  })

  const byEventType = [...eventMap.values()].sort((a, b) => b.total - a.total).slice(0, 12)
  const byPlatform = [...platformMap.values()].sort((a, b) => b.total - a.total)

  return {
    range: normRange,
    window_start: startIso,
    window_end: endIso,
    kpi,
    series: buckets,
    by_decision: byDecision,
    by_event_type: byEventType,
    by_platform: byPlatform,
    active_incidents: activeIncidents,
  }
}

export class NotifyAuditRepo {
  constructor(db = null, { pgPool = null } = {}) {
    this._db = db
    this._pgPool = pgPool
  }

  _conn() {
    return this._db || getDb()
  }

  recordDelivery(entry = {}) {
    const row = deliveryRecord(entry)
    this._conn()
      .prepare(INSERT_DELIVERY)
      .run(...DELIVERY_COLUMNS.map((column) => row[column]))
    return row
  }

  pruneDeliveries({ retentionDays = 30, now = Date.now() } = {}) {
    const days = Math.max(1, Math.min(365, Math.round(Number(retentionDays) || 30)))
    const cutoffIso = new Date(now - days * 86_400_000).toISOString()
    const db = this._conn()
    const info = db.prepare(`DELETE FROM notify_deliveries WHERE created_at < ?`).run(cutoffIso)
    return { deleted: Number(info?.changes || 0), cutoff: cutoffIso }
  }

  getIncidentState(fingerprint) {
    const fp = fingerprint == null ? '' : String(fingerprint).trim()
    if (!fp) return null
    return mapIncidentRow(this._conn().prepare(GET_INCIDENT).get(fp))
  }

  listIncidentStates({ state = null } = {}) {
    const rows = this._conn()
      .prepare(incidentListSql(Boolean(state)))
      .all(...(state ? [String(state)] : []))
    return rows.map(mapIncidentRow)
  }

  listActiveIncidents() {
    return this.listIncidentStates({ state: 'firing' })
  }

  upsertIncidentState(state = {}) {
    const fingerprint = state?.fingerprint == null ? '' : String(state.fingerprint).trim()
    if (!fingerprint) return null
    // all() records RETURNING mutations on the synchronous PostgreSQL bridge.
    const [row] = this._conn()
      .prepare(UPSERT_INCIDENT)
      .all(...incidentValues(state, fingerprint))
    return mapIncidentRow(row)
  }

  deleteIncidentState(fingerprint) {
    const fp = fingerprint == null ? '' : String(fingerprint).trim()
    if (!fp) return false
    const db = this._conn()
    const info = db.prepare(`DELETE FROM notify_incident_state WHERE fingerprint = ?`).run(fp)
    return Number(info?.changes || 0) > 0
  }

  // Page and report SQL varies only by the selected filters and bucket shape.
  // Never reuse a prepared statement after switching connections.
  #read(db, sql, params, positional = false) {
    if (db.engine === 'postgres') return db.prepare(sql).all(...params)
    if (this._reads?.db !== db) this._reads = { db, statements: new Map() }
    const { statements } = this._reads
    let query = statements.get(sql)
    if (!query) {
      query = db.prepare(sql)
      if (positional) query.setReturnArrays?.(true)
      statements.set(sql, query)
    }
    return query.all(...params)
  }

  listDeliveries(opts = {}) {
    const db = this._conn()
    const sqlite = db.engine !== 'postgres'
    const { sql, params, size } = deliveryPageQuery(opts, sqlite)
    return deliveryPage(this.#read(db, sql, params, true), size, sqlite)
  }

  getSummary(opts) {
    return this.#report(false, opts)
  }

  getEfficiency(opts) {
    return this.#report(true, opts)
  }

  #report(detailed, opts, pool = null) {
    const db = this._conn()
    const window = reportQuery(Boolean(pool) || db.engine === 'postgres', detailed, opts)
    const { sql, params } = window
    if (!pool) return reportResult(this.#read(db, sql, params), window)
    return queryPgReport(pool, sql, params).then(({ rows }) => reportResult(rows, window))
  }

  _resolvePgPool() {
    const db = this._conn()
    return db.isTransaction ? null : resolveRepoPgPool(db, this._pgPool)
  }

  async recordDeliveryAsync(entry = {}) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.recordDelivery(entry)
    const row = deliveryRecord(entry)
    await pgPool.query(
      translateSqliteToPg(INSERT_DELIVERY).sql,
      DELIVERY_COLUMNS.map((column) => row[column]),
    )
    notifyPrimaryTablesMutated(this._conn(), ['notify_deliveries'])
    return row
  }

  async pruneDeliveriesAsync({ retentionDays = 30, now = Date.now() } = {}) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.pruneDeliveries({ retentionDays, now })
    const days = Math.max(1, Math.min(365, Math.round(Number(retentionDays) || 30)))
    const cutoffIso = new Date(now - days * 86_400_000).toISOString()
    const res = await pgPool.query('DELETE FROM notify_deliveries WHERE created_at < $1', [cutoffIso])
    const deleted = Number(res.rowCount || 0)
    if (deleted > 0) notifyPrimaryTablesMutated(this._conn(), ['notify_deliveries'])
    return { deleted, cutoff: cutoffIso }
  }

  async getIncidentStateAsync(fingerprint) {
    const fp = fingerprint == null ? '' : String(fingerprint).trim()
    if (!fp) return null
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.getIncidentState(fp)
    const { rows } = await pgPool.query(translateSqliteToPg(GET_INCIDENT).sql, [fp])
    return mapIncidentRow(rows[0])
  }

  async listIncidentStatesAsync({ state = null } = {}) {
    const pool = this._resolvePgPool()
    if (!pool) return this.listIncidentStates({ state })
    const { rows } = await pool.query(
      translateSqliteToPg(incidentListSql(Boolean(state))).sql,
      state ? [String(state)] : [],
    )
    return rows.map(mapIncidentRow)
  }

  async listActiveIncidentsAsync() {
    return this.listIncidentStatesAsync({ state: 'firing' })
  }

  async upsertIncidentStateAsync(state = {}) {
    const fingerprint = state?.fingerprint == null ? '' : String(state.fingerprint).trim()
    if (!fingerprint) return null
    const pool = this._resolvePgPool()
    if (!pool) return this.upsertIncidentState(state)
    const { rows } = await pool.query(translateSqliteToPg(UPSERT_INCIDENT).sql, incidentValues(state, fingerprint))
    notifyPrimaryTablesMutated(this._conn(), ['notify_incident_state'])
    return mapIncidentRow(rows[0])
  }

  async deleteIncidentStateAsync(fingerprint) {
    const fp = fingerprint == null ? '' : String(fingerprint).trim()
    if (!fp) return false
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.deleteIncidentState(fp)
    const res = await pgPool.query('DELETE FROM notify_incident_state WHERE fingerprint = $1', [fp])
    const removed = Number(res.rowCount || 0) > 0
    if (removed) notifyPrimaryTablesMutated(this._conn(), ['notify_incident_state'])
    return removed
  }

  async listDeliveriesAsync(opts = {}) {
    const pool = this._resolvePgPool()
    if (!pool) return this.listDeliveries(opts)
    const { sql, params, size } = deliveryPageQuery(opts)
    const { rows } = await pool.query(translateSqliteToPg(sql).sql, params)
    return deliveryPage(rows, size)
  }

  async getSummaryAsync(opts) {
    return this.#report(false, opts, this._resolvePgPool())
  }

  async getEfficiencyAsync(opts) {
    return this.#report(true, opts, this._resolvePgPool())
  }
}

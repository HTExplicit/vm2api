/**
 * backup_records repository — ledger of local backup archives.
 */

import { getDb } from '../database.mjs'
import { notifyPrimaryTablesMutated, resolveRepoPgPool } from '../pg/repo-helper.mjs'
import { translateSqliteToPg } from '../pg/sql-compat.mjs'

const COLUMNS = [
  'id',
  'created_at',
  'kind',
  'status',
  'file_path',
  'file_name',
  'size_bytes',
  'sha256',
  'db_bytes',
  'includes_json',
  'error',
  'note',
]

const NEWEST = 'created_at DESC, id DESC'
const INSERT = `INSERT INTO backup_records (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`
const PG_INSERT = translateSqliteToPg(INSERT).sql + ' RETURNING *'
const LIST = 'SELECT * FROM backup_records ORDER BY ' + NEWEST + ' LIMIT ?'
const PG_LIST = translateSqliteToPg(LIST).sql
const RETENTION = 'SELECT id, kind, status, file_path FROM backup_records ORDER BY ' + NEWEST + ' LIMIT 500'
const SUCCESSFUL = "FROM backup_records WHERE status = 'ok'"
const LATEST_AT = `SELECT created_at ${SUCCESSFUL} ORDER BY ${NEWEST} LIMIT 1`
const LATEST = `SELECT * ${SUCCESSFUL} ORDER BY ${NEWEST} LIMIT 1`
const LATEST_MATCHING = `SELECT * ${SUCCESSFUL}
  AND (kind IN (SELECT value FROM json_each(?)) OR (kind IS NULL AND ? = 1))
  ORDER BY ${NEWEST} LIMIT 1`
const PG_LATEST_MATCHING = translateSqliteToPg(LATEST_MATCHING).sql
const DISTINCT_KINDS = `SELECT DISTINCT kind ${SUCCESSFUL}`

function normalizeNullableInt(value) {
  if (value == null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : null
}

function values(rec) {
  return COLUMNS.map((c) => {
    if (c === 'includes_json') return rec.includes ? JSON.stringify(rec.includes) : (rec.includes_json ?? null)
    if (c === 'size_bytes' || c === 'db_bytes') return normalizeNullableInt(rec[c])
    return rec[c] ?? null
  })
}

function expired(rows, keep, safety = false) {
  return rows.filter((r) => r.status === 'ok' && (r.kind === 'pre_restore') === safety).slice(Math.max(0, keep))
}

function fromRow(row) {
  if (!row) return null
  let includes = null
  try {
    includes = row.includes_json ? JSON.parse(row.includes_json) : null
  } catch {}
  return {
    ...row,
    size_bytes: normalizeNullableInt(row.size_bytes),
    db_bytes: normalizeNullableInt(row.db_bytes),
    includes,
  }
}

function matchingKinds(kinds, available) {
  // A string historically used String.includes, including its coercion of a NULL kind.
  if (!Array.isArray(kinds)) return available.map((row) => row.kind).filter((kind) => kinds.includes(kind))
  return kinds.filter((kind) => kind === null || typeof kind === 'string')
}

export class BackupRepo {
  constructor(db = getDb(), { pgPool = null } = {}) {
    this.db = db
    this._pgPool = pgPool
    this._insert = db.prepare(INSERT)
    this._get = db.prepare('SELECT * FROM backup_records WHERE id = ?')
    this._list = db.prepare(LIST)
    this._remove = db.prepare('DELETE FROM backup_records WHERE id = ?')
  }

  insert(rec) {
    this._insert.run(...values(rec))
    return this.get(rec.id)
  }

  get(id) {
    return fromRow(this._get.get(id))
  }

  list({ limit = 100 } = {}) {
    return this._list.all(Math.max(1, Math.min(500, Number(limit) || 100))).map(fromRow)
  }

  remove(id) {
    return this._remove.run(id).changes > 0
  }

  archiveNames(names) {
    if (!names.length) return new Set()
    const sql = 'SELECT DISTINCT file_name FROM backup_records WHERE file_name IN (SELECT value FROM json_each(?))'
    return new Set(
      this.db
        .prepare(sql)
        .all(JSON.stringify(names))
        .map((row) => row.file_name),
    )
  }

  async archiveNamesAsync(names) {
    if (!names.length) return new Set()
    const pool = this._resolvePgPool()
    if (!pool) return this.archiveNames(names)
    const { rows } = await pool.query(
      'SELECT DISTINCT file_name FROM backup_records WHERE file_name = ANY($1::text[])',
      [names],
    )
    return new Set(rows.map((row) => row.file_name))
  }

  lastSuccessfulAt() {
    this._latestAt ??= this.db.prepare(LATEST_AT)
    return this._latestAt.get()?.created_at ?? null
  }

  lastSuccessful({ kinds = null } = {}) {
    if (!kinds) {
      this._latest ??= this.db.prepare(LATEST)
      return fromRow(this._latest.get())
    }
    const allowed = matchingKinds(kinds, Array.isArray(kinds) ? [] : this.db.prepare(DISTINCT_KINDS).all())
    if (!allowed.length) return null
    this._latestKinds ??= this.db.prepare(LATEST_MATCHING)
    return fromRow(this._latestKinds.get(JSON.stringify(allowed), Number(allowed.includes(null))))
  }

  /** Successful non-pre_restore backups beyond `keep` newest. */
  beyondRetention(keep) {
    return expired(this.list({ limit: 500 }), keep)
  }

  /** pre_restore backups beyond `keep` newest. */
  preRestoreBeyond(keep = 3) {
    return expired(this.list({ limit: 500 }), keep, true)
  }

  _resolvePgPool() {
    return resolveRepoPgPool(this.db, this._pgPool)
  }

  async insertAsync(rec) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.insert(rec)
    const { rows } = await pgPool.query(PG_INSERT, values(rec))
    notifyPrimaryTablesMutated(this.db, ['backup_records'])
    return fromRow(rows[0])
  }

  async getAsync(id) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.get(id)
    const { rows } = await pgPool.query('SELECT * FROM backup_records WHERE id = $1', [id])
    return fromRow(rows[0])
  }

  async listAsync({ limit = 100 } = {}) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.list({ limit })
    const n = Math.max(1, Math.min(500, Number(limit) || 100))
    const { rows } = await pgPool.query(PG_LIST, [n])
    return rows.map(fromRow)
  }

  async removeAsync(id) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.remove(id)
    const res = await pgPool.query('DELETE FROM backup_records WHERE id = $1', [id])
    const removed = (res.rowCount || 0) > 0
    if (removed) notifyPrimaryTablesMutated(this.db, ['backup_records'])
    return removed
  }

  async lastSuccessfulAtAsync() {
    const pool = this._resolvePgPool()
    if (!pool) return this.lastSuccessfulAt()
    return (await pool.query(LATEST_AT)).rows[0]?.created_at ?? null
  }

  async lastSuccessfulAsync({ kinds = null } = {}) {
    const pool = this._resolvePgPool()
    if (!pool) return this.lastSuccessful({ kinds })
    if (!kinds) return fromRow((await pool.query(LATEST)).rows[0])
    const allowed = matchingKinds(kinds, Array.isArray(kinds) ? [] : (await pool.query(DISTINCT_KINDS)).rows)
    if (!allowed.length) return null
    return fromRow(
      (await pool.query(PG_LATEST_MATCHING, [JSON.stringify(allowed), Number(allowed.includes(null))])).rows[0],
    )
  }

  // Keep the historical 500-record window. Both categories must use the
  // same snapshot, without fetching or decoding each archive's manifest.
  async retentionCandidatesAsync(keep, publishedId) {
    const pool = this._resolvePgPool()
    const rows = pool ? (await pool.query(RETENTION)).rows : this.db.prepare(RETENTION).all()
    const drop = [...expired(rows, keep), ...expired(rows, 3, true)]
    // After a restart a clock step or a future-dated import can make the
    // just-published file appear old. Defer pruning in that case.
    if (!drop.length || drop.some((r) => r.id === publishedId)) return []
    if (!rows.some((r) => r.id === publishedId && r.status === 'ok')) return []
    const expiredRows = new Set(drop)
    const retained = new Set(rows.filter((r) => !expiredRows.has(r)).map((r) => r.file_path))
    return drop.filter((r) => !r.file_path || !retained.has(r.file_path))
  }

  async beyondRetentionAsync(keep) {
    return expired(await this.listAsync({ limit: 500 }), keep)
  }

  async preRestoreBeyondAsync(keep = 3) {
    return expired(await this.listAsync({ limit: 500 }), keep, true)
  }
}

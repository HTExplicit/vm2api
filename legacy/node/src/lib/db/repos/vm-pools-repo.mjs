/**
 * Named slot pools. Membership is the schedule source for keys with vm_pool_id.
 * A vm_id can appear in only one pool (unique index).
 */
import crypto from 'node:crypto'
import { getDb, withTransaction } from '../database.mjs'
import { notifyPrimaryTablesMutated, resolveRepoPgPool, withPgTransaction } from '../pg/repo-helper.mjs'

function nowIso() {
  return new Date().toISOString()
}

// The pool and its ordered members must come from one database snapshot.
// PostgreSQL returns a native array. The frozen SQLite reference uses JSON.
const MEMBER_QUERY = 'SELECT vm_id FROM vm_pool_members WHERE pool_id = vm_pools.id ORDER BY vm_id'
const PG_IDS = 'ARRAY(' + MEMBER_QUERY + ')'
const SQLITE_IDS = '(SELECT json_group_array(vm_id) FROM (' + MEMBER_QUERY + '))'
const POOL_ORDER = ' ORDER BY created_at, id'
const READ_PG = 'SELECT *, ' + PG_IDS + ' AS vm_ids FROM vm_pools'
const POOL_NAMES = 'SELECT id, name FROM vm_pools'

// Field names are fixed at these call sites. Bind all values in both drivers.
const FIELD_UPDATE = {
  name: 'UPDATE vm_pools SET name = ',
  enabled: 'UPDATE vm_pools SET enabled = ',
}

function attachNames(views, rows) {
  const names = new Map(rows.map(({ id, name }) => [id, name]))
  for (const view of views) if (view.vm_pool_id) view.vm_pool_name = names.get(view.vm_pool_id) || null
  return views
}

function visiblePoolIds(views) {
  return [...new Set(views.map((view) => view.vm_pool_id).filter(Boolean))]
}

export function labelVmPools(db, views, ids = visiblePoolIds(views)) {
  if (!ids.length) return views
  try {
    const sql = POOL_NAMES + ' WHERE id IN (SELECT value FROM json_each(?))'
    return attachNames(views, db.prepare(sql).all(JSON.stringify(ids)))
  } catch {
    // Older databases may have no legacy pool table.
    return attachNames(views, [])
  }
}

export async function labelVmPoolsAsync(db, views, explicitPool) {
  const ids = visiblePoolIds(views)
  if (!ids.length) return views
  const pool = resolveRepoPgPool(db, explicitPool)
  if (!pool || db?.isTransaction) return labelVmPools(db, views, ids)
  try {
    const { rows } = await pool.query(POOL_NAMES + ' WHERE id = ANY($1::text[])', [ids])
    return attachNames(views, rows)
  } catch {
    return attachNames(views, [])
  }
}

function rowToPool(row, vmIds) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    enabled: !!row.enabled,
    vm_ids: vmIds ?? (Array.isArray(row.vm_ids) ? row.vm_ids : JSON.parse(row.vm_ids)),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

function dedupeVmIds(vmIds) {
  if (!Array.isArray(vmIds)) {
    throw Object.assign(new Error('vm_ids 必须是数组'), { code: 'invalid_vm_pool_members' })
  }
  const unique = new Set()
  for (const raw of vmIds) {
    const id = String(raw ?? '').trim()
    if (id) unique.add(id)
  }
  return [...unique]
}

function makeVmInOtherPoolError(vmId, poolId = null) {
  return Object.assign(new Error(`槽位 ${vmId} 已在其他账号池`), {
    code: 'vm_in_other_pool',
    vm_id: vmId,
    pool_id: poolId,
  })
}

function isMemberUniqueViolation(error) {
  const message = String(error?.message || error)
  const code = String(error?.code || error?.pgCode || '')
  return (
    (code === '23505' || /UNIQUE|duplicate key/i.test(message)) &&
    /vm_pool_members/i.test(`${message} ${String(error?.constraint || '')} ${String(error?.table || '')}`)
  )
}

// SQL is free to reorder matches. Preserve the first conflict in the caller's order.
function checkOwners(list, rows) {
  if (!rows.length) return
  const owners = new Map(rows.map((row) => [row.vm_id, row.pool_id]))
  const id = list.find((key) => owners.has(key))
  if (id !== undefined) throw makeVmInOtherPoolError(id, owners.get(id))
}

async function checkPgOwners(client, poolId, list) {
  const result = await client.query(
    'SELECT pool_id, vm_id FROM vm_pool_members WHERE vm_id = ANY($1::text[]) AND pool_id != $2',
    [list, poolId],
  )
  checkOwners(list, result?.rows || [])
}

const ADD_MEMBERS_PG =
  'INSERT INTO vm_pool_members (pool_id, vm_id, created_at) SELECT $1, v, $2 FROM UNNEST($3::text[]) AS v'

const SYNC_ACTIVE_POOL_KEY_COUNT_SQL = `
  SELECT COUNT(DISTINCT k.id) AS n
  FROM api_keys k
  LEFT JOIN api_key_pool_bindings b ON b.api_key_id = k.id AND b.pool_id = ?
  WHERE k.deleted_at IS NULL
    AND (k.vm_pool_id = ? OR k.default_pool_id = ? OR b.pool_id IS NOT NULL)
`

const PG_ACTIVE_POOL_KEY_COUNT_SQL = `
  SELECT COUNT(DISTINCT k.id)::int AS n
  FROM api_keys k
  LEFT JOIN api_key_pool_bindings b ON b.api_key_id = k.id AND b.pool_id = $1
  WHERE k.deleted_at IS NULL
    AND (k.vm_pool_id = $1 OR k.default_pool_id = $1 OR b.pool_id IS NOT NULL)
`

export class VmPoolsRepo {
  constructor(db = getDb(), { pgPool = null } = {}) {
    this.db = db
    this._pgPool = pgPool || null
    const read = db.engine === 'postgres' ? READ_PG : 'SELECT *, ' + SQLITE_IDS + ' AS vm_ids FROM vm_pools'
    this._list = db.prepare(read + POOL_ORDER)
    this._get = db.prepare(read + ' WHERE id = ?')
    this._exists = db.prepare('SELECT id FROM vm_pools WHERE id = ?')
    this._insert = db.prepare('INSERT INTO vm_pools (id, name, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    this._name = db.prepare('UPDATE vm_pools SET name = ?, updated_at = ? WHERE id = ?')
    this._enabled = db.prepare('UPDATE vm_pools SET enabled = ?, updated_at = ? WHERE id = ?')
    this._touch = db.prepare('UPDATE vm_pools SET updated_at = ? WHERE id = ?')
    this._delete = db.prepare('DELETE FROM vm_pools WHERE id = ?')
    this._clearMembers = db.prepare('DELETE FROM vm_pool_members WHERE pool_id = ?')
    this._addMembers = db.prepare(
      'INSERT INTO vm_pool_members (pool_id, vm_id, created_at) SELECT ?, value, ? FROM json_each(?)',
    )
    this._other = db.prepare(
      'SELECT pool_id, vm_id FROM vm_pool_members WHERE pool_id != ? AND vm_id IN (SELECT value FROM json_each(?))',
    )
    this._keyCount = db.prepare(SYNC_ACTIVE_POOL_KEY_COUNT_SQL)
    this._deleteVm = db.prepare('DELETE FROM vm_pool_members WHERE vm_id = ?')
    this._prune = db.prepare(
      'DELETE FROM vm_pool_members WHERE vm_id NOT IN (SELECT value FROM json_each(?)) RETURNING vm_id',
    )
  }

  _resolvePgPool() {
    return resolveRepoPgPool(this.db, this._pgPool)
  }

  list() {
    return this._list.all().map((row) => rowToPool(row))
  }

  async listAsync() {
    const pgPool = this._resolvePgPool()
    if (!pgPool || this.db.isTransaction) return this.list()
    return (await pgPool.query(READ_PG + POOL_ORDER)).rows.map((row) => rowToPool(row))
  }

  get(id) {
    return rowToPool(this._get.get(id))
  }

  async getAsync(id) {
    const pgPool = this._resolvePgPool()
    if (!pgPool || this.db.isTransaction) return this.get(id)
    return rowToPool((await pgPool.query(READ_PG + ' WHERE id = $1', [id])).rows[0])
  }

  countKeys(id) {
    return Number(this._keyCount.get(id, id, id)?.n) || 0
  }

  async countKeysAsync(id) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.countKeys(id)
    const res = await pgPool.query(PG_ACTIVE_POOL_KEY_COUNT_SQL, [id])
    return Number(res?.rows?.[0]?.n) || 0
  }

  _writeMembers(id, list, now, replace, nested) {
    const ids = JSON.stringify(list)
    // The unique index arbitrates races. If we own the transaction, diagnose
    // conflicts after rollback. A caller-owned transaction still needs preflight.
    if (nested && list.length) checkOwners(list, this._other.all(id, ids))
    if (replace) this._clearMembers.run(id)
    if (list.length) this._addMembers.run(id, now, ids)
  }

  _rethrowWriteError(id, list, error) {
    // A competing transaction can win the unique index after our check.
    if (list?.length && isMemberUniqueViolation(error)) {
      checkOwners(list, this._other.all(id, JSON.stringify(list)))
      throw makeVmInOtherPoolError(list[0])
    }
    throw mapConstraint(error)
  }

  insert({ name, enabled = true, vmIds = null, syncAfterTx = null }) {
    const now = nowIso()
    const id = `pool_${crypto.randomBytes(4).toString('hex')}`
    const list = vmIds == null ? null : dedupeVmIds(vmIds)
    const nested = this.db.isTransaction
    try {
      return withTransaction(this.db, () => {
        this._insert.run(id, name, enabled ? 1 : 0, now, now)
        if (list?.length) this._writeMembers(id, list, now, false, nested)
        if (typeof syncAfterTx === 'function') {
          const row = { id, name, enabled, created_at: now, updated_at: now }
          syncAfterTx(rowToPool(row, list ? [...list].sort() : []))
        }
        return this.get(id)
      })
    } catch (error) {
      this._rethrowWriteError(id, list, error)
    }
  }

  async insertAsync({ name, enabled = true, vmIds = null, afterTx = null, syncAfterTx = null }) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.insert({ name, enabled, vmIds, syncAfterTx })
    const now = nowIso()
    const id = `pool_${crypto.randomBytes(4).toString('hex')}`
    const list = vmIds == null ? null : dedupeVmIds(vmIds)
    return this._writePg(pgPool, id, list, afterTx, async (client) => {
      const { rows } = await client.query(
        'INSERT INTO vm_pools (id, name, enabled, created_at, updated_at) VALUES ($1, $2, $3, $4, $5) RETURNING *',
        [id, name, enabled ? 1 : 0, now, now],
      )
      if (list?.length) await client.query(ADD_MEMBERS_PG, [id, now, list])
      return rowToPool(rows[0], list ? [...list].sort() : [])
    })
  }

  // A callback runs on the same connection, before commit. Publish once, only
  // after success. An empty list clears membership, an omitted list leaves it alone.
  async _writePg(pgPool, id, list, afterTx, write) {
    const tables = new Set(['vm_pools'])
    if (list) tables.add('vm_pool_members')
    const run = async (client) => {
      const pool = await write(client)
      if (pool && typeof afterTx === 'function') {
        const extra = await afterTx(client, pool)
        if (Array.isArray(extra)) for (const table of extra) tables.add(table)
      }
      return pool
    }
    let pool
    try {
      pool = list || typeof afterTx === 'function' ? await withPgTransaction(pgPool, run) : await run(pgPool)
    } catch (error) {
      if (list?.length && isMemberUniqueViolation(error)) {
        await checkPgOwners(pgPool, id, list)
        throw makeVmInOtherPoolError(list[0])
      }
      throw mapConstraint(error)
    }
    if (pool) notifyPrimaryTablesMutated(this.db, [...tables])
    return pool
  }

  _setField(id, field, value) {
    try {
      const ids = this.db.engine === 'postgres' ? PG_IDS : SQLITE_IDS
      const sql = FIELD_UPDATE[field] + '?, updated_at = ? WHERE id = ? RETURNING *, ' + ids + ' AS vm_ids'
      return rowToPool(this.db.prepare(sql).all(value, nowIso(), id)[0])
    } catch (error) {
      throw mapConstraint(error)
    }
  }

  async _setFieldAsync(id, field, value) {
    const pool = this._resolvePgPool()
    if (!pool || this.db.isTransaction) return this._setField(id, field, value)
    try {
      const sql = FIELD_UPDATE[field] + '$1, updated_at = $2 WHERE id = $3 RETURNING *, ' + PG_IDS + ' AS vm_ids'
      const { rows } = await pool.query(sql, [value, nowIso(), id])
      if (rows.length) notifyPrimaryTablesMutated(this.db, ['vm_pools'])
      return rowToPool(rows[0])
    } catch (error) {
      throw mapConstraint(error)
    }
  }

  rename(id, name) {
    return this._setField(id, 'name', name)
  }

  renameAsync(id, name) {
    return this._setFieldAsync(id, 'name', name)
  }

  setEnabled(id, enabled) {
    return this._setField(id, 'enabled', enabled ? 1 : 0)
  }

  setEnabledAsync(id, enabled) {
    return this._setFieldAsync(id, 'enabled', enabled ? 1 : 0)
  }

  /**
   * Atomically update name, enabled, and/or vm_ids inside a single transaction.
   * Rolls back all fields if any uniqueness or membership constraint fails.
   */
  update(id, { name, enabled, vmIds, syncAfterTx = null } = {}) {
    if (name === undefined && enabled === undefined && vmIds === undefined) return this.get(id)
    // Keep the existing missing-pool result even for an invalid patch.
    if (vmIds !== undefined && !Array.isArray(vmIds) && !this._exists.get(id)) return null
    const list = vmIds === undefined ? null : dedupeVmIds(vmIds)
    const nested = this.db.isTransaction
    const now = nowIso()
    try {
      return withTransaction(this.db, () => {
        // Each update locks the parent before clearing any members.
        if (name !== undefined && !this._name.run(name, now, id).changes) return null
        if (enabled !== undefined && !this._enabled.run(enabled ? 1 : 0, now, id).changes) return null
        if (name === undefined && enabled === undefined && !this._touch.run(now, id).changes) return null
        if (list) this._writeMembers(id, list, now, true, nested)
        if (typeof syncAfterTx === 'function') syncAfterTx(this.get(id))
        return this.get(id)
      })
    } catch (error) {
      this._rethrowWriteError(id, list, error)
    }
  }

  async updateAsync(id, { name, enabled, vmIds, afterTx = null, syncAfterTx = null } = {}) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.update(id, { name, enabled, vmIds, syncAfterTx })
    if (name === undefined && enabled === undefined && vmIds === undefined) return this.getAsync(id)
    const list = vmIds === undefined ? null : dedupeVmIds(vmIds)
    const now = nowIso()
    return this._writePg(pgPool, id, list, afterTx, async (client) => {
      // Preserve conflict precedence for a patch that also renames the pool.
      if (list?.length && name !== undefined) {
        const locked = await client.query('SELECT id FROM vm_pools WHERE id = $1 FOR UPDATE', [id])
        if (!locked.rows.length) return null
        await checkPgOwners(client, id, list)
      }
      const { rows } = await client.query(
        'UPDATE vm_pools SET name = CASE WHEN $1 THEN $2 ELSE name END, ' +
          'enabled = CASE WHEN $3 THEN $4 ELSE enabled END, updated_at = $5 WHERE id = $6 RETURNING *' +
          (list ? '' : ', ' + PG_IDS + ' AS vm_ids'),
        [name !== undefined, name, enabled !== undefined, enabled ? 1 : 0, now, id],
      )
      if (!rows.length) return null
      if (!list) return rowToPool(rows[0])
      await client.query('DELETE FROM vm_pool_members WHERE pool_id = $1', [id])
      if (list.length) await client.query(ADD_MEMBERS_PG, [id, now, list])
      return rowToPool(rows[0], [...list].sort())
    })
  }

  setMembers(id, vmIds) {
    return this.update(id, { vmIds })
  }

  async setMembersAsync(id, vmIds) {
    return this.updateAsync(id, { vmIds })
  }

  deleteIfUnused(id, { syncAfterTx = null } = {}) {
    return withTransaction(this.db, () => {
      if (!this._exists.get(id)) return { ok: false, error: 'vm_pool_not_found' }
      const keys = this.countKeys(id)
      if (keys > 0) return { ok: false, error: 'vm_pool_in_use', keys }
      this._delete.run(id)
      if (typeof syncAfterTx === 'function') syncAfterTx({ id })
      return { ok: true }
    })
  }

  async deleteIfUnusedAsync(id, { afterTx = null, syncAfterTx = null } = {}) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.deleteIfUnused(id, { syncAfterTx })
    const outcome = await withPgTransaction(pgPool, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('vm2api:vm_pool_ref'), hashtext($1))", [id])
      const poolRes = await client.query('SELECT id FROM vm_pools WHERE id = $1 FOR UPDATE', [id])
      if (!poolRes?.rows?.[0]) return { ok: false, error: 'vm_pool_not_found' }
      const keyRes = await client.query(PG_ACTIVE_POOL_KEY_COUNT_SQL, [id])
      const keys = Number(keyRes?.rows?.[0]?.n) || 0
      if (keys > 0) return { ok: false, error: 'vm_pool_in_use', keys }
      await client.query('DELETE FROM vm_pools WHERE id = $1', [id])
      const mutated = typeof afterTx === 'function' ? await afterTx(client, { id }) : null
      return { ok: true, extraTables: Array.isArray(mutated) ? mutated : null }
    })
    if (outcome.ok) {
      const baseTables = ['vm_pools', 'vm_pool_members']
      notifyPrimaryTablesMutated(
        this.db,
        outcome.extraTables ? [...new Set([...baseTables, ...outcome.extraTables])] : baseTables,
      )
      return { ok: true }
    }
    return outcome
  }

  remove(id) {
    const info = this._delete.run(id)
    return info.changes > 0
  }

  async removeAsync(id) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.remove(id)
    const res = await pgPool.query('DELETE FROM vm_pools WHERE id = $1', [id])
    const removed = (res?.rowCount || 0) > 0
    if (removed) notifyPrimaryTablesMutated(this.db, ['vm_pools', 'vm_pool_members'])
    return removed
  }

  /**
   * Drop a slot from every pool. A deleted slot used to keep its membership
   * row, which the panel could neither show nor remove: every save of that
   * pool then failed with "槽位 X 不存在" even though X no longer existed.
   */
  removeVm(vmId) {
    const info = this._deleteVm.run(String(vmId))
    return Number(info.changes) || 0
  }

  async removeVmAsync(vmId) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.removeVm(vmId)
    const res = await pgPool.query('DELETE FROM vm_pool_members WHERE vm_id = $1', [String(vmId)])
    const count = Number(res?.rowCount) || 0
    if (count > 0) notifyPrimaryTablesMutated(this.db, ['vm_pool_members'])
    return count
  }

  /** Drop memberships for slots outside `knownIds`; returns the ids removed. */
  pruneUnknown(knownIds) {
    return this._prune.all(JSON.stringify([...knownIds].map(String))).map((row) => row.vm_id)
  }

  async pruneUnknownAsync(knownIds) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.pruneUnknown(knownIds)
    const res = await pgPool.query('DELETE FROM vm_pool_members WHERE NOT (vm_id = ANY($1::text[])) RETURNING vm_id', [
      [...knownIds].map(String),
    ])
    const stale = (res?.rows || []).map((row) => row.vm_id)
    if (stale.length > 0) notifyPrimaryTablesMutated(this.db, ['vm_pool_members'])
    return stale
  }
}

function mapConstraint(error) {
  const code = String(error?.code || error?.pgCode || '')
  if (code && !/^[0-9A-Z]{5}$/.test(code) && code !== 'SQLITE_CONSTRAINT' && !code.startsWith('SQLITE_CONSTRAINT_')) {
    return error
  }
  const message = String(error?.message || error)
  if (
    (code === '23505' || /UNIQUE|duplicate key/i.test(message)) &&
    /vm_pools|name/i.test(message + ' ' + String(error?.constraint || ''))
  ) {
    return Object.assign(new Error('账号池名称已存在'), { code: 'vm_pool_name_taken' })
  }
  return error
}

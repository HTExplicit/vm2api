/**
 * Rename a stopped local slot. The id is the directory and record name;
 * display `name` is a separate label and is not rewritten here.
 */
import fs from 'node:fs'
import path from 'node:path'
import { isDbOpen, getDb, withTransaction } from '../db/database.mjs'
import { translateSqliteToPg } from '../db/pg/sql-compat.mjs'
import { notifyPrimaryTablesMutated, resolveRepoPgPool, withPgTransaction } from '../db/pg/repo-helper.mjs'
import { invalidateReadCache, invalidateVmSlotReadCache, isValidVmId, writeJsonNoHook } from './vm-file.mjs'
import { retargetBindingList, retargetBindingListPg } from './vm-rename-bindings.mjs'
import { cragLicenseDirectory } from './crag-license.mjs'
import { VmsRepo, upsertPgVmMirror } from '../db/repos/vms-repo.mjs'
import { flushVmDbSyncAsync } from './vm-db-sync.mjs'
import { getActiveCodexRuntimeStore } from '../pool/codex-runtime-store.mjs'

const ID_MAX = 64

const renamingFiles = new Set()

export function parseVmRenameId(value) {
  const id = String(value ?? '').trim()
  if (!id || id.length > ID_MAX || !isValidVmId(id)) {
    return { ok: false, error: '编号只能用字母、数字、下划线和连字符，且不能用保留名' }
  }
  return { ok: true, value: id }
}

/** File-level refusal. A live container is checked separately. */
export function vmRenameBlock(vm, { trustLiveContainerCheck = false } = {}) {
  if (!vm) return { status: 404, code: 'vm_not_found', message: 'vm not found' }
  if (vm.node_id) {
    return { status: 409, code: 'remote_vm', message: '远程节点上的槽不能改编号' }
  }
  const status = String(vm.status || '').toLowerCase()
  const allowStaleStoppedRuntime = status === 'stopped' && trustLiveContainerCheck
  const running = status === 'running' || (!allowStaleStoppedRuntime && vm.runtime?.stopped === false)
  if (running) {
    return { status: 409, code: 'vm_running', message: '运行中的槽不能改编号，请先关机' }
  }
  if (Number(vm.inflight) > 0) {
    return { status: 409, code: 'vm_busy', message: '还有在飞请求，不能改编号' }
  }
  return null
}

const DIRECT_VM_REFERENCES = [
  'accounts',
  'account_runtime',
  'sticky_sessions',
  'slot_browser_profiles',
  'vm_daily_session_creations',
  'vm_daily_session_reservations',
]
const referenceColumns = {
  ...Object.fromEntries(DIRECT_VM_REFERENCES.map((table) => [table, 'vm_id'])),
  vm_pool_members: 'vm_id',
  proxies: 'bound_vm_id',
  api_keys: 'allowed_vms',
  vms: 'id',
  codex_slot_runtime: 'vm_id',
  crag_shop_orders: 'activation_vm_id',
  scheduler_pool_members: 'node_id',
  scheduler_pools: 'config_version',
  scheduler_node_penalties: 'node_id',
  scheduler_sticky_bindings: 'node_id',
  settings: 'value',
}
const referencePairs = Object.entries(referenceColumns)
  .map(([table, column]) => `('${table}', '${column}')`)
  .join(', ')
const PG_REFERENCE_TABLES = `SELECT t.relname AS table_name
  FROM (VALUES ${referencePairs}) AS wanted(table_name, column_name)
  JOIN pg_catalog.pg_namespace n ON n.nspname = current_schema()
  JOIN pg_catalog.pg_class t ON t.relnamespace = n.oid AND t.relname = wanted.table_name::name
  JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attname = wanted.column_name::name
  WHERE t.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`
const SQLITE_REFERENCE_TABLES = `SELECT m.name AS table_name FROM sqlite_master m JOIN pragma_table_info(m.name) c
  WHERE m.type = 'table' AND (m.name, c.name) IN (${referencePairs})`

function referenceTables(db) {
  const rows = db.prepare(db.engine === 'postgres' ? PG_REFERENCE_TABLES : SQLITE_REFERENCE_TABLES).all()
  return new Set(rows.map((row) => row.table_name))
}

// Both drivers apply the same reference changes inside their own transaction.
// A pool containing both names advances only once, including orphan target rows.
function* referenceUpdates(tables, fromId, toId, now, activeUpdated) {
  for (const table of DIRECT_VM_REFERENCES) {
    if (tables.has(table)) yield [table, `UPDATE ${table} SET vm_id = ? WHERE vm_id = ?`, [toId, fromId]]
  }
  for (const table of ['codex_slot_runtime', 'vm_pool_members']) {
    if (!tables.has(table)) continue
    yield [table, `DELETE FROM ${table} WHERE vm_id = ?`, [toId]]
    yield [table, `UPDATE ${table} SET vm_id = ? WHERE vm_id = ?`, [toId, fromId]]
  }
  if (tables.has('crag_shop_orders')) {
    yield [
      'crag_shop_orders',
      'UPDATE crag_shop_orders SET activation_vm_id = ? WHERE activation_vm_id = ?',
      [toId, fromId],
    ]
  }
  const slots = "node_type IN ('claude_vm', 'codex_vm')"
  if (tables.has('scheduler_pool_members') && tables.has('scheduler_pools')) {
    yield [
      'scheduler_pools',
      `UPDATE scheduler_pools SET config_version = config_version + 1, updated_at = ?
       WHERE id IN (SELECT pool_id FROM scheduler_pool_members WHERE ${slots} AND node_id IN (?, ?))`,
      [now, fromId, toId],
    ]
  }
  for (const table of ['scheduler_pool_members', 'scheduler_node_penalties']) {
    if (!tables.has(table)) continue
    yield [table, `DELETE FROM ${table} WHERE ${slots} AND node_id = ?`, [toId]]
    yield [table, `UPDATE ${table} SET node_id = ?, updated_at = ? WHERE ${slots} AND node_id = ?`, [toId, now, fromId]]
  }
  if (tables.has('scheduler_sticky_bindings')) {
    yield [
      'scheduler_sticky_bindings',
      `UPDATE scheduler_sticky_bindings SET node_id = ? WHERE ${slots} AND node_id = ?`,
      [toId, fromId],
    ]
  }
  if (!tables.has('settings')) return
  if (activeUpdated) {
    yield [
      'settings',
      `INSERT INTO settings (key, value, updated_at) VALUES ('active_vm', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [JSON.stringify(toId), now],
    ]
  } else {
    yield [
      'settings',
      "UPDATE settings SET value = ?, updated_at = ? WHERE key = 'active_vm' AND value = ?",
      [JSON.stringify(toId), now, JSON.stringify(fromId)],
    ]
  }
}

function updateRenameCaches(fromId, toId, proxyPool, notify) {
  const errors = []
  for (const update of [
    notify,
    () => proxyPool?.adoptRenamedVmId?.(fromId, toId),
    () => getActiveCodexRuntimeStore()?.retargetVmId?.(fromId, toId),
  ]) {
    try {
      update?.()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) {
    throw Object.assign(new AggregateError(errors, 'slot references committed but cache refresh failed'), {
      code: 'vm_rename_committed',
    })
  }
}

/** Point live references at the new id. Request history stays on the old id. */
export function retargetVmId(
  fromId,
  toId,
  { db: explicitDb = null, mirrorVm = null, mtimeMs = null, activeUpdated = false, proxyPool = null } = {},
) {
  if (fromId === toId) return
  const db = explicitDb || proxyPool?.db || (isDbOpen() ? getDb() : null)
  if (!db) return
  withTransaction(db, () => {
    const tables = referenceTables(db)
    const now = new Date().toISOString()
    for (const [, sql, params] of referenceUpdates(tables, fromId, toId, now, activeUpdated)) {
      db.prepare(sql).run(...params)
    }
    for (const table of ['proxies', 'api_keys']) {
      if (tables.has(table)) retargetBindingList(db, table, fromId, toId)
    }
    if (mirrorVm && tables.has('vms')) {
      const vmsRepo = new VmsRepo(db)
      vmsRepo.upsertFromVmJson(mirrorVm, { mtimeMs })
      vmsRepo.remove(fromId)
    }
  })
  updateRenameCaches(fromId, toId, proxyPool)
}

export async function retargetVmIdAsync(
  fromId,
  toId,
  { db = null, pgPool = null, mirrorVm = null, mtimeMs = null, activeUpdated = false, proxyPool = null } = {},
) {
  if (fromId === toId) return
  const conn = db || proxyPool?.db || (isDbOpen() ? getDb() : null)
  const pool = resolveRepoPgPool(conn, pgPool)
  if (!pool) {
    retargetVmId(fromId, toId, { db: conn, mirrorVm, mtimeMs, activeUpdated, proxyPool })
    return
  }
  const mutated = new Set()
  await withPgTransaction(pool, async (client) => {
    const { rows } = await client.query(PG_REFERENCE_TABLES)
    const tables = new Set(rows.map((row) => row.table_name))
    const now = new Date().toISOString()
    for (const [table, sql, params] of referenceUpdates(tables, fromId, toId, now, activeUpdated)) {
      const result = await client.query(translateSqliteToPg(sql).sql, params)
      if (result.rowCount) mutated.add(table)
    }
    for (const table of ['proxies', 'api_keys']) {
      if (tables.has(table) && (await retargetBindingListPg(client, table, fromId, toId))) mutated.add(table)
    }
    if (mirrorVm && tables.has('vms')) {
      await upsertPgVmMirror(client, mirrorVm, mtimeMs, now)
      await client.query('DELETE FROM vms WHERE id = $1', [fromId])
      mutated.add('vms')
    }
  })
  updateRenameCaches(fromId, toId, proxyPool, () => {
    if (mutated.size) notifyPrimaryTablesMutated(conn, [...mutated])
  })
}

/** Validate before the caller closes a browser or changes any slot state. */
function checkRenameFiles(projectRoot, fromId, toId, trustLiveContainerCheck) {
  const parsed = parseVmRenameId(toId)
  if (!parsed.ok) return { ok: false, status: 400, code: 'invalid_id', message: parsed.error }
  const nextId = parsed.value
  if (nextId === fromId) return { ok: true, id: fromId, unchanged: true }

  const dir = path.resolve(projectRoot, 'vms')
  const fromFile = path.join(dir, `${fromId}.json`)
  const toFile = path.join(dir, `${nextId}.json`)
  const toHome = path.join(dir, nextId)
  if (renamingFiles.has(fromFile) || renamingFiles.has(toFile)) {
    return { ok: false, status: 409, code: 'vm_busy', message: '槽位正在改编号' }
  }
  if (!fs.existsSync(fromFile)) {
    return { ok: false, status: 404, code: 'vm_not_found', message: 'vm not found' }
  }
  let vm
  try {
    vm = JSON.parse(fs.readFileSync(fromFile, 'utf8'))
  } catch {
    return { ok: false, status: 404, code: 'vm_not_found', message: 'vm not found' }
  }
  const blocked = vmRenameBlock(vm, { trustLiveContainerCheck })
  if (blocked) return { ok: false, ...blocked }
  if (fs.existsSync(toFile) || fs.existsSync(toHome)) {
    return { ok: false, status: 409, code: 'vm_id_taken', message: '这个编号已经有槽' }
  }
  const licenseDir = cragLicenseDirectory(projectRoot, vm)
  const deviceBound = fs.existsSync(path.join(licenseDir, 'device.json'))
  let registration = ''
  if (!deviceBound) {
    try {
      registration = fs.readFileSync(path.join(licenseDir, 'registration.code'), 'utf8').trim()
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  if (deviceBound || /^(CRAGL1|CRAGS1)(?:\.|$)/.test(registration)) {
    return {
      ok: false,
      status: 409,
      code: 'vm_rename_crag_bound',
      message: '该槽已有绑定编号的 CRAG 设备或订阅授权，不能改编号',
    }
  }
  return { ok: true, id: nextId, vm }
}

function occupiedProfile() {
  return { ok: false, status: 409, code: 'vm_id_taken', message: '这个编号已经有槽' }
}

export function preflightVmRename(projectRoot, fromId, toId, { proxyPool, db, trustLiveContainerCheck = false } = {}) {
  const checked = checkRenameFiles(projectRoot, fromId, toId, trustLiveContainerCheck)
  if (!checked.ok || checked.unchanged) return checked
  const conn = db || proxyPool?.db || (isDbOpen() ? getDb() : null)
  if (
    conn &&
    referenceTables(conn).has('slot_browser_profiles') &&
    conn.prepare('SELECT 1 FROM slot_browser_profiles WHERE vm_id = ? LIMIT 1').get(checked.id)
  ) {
    return occupiedProfile()
  }
  return checked
}

function renamedRecord(vm, id) {
  const next = { ...vm, id, updated_at: new Date().toISOString() }
  if (vm.runtime) {
    next.runtime = { ...vm.runtime, stopped: true }
    for (const key of [
      'container',
      'hostname',
      'pid',
      'ip',
      'started_at',
      'user',
      'worker_run_dir',
      'worker_socket',
      'worker_token_file',
      'kernel_socket',
      'codex_kernel_socket',
    ])
      delete next.runtime[key]
  }
  return next
}

// The disk operation is identical for both database drivers. A pending native
// transaction keeps both names reserved until it commits or the files are restored.
function moveSlot(projectRoot, fromId, checked, discardContainer, retarget) {
  if (!checked.ok || checked.unchanged) return checked
  const nextId = checked.id
  const dir = path.resolve(projectRoot, 'vms')
  const fromFile = path.join(dir, fromId + '.json')
  const toFile = path.join(dir, nextId + '.json')
  const fromHome = path.join(dir, fromId)
  const toHome = path.join(dir, nextId)
  const activeFile = path.join(dir, 'active.json')
  const next = renamedRecord(checked.vm, nextId)
  const nextBytes = JSON.stringify(next, null, 2)
  const result = { ok: true, id: nextId, vm: next }
  let original, originalMode, originalActive, activeMode, newActive
  let published = false,
    moved = false,
    removed = false,
    switched = false
  renamingFiles.add(fromFile)
  renamingFiles.add(toFile)
  function finish(reply) {
    renamingFiles.delete(fromFile)
    renamingFiles.delete(toFile)
    return reply
  }
  function rollback(error) {
    if (error?.code === 'vm_rename_committed') {
      return finish({ ok: false, id: nextId, status: 500, code: error.code, message: '编号已变更，运行态缓存更新失败' })
    }
    if (!published && error?.code === 'EEXIST') return finish(occupiedProfile())
    try {
      if (removed) writeJsonNoHook(fromFile, original, { mode: originalMode, exclusive: true })
      if (moved) {
        if (fs.existsSync(fromHome)) throw new Error('original directory in use')
        fs.renameSync(toHome, fromHome)
      }
      if (switched && fs.readFileSync(activeFile, 'utf8') === newActive) {
        writeJsonNoHook(activeFile, originalActive, { mode: activeMode })
      }
      if (published) {
        if (fs.readFileSync(toFile, 'utf8') !== nextBytes) throw new Error('renamed record changed')
        fs.unlinkSync(toFile)
      }
    } catch {
      return finish({
        ok: false,
        status: 500,
        code: 'vm_rename_recovery_required',
        message: '改编号回滚未完成，请核对两个编号的槽位资料',
      })
    } finally {
      invalidateVmSlotReadCache(projectRoot, fromId)
      invalidateVmSlotReadCache(projectRoot, nextId)
    }
    return finish({ ok: false, status: 500, code: 'vm_rename_failed', message: '改编号失败，槽位文件已保持原编号' })
  }
  try {
    original = fs.readFileSync(fromFile)
    originalMode = fs.statSync(fromFile).mode & 0o777
    if (discardContainer) {
      const discarded = discardContainer(fromId)
      if (!discarded?.ok)
        return finish({
          ok: false,
          status: 409,
          code: discarded?.code || 'container_remove_failed',
          message: discarded?.error || '移除旧容器失败',
        })
    }
    writeJsonNoHook(toFile, nextBytes, { mode: 0o600, exclusive: true })
    published = true
    if (fs.existsSync(fromHome)) {
      if (fs.existsSync(toHome)) throw new Error('target directory in use')
      fs.renameSync(fromHome, toHome)
      moved = true
    }
    fs.unlinkSync(fromFile)
    removed = true
    invalidateReadCache(fromFile)
    invalidateVmSlotReadCache(projectRoot, fromId)
    if (fs.existsSync(activeFile)) {
      originalActive = fs.readFileSync(activeFile)
      const active = JSON.parse(originalActive)
      if (active?.active_vm === fromId) {
        activeMode = fs.statSync(activeFile).mode & 0o777
        newActive = JSON.stringify({ ...active, active_vm: nextId, updated_at: next.updated_at }, null, 2)
        writeJsonNoHook(activeFile, newActive, { mode: activeMode })
        switched = true
      }
    }
    const pending = retarget({ mirrorVm: next, mtimeMs: fs.statSync(toFile).mtimeMs, activeUpdated: switched })
    return pending ? pending.then(() => finish(result), rollback) : finish(result)
  } catch (error) {
    return rollback(error)
  }
}

export function renameVmId(projectRoot, fromId, toId, { discardContainer, proxyPool, db } = {}) {
  const checked = preflightVmRename(projectRoot, fromId, toId, {
    db,
    proxyPool,
    trustLiveContainerCheck: Boolean(discardContainer),
  })
  return moveSlot(projectRoot, fromId, checked, discardContainer, (fields) =>
    retargetVmId(fromId, checked.id, { db, proxyPool, ...fields }),
  )
}

export async function renameVmIdAsync(projectRoot, fromId, toId, { discardContainer, proxyPool, db, pgPool } = {}) {
  const conn = db || proxyPool?.db || (isDbOpen() ? getDb() : null)
  const pool = resolveRepoPgPool(conn, pgPool)
  if (!pool) return renameVmId(projectRoot, fromId, toId, { discardContainer, proxyPool, db: conn })
  const checked = checkRenameFiles(projectRoot, fromId, toId, Boolean(discardContainer))
  if (!checked.ok || checked.unchanged) return checked
  await flushVmDbSyncAsync()
  try {
    const { rows } = await pool.query('SELECT 1 FROM slot_browser_profiles WHERE vm_id = $1 LIMIT 1', [checked.id])
    if (rows.length) return occupiedProfile()
  } catch (error) {
    if (error.code !== '42P01') throw error
  }
  // Another rename can finish during the asynchronous preflight.
  const current = checkRenameFiles(projectRoot, fromId, checked.id, Boolean(discardContainer))
  return moveSlot(projectRoot, fromId, current, discardContainer, (fields) =>
    retargetVmIdAsync(fromId, checked.id, { db: conn, pgPool: pool, proxyPool, ...fields }),
  )
}

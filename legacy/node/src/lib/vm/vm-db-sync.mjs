/**
 * VM metadata DB mirror — write-through + reconcile + fs.watch.
 *
 * Policy (aligned with `vms-repo.mjs`):
 *   - `vms/*.json` stay the runtime metadata single-writer surface; live OAuth
 *     secrets stay strictly in the slot worker `credentials.json`.
 *   - Every vm.json write is mirrored into the `vms` table (non-secret metadata,
 *     identity, expiry, and credential presence flags only):
 *       1. write-through hook installed on vm-file.atomicWriteJson
 *       2. explicit syncVmFile() calls from writers that bypass vm-file
 *       3. startup reconcile: newer file → upsert; missing file + DB row →
 *          rebuild the file from vm_json (disaster/restore pull-up)
 *       4. fs.watch on vms/ (debounced) catches external edits
 *   - active.json ↔ settings.active_vm mirrored the same way.
 *
 * All entry points no-op safely when the global DB is not open, so unit
 * tests that exercise oauth-credentials/vm-registry against bare temp dirs
 * keep working without a database.
 */

import fs from 'node:fs'
import path from 'node:path'
import { isDbOpen, getDb, getPgPool } from '../db/database.mjs'
import { notifyDbTablesMutated } from '../cache/index.mjs'
import { VmsRepo, vmMirrorBatch } from '../db/repos/vms-repo.mjs'
import { VmPoolsRepo } from '../db/repos/vm-pools-repo.mjs'
import { deleteCodexRuntimePgAsync } from '../db/repos/codex-runtime-repo.mjs'
import { getActiveCodexRuntimeStore } from '../pool/codex-runtime-store.mjs'
import { setVmWriteHook, atomicWriteJson, invalidateReadCache, isVmRecordFile } from './vm-file.mjs'
import { migrateScheduleFields, reclaimAssignedVms, repairSlotSmbios, repairVmProxyCliEnabled } from './vm-registry.mjs'

const ACTIVE_VM_KEY = 'active_vm'
const WATCH_DEBOUNCE_MS = 500
const PG_UPSERT_BATCH_CHUNK = 100
const PG_RETRY_BASE_MS = 1_000
const PG_RETRY_MAX_MS = 30_000
const DB_SYNC_WARN_THROTTLE_MS = 30_000
const DB_SYNC_WARN_CACHE_MAX = 1024

let _repo = null
let _watcher = null
let _watchTimer = null
let _projectRoot = null
let _explicitPgPool = null
let _watchFullScan = false
let _lastActiveVmId = null
// undefined = no queued operation, null = clear. Keep the latest request visible until acknowledged.
let _pgPendingActive
let _pgFlushScheduled = false
let _pgFlushChain = Promise.resolve()
let _pgRetryTimer = null
let _pgRetryAttempts = 0
let _mirrorFailureCount = 0

const _lastSyncedMtime = new Map() // filePath -> Math.floor(mtimeMs)
const _watchDirtyFiles = new Set() // base filenames changed inside vms/
const _pgPendingVms = new Map() // vmId -> latest snapshot, or null for a pending DELETE
const _lastWarnAtByKey = new Map() // `${op}:${id}` -> timestamp ms

export function getVmDbSyncFailureCount() {
  return _mirrorFailureCount
}

function recordVmDbSyncFailure(key, op, err) {
  _mirrorFailureCount += 1
  const id = String(key || 'unknown')
  const throttleKey = `${op}:${id}`
  const now = Date.now()
  const last = _lastWarnAtByKey.get(throttleKey) || 0
  if (now - last >= DB_SYNC_WARN_THROTTLE_MS) {
    _lastWarnAtByKey.set(throttleKey, now)
    if (_lastWarnAtByKey.size > DB_SYNC_WARN_CACHE_MAX) {
      const oldest = _lastWarnAtByKey.keys().next().value
      if (oldest !== undefined) _lastWarnAtByKey.delete(oldest)
    }
    console.warn(`[vm-db-sync] ${op} failed for ${id} (failures=${_mirrorFailureCount}): ${err?.message || err}`)
  }
}

function repo() {
  if (!isDbOpen()) return null
  if (!_repo || _repo.db !== getDb()) _repo = new VmsRepo(getDb())
  return _repo
}

function resolvePgPool() {
  if (_explicitPgPool && typeof _explicitPgPool.query === 'function') return _explicitPgPool
  if (!isDbOpen()) return null
  const db = getDb()
  if (db?.engine === 'postgres') {
    const pool = getPgPool()
    if (pool && typeof pool.query === 'function') return pool
  }
  return null
}

/** Optional test/runtime seam to bind or clear an explicit async pgPool. */
export function setVmDbSyncPgPool(pgPool = null) {
  _explicitPgPool = pgPool || null
  if (!_explicitPgPool) clearPgRetryTimer()
}

function queueActiveVm(id) {
  if (id === _pgPendingActive || (id !== null && _pgPendingActive === undefined && id === _lastActiveVmId)) return
  _pgPendingActive = id
  schedulePgFlush()
}

async function writeActiveVmPg(pgPool, activeVmId) {
  if (activeVmId === null) return pgPool.query('DELETE FROM settings WHERE key = $1', [ACTIVE_VM_KEY])
  await pgPool.query(
    `INSERT INTO settings (key, value, updated_at)
    VALUES ($1, $2, $3)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [ACTIVE_VM_KEY, JSON.stringify(activeVmId), new Date().toISOString()],
  )
}

function clearPgRetryTimer() {
  if (_pgRetryTimer) clearTimeout(_pgRetryTimer)
  _pgRetryTimer = null
  _pgRetryAttempts = 0
}

function hasPendingPgWrites() {
  return _pgPendingVms.size > 0 || _pgPendingActive !== undefined
}

function schedulePgRetry() {
  if (!hasPendingPgWrites() || _pgRetryTimer) return
  const delay = Math.min(PG_RETRY_BASE_MS * 2 ** Math.min(_pgRetryAttempts, 5), PG_RETRY_MAX_MS)
  _pgRetryAttempts += 1
  _pgRetryTimer = setTimeout(() => {
    _pgRetryTimer = null
    if (hasPendingPgWrites()) flushInBackground('pg-retry')
  }, delay)
  if (typeof _pgRetryTimer.unref === 'function') _pgRetryTimer.unref()
}

function flushInBackground(label) {
  void flushVmDbSyncAsync().catch((err) => recordVmDbSyncFailure(label, 'flush', err))
}

function schedulePgFlush() {
  if (_pgFlushScheduled) return
  _pgFlushScheduled = true
  queueMicrotask(() => {
    // An explicit drain may already have taken responsibility for this turn.
    if (_pgFlushScheduled) flushInBackground('pg-flush')
  })
}

// A snapshot stays queued until its database statement succeeds. An update that
// arrived during the await owns a different entry and cannot be acknowledged here.
async function writeVmBatch(pgPool, entries, result, now) {
  const current = entries.filter(([id, item]) => _pgPendingVms.get(id) === item)
  if (!current.length) return
  const item = current[0][1]
  let encoding = item !== null
  try {
    if (item === null) {
      const ids = current.map(([id]) => id)
      if (ids.length === 1) await pgPool.query('DELETE FROM vms WHERE id = $1', ids)
      else await pgPool.query('DELETE FROM vms WHERE id = ANY($1::text[])', [ids])
      result.deleted += ids.length
    } else {
      const { sql, params } = vmMirrorBatch(
        current.map(([, row]) => row),
        now,
        item.watch,
      )
      encoding = false
      const res = await pgPool.query(sql, params)
      result.upserted += res?.rowCount ?? current.length
    }
    for (const [id, sent] of current) {
      if (_pgPendingVms.get(id) === sent) _pgPendingVms.delete(id)
    }
  } catch (error) {
    // Split only data/constraint failures. Retrying every row on a connection
    // outage would amplify the outage and discard the benefit of batching.
    const isolated = encoding || /^(22|23)/.test(error?.code)
    if (current.length > 1 && isolated) {
      const half = current.length >> 1
      const first = await writeVmBatch(pgPool, current.slice(0, half), result, now)
      const second = await writeVmBatch(pgPool, current.slice(half), result, now)
      return first || second
    }
    if (item === null) recordVmDbSyncFailure(current[0][0], 'pg-delete', error)
    if (!isolated) throw error
    return error
  }
}

async function writeVmBatches(pgPool, entries, result, now) {
  let failure
  for (let i = 0; i < entries.length; i += PG_UPSERT_BATCH_CHUNK) {
    const error = await writeVmBatch(pgPool, entries.slice(i, i + PG_UPSERT_BATCH_CHUNK), result, now)
    failure ??= error
  }
  return failure
}

/** Ordered drain shared by direct writes, watch notifications and explicit deletions. */
export function flushVmDbSyncAsync() {
  _pgFlushScheduled = false
  const run = async () => {
    const pgPool = resolvePgPool()
    const result = { upserted: 0, deleted: 0, activeUpdated: false }
    if (!pgPool) {
      _pgPendingVms.clear()
      _pgPendingActive = undefined
    }
    try {
      for (let round = 0; round < 8 && hasPendingPgWrites(); round++) {
        const writes = []
        const watches = []
        const deletes = []
        for (const pair of _pgPendingVms) {
          const item = pair[1]
          if (item === null) deletes.push(pair)
          else if (item.watch) watches.push(pair)
          else writes.push(pair)
        }
        const now = writes.length || watches.length ? new Date().toISOString() : null
        const writeError = writes.length ? await writeVmBatches(pgPool, writes, result, now) : null
        const watchError = watches.length ? await writeVmBatches(pgPool, watches, result, now) : null
        const active = _pgPendingActive
        // Do not publish a selection before its own queued insert is acknowledged.
        if (active !== undefined && (active === null || !_pgPendingVms.get(String(active)))) {
          if (active === null || active !== _lastActiveVmId) {
            // A lost reply can follow a commit. Until acknowledgement no earlier value is safe to reuse.
            _lastActiveVmId = undefined
            await writeActiveVmPg(pgPool, active)
            _lastActiveVmId = active
            result.activeUpdated = true
          }
          if (_pgPendingActive === active) _pgPendingActive = undefined
        }
        // Delete failures are counted and retried. Existing callers receive the acknowledged count.
        const deleteError = deletes.length
          ? await writeVmBatches(pgPool, deletes, result, now).catch((error) => error)
          : null
        if (writeError || watchError) throw writeError || watchError
        if (deleteError) break
      }
      return result
    } finally {
      if (hasPendingPgWrites()) schedulePgRetry()
      else clearPgRetryTimer()
      const changed = []
      if (result.upserted || result.deleted) changed.push('vms')
      if (result.activeUpdated) changed.push('settings')
      if (changed.length) notifyDbTablesMutated(changed)
    }
  }
  const next = _pgFlushChain.then(run)
  _pgFlushChain = next.catch(() => {})
  return next
}

function isVmJsonPath(filePath) {
  if (path.basename(path.dirname(filePath)) !== 'vms') return false
  const base = path.basename(filePath)
  return isVmRecordFile(base) || base === 'active.json'
}

// A legacy filename can be the only copy of a slot. Once its canonical file
// exists, even an unreadable one, a copy must not replace the recovery row.
function shadowsCanonicalSlot(file, id, inventory) {
  const name = id + '.json'
  if (path.basename(file) === name) return false
  return inventory ? inventory.has(name) : fs.readdirSync(path.dirname(file)).includes(name)
}

// Direct writes own the value. Watch observations use the same queue, with
// a freshness predicate in the SQL statement instead of an asynchronous pre-read.
function mirrorVmFile(file, data, pgPool, r, watch, inventory) {
  const name = path.basename(file)
  const active = name === 'active.json'
  const parsed = data && typeof data === 'object'
  const supplied = parsed || typeof data === 'string'
  // Active pointers can change twice in one millisecond. Compare their values.
  if (active && supplied) fs.accessSync(file)
  const mtimeMs = active ? null : fs.statSync(file).mtimeMs
  if (watch && !active && Math.floor(mtimeMs) <= (_lastSyncedMtime.get(file) ?? -Infinity)) return true
  const vm = parsed ? data : JSON.parse(supplied ? data : fs.readFileSync(file, 'utf8'))
  if (active) {
    const id = vm?.active_vm
    if (!id) return true
    if (pgPool) queueActiveVm(id)
    else if (!watch || id !== r.getActiveVmId()) {
      r.setActiveVmId(id)
      _lastActiveVmId = id
    }
    return true
  }
  if (!vm?.id) return false
  const id = String(vm.id)
  if (shadowsCanonicalSlot(file, id, inventory)) return false
  if (pgPool) {
    // A different file with a copied ID cannot cancel this path's deletion.
    if (watch && _pgPendingVms.get(id) === null && name !== id + '.json') return false
    _pgPendingVms.set(id, { vm: parsed ? structuredClone(vm) : vm, mtimeMs, watch })
    schedulePgFlush()
  } else {
    const row = watch && r.get(id)
    if (!row || (row.file_mtime_ms ?? 0) < Math.floor(mtimeMs)) r.upsertFromVmJson(vm, { mtimeMs, returning: false })
  }
  _lastSyncedMtime.set(file, Math.floor(mtimeMs))
  return true
}

export function syncVmFile(filePath, parsedOrData = undefined) {
  const pgPool = resolvePgPool()
  const r = pgPool ? null : repo()
  if (!pgPool && !r) return false
  try {
    return mirrorVmFile(filePath, parsedOrData, pgPool, r, false)
  } catch (err) {
    recordVmDbSyncFailure(path.basename(String(filePath || '')), 'sync', err)
    return false
  }
}

/** Remove a VM row (called when the vm.json file is deleted). */
export function removeVmFromDb(id) {
  if (!id) return false
  const key = String(id)
  if (_projectRoot != null) {
    _lastSyncedMtime.delete(path.join(_projectRoot, 'vms', `${key}.json`))
  }
  const pgPool = resolvePgPool()
  const r = pgPool ? null : repo()
  if (!pgPool && !r) return false
  let removed = false
  if (pgPool) {
    _pgPendingVms.set(key, null)
    schedulePgFlush()
    removed = true
  } else {
    removed = r.remove(id)
  }
  // A deleted slot must not linger in named pools or codex_slot_runtime: the panel
  // cannot render or uncheck an unknown id, and every save of that pool used to fail.
  const store = getActiveCodexRuntimeStore()
  if (store) {
    void store.delete(id).catch(() => {})
  } else if (isDbOpen()) {
    if (pgPool) {
      void deleteCodexRuntimePgAsync(pgPool, id).catch(() => {})
    } else {
      try {
        getDb().prepare('DELETE FROM codex_slot_runtime WHERE vm_id = ?').run(key)
      } catch {}
    }
  }
  if (isDbOpen()) {
    try {
      new VmPoolsRepo(getDb()).removeVm(id)
    } catch {}
  }
  return removed
}

function pruneVmPools(knownIds) {
  if (!isDbOpen()) return []
  try {
    return new VmPoolsRepo(getDb()).pruneUnknown(knownIds)
  } catch {
    return []
  }
}

/** Forget settings.active_vm so startup reconcile does not rewrite active.json. */
export function clearActiveVmFromDb() {
  if (resolvePgPool()) {
    queueActiveVm(null)
    return true
  }
  _lastActiveVmId = null
  _pgPendingActive = undefined
  const r = repo()
  if (!r) return false
  r.clearActiveVmId()
  return true
}

/**
 * Startup reconcile:
 *   - file newer than DB row (or row missing) → upsert from file
 *   - DB row exists but file missing → rebuild file from vm_json
 * @returns {{ upserted: number, rebuilt: number, active: string|null }}
 */
export function reconcileVms(projectRoot) {
  const r = repo()
  if (!r) return { upserted: 0, rebuilt: 0, active: null }
  const dir = path.join(projectRoot, 'vms')
  const out = { upserted: 0, rebuilt: 0, active: null }
  const seen = new Set()
  const changes = []
  function publishChanges() {
    const rows = changes.splice(0)
    if (rows.length > 1 && r.db.engine === 'postgres') {
      try {
        const { sql, params } = vmMirrorBatch(rows)
        r.db.prepare(sql).run(...params)
        out.upserted += rows.length
        return
      } catch {
        // Duplicate IDs or one invalid row must not prevent other slots from being mirrored.
      }
    }
    for (const { vm, mtimeMs, name } of rows) {
      try {
        r.upsertFromVmJson(vm, { mtimeMs, returning: false })
        out.upserted++
      } catch (error) {
        recordVmDbSyncFailure(name, 'reconcile-file', error)
      }
    }
  }

  // Fetch existing mtimes in one query instead of N per-file r.get() round trips.
  const dbMtimes = new Map()
  for (const row of r.db.prepare('SELECT id, file_mtime_ms FROM vms').all()) {
    if (row?.id) dbMtimes.set(String(row.id), Number(row.file_mtime_ms) || 0)
  }

  if (fs.existsSync(dir)) {
    const inventory = new Set(fs.readdirSync(dir))
    for (const f of inventory) {
      if (!isVmRecordFile(f)) continue
      // An unreadable or mismatched file is still evidence of a local slot.
      // Do not drop its pool membership or try to replace the file.
      seen.add(f.slice(0, -5))
      const file = path.join(dir, f)
      try {
        const vm = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (!vm?.id) continue
        const id = String(vm.id)
        seen.add(id)
        if (shadowsCanonicalSlot(file, id, inventory)) continue
        const st = fs.statSync(file)
        const mtimeFloor = Math.floor(st.mtimeMs)
        _lastSyncedMtime.set(file, mtimeFloor)
        const prevMtime = dbMtimes.has(id) ? dbMtimes.get(id) : null
        if (prevMtime === null || prevMtime < mtimeFloor) {
          changes.push({ vm, mtimeMs: st.mtimeMs, name: f })
          if (changes.length === PG_UPSERT_BATCH_CHUNK) publishChanges()
        }
      } catch (err) {
        recordVmDbSyncFailure(f, 'reconcile-file', err)
      }
    }
  }

  if (changes.length) publishChanges()

  // Filter before transferring and decoding blobs. A stale inventory must
  // never grant permission to overwrite an unreadable or newly created file.
  for (const { id, vm } of r.missingFiles(seen)) {
    // A row still exists while its DELETE is queued, running or waiting for retry.
    if (!id || _pgPendingVms.get(id) === null) continue
    seen.add(id)
    if (!vm) continue
    const name = `${id}.json`
    if (!isVmRecordFile(name) || /[\\/]/.test(name) || vm.id !== id) continue
    try {
      fs.mkdirSync(dir, { recursive: true })
      atomicWriteJson(path.join(dir, name), vm, { mode: 0o600, exclusive: true })
      out.rebuilt += 1
    } catch (err) {
      if (err.code !== 'EEXIST') recordVmDbSyncFailure(id, 'reconcile-rebuild', err)
    }
  }

  // Pool memberships for slots that exist nowhere any more (file deleted outside
  // the panel, or DB row gone). Rebuilt rows above count as alive.
  out.pruned_pool_members = pruneVmPools(seen)

  // active.json ↔ settings.active_vm
  const activeFile = path.join(dir, 'active.json')
  try {
    if (fs.existsSync(activeFile)) {
      const a = JSON.parse(fs.readFileSync(activeFile, 'utf8'))
      if (a?.active_vm) {
        r.setActiveVmId(a.active_vm)
        _lastActiveVmId = a.active_vm
        out.active = a.active_vm
      }
    } else if (_pgPendingActive === undefined) {
      const dbActive = r.getActiveVmId()
      if (dbActive) {
        fs.mkdirSync(dir, { recursive: true })
        atomicWriteJson(activeFile, { active_vm: dbActive, updated_at: new Date().toISOString() }, { exclusive: true })
        _lastActiveVmId = dbActive
        out.active = dbActive
      }
    }
  } catch (err) {
    recordVmDbSyncFailure('active.json', 'reconcile-active', err)
  }

  return out
}

/**
 * Install the write-through hook + directory watcher.
 * Call once at server startup, after openDatabase().
 */
export function initVmDbSync(projectRoot, { watch = true } = {}) {
  _projectRoot = projectRoot
  setVmWriteHook((filePath, parsedOrData) => {
    if (isVmJsonPath(filePath)) syncVmFile(filePath, parsedOrData)
  })
  const result = reconcileVms(projectRoot)
  // Older releases soft-deleted tenants without releasing their assigned slots.
  // Only confirmed deletions qualify; disabled/missing users and private slots stay isolated.
  const deletedOwners = isDbOpen()
    ? new Set(
        getDb()
          .prepare('SELECT id FROM users WHERE deleted_at IS NOT NULL')
          .all()
          .map((row) => row.id),
      )
    : new Set()
  result.reclaimed_vm_ids = reclaimAssignedVms(projectRoot, deletedOwners, {
    onError: (error, name) => {
      console.warn(`[vm] ownership recovery skipped ${name}: ${error.code || error.name}`)
    },
  })
  try {
    result.proxy_cli_repaired = repairVmProxyCliEnabled(projectRoot).length
  } catch {
    result.proxy_cli_repaired = 0
  }
  try {
    result.smbios_repaired = repairSlotSmbios(projectRoot).length
  } catch {
    result.smbios_repaired = 0
  }
  try {
    const migrated = migrateScheduleFields(projectRoot)
    result.schedule_migrated = migrated.length
    for (const row of migrated) {
      console.warn(
        `[vm] schedule state ${row.id}: ${row.from || '-'} -> ${row.state}${row.reason ? `:${row.reason}` : ''}`,
      )
    }
  } catch (error) {
    console.warn(`[vm] schedule state migration failed: ${error?.message || error}`)
    result.schedule_migrated = 0
  }
  if (watch) startVmWatch(projectRoot)
  return result
}

/**
 * Record the current mtime of every record the watcher has no baseline for. The watcher then syncs only edits made
 * after it started: macOS FSEvents can deliver creation events from just before `fs.watch` began, which would
 * otherwise read an untouched file as an external edit (Linux inotify does not replay). A record already synced
 * keeps its own baseline.
 */
function seedWatchBaseline(dir) {
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const base of names) {
    if (!isVmRecordFile(base) && base !== 'active.json') continue
    const file = path.join(dir, base)
    // A restart while a deletion is outstanding must not treat a
    // replacement as an untouched file from the previous lifetime.
    if (_lastSyncedMtime.has(file) || _pgPendingVms.get(base.slice(0, -5)) === null) continue
    try {
      _lastSyncedMtime.set(file, Math.floor(fs.statSync(file).mtimeMs))
    } catch {}
  }
}

/** Debounced fs.watch on vms/ — catches external edits/manual fixes incrementally. */
export function startVmWatch(projectRoot) {
  stopVmWatch()
  schedulePgRetry()
  const dir = path.join(projectRoot, 'vms')
  if (!fs.existsSync(dir)) return false
  seedWatchBaseline(dir)
  try {
    _watcher = fs.watch(dir, (_eventType, filename) => {
      if (typeof filename === 'string' && filename) {
        const base = path.basename(filename)
        if (isVmRecordFile(base) || base === 'active.json') {
          // Routing cannot wait for the debounced database mirror.
          invalidateReadCache(path.join(dir, base))
          _watchDirtyFiles.add(base)
        } else {
          // Ignore temp files (.tmp) and unrelated files to prevent 200-VM watch storms
          return
        }
      } else {
        invalidateReadCache()
        _watchFullScan = true
      }
      if (_watchTimer) clearTimeout(_watchTimer)
      _watchTimer = setTimeout(() => {
        _watchTimer = null
        try {
          mirrorWatchedFiles(dir)
        } catch {}
      }, WATCH_DEBOUNCE_MS)
      if (typeof _watchTimer.unref === 'function') _watchTimer.unref()
    })
    // Standalone watches and root switches must evict the right baseline
    // on removeVmFromDb, including a recreation with an identical mtime.
    _projectRoot = projectRoot
    return true
  } catch {
    // non-fatal: write-through hook still covers the primary path
    _watcher = null
    return false
  }
}

// A watch pass must never rebuild deleted files.
function mirrorWatchedFiles(dir) {
  const pgPool = resolvePgPool()
  const r = pgPool ? null : repo()
  if (!pgPool && !r) return
  const inventory = _watchFullScan ? new Set(fs.readdirSync(dir)) : null
  const targets = inventory || [..._watchDirtyFiles]
  _watchDirtyFiles.clear()
  _watchFullScan = false
  for (const name of targets) {
    if (!isVmRecordFile(name) && name !== 'active.json') continue
    const file = path.join(dir, name)
    try {
      mirrorVmFile(file, undefined, pgPool, r, true, inventory)
    } catch {
      _lastSyncedMtime.delete(file)
    }
  }
}

export function stopVmWatch() {
  if (_watchTimer) {
    clearTimeout(_watchTimer)
    _watchTimer = null
  }
  clearPgRetryTimer()
  _watchDirtyFiles.clear()
  _watchFullScan = false
  if (_watcher) {
    try {
      _watcher.close()
    } catch {}
    _watcher = null
  }
}

/** Test helper: inspect/clear in-process mtime cache. */
export function resetVmDbSyncState() {
  clearPgRetryTimer()
  _lastSyncedMtime.clear()
  _watchDirtyFiles.clear()
  _watchFullScan = false
  _lastActiveVmId = null
  _pgPendingVms.clear()
  _pgPendingActive = undefined
  _pgFlushScheduled = false
  _mirrorFailureCount = 0
  _lastWarnAtByKey.clear()
}

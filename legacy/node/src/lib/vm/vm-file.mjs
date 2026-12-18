/**
 * Safe vm.json / slot-file writes (T7).
 *
 * - atomicWriteJson: write to a temp file in the same dir then rename, so a
 *   concurrent reader (or a crash mid-write) never sees a torn/partial file.
 * - withVmLock: per-path async mutex to serialize read-modify-write sequences
 *   that span `await` boundaries (e.g. the admin sessionKey import path).
 * - writeJsonIfChanged: skip the write entirely when the on-disk content is
 *   byte-identical, cutting per-request write amplification.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..')

/**
 * Names inside `vms/` that are not slot records: `active.json` is the active
 * pointer, `<id>-chat.json` is a test-chat side file, and `create`/`import`
 * collide with the `/api/panel/vms/:id` route segments.
 */
const RESERVED_VM_IDS = new Set(['active', 'create', 'create-options', 'import', 'package'])

/** True when `id` must not be used for a slot record. */
export function isReservedVmId(id) {
  const s = String(id || '').toLowerCase()
  return !s || RESERVED_VM_IDS.has(s) || s.endsWith('-chat')
}

/** Slot ids are filename-safe (`[A-Za-z0-9_-]`) and never a reserved name. */
export function isValidVmId(id) {
  return /^[A-Za-z0-9_-]+$/.test(String(id || '')) && !isReservedVmId(id)
}

/** True for a `vms/<id>.json` slot record — any id, not just `vm-` prefixed. */
export function isVmRecordFile(base) {
  const name = String(base || '')
  if (!name.endsWith('.json') || name.startsWith('.')) return false
  return !isReservedVmId(name.slice(0, -5))
}

// A record may introduce an alias without changing its filename. Readers that
// cache directory order also need to observe local writes and fs.watch events.
export let vmRecordGeneration = 0

/** Slot record file names inside `dir` (missing/unreadable dir → `[]`). */
export function listVmRecordFiles(dir) {
  try {
    return fs.readdirSync(dir).filter(isVmRecordFile)
  } catch {
    // An interrupted enumeration cannot certify an empty directory.
    vmRecordGeneration++
    return []
  }
}

// Check each hit against the current filesystem revision. Text readers parse
// independent copies. Routing readers share a deep-frozen object. A value of
// zero for KIN_VM_READ_CACHE_MS bypasses caching; this is not a time-to-live.
const readCache = new Map()

/** Conservative bound: a large fleet of records + credential files, LRU. */
export const VM_READ_CACHE_MAX_ENTRIES = 16384

const readCacheEnabled = (() => {
  const raw = process.env.KIN_VM_READ_CACHE_MS
  if (raw == null || raw === '') return true
  const value = Number(raw)
  return Number.isFinite(value) ? value > 0 : true
})()

const parsedJsonCache = new Map()

function sameRevision(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const child of Object.values(value)) deepFreeze(child)
  return Object.freeze(value)
}

function cachedRead(file, cache, decode) {
  try {
    if (!readCacheEnabled) return decode(fs.readFileSync(file, 'utf8'))
    const stat = fs.statSync(file, { bigint: true })
    const hit = cache.get(file)
    cache.delete(file)
    if (hit && sameRevision(hit, stat)) {
      cache.set(file, hit)
      return hit.value
    }
    // A symlink can change between stat and open and then change back.
    // Only cache bytes under the identity of the descriptor that supplied them.
    const fd = fs.openSync(file, 'r')
    try {
      const text = fs.readFileSync(fd, 'utf8')
      const value = decode(text)
      if (value !== null && sameRevision(stat, fs.fstatSync(fd, { bigint: true }))) {
        const { dev, ino, size, mtimeNs, ctimeNs } = stat
        cache.set(file, { dev, ino, size, mtimeNs, ctimeNs, value })
        if (cache.size > VM_READ_CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value)
      }
      return value
    } finally {
      fs.closeSync(fd)
    }
  } catch (error) {
    cache.delete(file)
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

const textValue = (text) => text
const frozenJson = (text) => deepFreeze(JSON.parse(text))

/** Missing file → null. Other I/O errors propagate. */
export function readFileCached(file) {
  return cachedRead(file, readCache, textValue)
}

/** Corrupt input throws and evicts the stale entry. */
export function readJsonParsedCached(file) {
  return cachedRead(file, parsedJsonCache, frozenJson)
}

/** Parsed JSON for `file`. Missing file → null; corrupt JSON and other I/O throw. */
export function readJsonCached(file) {
  const text = readFileCached(file)
  if (text == null) return null
  return JSON.parse(text)
}

// Prefix scans need only a slot ID. Keep the immutable string on the same
// bounded, revision-checked entry as the text. Never retain a mutable object.
export function readVmRecordId(file) {
  const text = readFileCached(file)
  if (text == null) return null
  const hit = readCache.get(file)
  if (hit && Object.hasOwn(hit, 'recordId')) return hit.recordId
  const id = JSON.parse(text)?.id
  if (hit && typeof id === 'string') hit.recordId = id
  return id
}

/** Drop one path (or the whole cache). Returns whether a path entry was present. */
export function invalidateReadCache(file = null) {
  if (!file) {
    vmRecordGeneration++
    readCache.clear()
    parsedJsonCache.clear()
    return
  }
  if (typeof file === 'string' && path.basename(path.dirname(file)) === 'vms' && isVmRecordFile(path.basename(file))) {
    vmRecordGeneration++
  }
  parsedJsonCache.delete(file)
  return readCache.delete(file)
}

/** Drop the slot record and any cached files under `vms/<id>/` (credentials). */
export function invalidateVmSlotReadCache(projectRoot, id) {
  if (!projectRoot || !id) return
  invalidateReadCache(path.join(projectRoot, 'vms', `${id}.json`))
  const home = path.join(projectRoot, 'vms', id)
  const prefix = home + path.sep
  for (const cache of [readCache, parsedJsonCache]) {
    for (const file of cache.keys()) {
      if (file === home || (typeof file === 'string' && file.startsWith(prefix))) cache.delete(file)
    }
  }
}

const locks = new Map()

/** Includes queued operations: connection changes must not interrupt an awaiting VM mutation. */
export function vmLockBusy(key) {
  return locks.has(key)
}

/**
 * Optional post-write hook (installed by lib/vm-db-sync.mjs) so every
 * vm.json write is mirrored into the SQLite `vms` table. Kept as a
 * registration seam to avoid an import cycle and to keep unit tests
 * (no DB) behavior-identical.
 */
const VM_WRITE_HOOK_WARN_THROTTLE_MS = 30_000
let vmWriteHook = null
let vmWriteHookFailureCount = 0
const vmWriteHookLastWarnAt = new Map()

export function getVmWriteHookFailureCount() {
  return vmWriteHookFailureCount
}

export function setVmWriteHook(fn) {
  vmWriteHook = typeof fn === 'function' ? fn : null
  vmWriteHookLastWarnAt.clear()
}

function notifyVmWrite(filePath, parsedOrData) {
  if (!vmWriteHook) return
  try {
    vmWriteHook(filePath, parsedOrData)
  } catch (err) {
    vmWriteHookFailureCount += 1
    const key = String(filePath || '')
    const now = Date.now()
    const last = vmWriteHookLastWarnAt.get(key) || 0
    if (now - last >= VM_WRITE_HOOK_WARN_THROTTLE_MS) {
      vmWriteHookLastWarnAt.set(key, now)
      if (vmWriteHookLastWarnAt.size > VM_READ_CACHE_MAX_ENTRIES) {
        const oldest = vmWriteHookLastWarnAt.keys().next().value
        if (oldest !== undefined) vmWriteHookLastWarnAt.delete(oldest)
      }
      console.warn(
        `[vm-file] write hook failed for ${path.basename(key) || key} (failures=${vmWriteHookFailureCount}): ${err?.message || err}`,
      )
    }
  }
}

export async function withVmLock(key, fn, { signal } = {}) {
  signal?.throwIfAborted()
  const queue = locks.get(key) ?? new Set()
  locks.set(key, queue)
  const ready = Promise.withResolvers()
  const abort = () => ready.reject(signal.reason)
  queue.add(ready)
  if (queue.size === 1) ready.resolve()
  else signal?.addEventListener('abort', abort, { once: true })
  try {
    await ready.promise
    signal?.removeEventListener('abort', abort)
    signal?.throwIfAborted()
    return await fn()
  } finally {
    const owner = queue.values().next().value === ready
    queue.delete(ready)
    if (!queue.size) locks.delete(key)
    else if (owner) queue.values().next().value.resolve()
  }
}

const powerChanges = new Map()

export function vmPowerChangePending(key) {
  return powerChanges.has(key)
}

export function withVmPowerChange(key, fn) {
  const run = withVmLock(key, fn)
  powerChanges.set(key, run)
  return run.finally(() => {
    if (powerChanges.get(key) === run) powerChanges.delete(key)
  })
}

// A concurrent rename can move the exclusively opened file and reuse its name.
function checkStagedFile(file, owner, linked = false) {
  const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  // Creating a hard link changes ctime. Its source must still be the same inode.
  const owned =
    entry?.isFile() &&
    (linked
      ? entry.dev === owner.dev && entry.ino === owner.ino
      : entry.birthtimeNs === owner.birthtimeNs && sameRevision(entry, owner))
  if (!owned) throw Object.assign(new Error('Staged file changed before publication'), { code: 'ESTALE' })
}

function discardStagedFile(file, owner, linked = false) {
  try {
    checkStagedFile(file, owner, linked)
    fs.unlinkSync(file)
  } catch {}
}

function stageFile(file, data, mode, flush) {
  const fd = fs.openSync(file, 'wx', mode)
  let owner, failure
  try {
    fs.writeFileSync(fd, data)
    if (mode != null) {
      try {
        fs.fchmodSync(fd, mode)
      } catch {}
    }
    if (flush) fs.fsyncSync(fd)
  } catch (e) {
    failure = e
  }
  // Capture the descriptor revision even for a short write. Preserve the
  // primary error if inspecting or closing the descriptor also fails.
  try {
    owner = fs.fstatSync(fd, { bigint: true })
  } catch (e) {
    failure ??= e
  }
  try {
    fs.closeSync(fd)
  } catch (e) {
    failure ??= e
  }
  if (failure) {
    if (owner) discardStagedFile(file, owner)
    throw failure
  }
  return owner
}

/** Create a new file without replacing another writer's bytes. */
export function writeNewFile(file, data, { mode, flush = false } = {}) {
  checkStagedFile(file, stageFile(file, data, mode, flush))
}

function writeAtomicText(
  filePath,
  data,
  parsedOrData,
  { mode, durable = false, beforePublish, exclusive = false } = {},
) {
  const dir = path.dirname(filePath)
  const stem = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`)
  let tmp = stem + '.tmp'
  let owner
  for (let suffix = 1; ; suffix++) {
    try {
      owner = stageFile(tmp, data, mode, durable)
      break
    } catch (error) {
      if (error.code !== 'EEXIST' || error.syscall !== 'open') throw error
      tmp = `${stem}.${suffix}.tmp`
    }
  }
  try {
    if (beforePublish && !beforePublish(data)) {
      discardStagedFile(tmp, owner)
      return false
    }
    // Recheck after the caller's guard. The check and the OS operation
    // are separate, so external writers still need to coordinate.
    checkStagedFile(tmp, owner)
    if (exclusive) {
      let linked = false
      try {
        fs.linkSync(tmp, filePath)
        linked = true
      } catch (error) {
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes(error.code)) throw error
        checkStagedFile(tmp, owner)
        fs.copyFileSync(tmp, filePath, fs.constants.COPYFILE_EXCL)
      }
      discardStagedFile(tmp, owner, linked)
    } else fs.renameSync(tmp, filePath)
  } catch (e) {
    discardStagedFile(tmp, owner)
    throw e
  }
  invalidateReadCache(filePath)
  try {
    if (durable && process.platform !== 'win32') {
      const directory = fs.openSync(dir, 'r')
      try {
        fs.fsyncSync(directory)
      } finally {
        fs.closeSync(directory)
      }
    }
  } finally {
    // A failed directory sync still leaves the replacement visible to readers.
    if (parsedOrData !== undefined) notifyVmWrite(filePath, parsedOrData)
  }
  return true
}

/** Rename commits its database changes separately and may have to restore the original bytes. */
export function writeJsonNoHook(file, obj, options) {
  const bytes = typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj, null, 2)
  return writeAtomicText(file, bytes, undefined, options)
}

export function atomicWriteJson(filePath, obj, options) {
  const data = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)
  return writeAtomicText(filePath, data, obj, options)
}

export function writeJsonIfChanged(filePath, obj, { mode } = {}) {
  const data = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)
  try {
    if (fs.existsSync(filePath) && readFileCached(filePath) === data) {
      return false
    }
  } catch {}
  return writeAtomicText(filePath, data, obj, { mode })
}

/** Resolve controller/slot binary with `/opt/vm2api` primary and `/opt/kin-gateway` legacy compat fallback. */
export function resolvePackagedBin(
  binName,
  {
    envVars = [],
    projectRoot = '',
    includeRepoRoot = true,
    includeSystemBins = true,
    verifyEnvExists = false,
    fallback = `/opt/vm2api/bin/${binName}`,
  } = {},
) {
  for (const key of envVars) {
    const val = String(process.env[key] || '').trim()
    if (val && (!verifyEnvExists || fs.existsSync(val))) return val
  }
  const candidates = [
    projectRoot ? path.join(projectRoot, 'bin', binName) : '',
    includeRepoRoot ? path.join(REPO_ROOT, 'bin', binName) : '',
    ...(includeSystemBins ? [`/opt/vm2api/bin/${binName}`, `/opt/kin-gateway/bin/${binName}`] : []),
  ].filter(Boolean)
  return candidates.find((candidate) => fs.existsSync(candidate)) || fallback
}

/** Resolve vm2api root preferring explicit arg / KIN_PROJECT_ROOT / `/opt/vm2api` over legacy `/opt/kin-gateway`. */
export function resolveProjectRoot(
  explicit = '',
  { env = process.env, candidates = ['/opt/vm2api', '/opt/kin-gateway'], marker = '' } = {},
) {
  const direct = String(explicit || env?.KIN_PROJECT_ROOT || '').trim()
  if (direct) return direct
  for (const dir of candidates) {
    if (!dir) continue
    // Empty leftovers must not supply an empty live set to maintenance scripts.
    const hasServer =
      fs.statSync(path.join(dir, 'legacy/node/src/server.mjs'), { throwIfNoEntry: false })?.isFile() ||
      fs.statSync(path.join(dir, 'src/server.mjs'), { throwIfNoEntry: false })?.isFile()
    const deployed = marker
      ? fs.statSync(path.join(dir, marker), { throwIfNoEntry: false })?.isFile()
      : hasServer &&
        ['data', 'vms'].every((name) => fs.statSync(path.join(dir, name), { throwIfNoEntry: false })?.isDirectory())
    if (deployed) return dir
  }
  throw new Error(
    'Cannot confirm vm2api deployment root; refusing to proceed. Check legacy/node/src/server.mjs (or src/server.mjs), data/ and vms/, or specify --root=PATH / KIN_PROJECT_ROOT.',
  )
}

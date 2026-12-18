/**
 * Local backup service for the database, VM files, and configuration.
 *
 * Backup artifact: data/backups/kin-backup-<stamp>.tar.gz (0600) containing
 *   manifest.json   {version, created_at, kind, includes, sha256s}
 *   db/kin.db       VACUUM INTO online-consistent snapshot (slot metadata)
 *   vms/            slot *.json + active.json + nested Codex credentials
 *   config/         routing.json / intercept-rules.json …
 *
 * Creating backups requires tar. Older db.gz snapshots remain readable but
 * contain metadata only; they cannot reconstruct missing OAuth credentials.
 * Keep the original DB secret separately, and preserve complete slot homes
 * for native Claude credentials, guest identity and runtime state.
 *
 * Staging lives on the data volume (`<dataDir>/tmp`, override with
 * KIN_BACKUP_TMPDIR), not os.tmpdir(): /tmp is a tmpfs sized to a fraction of
 * RAM and a multi-GB `VACUUM INTO` snapshot fails there with SQLITE_FULL
 * ("database or disk is full") while the real disk still has room.
 *
 * Scheduling (default ON, user requirement):
 *   settings.backup_schedule = { enabled: true, interval_hours: 24, retention: 7 }
 *   env overrides: KIN_BACKUP_DISABLED=1, KIN_BACKUP_INTERVAL_HOURS, KIN_BACKUP_RETENTION
 *   - checker runs every 10 min + a catch-up check shortly after boot
 *   - the job itself runs in a worker thread (backup-worker.mjs): the
 *     pipeline is synchronous for minutes, so running it in-process
 *     would stop the gateway from answering (Cloudflare 524)
 *   - retention prunes old ok backups (pre_restore keeps newest 3)
 *
 * Restore:
 *   verify manifest/sha256 → automatic pre_restore backup → close DB →
 *   swap kin.db (old one kept as kin.db.pre-restore) → restore vms/ +
 *   config/ files (or rebuild from DB) → reopen + migrate → rebind stores.
 *   `isRestoring` flag lets the server 503 protocol traffic meanwhile.
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import readline from 'node:readline'
import { promisify } from 'node:util'
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { readFileDigest } from '../core/file-content.mjs'
import { getDb, getDbEngine, getPgConfig, getPgPool } from '../db/database.mjs'
import { buildPgConnectionString } from '../db/pg/config.mjs'
import {
  corruptBackup,
  pgRestoreAvailable,
  queryPgServerMajorVersion,
  sha256File,
  SLOT_BACKUP_FILES,
} from './backup-core.mjs'
import { invalidateAllCaches, notifyRustGatewayRestoring } from '../cache/index.mjs'
import { SettingsRepo } from '../db/repos/settings-repo.mjs'
import { BackupRepo } from '../db/repos/backup-repo.mjs'
import { reconcileVms } from '../vm/vm-db-sync.mjs'
import { migrateScheduleFields, repairSlotSmbios, repairVmProxyCliEnabled } from '../vm/vm-registry.mjs'
import { atomicWriteJson, invalidateReadCache, isVmRecordFile } from '../vm/vm-file.mjs'
import { JOURNAL_DIR, JOURNAL_NAME, validJournalEntry } from '../oauth/siwc-journal.mjs'
import { SIWC_CREDENTIAL_FILE } from '../vm/codex-siwc-store.mjs'

// tarAvailability / sha256File / the runnable pipeline live in backup-core.mjs;
// keep the historical export surface for tests and callers.
export { tarAvailable } from './backup-core.mjs'

const SCHEDULE_KEY = 'backup_schedule'

const extractTar = promisify(execFile)

const SMALL_FILE = 64 * 1024

async function archiveDigest(file, size = fs.statSync(file).size, buffers = []) {
  if (size <= SMALL_FILE) return crypto.hash('sha256', fs.readFileSync(file))
  const hash = crypto.createHash('sha256')
  const fd = await fs.promises.open(file, 'r')
  try {
    // At most one read is pending. Hash only the previous buffer, then swap.
    const blockSize = size > 8 * 1024 * 1024 ? 2 * 1024 * 1024 : 512 * 1024
    let index = 0
    function read() {
      const length = Math.min(size + 1, blockSize)
      if (!buffers[index] || buffers[index].length < length) buffers[index] = Buffer.allocUnsafe(length)
      const block = buffers[index]
      index ^= 1
      return fd.read(block, 0, length, null)
    }
    let part = await read()
    while (part.bytesRead) {
      const { bytesRead, buffer } = part
      if (bytesRead > size) throw new Error('archive grew while hashing')
      size -= bytesRead
      const next = read()
      try {
        hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead))
      } finally {
        part = await next
      }
    }
    if (size) throw new Error('incomplete archive read')
    return hash.digest('hex')
  } finally {
    await fd.close()
  }
}

function journalPath(name) {
  const prefix = 'vms/' + JOURNAL_DIR + '/'
  return name.startsWith(prefix) && JOURNAL_NAME.test(name.slice(prefix.length))
}

function allowedArchiveFile(name) {
  if (journalPath(name)) return true
  if (['manifest.json', 'db/kin.db', 'db/kin.pgdump', 'db/kin.pg.ndjson.gz'].includes(name)) return true
  if (/^(vms|config)\/[^/\\:]+\.json$/.test(name)) return true
  const nested = /^vms\/[A-Za-z0-9_-]+\/([^/]+)$/.exec(name)
  return !!nested && SLOT_BACKUP_FILES.includes(nested[1])
}

async function checkTarListing(file, flag, issue) {
  const child = spawn('tar', [flag, file], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  const closed = once(child, 'close').then(
    ([code]) => code === 0,
    () => false,
  )
  let problem
  try {
    for await (const line of readline.createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (line && !problem) problem = issue(line)
    }
  } catch {
    child.kill()
    problem = 'cannot list backup archive'
  }
  if (!(await closed)) throw corruptBackup('cannot list backup archive')
  if (problem) throw corruptBackup(problem)
}

// Keep the separate portable tar name and type checks, streaming each listing to EOF.
async function validateArchiveEntries(file) {
  await checkTarListing(file, '-tvzf', (line) =>
    ['-', 'd'].includes(line[0]) ? null : 'backup contains a link or special file',
  )
  await checkTarListing(file, '-tzf', (raw) => {
    const name = raw.replace(/^\.\//, '').replace(/\/$/, '')
    if (!name || name === '.') return null
    if (name.includes('\\') || name.split('/').some((part) => !part || part === '.' || part === '..')) {
      return 'backup contains an unsafe path'
    }
    if (raw.endsWith('/') && (['db', 'vms', 'config', 'vms/' + JOURNAL_DIR].includes(name) || /^vms\/[A-Za-z0-9_-]+$/.test(name))) return null
    return allowedArchiveFile(name) ? null : 'backup contains an unsupported path'
  })
}

function* archiveFiles(dir, rel = '') {
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const key = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) yield* archiveFiles(dir, key)
    else if (entry.isFile() && allowedArchiveFile(key)) yield key
    else throw corruptBackup('backup contains an unsupported file')
  }
}

// Reject linked or incompatible destination paths before replacing the DB.
function validateRestoreTarget(base, rel) {
  let current = base
  const parts = rel.split('/')
  for (let i = -1; i < parts.length; i++) {
    if (i >= 0) current = path.join(current, parts[i])
    const st = fs.lstatSync(current, { throwIfNoEntry: false })
    if (st && !(i < parts.length - 1 ? st.isDirectory() : st.isFile())) {
      throw corruptBackup('restore destination is linked or has an incompatible type')
    }
  }
}

export const DEFAULT_SCHEDULE = {
  enabled: true,
  interval_hours: 24,
  retention: 7,
}

export async function waitForBackupWorker(worker, operation) {
  let reply, fault
  worker.once('message', (message) => {
    reply = message
  })
  worker.once('error', (error) => {
    fault = error
  })
  const code = await new Promise((resolve) => worker.once('exit', resolve))
  if (reply?.ok === false) {
    const message =
      reply.error?.message || (operation === 'restore' ? 'PostgreSQL restore failed' : operation + ' failed')
    throw Object.assign(new Error(message), { code: reply.error?.code || operation + '_failed' })
  }
  if (fault) throw fault
  if (code !== 0)
    throw Object.assign(new Error(`${operation} worker exited with code ${code}`), { code: operation + '_aborted' })
  if (reply?.ok && operation === 'restore') return
  if (!reply?.ok || !reply.rec) throw new Error(operation + ' worker exited without a result')
  return reply.rec
}

// The caller marks a name only after a successful insert. A failed known
// record can be retried by a later receipt or by the file on disk.
function recoveryPlan(dir, known) {
  let files = [],
    listingError
  try {
    files = fs.readdirSync(dir).filter((name) => /^kin-backup-.*\.(tar\.gz|db\.gz|pgdump|pg\.ndjson\.gz)$/.test(name))
  } catch (error) {
    if (error.code !== 'ENOENT') listingError = error
  }
  const saved = Array.from(known).filter((rec) => rec?.file_name && rec.file_path)
  function* pending(existing) {
    for (const record of saved) {
      if (!existing.has(record.file_name) && fs.existsSync(record.file_path)) yield { record }
    }
    if (listingError) throw listingError
    for (const name of files) {
      if (existing.has(name)) continue
      const file = path.join(dir, name)
      try {
        const stat = fs.statSync(file, { bigint: true })
        // BigIntStats preserves nanoseconds but truncates mtime when converting
        // to Date. Keep the original Stats rounding for the ledger timestamp.
        if (stat.isFile()) yield { file, stat, created: fs.statSync(file).mtime }
      } catch {}
    }
  }
  return { names: [...files, ...saved.map((rec) => rec.file_name)], pending }
}

function importedArchive({ file, stat, created }, sha256) {
  // A concurrent replacement must not receive the old file's digest.
  const after = fs.statSync(file, { bigint: true })
  if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some((key) => after[key] !== stat[key]))
    throw new Error('archive changed while hashing')
  return {
    id: 'bak_' + crypto.randomBytes(6).toString('hex'),
    created_at: created.toISOString(),
    kind: 'imported',
    status: 'ok',
    file_path: file,
    file_name: path.basename(file),
    size_bytes: Number(stat.size),
    sha256,
    db_bytes: null,
    includes: null,
    error: null,
    note: 're-registered from disk after restore',
  }
}

/** SIGTERM the tar processes this process spawned (Linux /proc; no-op elsewhere). Returns how many. */
export function killChildArchivers({ pid = process.pid, proc = '/proc' } = {}) {
  let entries = []
  try {
    entries = fs.readdirSync(proc)
  } catch {
    return 0
  }
  let n = 0
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue
    try {
      const stat = fs.readFileSync(path.join(proc, e, 'stat'), 'utf8')
      const close = stat.lastIndexOf(')')
      const comm = stat.slice(stat.indexOf('(') + 1, close)
      const ppid = Number(stat.slice(close + 2).split(' ')[1])
      if (ppid !== pid || !['tar', 'pg_dump', 'pg_restore'].includes(comm)) continue
      process.kill(Number(e), 'SIGTERM')
      n++
    } catch {}
  }
  return n
}

function effectiveSchedule(stored) {
  const cfg = { ...DEFAULT_SCHEDULE, ...(stored || {}) }
  if (process.env.KIN_BACKUP_DISABLED === '1') cfg.enabled = false
  if (process.env.KIN_BACKUP_INTERVAL_HOURS) {
    const n = Number(process.env.KIN_BACKUP_INTERVAL_HOURS)
    if (Number.isFinite(n) && n > 0) cfg.interval_hours = n
  }
  if (process.env.KIN_BACKUP_RETENTION) {
    const n = Number(process.env.KIN_BACKUP_RETENTION)
    if (Number.isFinite(n) && n > 0) cfg.retention = n
  }
  return cfg
}

function patchSchedule(stored, patch) {
  const cur = { ...DEFAULT_SCHEDULE, ...(stored || {}) }
  if (patch.enabled != null) cur.enabled = !!patch.enabled
  if (patch.interval_hours != null) {
    const n = Number(patch.interval_hours)
    if (!Number.isFinite(n) || n < 1 || n > 24 * 30) {
      throw Object.assign(new Error('interval_hours must be 1..720'), { code: 'invalid_interval' })
    }
    cur.interval_hours = n
  }
  if (patch.retention != null) {
    const n = Math.floor(Number(patch.retention))
    if (!Number.isFinite(n) || n < 1 || n > 100) {
      throw Object.assign(new Error('retention must be 1..100'), { code: 'invalid_retention' })
    }
    cur.retention = n
  }
  return cur
}

// No successful recovery point means the schedule is already due.
function backupDueAt(config, lastAt) {
  return lastAt == null ? -Infinity : Date.parse(lastAt) + config.interval_hours * 3600_000
}

export class BackupService {
  constructor({
    dataDir,
    projectRoot,
    configDir,
    backupDir,
    tmpDir,
    checkIntervalMs = 10 * 60_000,
    getEngine = null,
    isPgRestoreAvailable = null,
    drainRenewals = null,
  } = {}) {
    this.dataDir = dataDir
    this.projectRoot = projectRoot
    this.drainRenewals = drainRenewals
    this.configDir = configDir || null
    this.backupDir = backupDir || path.join(dataDir, 'backups')
    this.tmpDir = tmpDir || path.join(dataDir, 'tmp')
    this.checkIntervalMs = checkIntervalMs
    this._getDbEngine = typeof getEngine === 'function' ? getEngine : getDbEngine
    this._pgRestoreAvailable =
      typeof isPgRestoreAvailable === 'function'
        ? isPgRestoreAvailable
        : async () => {
            const serverMajor = await queryPgServerMajorVersion(getPgPool())
            const connectionString = buildPgConnectionString(getPgConfig())
            return pgRestoreAvailable({ serverMajor, connectionString })
          }
    this.isRestoring = false
    this._running = false
    this._timer = null
    this._bootTimer = null
    this._rebindStores = null // set via onRestored()
  }

  _repo() {
    const db = getDb()
    if (this._backupRepo?.db !== db) this._backupRepo = new BackupRepo(db)
    return this._backupRepo
  }
  _settings() {
    const db = getDb()
    if (this._settingsRepo?.db !== db) this._settingsRepo = new SettingsRepo(db)
    return this._settingsRepo
  }

  /** Staging dir on the data volume — the DB snapshot can be several GB. */
  _mkdtemp(prefix) {
    const base = process.env.KIN_BACKUP_TMPDIR || this.tmpDir
    fs.mkdirSync(base, { recursive: true, mode: 0o700 })
    try {
      fs.chmodSync(base, 0o700)
    } catch {}
    return fs.mkdtempSync(path.join(base, prefix))
  }

  /** Register the callback that re-binds stores to the new DB after restore. */
  onRestored(fn) {
    this._rebindStores = typeof fn === 'function' ? fn : null
  }

  // ---------- schedule config ----------

  getSchedule() {
    return effectiveSchedule(this._settings().get(SCHEDULE_KEY, {}))
  }

  updateSchedule(patch = {}) {
    const settings = this._settings()
    settings.set(SCHEDULE_KEY, patchSchedule(settings.get(SCHEDULE_KEY, {}), patch))
    return this.getSchedule()
  }

  nextAutoAt(config = this.getSchedule()) {
    if (!config.enabled) return null
    const due = backupDueAt(config, this._repo().lastSuccessfulAt())
    return new Date(Math.max(Date.now(), due)).toISOString()
  }

  async getScheduleAsync() {
    return effectiveSchedule(await this._settings().getAsync(SCHEDULE_KEY, {}))
  }

  async updateScheduleAsync(patch = {}) {
    const settings = this._settings()
    const stored = await settings.getAsync(SCHEDULE_KEY, {})
    await settings.setAsync(SCHEDULE_KEY, patchSchedule(stored, patch))
    return this.getScheduleAsync()
  }

  async nextAutoAtAsync(config) {
    config ??= await this.getScheduleAsync()
    if (!config.enabled) return null
    const due = backupDueAt(config, await this._repo().lastSuccessfulAtAsync())
    return new Date(Math.max(Date.now(), due)).toISOString()
  }

  // ---------- create ----------

  /**
   * Run one backup off the main thread.
   *
   * The pipeline (VACUUM INTO + sha256 + tar.gz) is synchronous for minutes on a
   * multi-GB database, so it runs in a worker with its own DB connection while
   * the gateway keeps serving requests.
   *
   * @returns {Promise<backup record>}
   */
  async createBackup({ kind = 'manual', note = null } = {}) {
    if (this.isRestoring && kind !== 'pre_restore') {
      throw Object.assign(new Error('restore already in progress'), { code: 'restore_in_progress' })
    }
    if (this._running) throw Object.assign(new Error('backup already in progress'), { code: 'backup_in_progress' })
    const id = 'bak_' + crypto.randomBytes(6).toString('hex')
    // Jobs are serialized here. Keep their ledger order through a wall-clock
    // step backwards, without letting imported timestamps advance the clock.
    const started = Math.max(Date.now(), (this._lastBackupMs ?? -Infinity) + 1)
    const createdAt = new Date(started).toISOString()
    this._running = true
    try {
      const record = await this._runBackupWorker({
        id,
        createdAt,
        kind,
        note,
        retention: (await this.getScheduleAsync()).retention,
      })
      this._lastBackupMs = started
      return record
    } catch (e) {
      // The worker records its own failure; this covers the cases where it never
      // got that far (module error, OOM, kill) so the panel still shows the job.
      try {
        if (!(await this._repo().getAsync(id))) {
          await this._repo().insertAsync({
            id,
            created_at: createdAt,
            kind,
            status: 'failed',
            file_path: null,
            file_name: null,
            size_bytes: null,
            sha256: null,
            db_bytes: null,
            includes: null,
            error: String(e.message || e).slice(0, 500),
            note,
          })
        }
      } catch {}
      throw e
    } finally {
      this._running = false
    }
  }

  /** True while a backup worker thread is alive; it can outlive abortRunning() while VACUUM INTO runs. */
  get busy() {
    return !!this._worker
  }

  /**
   * Stop a backup in progress (blue/green handover, shutdown): the worker holds a minutes-long VACUUM +
   * tar and keeps a draining controller alive. Its staging dir is removed by the next cleanStaging().
   */
  async abortRunning() {
    const worker = this._worker
    if (!worker) return false
    // terminate() cannot interrupt the worker's synchronous spawnSync('tar'): stop the archiver first.
    killChildArchivers()
    await worker.terminate().catch(() => {})
    return true
  }

  /**
   * Remove staging dirs left by backups that never finished (process killed mid-run). Each is a full
   * DB snapshot (tens of GB). Only the leader backs up, so at leader start none of them is live.
   * The dirs are picked synchronously (a backup started right after is never among them) and removed
   * off the main thread: unlinking a tens-of-GB file on ext4 blocks for seconds.
   */
  async cleanStaging() {
    const stale = []
    for (const base of new Set([process.env.KIN_BACKUP_TMPDIR, this.tmpDir].filter(Boolean))) {
      let names = []
      try {
        names = fs.readdirSync(base)
      } catch {
        continue
      }
      for (const name of names) {
        if (!/^kin-backup-[A-Za-z0-9]{6}$/.test(name)) continue
        const dir = path.join(base, name)
        try {
          if (fs.lstatSync(dir).isDirectory()) stale.push(dir)
        } catch {}
      }
    }
    const removed = []
    for (const dir of stale) {
      try {
        await fs.promises.rm(dir, { recursive: true, force: true })
        removed.push(dir)
      } catch {}
    }
    if (removed.length) console.log(`[backup] removed ${removed.length} unfinished staging dir(s)`)
    return removed
  }

  async _runWorker(operation, workerData) {
    const worker = new Worker(new URL('./backup-worker.mjs', import.meta.url), { workerData })
    if (operation === 'backup') this._worker = worker
    try {
      return await waitForBackupWorker(worker, operation)
    } finally {
      if (this._worker === worker) this._worker = null
    }
  }

  _runBackupWorker(job) {
    return this._runWorker('backup', {
      engine: 'postgres',
      pgConnectionString: buildPgConnectionString(getPgConfig()),
      dataDir: this.dataDir,
      ctx: { projectRoot: this.projectRoot, configDir: this.configDir, backupDir: this.backupDir, tmpDir: this.tmpDir },
      job,
    })
  }

  // ---------- list / delete ----------

  list({ limit = 100 } = {}) {
    return this._repo()
      .list({ limit })
      .map((r) => ({
        ...r,
        file_exists: !!(r.file_path && fs.existsSync(r.file_path)),
      }))
  }

  get(id) {
    return this._repo().get(id)
  }

  remove(id) {
    const rec = this._repo().get(id)
    if (!rec) return false
    try {
      if (rec.file_path && fs.existsSync(rec.file_path)) fs.rmSync(rec.file_path, { force: true })
    } catch {}
    return this._repo().remove(id)
  }

  async listAsync({ limit = 100 } = {}) {
    return (await this._repo().listAsync({ limit })).map((r) => ({
      ...r,
      file_exists: !!(r.file_path && fs.existsSync(r.file_path)),
    }))
  }

  async getAsync(id) {
    return this._repo().getAsync(id)
  }

  async removeAsync(id) {
    const rec = await this._repo().getAsync(id)
    if (!rec) return false
    try {
      if (rec.file_path && fs.existsSync(rec.file_path)) await fs.promises.rm(rec.file_path, { force: true })
    } catch {}
    return this._repo().removeAsync(id)
  }

  // ---------- restore ----------

  /**
   * Preflight a backup archive before creating a `pre_restore` snapshot:
   * validate engine compatibility, extract/decompress into a staging dir when
   * needed, verify inner snapshot checksums against manifest.json, and check
   * `pg_restore` availability for `.pgdump` snapshots.
   */
  async _prepareRestoreArchive(rec, tmp) {
    const fileName = rec.file_name || path.basename(rec.file_path)
    const bundle = fileName.endsWith('.tar.gz')
    const suffix = ['.pgdump', '.pg.ndjson.gz'].find((ext) => fileName.endsWith(ext))
    if (!bundle && (!suffix || (rec.includes?.engine && rec.includes.engine !== 'postgres'))) {
      throw Object.assign(new Error(`unsupported backup format for PostgreSQL: ${fileName}`), {
        code: 'backup_incompatible',
      })
    }

    // Hash and restore the same private file, including after safety-backup retention.
    const selected = path.join(tmp, bundle ? 'selected.tar.gz' : 'kin' + suffix)
    await fs.promises.copyFile(rec.file_path, selected, fs.constants.COPYFILE_FICLONE)
    await fs.promises.chmod(selected, 0o600)
    if (rec.sha256 && (await archiveDigest(selected)) !== rec.sha256)
      throw corruptBackup('backup archive sha256 mismatch')
    let dbFile = selected
    const vmFiles = new Map()
    if (bundle) {
      await validateArchiveEntries(selected)
      await extractTar('tar', ['-xzf', selected, '-C', tmp], { windowsHide: true })
      await fs.promises.unlink(selected)
      let manifest
      try {
        manifest = JSON.parse(await fs.promises.readFile(path.join(tmp, 'manifest.json'), 'utf8'))
      } catch {
        throw corruptBackup('backup manifest is missing or invalid')
      }
      const snapshot = manifest?.format === 'pg_dump_custom' ? 'db/kin.pgdump' : 'db/kin.pg.ndjson.gz'
      if (manifest?.version !== 2 || !manifest.sha256s?.[snapshot]) throw corruptBackup('invalid backup manifest')
      if (
        (manifest.engine && manifest.engine !== 'postgres') ||
        (rec.includes?.engine && rec.includes.engine !== 'postgres')
      ) {
        throw Object.assign(new Error('backup database engine differs from the live database'), {
          code: 'backup_incompatible',
        })
      }
      dbFile = path.join(tmp, snapshot)
      const remaining = new Set(Object.keys(manifest.sha256s))
      let checkedFiles = 0
      for (const key of archiveFiles(tmp)) {
        if (++checkedFiles % 32 === 0) await yieldToLoop()
        if (key === 'manifest.json' && !remaining.has(key)) continue
        const file = path.join(tmp, key)
        if (!remaining.delete(key) || (await archiveDigest(file)) !== manifest.sha256s[key])
          throw corruptBackup('file sha256 mismatch inside backup archive')
        if (key.startsWith('vms/') && this.projectRoot) {
          validateRestoreTarget(this.projectRoot, key)
          let record = null
          if (journalPath(key)) {
            try {
              record = JSON.parse(await fs.promises.readFile(file, 'utf8'))
              if (!validJournalEntry(record)) throw new Error('invalid receipt')
            } catch {
              throw corruptBackup('invalid SIWC journal record')
            }
          } else if (path.posix.basename(key) === SIWC_CREDENTIAL_FILE) {
            try {
              record = JSON.parse(await fs.promises.readFile(file, 'utf8'))
              if (typeof record?.host_id !== 'string') throw new Error('missing host ID')
            } catch {
              throw corruptBackup('invalid SIWC credential record')
            }
          }
          vmFiles.set(key, record)
        }
        if (key.startsWith('config/') && this.configDir) validateRestoreTarget(this.configDir, key.slice(7))
      }
      if (remaining.size) throw corruptBackup('file sha256 mismatch inside backup archive')
    }
    if (dbFile.endsWith('.pgdump') && !(await this._pgRestoreAvailable())) {
      throw Object.assign(new Error('pg_restore binary is required to restore custom PostgreSQL dumps'), {
        code: 'pg_restore_missing',
      })
    }
    return { dbFile, vmFiles }
  }

  /**
   * Restore from a recorded backup. Preflights format, checksums, engine
   * compatibility, and `pg_restore` availability before creating the
   * automatic `pre_restore` safety-net snapshot. Re-binds stores via onRestored.
   */
  async restoreBackup(id) {
    const rec = await this._repo().getAsync(id)
    if (!rec) throw Object.assign(new Error('backup not found'), { code: 'backup_not_found' })
    if (rec.status !== 'ok')
      throw Object.assign(new Error('backup record is not restorable'), { code: 'backup_not_ok' })
    if (!rec.file_path || !fs.existsSync(rec.file_path)) {
      throw Object.assign(new Error('backup file missing on disk'), { code: 'backup_file_missing' })
    }
    if (this.isRestoring) throw Object.assign(new Error('restore already in progress'), { code: 'restore_in_progress' })
    if (this._running) throw Object.assign(new Error('backup already in progress'), { code: 'backup_in_progress' })
    this.isRestoring = true
    let tmp = null
    let databaseClosed = false
    let completed = false
    try {
      await notifyRustGatewayRestoring(true)
      if (await this.drainRenewals?.() === false) {
        throw Object.assign(new Error('SIWC renewal still in progress'), { code: 'backup_busy' })
      }
      tmp = this._mkdtemp('kin-restore-')
      const { dbFile, vmFiles } = await this._prepareRestoreArchive(rec, tmp)

      const pre = await this.createBackup({ kind: 'pre_restore', note: `before restore of ${rec.id}` })

      // 2. restore PostgreSQL database
      databaseClosed = true
      await this._restorePostgresSnapshot(dbFile)

      // 3. restore vm + config files from the archive (tar flavor only)
      const vmsDirSrc = tmp ? path.join(tmp, 'vms') : null
      if (this.projectRoot && vmsDirSrc && fs.existsSync(vmsDirSrc)) {
        const vmsDir = path.join(this.projectRoot, 'vms')
        fs.mkdirSync(vmsDir, { recursive: true })
        // Replace top-level records, then restore only the credential files
        // explicitly staged and verified above. Other slot-home data stays put.
        for (const f of fs.readdirSync(vmsDir)) {
          if (isVmRecordFile(f) || f === 'active.json') {
            try {
              fs.rmSync(path.join(vmsDir, f), { force: true })
            } catch {}
          }
        }
        for (const [key, saved] of vmFiles) {
          const dest = path.join(this.projectRoot, key)
          fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
          if (journalPath(key)) {
            // Archives can add evidence, never turn a live claim into an unused grant.
            if (!fs.existsSync(dest)) {
              atomicWriteJson(dest, saved.state === 'deferred' ? { version: 1, state: 'spent', at: saved.at } : saved,
                { mode: 0o600, durable: true, exclusive: true })
            }
            continue
          }
          if (saved) {
            const current = fs.existsSync(dest) ? JSON.parse(fs.readFileSync(dest, 'utf8')) : null
            // Keep the newer local record, including an explicit local unbind.
            if (current) continue
            // A snapshot by itself cannot prove the grant did not rotate later.
            if (saved.refresh_token) saved.state = 'refresh_outcome_unknown'
            atomicWriteJson(dest, saved, { mode: 0o600, durable: true })
            continue
          }
          fs.copyFileSync(path.join(tmp, key), dest)
          try {
            fs.chmodSync(dest, 0o600)
          } catch {}
        }
      }
      const cfgDirSrc = tmp ? path.join(tmp, 'config') : null
      if (this.configDir && cfgDirSrc && fs.existsSync(cfgDirSrc)) {
        fs.mkdirSync(this.configDir, { recursive: true })
        for (const f of fs.readdirSync(cfgDirSrc)) {
          const dest = path.join(this.configDir, f)
          fs.copyFileSync(path.join(cfgDirSrc, f), dest)
          invalidateReadCache(dest)
        }
      }

      const db = getDb()
      await invalidateAllCaches()

      // 5. db-only backups: rebuild slot metadata (not OAuth credentials)
      if (this.projectRoot) {
        invalidateReadCache()
        try {
          reconcileVms(this.projectRoot)
          try {
            repairVmProxyCliEnabled(this.projectRoot)
          } catch {}
          try {
            repairSlotSmbios(this.projectRoot)
          } catch {}
          try {
            migrateScheduleFields(this.projectRoot)
          } catch {}
        } catch {}
      }

      // 6. the ledger itself rolled back with the DB — re-register the
      //    pre_restore snapshot (and any other on-disk archives) so the
      //    user can still see/undo from the panel.
      try {
        await this._registerOrphanArchivesAsync([pre, rec])
      } catch {}

      // 7. re-bind stores to the fresh connection. A failed rebind leaves the
      //    process partially attached to the closed database, so it must make
      //    the restore fail instead of reporting a false success.
      if (this._rebindStores) await this._rebindStores(db)

      completed = true
      return { ok: true, restored: rec.id, pre_restore: pre.id }
    } finally {
      // Once database replacement starts, an error can leave stale/closed
      // stores. Keep protocol traffic paused until the operator recovers and
      // restarts, instead of serving against a partially restored state.
      this.isRestoring = databaseClosed && !completed
      try {
        if (!this.isRestoring) await notifyRustGatewayRestoring(false)
      } finally {
        if (tmp) await fs.promises.rm(tmp, { recursive: true }).catch(() => {})
      }
    }
  }

  async _restorePostgresSnapshot(dbFile) {
    const pgConnectionString = buildPgConnectionString(getPgConfig())
    if (!pgConnectionString) throw new Error('PostgreSQL connection configuration unavailable for restore')
    return this._runWorker('restore', { op: 'pg_restore', engine: 'postgres', pgConnectionString, dbFile })
  }

  /**
   * Insert ledger rows for archive files that exist on disk but have no
   * record in the (freshly restored) DB. `known` records are inserted
   * verbatim; remaining orphans get kind='imported'.
   */
  _registerOrphanArchives(known = []) {
    const repo = this._repo()
    const plan = recoveryPlan(this.backupDir, known)
    const existing = repo.archiveNames(plan.names)
    for (const entry of plan.pending(existing)) {
      try {
        const row = entry.record || importedArchive(entry, sha256File(entry.file))
        repo.insert(row)
        existing.add(row.file_name)
      } catch {}
    }
  }

  async _registerOrphanArchivesAsync(known = []) {
    const repo = this._repo()
    const plan = recoveryPlan(this.backupDir, known)
    const existing = await repo.archiveNamesAsync(plan.names)
    const buffers = []
    let scratch,
      smallFiles = 0
    for (const entry of plan.pending(existing)) {
      try {
        let row = entry.record
        if (!row) {
          const size = Number(entry.stat.size)
          if (size <= SMALL_FILE) {
            // One reusable block, bounded even if the file grows after stat.
            if (++smallFiles % 8 === 0) await yieldToLoop()
            scratch ??= Buffer.allocUnsafe(SMALL_FILE)
            const { digest } = readFileDigest(entry.file, { scratch, expectedSize: size })
            row = importedArchive(entry, digest)
          } else {
            row = importedArchive(entry, await archiveDigest(entry.file, size, buffers))
          }
        }
        await repo.insertAsync(row)
        existing.add(row.file_name)
      } catch {}
    }
  }

  // ---------- scheduler ----------

  /** Auto-backup checker: every checkIntervalMs + a catch-up run at boot. */
  startScheduler() {
    this.stopScheduler()
    const check = async () => {
      try {
        if (await this.shouldRunScheduledAsync()) {
          const rec = await this.createBackup({ kind: 'scheduled' })
          console.log(`[backup] scheduled backup completed (${Math.round((rec.size_bytes || 0) / 1048576)} MiB)`)
        }
      } catch (e) {
        console.warn('[backup] scheduled backup failed:', String(e.message || e))
      }
    }
    this._timer = setInterval(check, this.checkIntervalMs)
    if (typeof this._timer.unref === 'function') this._timer.unref()
    // boot catch-up (delayed so startup isn't blocked)
    this._bootTimer = setTimeout(check, 5_000)
    if (typeof this._bootTimer.unref === 'function') this._bootTimer.unref()
  }

  shouldRunScheduled(now = Date.now()) {
    const cfg = this.getSchedule()
    if (!cfg.enabled || this._running || this.isRestoring) return false
    return now >= backupDueAt(cfg, this._repo().lastSuccessfulAt())
  }

  async shouldRunScheduledAsync(now = Date.now()) {
    const cfg = await this.getScheduleAsync()
    if (!cfg.enabled || this._running || this.isRestoring) return false
    const last = await this._repo().lastSuccessfulAtAsync()
    return !this._running && !this.isRestoring && now >= backupDueAt(cfg, last)
  }

  stopScheduler() {
    if (this._timer) {
      clearInterval(this._timer)
      this._timer = null
    }
    if (this._bootTimer) {
      clearTimeout(this._bootTimer)
      this._bootTimer = null
    }
  }
}

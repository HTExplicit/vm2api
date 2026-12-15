/**
 * PostgreSQL 18 backup pipeline primitives.
 *
 * Uses `pg_dump --format=custom` (preferred) with a streaming pure-JS NDJSON.gz
 * logical snapshot fallback when `pg_dump` is not installed.
 *
 * Always runs in `backup-worker.mjs` off the main event loop.
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { readFileDigest } from '../core/file-content.mjs'
import readline from 'node:readline'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { escapeIdentifier } from 'pg'
import { getDb, getPgConfig, getPgPool } from '../db/database.mjs'
import { buildPgConnectionString } from '../db/pg/config.mjs'
import { withPgTransaction } from '../db/pg/repo-helper.mjs'
import { BackupRepo } from '../db/repos/backup-repo.mjs'
import { isValidVmId } from '../vm/vm-file.mjs'
import { JOURNAL_DIR, JOURNAL_NAME } from '../oauth/siwc-journal.mjs'
import { SIWC_CREDENTIAL_FILE } from '../vm/codex-siwc-store.mjs'

// Deliberately bounded: guest disks, sockets, caches and binaries are not part
// of this archive. Codex OAuth is not mirrored into the database.
export const SLOT_BACKUP_FILES = ['codex-credentials.json', SIWC_CREDENTIAL_FILE]

export function corruptBackup(message) {
  return Object.assign(new Error(message), { code: 'backup_corrupt' })
}

/**
 * Strip embedded password from a PostgreSQL URI and pass it via `PGPASSWORD`
 * environment variable so `pg_dump` / `pg_restore` never leak credentials in argv (`ps`).
 */
export function buildPgToolInvocation(dsn) {
  const env = { ...process.env }
  if (!dsn) return { uri: '', env }
  try {
    const u = new URL(dsn)
    if (u.password) {
      env.PGPASSWORD = decodeURIComponent(u.password)
      u.password = ''
    }
    // libpq parses query parameters per RFC 3986 (%20 for spaces, literal '+'),
    // whereas URLSearchParams serializes spaces as '+' (breaking e.g. options=-c search_path=...).
    const rawSearch = u.searchParams.toString()
    u.search = ''
    const base = u.toString()
    const uri = rawSearch ? `${base}?${rawSearch.replace(/\+/g, '%20')}` : base
    return { uri, env }
  } catch {
    return { uri: dsn, env }
  }
}

export function stamp(d = new Date()) {
  return d.toISOString().replace(/[:.]/g, '-')
}

export function sha256File(file, scratch) {
  return readFileDigest(file, { scratch }).digest
}

export function tarAvailable() {
  try {
    const r = spawnSync('tar', ['--version'], { stdio: 'ignore' })
    return r.status === 0
  } catch {
    return false
  }
}

export function parsePgMajorVersion(output) {
  const text = String(output || '')
  const m = text.match(/\(PostgreSQL\)\s+(\d+)/i) || text.match(/\b(\d+)\.\d+/)
  return m ? Number(m[1]) : null
}

export function isPgVersionMismatchStderr(stderr) {
  return /server version mismatch/i.test(String(stderr || ''))
}

export async function queryPgServerMajorVersion(pool) {
  if (!pool) return null
  try {
    const res = await pool.query('SHOW server_version_num')
    const num = Number(res?.rows?.[0]?.server_version_num)
    if (Number.isFinite(num) && num >= 10000) return Math.floor(num / 10000)
  } catch {}
  return null
}

function isLocalPgDsn(dsn) {
  if (!dsn) return false
  try {
    const host = new URL(dsn).hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return false
  }
}

/** Rewrite a local PG DSN for execution inside the managed PostgreSQL container (port 5432). */
export function buildDockerPgUri(dsn) {
  const { uri, env } = buildPgToolInvocation(dsn)
  if (!uri) return { uri: '', env }
  try {
    const u = new URL(uri)
    u.hostname = '127.0.0.1'
    u.port = '5432'
    return { uri: u.toString(), env }
  } catch {
    return { uri, env }
  }
}

function versionSatisfies(clientMajor, serverMajor) {
  if (!serverMajor) return true
  return clientMajor != null && clientMajor >= serverMajor
}

function probeBinaryVersion(bin, spawnImpl) {
  try {
    const r = spawnImpl(bin, ['--version'], { stdio: 'pipe', encoding: 'utf8' })
    if (r?.status !== 0) return null
    return { ok: true, major: parsePgMajorVersion(r.stdout || r.stderr) }
  } catch {
    return null
  }
}

function probeDockerToolVersion(container, tool, spawnImpl) {
  try {
    const r = spawnImpl('docker', ['exec', container, tool, '--version'], { stdio: 'pipe', encoding: 'utf8' })
    if (r?.status !== 0) return null
    return { ok: true, major: parsePgMajorVersion(r.stdout || r.stderr) }
  } catch {
    return null
  }
}

/**
 * Resolve a version-compatible `pg_dump` or `pg_restore` runner:
 *   1. Explicit env override (`KIN_PG_DUMP_BIN` / `KIN_PG_RESTORE_BIN`)
 *   2. Host PATH binary (`pg_dump` / `pg_restore`)
 *   3. Versioned Linux PGDG binaries (`/usr/lib/postgresql/<N>/bin/<tool>`, highest major first)
 *   4. Managed local Docker container (`docker exec <container> <tool>`) when DSN targets loopback
 *
 * Returns `{ mode: 'binary', bin, major }` or `{ mode: 'docker', container, tool, major }`, or `null`.
 */
export function resolvePgTool(
  tool,
  {
    serverMajor = null,
    connectionString = '',
    env = process.env,
    spawnImpl = spawnSync,
    readdirImpl = fs.readdirSync,
  } = {},
) {
  const envKey = tool === 'pg_dump' ? 'KIN_PG_DUMP_BIN' : 'KIN_PG_RESTORE_BIN'
  const explicitBin = String(env?.[envKey] || '').trim()
  if (explicitBin) {
    const probed = probeBinaryVersion(explicitBin, spawnImpl)
    if (probed && versionSatisfies(probed.major, serverMajor)) {
      return { mode: 'binary', bin: explicitBin, major: probed.major }
    }
  }

  const hostProbe = probeBinaryVersion(tool, spawnImpl)
  if (hostProbe && versionSatisfies(hostProbe.major, serverMajor)) {
    return { mode: 'binary', bin: tool, major: hostProbe.major }
  }

  // Scan PGDG multi-version install directories (e.g. /usr/lib/postgresql/18/bin/pg_dump).
  try {
    const dirs = readdirImpl('/usr/lib/postgresql')
      .filter((d) => /^\d+$/.test(String(d)))
      .map(Number)
      .sort((a, b) => b - a)
    for (const ver of dirs) {
      if (serverMajor && ver < serverMajor) break
      const candidate = `/usr/lib/postgresql/${ver}/bin/${tool}`
      const probed = probeBinaryVersion(candidate, spawnImpl)
      if (probed && versionSatisfies(probed.major, serverMajor)) {
        return { mode: 'binary', bin: candidate, major: probed.major }
      }
    }
  } catch {}

  if (isLocalPgDsn(connectionString)) {
    const container =
      env?.VM2API_PG_CONTAINER !== undefined ? String(env.VM2API_PG_CONTAINER).trim() : 'vm2api-postgres'
    if (container) {
      const probed = probeDockerToolVersion(container, tool, spawnImpl)
      if (probed && versionSatisfies(probed.major, serverMajor)) {
        return { mode: 'docker', container, tool, major: probed.major }
      }
    }
  }

  return null
}

export function pgRestoreAvailable(opts = {}) {
  return resolvePgTool('pg_restore', opts) !== null
}

function execPgDump(runner, { dsn, dumpArgs, outFile, spawnImpl = spawnSync }) {
  if (runner.mode === 'docker') {
    const { uri, env } = buildDockerPgUri(dsn)
    const args = [
      'exec',
      ...(env.PGPASSWORD ? ['-e', 'PGPASSWORD'] : []),
      runner.container,
      'pg_dump',
      ...dumpArgs,
      uri,
    ]
    const outFd = fs.openSync(outFile, 'w', 0o600)
    try {
      return spawnImpl('docker', args, { stdio: ['ignore', outFd, 'pipe'], env })
    } finally {
      try {
        fs.closeSync(outFd)
      } catch {}
    }
  }
  const { uri, env } = buildPgToolInvocation(dsn)
  return spawnImpl(runner.bin, [...dumpArgs, `--file=${outFile}`, uri], { stdio: 'pipe', env })
}

function execPgRestore(runner, { connectionString, restoreArgs, dbFile, spawnImpl = spawnSync }) {
  if (runner.mode === 'docker') {
    const { uri, env } = buildDockerPgUri(connectionString)
    const args = [
      'exec',
      '-i',
      ...(env.PGPASSWORD ? ['-e', 'PGPASSWORD'] : []),
      runner.container,
      'pg_restore',
      ...restoreArgs,
      `--dbname=${uri}`,
    ]
    const inFd = fs.openSync(dbFile, 'r')
    try {
      return spawnImpl('docker', args, { stdio: [inFd, 'pipe', 'pipe'], env })
    } finally {
      try {
        fs.closeSync(inFd)
      } catch {}
    }
  }
  const { uri, env } = buildPgToolInvocation(connectionString)
  return spawnImpl(runner.bin, [...restoreArgs, `--dbname=${uri}`, dbFile], { stdio: 'pipe', env })
}

function mkdtempOnDataVolume({ tmpDir }) {
  const base = process.env.KIN_BACKUP_TMPDIR || tmpDir
  fs.mkdirSync(base, { recursive: true, mode: 0o700 })
  try {
    fs.chmodSync(base, 0o700)
  } catch {}
  return fs.mkdtempSync(path.join(base, 'kin-backup-'))
}

async function applyRetentionAsync(repo, retention, publishedId) {
  const drop = await repo.retentionCandidatesAsync(retention, publishedId)
  for (const rec of drop) {
    if (rec.file_path) {
      try {
        await fs.promises.unlink(rec.file_path)
      } catch (error) {
        if (error.code !== 'ENOENT') continue
      }
    }
    try {
      await repo.removeAsync(rec.id)
    } catch {}
  }
}

function stageVmsAndConfig(ctx, tmp, includes, sha256s) {
  const vmsDir = ctx.projectRoot ? path.join(ctx.projectRoot, 'vms') : null
  if (vmsDir && fs.existsSync(vmsDir)) {
    const outVms = path.join(tmp, 'vms')
    fs.mkdirSync(outVms, { recursive: true })
    const copyVmFile = (rel) => {
      const src = path.join(vmsDir, rel)
      if (!fs.lstatSync(src).isFile()) throw new Error(`backup requires a regular file: vms/${rel}`)
      const dest = path.join(outVms, rel)
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
      fs.copyFileSync(src, dest)
      fs.chmodSync(dest, 0o600)
      // Hash the staged bytes: the live credential can rotate after copying.
      sha256s[`vms/${rel}`] = sha256File(dest)
      includes.vms += 1
    }
    for (const f of fs.readdirSync(vmsDir)) {
      const src = path.join(vmsDir, f)
      if (f.endsWith('.json')) copyVmFile(f)
      else if (isValidVmId(f) && fs.lstatSync(src).isDirectory()) {
        for (const name of SLOT_BACKUP_FILES) {
          const rel = `${f}/${name}`
          const st = fs.lstatSync(path.join(vmsDir, rel), { throwIfNoEntry: false })
          if (st) copyVmFile(rel)
        }
      } else if (isValidVmId(f) && fs.lstatSync(src).isSymbolicLink()) {
        throw new Error(`backup refuses a linked slot directory: vms/${f}`)
      }
    }
    // Copy receipts after credentials so a captured in-flight slot can be
    // matched against the most recent durable result. Never archive staging files.
    const journal = path.join(vmsDir, JOURNAL_DIR)
    const stat = fs.lstatSync(journal, { throwIfNoEntry: false })
    if (stat) {
      if (!stat.isDirectory()) throw new Error('Invalid SIWC journal directory')
      for (const name of fs.readdirSync(journal)) {
        if (JOURNAL_NAME.test(name)) copyVmFile(path.join(JOURNAL_DIR, name))
      }
    }
  }
  if (ctx.configDir && fs.existsSync(ctx.configDir)) {
    const outCfg = path.join(tmp, 'config')
    fs.mkdirSync(outCfg, { recursive: true })
    for (const f of fs.readdirSync(ctx.configDir)) {
      if (!/\.json$/.test(f)) continue
      const src = path.join(ctx.configDir, f)
      if (!fs.lstatSync(src).isFile()) throw new Error(`backup requires a regular file: config/${f}`)
      const dest = path.join(outCfg, f)
      fs.copyFileSync(src, dest)
      fs.chmodSync(dest, 0o600)
      sha256s[`config/${f}`] = sha256File(dest)
      includes.config += 1
    }
  }
}

/** Sort PostgreSQL tables in FK parent-before-child topological order. */
async function orderTablesByFk(client, tables) {
  if (tables.length < 2) return tables
  const fkRes = await client.query(
    `
    SELECT DISTINCT child.relname AS child_table, parent.relname AS parent_table
    FROM pg_catalog.pg_constraint fk
    JOIN pg_catalog.pg_class child ON child.oid = fk.conrelid
    JOIN pg_catalog.pg_class parent ON parent.oid = fk.confrelid
    WHERE fk.contype = 'f' AND child.oid <> parent.oid
      AND child.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = current_schema())
      AND parent.relnamespace = child.relnamespace
      AND child.relname = ANY($1::text[]) AND parent.relname = ANY($1::text[])
    ORDER BY child.relname, parent.relname
  `,
    [tables],
  )
  const deps = new Map(tables.map((t) => [t, 0]))
  const children = new Map(tables.map((t) => [t, []]))
  for (const { child_table: child, parent_table: parent } of fkRes.rows) {
    deps.set(child, deps.get(child) + 1)
    children.get(parent).push(child)
  }
  const ordered = tables.filter((t) => deps.get(t) === 0)
  for (const cur of ordered) {
    for (const ch of children.get(cur)) {
      const remaining = deps.get(ch) - 1
      deps.set(ch, remaining)
      if (!remaining) ordered.push(ch)
    }
  }
  return ordered.concat(tables.filter((t) => deps.get(t) > 0))
}

function coercePgRestoreValue(val, dataType) {
  if (val == null) return null
  if (dataType === 'json' || dataType === 'jsonb') {
    return JSON.stringify(val)
  }
  if (dataType === 'bytea') {
    if (Buffer.isBuffer(val)) return val
    if (typeof val === 'object' && val.type === 'Buffer' && Array.isArray(val.data)) {
      return Buffer.from(val.data)
    }
  }
  return val
}

async function insertPgRestoreRows(client, table, cols, rows, deferredJump, liveColMap) {
  if (!rows.length) return
  const activeCols = cols.filter((c) => liveColMap.has(c))
  if (!activeCols.length) {
    if (!cols.length && !liveColMap.size) {
      await client.query(`INSERT INTO ${escapeIdentifier(table)} SELECT FROM generate_series(1, $1::integer)`, [
        rows.length,
      ])
    }
    return
  }
  const MAX_PG_PARAMS = 30_000
  const colList = activeCols.map(escapeIdentifier).join(', ')
  const batchSize = Math.max(1, Math.min(200, Math.floor(MAX_PG_PARAMS / Math.max(1, activeCols.length))))
  const isClusterNodes = table === 'cluster_nodes' && activeCols.includes('jump_node_id') && activeCols.includes('id')

  for (let i = 0; i < rows.length; i += batchSize) {
    const slice = rows.slice(i, i + batchSize)
    const values = []
    const tuples = []
    let pIdx = 1
    for (const row of slice) {
      if (isClusterNodes && row.jump_node_id != null) {
        deferredJump.push([row.jump_node_id, row.id])
      }
      const ph = []
      for (const c of activeCols) {
        ph.push(`$${pIdx++}`)
        const rawVal = isClusterNodes && c === 'jump_node_id' ? null : (row[c] ?? null)
        values.push(coercePgRestoreValue(rawVal, liveColMap.get(c)))
      }
      tuples.push(`(${ph.join(', ')})`)
    }
    await client.query(`INSERT INTO "${table}" (${colList}) VALUES ${tuples.join(', ')} ON CONFLICT DO NOTHING`, values)
  }
}

async function pgTableColumns(client) {
  // The ordinal-zero row identifies a visible base table, even when it has no columns.
  const { rows } = await client.query(`
    SELECT table_name, NULL::text AS column_name, NULL::text AS data_type, 0 AS ordinal_position
    FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations'
    UNION ALL
    SELECT table_name, column_name, data_type, ordinal_position
    FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name <> 'schema_migrations'
    ORDER BY table_name, ordinal_position
  `)
  const columns = new Map()
  for (const { table_name: name, column_name: column, data_type: type } of rows) {
    if (column === null) {
      if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) columns.set(name, new Map())
    } else {
      columns.get(name)?.set(column, type)
    }
  }
  return columns
}

/** Pure-JS streaming logical dump fallback when `pg_dump` binary is not installed. */
async function* pgDumpLines(client) {
  const columns = await pgTableColumns(client)
  const tables = await orderTablesByFk(client, [...columns.keys()])
  const line = (record) => JSON.stringify(record) + '\n'
  yield line({
    type: 'meta',
    engine: 'postgres',
    format: 'pg_logical_ndjson_gz',
    fk_ordered: true,
    tables,
    created_at: new Date().toISOString(),
  })
  const chunkSize = 1000
  for (const table of tables) {
    yield line({ type: 'table', name: table, columns: [...columns.get(table).keys()] })
    await client.query(`DECLARE "vm2api_dump_cur" NO SCROLL CURSOR FOR SELECT * FROM "${table}"`)
    for (;;) {
      const chunk = await client.query(`FETCH ${chunkSize} FROM "vm2api_dump_cur"`)
      if (chunk.rows.length) yield line({ type: 'rows', table, rows: chunk.rows })
      if (chunk.rows.length < chunkSize) break
    }
    await client.query('CLOSE "vm2api_dump_cur"')
  }
}

/** Publish only after both the gzip stream and its database snapshot have completed. */
export async function dumpPgLogicalNdjsonGz(pool, outFile) {
  const parent = path.dirname(outFile)
  fs.mkdirSync(parent, { recursive: true })
  const stage = fs.mkdtempSync(path.join(parent, '.pg-dump-'))
  const file = path.join(stage, 'snapshot.gz')
  try {
    await withPgTransaction(
      pool,
      (client) =>
        pipeline(pgDumpLines(client), zlib.createGzip({ level: 6 }), fs.createWriteStream(file, { mode: 0o600 })),
      { readOnlySnapshot: true },
    )
    await fs.promises.rename(file, outFile)
  } finally {
    await fs.promises.rm(stage, { recursive: true }).catch(() => {})
  }
}

/**
 * Restore a PostgreSQL snapshot (`.pgdump` or `.pg.ndjson.gz`) inside a worker thread.
 *
 * Running off the main event loop prevents a structural deadlock between an open
 * async `TRUNCATE ... AccessExclusiveLock` transaction and any main-thread timer
 * issuing a synchronous `PgSyncDb` (`Atomics.wait`) query.
 */
export async function restorePgSnapshotJob({
  pool,
  connectionString,
  dbFile,
  resolveToolImpl = resolvePgTool,
  spawnImpl = spawnSync,
}) {
  if (dbFile.endsWith('.pgdump')) {
    const serverMajor = await queryPgServerMajorVersion(pool)
    const runner = resolveToolImpl('pg_restore', { serverMajor, connectionString, spawnImpl })
    if (!runner) {
      const verHint = serverMajor ? ` (>= ${serverMajor})` : ''
      throw Object.assign(
        new Error(`compatible pg_restore binary${verHint} is required to restore custom PostgreSQL dumps`),
        {
          code: 'pg_restore_missing',
        },
      )
    }
    const restoreArgs = ['--clean', '--if-exists', '--no-owner', '--no-privileges', '--single-transaction']
    if (pool) {
      try {
        const sRes = await pool.query('SELECT current_schema() AS s')
        const sc = sRes.rows[0]?.s
        if (sc && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(sc)) {
          restoreArgs.push(`--schema=${sc}`)
        }
      } catch {}
    }
    const r = execPgRestore(runner, { connectionString, restoreArgs, dbFile, spawnImpl })
    if (r.status !== 0) {
      throw new Error(`pg_restore failed: ${String(r.stderr || '').slice(0, 300)}`)
    }
    return
  }

  if (!dbFile.endsWith('.pg.ndjson.gz')) {
    throw Object.assign(new Error(`unsupported PostgreSQL backup file: ${path.basename(dbFile)}`), {
      code: 'backup_incompatible',
    })
  }

  if (!pool) throw new Error('PostgreSQL pool unavailable for restore')
  await withPgTransaction(pool, async (client) => {
    await client.query("SET LOCAL lock_timeout = '30s'")
    await client.query('SET LOCAL synchronous_commit = off')

    const liveTableCols = await pgTableColumns(client)
    const liveTables = [...liveTableCols.keys()]
    if (liveTables.length) {
      await client.query(`TRUNCATE TABLE ${liveTables.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`)
    }

    const tableCols = new Map()
    const tableRows = new Map()
    const deferredJump = []
    let remainingHeaders = null
    let streamingOrdered = false
    await pipeline(fs.createReadStream(dbFile), zlib.createGunzip(), async (source) => {
      const lines = readline.createInterface({ input: source, crlfDelay: Infinity })
      try {
        for await (const line of lines) {
          if (!line) continue
          const rec = JSON.parse(line)
          if (rec.type === 'meta' && (rec.fk_ordered === true || Array.isArray(rec.tables))) {
            if (remainingHeaders || tableCols.size || tableRows.size || !Array.isArray(rec.tables)) {
              throw corruptBackup('invalid logical backup table inventory')
            }
            remainingHeaders = new Set(rec.tables)
            if (remainingHeaders.size !== rec.tables.length)
              throw corruptBackup('duplicate table in logical backup inventory')
            streamingOrdered = rec.fk_ordered === true
          } else if (rec.type === 'table') {
            if (typeof rec.name !== 'string' || !rec.name || !Array.isArray(rec.columns) || tableCols.has(rec.name)) {
              throw corruptBackup('invalid or duplicate logical backup table header')
            }
            remainingHeaders?.delete(rec.name)
            tableCols.set(rec.name, rec.columns)
          } else if (rec.type === 'rows' && liveTableCols.has(rec.table)) {
            if (!Array.isArray(rec.rows) || (streamingOrdered && !tableCols.has(rec.table))) {
              throw corruptBackup('invalid logical backup row block')
            }
            if (streamingOrdered) {
              await insertPgRestoreRows(
                client,
                rec.table,
                tableCols.get(rec.table),
                rec.rows,
                deferredJump,
                liveTableCols.get(rec.table),
              )
            } else {
              const buffered = tableRows.get(rec.table)
              if (buffered) {
                for (const row of rec.rows) buffered.push(row)
              } else {
                tableRows.set(rec.table, rec.rows)
              }
            }
          }
        }
      } finally {
        lines.close()
      }
    })
    if (
      remainingHeaders?.size ||
      (!remainingHeaders && !tableCols.size) ||
      [...tableRows.keys()].some((table) => !tableCols.has(table))
    ) {
      throw corruptBackup('logical backup is missing a table header')
    }

    if (!streamingOrdered) {
      const tables = [...tableCols.keys()].filter((t) => liveTableCols.has(t))
      const ordered = await orderTablesByFk(client, tables)
      for (const table of ordered) {
        await insertPgRestoreRows(
          client,
          table,
          tableCols.get(table),
          tableRows.get(table) || [],
          deferredJump,
          liveTableCols.get(table),
        )
      }
    }

    if (liveTableCols.has('cluster_nodes')) {
      for (const [jumpId, nodeId] of deferredJump) {
        await client.query('UPDATE "cluster_nodes" SET "jump_node_id" = $1 WHERE "id" = $2', [jumpId, nodeId])
      }
    }

    // Re-sync BIGSERIAL/SERIAL sequences so post-restore inserts never collide on id=1.
    const seqRes = await client.query(`
      SELECT
        table_name,
        column_name,
        pg_get_serial_sequence(format('%I.%I', table_schema, table_name), column_name) AS seq_name
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND column_default LIKE 'nextval(%'
    `)
    for (const { table_name: t, column_name: c, seq_name: seq } of seqRes.rows) {
      if (!seq || !liveTableCols.get(t)?.has(c)) continue
      const table = escapeIdentifier(t)
      await client.query(
        `SELECT setval($1::regclass, GREATEST(COALESCE(MAX(${escapeIdentifier(c)}), 1), 1),
                       EXISTS (SELECT 1 FROM ${table})) FROM ${table}`,
        [seq],
      )
    }
  })
}

/** Retain the completed file under another name without overwriting an existing destination. */
function linkOrCopyExclusive(source, dest) {
  try {
    fs.linkSync(source, dest)
  } catch (error) {
    if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes(error.code)) throw error
    fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
  }
}

// Keep fully written archives discoverable under their historical filename.
// Exclusive publication protects another job that happened in the same millisecond.
function publishBackupFile(source, backupDir, createdAt, extension) {
  const stem = 'kin-backup-' + stamp(new Date(createdAt))
  let name = stem + '.' + extension
  for (;;) {
    const dest = path.join(backupDir, name)
    try {
      linkOrCopyExclusive(source, dest)
      return { file_path: dest, file_name: name }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      name = stem + '-' + crypto.randomBytes(6).toString('hex') + '.' + extension
    }
  }
}

/**
 * Run one PostgreSQL backup job end-to-end (called from backup-worker.mjs).
 */
export async function runPgBackupJob(ctx, { id, createdAt, kind = 'manual', note = null, retention = 7 }) {
  const repo = new BackupRepo(getDb())
  const pool = getPgPool()
  const pgConfig = getPgConfig()
  let tmp = null
  try {
    fs.mkdirSync(ctx.backupDir, { recursive: true, mode: 0o700 })
    try {
      fs.chmodSync(ctx.backupDir, 0o700)
    } catch {}
    tmp = mkdtempOnDataVolume(ctx)
    const content = path.join(tmp, 'content')
    const dbDir = path.join(content, 'db')
    fs.mkdirSync(dbDir, { recursive: true })

    let dbSnap
    let dbRelPath
    let pgFormat
    const dsn = buildPgConnectionString(pgConfig)
    const serverMajor = await queryPgServerMajorVersion(pool)
    const dumpRunner = dsn ? resolvePgTool('pg_dump', { serverMajor, connectionString: dsn }) : null

    let dumpedCustom = false
    if (dumpRunner && dsn) {
      dbSnap = path.join(dbDir, 'kin.pgdump')
      dbRelPath = 'db/kin.pgdump'
      pgFormat = 'pg_dump_custom'
      const dumpArgs = ['--format=custom', '--no-owner', '--no-privileges']
      if (pool) {
        try {
          const sRes = await pool.query('SELECT current_schema() AS s')
          const sc = sRes.rows[0]?.s
          if (sc && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(sc)) {
            dumpArgs.push(`--schema=${sc}`)
          }
        } catch {}
      }
      const r = execPgDump(dumpRunner, { dsn, dumpArgs, outFile: dbSnap })
      if (r.status === 0) {
        dumpedCustom = true
      } else {
        try {
          fs.rmSync(dbSnap, { force: true })
        } catch {}
        const stderr = String(r.stderr || '').slice(0, 300)
        if (pool && isPgVersionMismatchStderr(stderr)) {
          console.warn(`[backup] pg_dump version mismatch, falling back to logical NDJSON dump: ${stderr}`)
        } else {
          throw new Error(`pg_dump failed: ${stderr}`)
        }
      }
    }
    if (!dumpedCustom) {
      if (pool) {
        dbSnap = path.join(dbDir, 'kin.pg.ndjson.gz')
        dbRelPath = 'db/kin.pg.ndjson.gz'
        pgFormat = 'pg_logical_ndjson_gz'
        await dumpPgLogicalNdjsonGz(pool, dbSnap)
      } else {
        throw new Error('PostgreSQL pool unavailable for backup')
      }
    }

    const dbBytes = fs.statSync(dbSnap).size
    const includes = { db: true, engine: 'postgres', format: pgFormat, vms: 0, config: 0 }
    let archive = dbSnap
    let extension = pgFormat === 'pg_dump_custom' ? 'pgdump' : 'pg.ndjson.gz'
    let noteOut = note
    if (tarAvailable()) {
      const sha256s = { [dbRelPath]: sha256File(dbSnap) }
      stageVmsAndConfig(ctx, content, includes, sha256s)
      const manifest = {
        version: 2,
        engine: 'postgres',
        format: pgFormat,
        tool: 'kin-gateway',
        created_at: createdAt,
        kind,
        includes,
        sha256s,
      }
      fs.writeFileSync(path.join(content, 'manifest.json'), JSON.stringify(manifest, null, 2))
      extension = 'tar.gz'
      archive = path.join(tmp, 'archive.tar.gz')
      const r = spawnSync('tar', ['-czf', archive, '-C', content, '.'], { stdio: 'pipe' })
      if (r.status !== 0) throw new Error(`tar failed: ${String(r.stderr || '').slice(0, 300)}`)
    } else {
      noteOut = [note, 'tar unavailable — db-only PostgreSQL snapshot'].filter(Boolean).join(' | ')
    }
    try {
      fs.chmodSync(archive, 0o600)
    } catch {}
    const { file_path: filePath, file_name: fileName } = publishBackupFile(archive, ctx.backupDir, createdAt, extension)

    const rec = await repo.insertAsync({
      id,
      created_at: createdAt,
      kind,
      status: 'ok',
      file_path: filePath,
      file_name: fileName,
      size_bytes: fs.statSync(filePath).size,
      sha256: sha256File(filePath),
      db_bytes: dbBytes,
      includes,
      error: null,
      note: noteOut,
    })
    await applyRetentionAsync(repo, retention, id)
    return rec
  } catch (e) {
    try {
      await repo.insertAsync({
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
    } catch {}
    throw e
  } finally {
    if (tmp) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {}
    }
  }
}

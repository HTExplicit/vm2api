import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import fc from 'fast-check'
import { runPgBackupJob } from '../../src/lib/admin/backup-core.mjs'
import { BackupService } from '../../src/lib/admin/backup-service.mjs'
import { BackupRepo } from '../../src/lib/db/repos/backup-repo.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

const start = Date.UTC(2026, 6, 1)
const stamp = (offset) => new Date(start + offset).toISOString()
const identity = (row) => [row.id, row.file_path]

test('completed backups keep their issue order across equal and backward clock samples', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const sample = fc.tuple(fc.integer({ min: -90000, max: 90000 }), fc.boolean())
  await fc.assert(
    fc.asyncProperty(fc.array(sample, { minLength: 2, maxLength: 25 }), async (samples) => {
      const svc = new BackupService({ dataDir: os.tmpdir() })
      svc.getScheduleAsync = async () => ({ retention: 2 })
      svc._repo = () => ({ getAsync: async () => ({ status: 'failed' }) })
      let last = -Infinity
      for (const [offset, fail] of samples) {
        t.mock.timers.setTime(start + offset)
        svc._runBackupWorker = async (job) => {
          if (fail) throw new Error('injected failure')
          return { ...job, status: 'ok' }
        }
        if (fail) {
          await assert.rejects(svc.createBackup(), /injected failure/)
        } else {
          const record = await svc.createBackup()
          const actual = Date.parse(record.createdAt)
          assert.ok(actual > last)
          assert.equal(actual, Math.max(start + offset, last + 1))
          last = actual
        }
        assert.equal(svc._running, false)
      }
    }),
    {
      seed: 1251551,
      numRuns: 72,
      examples: [
        [
          [
            [0, false],
            [0, false],
          ],
        ],
        [
          [
            [0, false],
            [4000, false],
            [3000, false],
            [5000, false],
          ],
        ],
        [
          [
            [5000, true],
            [1000, false],
          ],
        ],
      ],
    },
  )
})

function memory(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(
    'CREATE TABLE backup_records (id TEXT PRIMARY KEY, created_at TEXT, kind TEXT, status TEXT, ' +
      'file_path TEXT, file_name TEXT, size_bytes INTEGER, sha256 TEXT, db_bytes INTEGER, includes_json TEXT, error TEXT, note TEXT)',
  )
  return db
}

function plan(rows, keep, current) {
  const newest = rows
    .toSorted((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
    .slice(0, 500)
  const ordinary = [],
    safety = [],
    saved = new Set()
  let ok = 0,
    pre = 0
  for (const row of newest) {
    if (row.status !== 'ok') saved.add(row.id)
    else if (row.kind === 'pre_restore') {
      if (++pre <= 3) saved.add(row.id)
      else safety.push(row)
    } else if (++ok <= keep) saved.add(row.id)
    else ordinary.push(row)
  }
  const eligible = newest.some((row) => row.id === current && row.status === 'ok' && saved.has(current))
  const drop = eligible
    ? [...ordinary, ...safety].filter(
        (row) => !newest.some((other) => saved.has(other.id) && row.file_path && row.file_path === other.file_path),
      )
    : []
  return { newest, ordinary, safety, drop }
}

test('retention uses one narrow snapshot for both classes and protects shared paths on PostgreSQL and SQLite', async (t) => {
  const sqlite = memory(t)
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'backup_retention' })
  t.after(close)
  const local = new BackupRepo(sqlite)
  const remote = new BackupRepo(db, { pgPool })
  const item = fc.tuple(
    fc.constantFrom('pre_restore', 'manual', null, 'scheduled', 'imported'),
    fc.constantFrom('ok', 'ok', 'failed'),
    fc.nat(8),
    fc.option(fc.nat(12)),
  )
  const ordinary = (i) => ['manual', 'ok', i, i]
  const safety = (i) => ['pre_restore', 'ok', i, i]
  await fc.assert(
    fc.asyncProperty(
      fc.array(item, { maxLength: 23 }),
      fc.integer({ min: 1, max: 6 }),
      fc.constantFrom(0, 0, 0, 495, 501),
      fc.constantFrom('newest', 'first', 'missing'),
      async (items, keep, padding, mode) => {
        const rows = [...items, ...Array.from({ length: padding }, () => ['manual', 'failed', 9, null])].map(
          ([kind, status, time, file], i) => ({
            id: 'b' + String(i).padStart(4, '0'),
            kind,
            status,
            created_at: stamp(time),
            file_path: file === null ? null : 'fixture-' + file,
          }),
        )
        for (const connection of [sqlite, db]) {
          connection.exec('DELETE FROM backup_records')
          if (rows.length)
            connection
              .prepare(
                'INSERT INTO backup_records(id,kind,status,created_at,file_path) VALUES ' +
                  rows.map(() => '(?,?,?,?,?)').join(','),
              )
              .run(...rows.flatMap((r) => [r.id, r.kind, r.status, r.created_at, r.file_path]))
        }
        const newest = rows
          .filter((r) => r.status === 'ok')
          .toSorted((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))[0]
        const current = mode === 'newest' ? newest?.id : mode === 'first' ? rows[0]?.id : 'missing'
        const expected = plan(rows, keep, current)
        assert.deepEqual(local.list({ limit: 500 }).map(identity), expected.newest.map(identity))
        assert.deepEqual(local.beyondRetention(keep).map(identity), expected.ordinary.map(identity))
        assert.deepEqual(local.preRestoreBeyond().map(identity), expected.safety.map(identity))
        assert.deepEqual((await remote.beyondRetentionAsync(keep)).map(identity), expected.ordinary.map(identity))
        assert.deepEqual((await remote.preRestoreBeyondAsync()).map(identity), expected.safety.map(identity))
        const reads = []
        const watched = new BackupRepo(db, {
          pgPool: {
            query(sql, ...args) {
              reads.push(sql)
              return pgPool.query(sql, ...args)
            },
          },
        })
        for (const repo of [local, watched]) {
          const got = await repo.retentionCandidatesAsync(keep, current)
          assert.deepEqual(got.map(identity), expected.drop.map(identity))
        }
        assert.equal(reads.length, 1)
        assert.doesNotMatch(reads[0], /includes_json|SELECT\s+\*/i)
      },
    ),
    {
      seed: 1251552,
      numRuns: 36,
      examples: [
        [[ordinary(0), ordinary(1)], 1, 0, 'first'],
        [[ordinary(0), ordinary(1)], 1, 0, 'newest'],
        [[ordinary(0), ordinary(1), safety(0), safety(2), safety(3), safety(4)], 1, 0, 'newest'],
        [[ordinary(0), ordinary(1), ordinary(2), ordinary(3), ordinary(4), ordinary(5)], 1, 495, 'newest'],
        [[ordinary(0), ['scheduled', 'ok', 2, 0]], 1, 0, 'newest'],
      ],
    },
  )
})

test('insertion preserves ledger fields and numeric normalization in both repository paths', async (t) => {
  const local = new BackupRepo(memory(t))
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'backup_roundtrip' })
  t.after(close)
  const remote = new BackupRepo(db, { pgPool })
  let sequence = 0
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 999999 }),
      fc.option(fc.nat(1200)),
      fc.boolean(),
      async (size, dbSize, asText) => {
        const includes = { count: size, sizes: [dbSize] }
        const record = {
          id: 'row-' + sequence++,
          created_at: stamp(size),
          kind: 'manual',
          status: 'ok',
          file_name: 'fixture.db.gz',
          file_path: 'fixture',
          size_bytes: String(size + 0.75),
          db_bytes: dbSize === null ? '' : dbSize,
          ...(asText ? { includes_json: JSON.stringify(includes) } : { includes }),
        }
        const a = local.insert(record)
        const b = await remote.insertAsync(record)
        for (const r of [a, b]) {
          assert.equal(r.size_bytes, size)
          assert.equal(r.db_bytes, dbSize)
          assert.deepEqual(r.includes, includes)
          assert.equal(r.id, record.id)
        }
        assert.deepEqual(a, b)
        assert.deepEqual(await local.getAsync(a.id), await remote.getAsync(b.id))
      },
    ),
    { seed: 1251553, numRuns: 24 },
  )
})

test('a failed archive unlink keeps the ledger entry until a later retention pass succeeds', async (t) => {
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'backup_retry', global: true })
  t.after(close)
  const repo = new BackupRepo(db, { pgPool })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-retry-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  const backupDir = path.join(root, 'backups')
  fs.mkdirSync(backupDir)
  const original = fs.promises.unlink
  let rejected
  t.mock.method(fs.promises, 'unlink', async (file) => {
    if (file === rejected) throw Object.assign(new Error('simulated disk failure'), { code: 'EACCES' })
    return original(file)
  })
  let index = 0
  await fc.assert(
    fc.asyncProperty(fc.constantFrom('manual', 'imported', 'scheduled'), async (kind) => {
      const i = ++index
      const name = 'kin-backup-prior-' + i + '.pgdump'
      const file = path.join(backupDir, name)
      const id = 'prior-' + i
      fs.writeFileSync(file, 'original')
      await repo.insertAsync({ id, kind, status: 'ok', created_at: stamp(-i), file_name: name, file_path: file })
      const run = (n) =>
        runPgBackupJob(
          { projectRoot: root, backupDir, tmpDir: path.join(root, 'tmp') },
          { id: 'job-' + n, createdAt: stamp(n), retention: 1 },
        )
      rejected = file
      const newest = await run(i * 2)
      assert.equal(fs.readFileSync(file, 'utf8'), 'original')
      assert.equal((await repo.getAsync(id))?.file_path, file)
      assert.ok(fs.existsSync(newest.file_path))
      rejected = null
      const last = await run(i * 2 + 1)
      assert.equal(await repo.getAsync(id), null)
      assert.ok(!fs.existsSync(file))
      assert.ok(fs.existsSync(last.file_path))
    }),
    { seed: 1251554, numRuns: 3, examples: [['manual'], ['imported'], ['scheduled']], endOnFailure: true },
  )
})

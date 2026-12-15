import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'
import fc from 'fast-check'
import pg from 'pg'
import {
  dumpPgLogicalNdjsonGz,
  restorePgSnapshotJob,
  runPgBackupJob,
  sha256File,
  stamp,
} from '../../src/lib/admin/backup-core.mjs'
import * as backupService from '../../src/lib/admin/backup-service.mjs'
import { openTestDatabase, withPgTestSchema } from '../lib/pg-test-db.mjs'

async function withArchive(fn) {
  await withPgTestSchema(
    async (schemaUrl) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-publication-'))
      const pool = new pg.Pool({ connectionString: schemaUrl })
      try {
        await pool.query('CREATE TABLE entries (id integer PRIMARY KEY, label text)')
        await fn(pool, path.join(dir, 'selected.pg.ndjson.gz'))
      } finally {
        await pool.end()
        fs.rmSync(dir, { recursive: true })
      }
    },
    { prefix: 'backup_publication', closeGlobalDb: false },
  )
}

test('fork 100621a4b preserves empty, multiline, and null fields in a PostgreSQL gzip backup and restore', async () => {
  await withArchive(async (pool, file) => {
    const label = fc.option(
      fc
        .array(fc.constantFrom('a', ' ', '"', '\\', '\n', '\r', '\t', '中', '😺'), { maxLength: 25 })
        .map((chars) => chars.join('')),
      { nil: null },
    )
    await fc.assert(
      fc.asyncProperty(fc.array(label, { maxLength: 32 }), async (values) => {
        await pool.query('TRUNCATE entries')
        await pool.query(
          'INSERT INTO entries SELECT ord, label FROM unnest($1::text[]) WITH ORDINALITY AS x(label,ord)',
          [values],
        )
        await dumpPgLogicalNdjsonGz(pool, file)
        const expected = values.map((label, i) => ({ id: i + 1, label }))
        const records = gunzipSync(fs.readFileSync(file)).toString().trimEnd().split('\n').map(JSON.parse)
        assert.deepEqual(
          records
            .filter((r) => r.type === 'rows')
            .flatMap((r) => r.rows)
            .sort((a, b) => a.id - b.id),
          expected,
        )
        await pool.query("INSERT INTO entries VALUES (0,'later edit')")
        await restorePgSnapshotJob({ pool, dbFile: file })
        assert.deepEqual((await pool.query('SELECT id,label FROM entries ORDER BY id')).rows, expected)
      }),
      { seed: 1262903, numRuns: 12, examples: [[[]], [[null, '', 'a\n"中']]] },
    )
  })
})

test('foreign keys with the same constraint name preserve each physical parent before its child', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 4, max: 7 }), fc.integer({ min: 1, max: 1000 }), async (length, id) => {
      await withArchive(async (pool, file) => {
        const parentsFirst = Array.from({ length }, (_, i) => 'chain_' + (length - 1 - i))
        for (const [i, name] of parentsFirst.entries()) {
          const parent = parentsFirst[i - 1]
          await pool.query(
            `CREATE TABLE ${name} (id integer PRIMARY KEY${parent ? ', parent_id integer CONSTRAINT parent_link REFERENCES ' + parent + '(id)' : ''})`,
          )
          await pool.query('INSERT INTO ' + name + ' VALUES (' + (parent ? '$1,$1' : '$1') + ')', [id])
        }
        let columnQueries = 0
        const traced = {
          async connect() {
            const client = await pool.connect()
            return {
              query(sql, params) {
                if (sql.includes('information_schema.columns')) columnQueries++
                return client.query(sql, params)
              },
              release: (error) => client.release(error),
            }
          },
        }
        await dumpPgLogicalNdjsonGz(traced, file)
        const records = gunzipSync(fs.readFileSync(file)).toString().trimEnd().split('\n').map(JSON.parse)
        assert.deepEqual(
          records[0].tables.filter((name) => name.startsWith('chain_')),
          parentsFirst,
        )
        assert.equal(columnQueries, 1)
        await restorePgSnapshotJob({ pool, dbFile: file })
        for (const name of parentsFirst) assert.deepEqual((await pool.query('SELECT id FROM ' + name)).rows, [{ id }])
      })
    }),
    { seed: 1262906, numRuns: 6, examples: [[4, 1]] },
  )
})

test('logical backup restores values in quoted PostgreSQL columns', async () => {
  await withArchive(async (pool, file) => {
    await pool.query(
      'ALTER TABLE entries ADD COLUMN "display name" text, ADD COLUMN "say""hi" text, ADD COLUMN "币种" text',
    )
    const text = fc.option(
      fc.array(fc.constantFrom('a', ' ', '"', '\n', '中'), { maxLength: 15 }).map((chars) => chars.join('')),
      { nil: null },
    )
    await fc.assert(
      fc.asyncProperty(fc.tuple(text, text, text), async (values) => {
        await pool.query('TRUNCATE entries')
        await pool.query('INSERT INTO entries (id, "display name", "say""hi", "币种") VALUES (1,$1,$2,$3)', values)
        await dumpPgLogicalNdjsonGz(pool, file)
        await restorePgSnapshotJob({ pool, dbFile: file })
        const { rows } = await pool.query('SELECT "display name", "say""hi", "币种" FROM entries WHERE id = 1')
        assert.deepEqual(rows, [{ 'display name': values[0], 'say"hi': values[1], 币种: values[2] }])
      }),
      { seed: 1262913, numRuns: 12, examples: [[['label', '', '元']]] },
    )
  })
})

test('logical archives preserve the row count of zero-column tables and exclude views', async () => {
  await withArchive(async (pool, file) => {
    await pool.query('CREATE TABLE empty_shape (); CREATE VIEW entry_labels AS SELECT label FROM entries')
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 1002 }), async (count) => {
        await pool.query('TRUNCATE empty_shape')
        await pool.query('INSERT INTO empty_shape SELECT FROM generate_series(1,$1::integer)', [count])
        await dumpPgLogicalNdjsonGz(pool, file)
        const meta = JSON.parse(gunzipSync(fs.readFileSync(file)).toString().split('\n', 1)[0])
        assert.deepEqual(meta.tables, ['empty_shape', 'entries'])
        await pool.query('TRUNCATE empty_shape')
        await restorePgSnapshotJob({ pool, dbFile: file })
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM empty_shape')).rows[0].n, count)
      }),
      { seed: 1262915, numRuns: 8, examples: [[0], [1], [1001]] },
    )
  })
})

test('restoring BIGSERIAL preserves the next identifier beyond JavaScript integer precision', async () => {
  await withArchive(async (pool, file) => {
    await pool.query(
      'ALTER TABLE entries ADD COLUMN serial_id bigserial UNIQUE, ADD COLUMN "History Id" bigserial UNIQUE',
    )
    const largest = 9223372036854775806n
    await fc.assert(
      fc.asyncProperty(fc.bigInt({ min: 1n, max: largest }), async (peak) => {
        await pool.query('TRUNCATE entries')
        await pool.query('INSERT INTO entries (id,serial_id,"History Id") VALUES (1,$1,$1)', [String(peak)])
        await dumpPgLogicalNdjsonGz(pool, file)
        await restorePgSnapshotJob({ pool, dbFile: file })
        const next = await pool.query('INSERT INTO entries (id) VALUES (2) RETURNING serial_id, "History Id"')
        const expected = String(peak + 1n)
        assert.deepEqual(next.rows, [{ serial_id: expected, 'History Id': expected }])
      }),
      { seed: 1262914, numRuns: 10, examples: [[9007199254740993n], [largest]] },
    )
  })
})

test('an incomplete logical archive fails restore and preserves the live rows', async () => {
  await withArchive(async (pool, file) => {
    const meta = { type: 'meta', fk_ordered: true, tables: ['entries'] }
    const header = { type: 'table', name: 'entries', columns: ['id', 'label'] }
    const rows = { type: 'rows', table: 'entries', rows: [{ id: 2, label: 'archived' }] }
    const malformed = {
      blank: [],
      missingHeader: [meta],
      rowsWithoutHeader: [meta, rows],
      duplicateHeader: [meta, header, header],
      legacyOrphanRows: [rows],
      missingLastHeader: [{ ...meta, tables: ['entries', 'another_table'] }, header, rows],
      badFooter: [meta, header, rows],
    }
    const text = fc.array(fc.constantFrom('a', ' ', '\n', '中', '😺'), { maxLength: 20 }).map((chars) => chars.join(''))
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...Object.keys(malformed)), text, async (kind, label) => {
        await pool.query('DELETE FROM entries')
        await pool.query('INSERT INTO entries VALUES (1,$1)', [label])
        const bytes = gzipSync(malformed[kind].map((record) => JSON.stringify(record)).join('\n') + '\n')
        fs.writeFileSync(file, kind === 'badFooter' ? bytes.subarray(0, -4) : bytes)
        const error = await restorePgSnapshotJob({ pool, dbFile: file }).then(
          () => null,
          (cause) => cause,
        )
        assert.deepEqual((await pool.query('SELECT id,label FROM entries')).rows, [{ id: 1, label }], kind)
        assert.ok(error instanceof Error, kind)
        if (kind !== 'badFooter') assert.equal(error.code, 'backup_corrupt', kind)
      }),
      { seed: 1262912, numRuns: 18, examples: Object.keys(malformed).map((kind) => [kind, 'live']) },
    )
  })
})

test('logical restore accepts an explicitly empty table and historical archives without metadata', async () => {
  await withArchive(async (pool, file) => {
    const meta = { type: 'meta', fk_ordered: true, tables: ['entries'] }
    const header = { type: 'table', name: 'entries', columns: ['id', 'label'] }
    const rows = { type: 'rows', table: 'entries', rows: [{ id: 2, label: 'restored' }] }
    for (const [records, expected] of [
      [[header, rows], rows.rows],
      [[rows, header], rows.rows],
      [[meta, header], []],
      [[header], []],
      [[{ ...meta, tables: [] }], []],
      [[{ ...meta, tables: [], fk_ordered: false }], []],
    ]) {
      await pool.query("INSERT INTO entries VALUES (1,'later edit')")
      fs.writeFileSync(file, gzipSync(records.map((record) => JSON.stringify(record)).join('\n') + '\n'))
      await restorePgSnapshotJob({ pool, dbFile: file })
      assert.deepEqual((await pool.query('SELECT id,label FROM entries ORDER BY id')).rows, expected)
    }
  })
})

test('a failed snapshot keeps the previously published archive byte-for-byte and releases its client', async () => {
  await withArchive(async (pool, file) => {
    await pool.query("INSERT INTO entries VALUES (1,'original')")
    await dumpPgLogicalNdjsonGz(pool, file)
    const original = fs.readFileSync(file)
    await pool.query("UPDATE entries SET label = 'next'")
    const phase = fc.constantFrom('connect', 'fetch', 'commit')
    await fc.assert(
      fc.asyncProperty(phase, fc.boolean(), async (failure, rollbackFails) => {
        const injected = new Error(failure)
        const rollbackError = new Error('injected rollback failure')
        let releases = 0
        let releasedWith
        const failingPool = {
          async connect() {
            if (failure === 'connect') throw injected
            const client = await pool.connect()
            return {
              async query(sql, params) {
                if ((failure === 'fetch' && /^FETCH\b/i.test(sql)) || (failure === 'commit' && sql === 'COMMIT')) {
                  assert.deepEqual(fs.readFileSync(file), original)
                  throw injected
                }
                if (sql === 'ROLLBACK' && rollbackFails) throw rollbackError
                return client.query(sql, params)
              },
              release(error) {
                releases++
                releasedWith = error
                client.release(error)
              },
            }
          },
        }
        await assert.rejects(dumpPgLogicalNdjsonGz(failingPool, file), (e) => e === injected)
        assert.deepEqual(fs.readFileSync(file), original)
        assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)])
        assert.equal(releases, failure === 'connect' ? 0 : 1)
        assert.equal(releasedWith, failure !== 'connect' && rollbackFails ? rollbackError : undefined)
      }),
      {
        seed: 1262904,
        numRuns: 10,
        examples: [
          ['commit', true],
          ['fetch', false],
          ['connect', false],
        ],
      },
    )
  })
})

for (const withTar of [true, false]) {
  const format = withTar ? 'tar' : 'database-only'
  test(`completed jobs at one timestamp preserve existing and newly published ${format} archives`, async (t) => {
    const { close } = await openTestDatabase({ prefix: 'backup_publish_jobs', global: true })
    t.after(close)
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-publish-jobs-'))
    t.after(() => fs.rmSync(root, { recursive: true }))
    const ctx = {
      projectRoot: root,
      configDir: path.join(root, 'config'),
      backupDir: path.join(root, 'backups'),
      tmpDir: path.join(root, 'tmp'),
    }
    fs.mkdirSync(ctx.backupDir)
    fs.mkdirSync(ctx.configDir)
    if (!withTar) {
      const savedPath = process.env.PATH
      process.env.PATH = root
      t.after(() => {
        process.env.PATH = savedPath
      })
    }
    const createdAt = '2030-01-02T03:04:05.000Z'
    const stem = 'kin-backup-' + stamp(new Date(createdAt))
    const published = new Map()
    for (const ext of ['tar.gz', 'pgdump', 'pg.ndjson.gz']) {
      const file = path.join(ctx.backupDir, stem + '.' + ext)
      fs.writeFileSync(file, 'previous recovery point')
      published.set(file, sha256File(file))
    }
    for (let i = 0; i < 2; i++) {
      fs.writeFileSync(path.join(ctx.configDir, 'routing.json'), JSON.stringify({ revision: i }))
      const rec = await runPgBackupJob(ctx, { id: 'bak-same-time-' + i, createdAt, retention: 10 })
      assert.equal(rec.status, 'ok')
      assert.equal(rec.includes.config, withTar ? 1 : 0)
      assert.equal(rec.file_name.endsWith('.tar.gz'), withTar)
      assert.equal(published.has(rec.file_path), false)
      assert.equal(rec.file_name, path.basename(rec.file_path))
      assert.equal(fs.statSync(rec.file_path).size, rec.size_bytes)
      published.set(rec.file_path, rec.sha256)
      for (const [file, digest] of published) assert.equal(sha256File(file), digest)
    }
  })
}

test('fork 00eaf71a8 waits for both the worker receipt and a clean exit before acknowledging completion', async () => {
  const operation = fc.constantFrom('backup', 'restore')
  await fc.assert(
    fc.asyncProperty(
      operation,
      fc.constantFrom('ok', 'failed', 'empty', 'none'),
      fc.boolean(),
      fc.boolean(),
      async (op, reply, fault, crash) => {
        const worker = new EventEmitter()
        const rec = { id: 'completed' }
        let settled = false
        const finished = backupService
          .waitForBackupWorker(worker, op)
          .then(
            (value) => ({ value }),
            (error) => ({ error }),
          )
          .finally(() => {
            settled = true
          })
        if (reply === 'ok') worker.emit('message', { ok: true, rec })
        if (reply === 'empty') worker.emit('message', { ok: true })
        if (reply === 'failed') worker.emit('message', { ok: false, error: { code: 'fixture_failure' } })
        if (fault) worker.emit('error', new Error('injected error'))
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(settled, false)
        worker.emit('exit', Number(crash))
        const outcome = await finished
        const ok = !fault && !crash && (reply === 'ok' || (op === 'restore' && reply === 'empty'))
        assert.equal(!outcome.error, ok)
        if (ok) assert.deepEqual(outcome.value, op === 'backup' ? rec : undefined)
        if (reply === 'failed') assert.equal(outcome.error.code, 'fixture_failure')
      },
    ),
    {
      seed: 1262905,
      numRuns: 64,
      examples: [
        ['restore', 'ok', false, true],
        ['backup', 'empty', false, false],
      ],
    },
  )
})

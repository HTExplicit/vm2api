// The 121 -> 136 and 13601 -> 092 ledger transitions still run on the last
// SQLite release in test/history/sqlite-last.property.mjs. On PostgreSQL-only
// builds the importer must inspect the frozen source without upgrading it.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import {
  preflightSqliteToPostgres,
  REQUIRED_SQLITE_MIGRATION_COUNT,
  REQUIRED_SQLITE_MIGRATION_VERSION,
  SQLITE_SCHEMA_OUTDATED_PREFIX,
} from '../../../scripts/migrate-sqlite-to-pg.mjs'

function source(t) {
  const parent = fs.realpathSync(os.tmpdir())
  const dir = fs.mkdtempSync(path.join(parent, 'sqlite-ledger-'))
  const sqlitePath = path.join(dir, 'upgrade.db')
  const db = createFrozenSqliteDatabase(sqlitePath)
  t.after(() => {
    db.close()
    assert.equal(fs.realpathSync(dir), dir)
    assert.equal(path.dirname(dir), parent)
    fs.rmSync(dir, { recursive: true })
  })
  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('history_fixture', 'false', 'old')
  db.prepare('INSERT INTO usage_logs (id, created_at, total_cost, output_tokens) VALUES (?, ?, ?, ?)').run(
    'history_log',
    '2026-11-17T00:00:00Z',
    0.125,
    42,
  )
  const snapshot = () => ({
    ledger: db.prepare('SELECT * FROM schema_migrations ORDER BY version').all(),
    settings: db.prepare('SELECT * FROM settings ORDER BY key').all(),
    usage: db.prepare('SELECT * FROM usage_logs ORDER BY id').all(),
  })
  const inspect = async () => {
    const before = snapshot()
    const result = await preflightSqliteToPostgres({ sqlitePath })
    assert.deepEqual(snapshot(), before)
    return result
  }
  return { db, inspect, versions: snapshot().ledger.map((row) => row.version) }
}

test('the frozen migration ledger passes preflight twice without changing business data', async (t) => {
  const { db, inspect } = source(t)
  for (let i = 0; i < 2; i++) {
    const report = await inspect()
    assert.deepEqual(report.blockingIssues, [])
    assert.equal(report.needsSchemaCatchup, false)
    assert.equal(report.migrations.lastVersion, REQUIRED_SQLITE_MIGRATION_VERSION)
    assert.equal(report.migrations.count, REQUIRED_SQLITE_MIGRATION_COUNT)
  }
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
})

test('incomplete migration ledgers block import without an implicit write to the source', async (t) => {
  const { db, inspect, versions } = source(t)
  const rows = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
  const restore = db.prepare('INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)')
  const remove = db.prepare('DELETE FROM schema_migrations WHERE version = ?')
  await fc.assert(
    fc.asyncProperty(fc.uniqueArray(fc.constantFrom(...versions), { minLength: 1, maxLength: 8 }), async (lost) => {
      for (const id of lost) remove.run(id)
      try {
        const report = await inspect()
        assert.equal(report.ok, false)
        assert.equal(report.needsSchemaCatchup, true)
        assert.equal(report.migrations.count, rows.length - lost.length)
        assert.ok(report.blockingIssues.some((message) => message.startsWith(SQLITE_SCHEMA_OUTDATED_PREFIX)))
      } finally {
        for (const row of rows) {
          if (lost.includes(row.version)) restore.run(row.version, row.name, row.checksum, row.applied_at)
        }
      }
    }),
    { seed: 1930227, numRuns: 32, examples: [[[versions.at(-1)]], [[versions[0]]]] },
  )
  assert.equal((await inspect()).ok, true)
})

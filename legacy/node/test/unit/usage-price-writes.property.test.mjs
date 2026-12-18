import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const stamp = '2026-11-06T12:00:00.000Z'
const model = 'claude-opus-5'

test('postgres sends one guarded update for a synchronous batch with distinct costs and missing prices', async (t) => {
  const { db } = await openTestConnections(t, 'price_batch')
  const repo = new UsageLogsRepo(db)
  const put = db.prepare(
    'INSERT INTO usage_logs(id, created_at, model, input_tokens, rate_multiplier) VALUES (?, ?, ?, ?, ?)',
  )
  const read = db.prepare('SELECT id, total_cost, actual_cost, pricing_model FROM usage_logs ORDER BY id')
  const prepare = db.prepare.bind(db)
  let writes = 0
  t.mock.method(db, 'prepare', (sql) => {
    const statement = prepare(sql)
    if (!/UPDATE usage_logs\b/i.test(sql)) return statement
    return {
      run(...params) {
        writes++
        return statement.run(...params)
      },
    }
  })
  const inputs = fc.array(
    fc.record({ units: fc.integer({ min: 1, max: 8 }), known: fc.boolean(), rate: fc.constantFrom(0, 0.125, 1, 2.5) }),
    { minLength: 2, maxLength: 12 },
  )
  fc.assert(
    fc.property(inputs, (rows) => {
      db.exec('DELETE FROM usage_logs')
      const expected = rows
        .map(({ units, known, rate }, i) => {
          const id = 'log-' + String(rows.length - i).padStart(2, '0')
          put.run(id, stamp, known ? model : 'fixture-unknown-model', units * 1_000_000, rate)
          return {
            id,
            pricing_model: known ? model : 'unpriced',
            total_cost: known ? units * 5 : null,
            actual_cost: known ? units * 5 * rate : null,
          }
        })
        .reverse()
      writes = 0
      assert.equal(repo.backfillMissingCosts(), rows.length)
      assert.deepEqual(
        read.all().map((row) => ({ ...row })),
        expected,
      )
      assert.equal(writes, 1, 'a page of price changes must cross the sync bridge once')
      assert.equal(repo.backfillMissingCosts(), 0)
      assert.equal(writes, 1)
    }),
    { seed: 1250704, numRuns: 12 },
  )
})

for (const backend of ['sqlite', 'postgres']) {
  test(backend + ' rejects the whole price batch if one row cannot be updated', async (t) => {
    const db =
      backend === 'sqlite' ? createFrozenSqliteDatabase(':memory:') : (await openTestConnections(t, 'price_atomic')).db
    if (backend === 'sqlite') t.after(() => db.close())
    const repo = new UsageLogsRepo(db)
    if (backend === 'sqlite') {
      db.exec(`CREATE TRIGGER reject_price BEFORE UPDATE ON usage_logs WHEN NEW.id = 'stop'
        BEGIN SELECT RAISE(ABORT, 'fixture_price_block'); END;`)
    } else {
      db.exec("ALTER TABLE usage_logs ADD CONSTRAINT fixture_price_block CHECK (id <> 'stop' OR pricing_model IS NULL)")
    }
    const add = db.prepare(
      'INSERT INTO usage_logs(id, created_at, model, input_tokens, actual_cost) VALUES (?, ?, ?, ?, 0.25)',
    )
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 7 }), (size) => {
        db.exec('DELETE FROM usage_logs')
        for (let i = 0; i < size; i++) add.run('a-' + i, stamp, model, 100 + i)
        add.run('stop', stamp, model, 300)
        assert.throws(() => repo.backfillMissingCosts(), /fixture_price_block/)
        const untouched = db
          .prepare(`SELECT COUNT(*) AS n FROM usage_logs
        WHERE pricing_model IS NULL AND total_cost IS NULL AND actual_cost = 0.25`)
          .get()
        assert.equal(Number(untouched.n), size + 1)
      }),
      { seed: 1250705, numRuns: 6 },
    )
  })
}

test('sqlite repricing crosses exact page boundaries without losing signed 64-bit row IDs', (t) => {
  const db = createFrozenSqliteDatabase(':memory:')
  t.after(() => db.close())
  const repo = new UsageLogsRepo(db)
  const fill = db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM seq WHERE i+1 < ?)
    INSERT INTO usage_logs(rowid, id, created_at, model, input_tokens, actual_cost)
    SELECT ? + i, 'r-' || i, ?, ?, 1000, 0.5 FROM seq`)
  const count = db.prepare(`SELECT COUNT(*) AS n FROM usage_logs
    WHERE pricing_model IS NOT NULL AND actual_cost = 0.5 AND total_cost IS NOT NULL`)
  const low = -(1n << 63n)
  const high = (1n << 63n) - 1n
  fc.assert(
    fc.property(fc.constantFrom(1999, 2000, 2001, 4001), fc.boolean(), (size, negative) => {
      db.exec('DELETE FROM usage_logs')
      fill.run(size, negative ? low : high - BigInt(size) + 1n, stamp, model)
      const result = repo.repriceRange({ since: stamp, until: stamp })
      assert.equal(result.rows, size)
      assert.equal(result.changed, size)
      assert.equal(Number(count.get().n), size)
    }),
    {
      seed: 1250706,
      numRuns: 6,
      examples: [
        [2001, false],
        [4001, true],
        [2000, false],
      ],
    },
  )
})

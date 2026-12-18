import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'

const stamp = '2026-11-06T12:00:00.000Z'
const model = 'claude-opus-5'
const keys = [
  [null, 'null'],
  ['ab\0tail', 'ab'],
  [Buffer.from('abc'), 'abc'],
  [Buffer.alloc(0), ''],
  ['\0', ''],
]

function fixture(t) {
  const db = createFrozenSqliteDatabase(':memory:')
  t.after(() => db.close())
  const repo = new UsageLogsRepo(db)
  const put =
    db.prepare(`INSERT INTO usage_logs(rowid, id, created_at, model, input_tokens, rate_multiplier, actual_cost)
    VALUES (?, ?, ?, ?, ?, 1.5, 0.125)`)
  const read = db.prepare(`SELECT CAST(rowid AS TEXT) AS key, typeof(id) AS type, hex(id) AS bytes,
    pricing_model, total_cost, actual_cost FROM usage_logs ORDER BY rowid`)
  return {
    repo,
    db,
    add: (key, id, units) => put.run(key, id, stamp, model, units * 1_000_000),
    rows: () => read.all().map((row) => ({ ...row })),
  }
}

for (const backfill of [true, false]) {
  const operation = backfill ? 'backfill' : 'range'
  test('sqlite ' + operation + ' writes by original row identity when JS keys collide', (t) => {
    const { repo, db, add, rows } = fixture(t)
    const near = fc.constantFrom(-(1n << 63n), -1n, 0n, (1n << 63n) - 2n)
    fc.assert(
      fc.property(fc.integer({ min: 0, max: keys.length - 1 }), near, fc.boolean(), (pair, start, reverse) => {
        db.exec('DELETE FROM usage_logs')
        const [a, b] = reverse ? keys[pair].toReversed() : keys[pair]
        add(start, a, 1)
        add(start + 1n, b, 2)
        const before = rows()
        if (backfill) assert.equal(repo.backfillMissingCosts(), 2)
        else assert.equal(repo.repriceRange({ since: stamp, until: stamp }).changed, 2)
        assert.deepEqual(
          rows(),
          before.map((row, i) => ({
            ...row,
            pricing_model: model,
            total_cost: 5 * (i + 1),
            actual_cost: backfill ? 7.5 * (i + 1) : 0.125,
          })),
        )
        if (backfill) assert.equal(repo.backfillMissingCosts(), 0)
        else assert.equal(repo.repriceRange().changed, 0)
      }),
      { seed: 1250801, numRuns: 22, examples: keys.map((_, i) => [i, 0n, false]) },
    )
  })

  test('sqlite ' + operation + ' leaves a different receipt at a reused rowid untouched', (t) => {
    const { repo, db, add, rows } = fixture(t)
    const compute = repo._computeRepriceBatch.bind(repo)
    let replacement
    t.mock.method(repo, '_computeRepriceBatch', (input, opts) => {
      const result = compute(input, opts)
      db.exec('DELETE FROM usage_logs WHERE rowid = 7')
      add(7, replacement, 9)
      return result
    })
    fc.assert(
      fc.property(fc.integer({ min: 0, max: keys.length - 1 }), (i) => {
        db.exec('DELETE FROM usage_logs')
        const [old, fresh] = keys[i]
        replacement = fresh
        add(7, old, 1)
        if (backfill) repo.backfillMissingCosts()
        else repo.repriceRange()
        const [row] = rows()
        assert.equal(row.pricing_model, null)
        assert.equal(row.total_cost, null)
        assert.equal(row.actual_cost, 0.125)
      }),
      { seed: 1250802, numRuns: 12, examples: keys.map((_, i) => [i]) },
    )
  })
}

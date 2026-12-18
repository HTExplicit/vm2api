import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const midnight = Date.UTC(2031, 0, 3)
const now = midnight + 60_000
const iso = (offset) => new Date(midnight + offset).toISOString()
const before = fc.integer({ min: 1, max: 10_000 })
const charged = fc.constantFrom(null, 0, 0.125, -0.5)
const stats = (calls, cost, last, unknown = 0) => ({
  today_requests: calls,
  today_cost: cost,
  last_used_at: last === null ? null : iso(last),
  unpriced_requests: unknown,
})

for (const backend of ['sqlite', 'postgres']) {
  test(backend + ' separates a midnight charge from work on another account before midnight', async (t) => {
    const db =
      backend === 'sqlite' ? createFrozenSqliteDatabase(':memory:') : (await openTestConnections(t, 'split_day')).db
    if (backend === 'sqlite') t.after(() => db.close())
    const repo = new UsageLogsRepo(db)
    const log =
      db.prepare(`INSERT INTO usage_logs(id, request_id, source_account_id, created_at, duration_ms, total_cost, input_tokens)
      VALUES (?, ?, ?, ?, ?, ?, 1)`)
    const attempt = db.prepare(`INSERT INTO request_attempts(request_id, attempt_no, source_account_id, started_at)
      VALUES (?, ?, ?, ?)`)
    fc.assert(
      fc.property(before, charged, fc.boolean(), fc.boolean(), (gap, amount, newer, detailed) => {
        db.exec('DELETE FROM usage_logs; DELETE FROM request_attempts')
        // Both attempts belong to the same receipt and both are outside today's window.
        attempt.run('cross', 1, 'payer', iso(-gap - 1))
        attempt.run('cross', 2, 'payer', iso(-gap))
        log.run('cross', 'cross', 'final', iso(0), gap + 1, amount)
        // A receipt predating both attempts remains the last activity for the final source.
        log.run('older', 'older', 'final', iso(-20_000), 0, 9)
        attempt.run('older-unrelated', 1, 'final', iso(-30_000))
        if (newer) {
          log.run('end', 'end', 'payer', iso(60_000), 1, 0.25)
          if (detailed) attempt.run('end', 1, 'payer', iso(59_999))
        }
        log.run('future', 'future', 'missing', iso(60_001), 0, 5)
        const result = repo.accountApiUsage(['missing', 'final', 'payer', 'final'], now, 'UTC')
        assert.deepEqual([...result.keys()], ['missing', 'final', 'payer'])
        assert.deepEqual(result.get('final'), stats(0, amount, -20_000, Number(amount == null)))
        assert.deepEqual(result.get('payer'), newer ? stats(1, 0.25, detailed ? 59_999 : 60_000) : stats(0, 0, -gap))
        assert.deepEqual(result.get('missing'), stats(0, 0, null))
      }),
      {
        seed: 1250504,
        numRuns: 22,
        examples: [
          [1, null, false, false],
          [10, 0, true, true],
        ],
      },
    )
  })

  test(backend + ' counts equal-time retries individually but charges each receipt only once', async (t) => {
    const db =
      backend === 'sqlite' ? createFrozenSqliteDatabase(':memory:') : (await openTestConnections(t, 'equal_times')).db
    if (backend === 'sqlite') t.after(() => db.close())
    const repo = new UsageLogsRepo(db)
    const log =
      db.prepare(`INSERT INTO usage_logs(id,request_id,source_account_id,created_at,duration_ms,total_cost,output_tokens)
      VALUES (?, ?, 'A', ?, 0, ?, 1)`)
    const add = db.prepare(
      `INSERT INTO request_attempts(request_id,attempt_no,source_account_id,started_at) VALUES ('same',?,'A',?)`,
    )
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 6 }), fc.integer({ min: 0, max: 4 }), charged, (size, legacy, cost) => {
        db.exec('DELETE FROM usage_logs; DELETE FROM request_attempts')
        log.run('same', 'same', iso(1000), cost)
        for (let i = 0; i < size; i++) add.run(i + 1, iso(0))
        for (let i = 0; i < legacy; i++) log.run('old-' + i, 'old-' + i, iso(0), 0)
        const row = repo.accountApiUsage(['A'], now).get('A')
        assert.deepEqual(row, stats(size + legacy, legacy ? (cost ?? 0) : cost, 0, Number(cost == null)))
      }),
      {
        seed: 1250505,
        numRuns: 20,
        examples: [
          [2, 1, null],
          [3, 0, -0.5],
        ],
      },
    )
  })
}

test('sqlite preserves positions when distinct account keys bind to the same stored value', () => {
  const db = createFrozenSqliteDatabase(':memory:')
  try {
    const repo = new UsageLogsRepo(db)
    const insert = db.prepare(
      'INSERT INTO usage_logs(id, request_id, source_account_id, created_at, total_cost) VALUES (?, ?, ?, ?, ?)',
    )
    const native = db.prepare('SELECT SUM(total_cost) AS cost FROM usage_logs WHERE source_account_id = ?')
    for (const [i, id] of ['23', '23.0', 'a', 'b', 'end\ufffd'].entries())
      insert.run(String(i), String(i), id, iso(0), i + 1)
    const keys = [23, 23n, '23', '23.0', 'a', Buffer.from('a'), 'end\ud800', 'end\ufffd', 'missing', null, '']
    fc.assert(
      fc.property(fc.shuffledSubarray(keys), (ids) => {
        const rows = repo.accountApiUsage([...ids, ...ids], now)
        assert.deepEqual([...rows.keys()], [...new Set(ids.filter(Boolean))])
        for (const [key, row] of rows) {
          const { cost } = native.get(key)
          assert.deepEqual(row, cost == null ? stats(0, 0, null) : stats(1, cost, 0))
        }
      }),
      { seed: 1250507, numRuns: 32, examples: [[keys]] },
    )
  } finally {
    db.close()
  }
})

test('postgres keeps the inclusive microsecond boundary across both duration comparison paths', async (t) => {
  const { db } = await openTestConnections(t, 'duration_edge')
  const repo = new UsageLogsRepo(db)
  const log = db.prepare(
    "INSERT INTO usage_logs(id, request_id, source_account_id, created_at, duration_ms, total_cost) VALUES ('r', 'r', 'final', ?, ?, 1)",
  )
  const attempt = db.prepare(
    "INSERT INTO request_attempts(request_id, attempt_no, source_account_id, started_at) VALUES ('r', 1, 'source', ?)",
  )
  const limits = [-2147483649, -2147483648, -2147483647, -1001, -1000, -999, 0, 2147483646, 2147483647, 2147483648]
  fc.assert(
    fc.property(fc.constantFrom(...limits), fc.integer({ min: -1, max: 1 }), (duration, deltaUs) => {
      db.exec('DELETE FROM usage_logs; DELETE FROM request_attempts')
      const gapUs = Math.max(0, duration + 1000) * 1000 + deltaUs
      const startUs = 60_000_000 - gapUs
      const startMs = Math.floor(startUs / 1000)
      const fraction = String(startUs - startMs * 1000).padStart(3, '0')
      // Keep both timestamps at the same six-digit precision for their lexical order.
      log.run(iso(60_000).replace('Z', '000Z'), duration)
      attempt.run(iso(startMs).replace('Z', fraction + 'Z'))
      const matched = gapUs >= 0 && gapUs <= (duration + 1000) * 1000
      const row = repo.accountApiUsage(['final'], now + 1).get('final')
      assert.equal(row.today_requests, Number(!matched))
      assert.equal(row.today_cost, 1)
    }),
    { seed: 1250508, numRuns: 48, examples: limits.flatMap((ms) => [-1, 0, 1].map((delta) => [ms, delta])) },
  )
})

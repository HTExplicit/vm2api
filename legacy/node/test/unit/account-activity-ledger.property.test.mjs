import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'

const day = Date.UTC(2031, 0, 3)
const now = day + 60_000
const iso = (offset) => new Date(day + offset).toISOString()
const idle = (last) => ({ today_requests: 0, today_cost: 0, last_used_at: last, unpriced_requests: 0 })

function ledger(t) {
  const db = createFrozenSqliteDatabase(':memory:')
  t.after(() => db.close())
  const repo = new UsageLogsRepo(db)
  const log =
    db.prepare(`INSERT INTO main.usage_logs(id, request_id, source_account_id, created_at, duration_ms, total_cost)
    VALUES (?, ?, ?, ?, ?, ?)`)
  const attempt = db.prepare(`INSERT INTO main.request_attempts(request_id, attempt_no, source_account_id, started_at)
    VALUES (?, 1, ?, ?)`)
  return {
    db,
    repo,
    receipt: (id, source, at, duration = 0, cost = 1) => log.run(id, id, source, iso(at), duration, cost),
    start: (id, source, at) => attempt.run(id, source, iso(at)),
  }
}

// Count actual source-expression evaluations, independent of host timing or query-plan labels.
function observe(db) {
  const reads = { logs: 0, attempts: 0 }
  db.function('read_log_source', (value) => {
    reads.logs++
    return value
  })
  db.function('read_attempt_source', (value) => {
    reads.attempts++
    return value
  })
  db.exec(`CREATE TEMP VIEW usage_logs AS
      SELECT read_log_source(source_account_id) AS source_account_id, * FROM main.usage_logs;
    CREATE TEMP VIEW request_attempts AS
      SELECT read_attempt_source(source_account_id) AS source_account_id, * FROM main.request_attempts;`)
  return reads
}

test('sqlite history work stays bounded when idle account IDs are appended', (t) => {
  const { db, repo, receipt, start } = ledger(t)
  const size = 48
  for (let i = 0; i < size; i++) {
    receipt('l' + i, 's' + (i % 4), -2 * i - 1)
    start('a' + i, 's' + (i % 4), -2 * i - 2)
  }
  const reads = observe(db)
  fc.assert(
    fc.property(fc.integer({ min: 4, max: 96 }), (extra) => {
      reads.logs = reads.attempts = 0
      const keys = Array.from({ length: 4 + extra }, (_, i) => 's' + i)
      const result = repo.accountApiUsage(keys, now)
      assert.deepEqual([...result.keys()], keys)
      for (const [i, id] of keys.entries()) assert.deepEqual(result.get(id), idle(i < 4 ? iso(-2 * i - 1) : null))
      assert.ok(reads.attempts <= 4 * size, 'attempt reads must be bounded by ledger size')
      assert.ok(reads.logs <= 4 * size, 'receipt reads must be bounded by ledger size')
    }),
    { seed: 1250601, numRuns: 18 },
  )
})

test('sqlite skips older receipts when every requested source is active today', (t) => {
  const { db, repo, receipt, start } = ledger(t)
  for (let i = 0; i < 128; i++) receipt('old' + i, 'past', -1 - i)
  for (let i = 0; i < 6; i++) start('new' + i, 's' + i, i)
  const reads = observe(db)
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 6 }), (size) => {
      reads.logs = 0
      const keys = Array.from({ length: size }, (_, i) => 's' + i)
      const result = repo.accountApiUsage(keys, now)
      for (const [i, key] of keys.entries()) assert.equal(result.get(key).last_used_at, iso(i))
      assert.equal(reads.logs, 0, 'older receipts must stay unread on a fully active page')
    }),
    { seed: 1250602, numRuns: 10 },
  )
})

test('sqlite history excludes attributed receipts even if the worker is outside the page', (t) => {
  const { db, repo, receipt, start } = ledger(t)
  fc.assert(
    fc.property(
      fc.constantFrom(null, 0, 1000),
      fc.constantFrom(-1, 0, 999, 1000, 1001, 2000, 2001),
      fc.boolean(),
      fc.boolean(),
      (duration, gap, attributed, newerAttempt) => {
        db.exec('DELETE FROM usage_logs; DELETE FROM request_attempts')
        start('other', 'final', newerAttempt ? -200 : -700)
        receipt('first', 'final', -400)
        receipt('last', 'final', -100, duration)
        start('last', attributed ? 'off-page' : null, -100 - gap)
        // A receipt today can contribute a charge without any local activity.
        receipt('paid', 'final', 0, 0, 0.125)
        start('paid', 'off-page', -1)
        receipt('future', 'final', 60_001)
        const covered = attributed && gap >= 0 && (duration == null || gap <= duration + 1000)
        const at = covered ? (newerAttempt ? -200 : -400) : -100
        const result = repo.accountApiUsage(['absent', 'final', 'final'], now)
        assert.deepEqual(result.get('final'), { ...idle(iso(at)), today_cost: 0.125 })
        assert.deepEqual(result.get('absent'), idle(null))
      },
    ),
    {
      seed: 1250603,
      numRuns: 36,
      examples: [
        [0, 1000, true, true],
        [0, 1001, true, false],
      ],
    },
  )
})

test('sqlite groups native source identities once and fans out to every original binding', (t) => {
  const { db, repo, receipt, start } = ledger(t)
  const sources = [
    'A',
    Buffer.from('A'),
    '23',
    '23.0',
    'x\0tail',
    'x',
    'end\ufffd',
    Buffer.from([0, 5]),
    Buffer.alloc(0),
  ]
  const keys = [...sources, Buffer.from('A'), 23, 23n, 'end\ud800', Buffer.from([0, 5]), 'absent', null, '']
  const native = db.prepare(
    'SELECT MAX(created_at) AS latest, SUM(total_cost) AS cost FROM usage_logs WHERE source_account_id = ?',
  )
  fc.assert(
    fc.property(fc.shuffledSubarray(keys), fc.boolean(), (order, recent) => {
      db.exec('DELETE FROM usage_logs; DELETE FROM request_attempts')
      for (const [i, source] of sources.entries()) {
        const offset = (recent ? 1 : -1) * (i + 1)
        receipt('l' + i, source, offset, 0, (i + 1) / 8)
        start('a' + i, source, offset)
      }
      const result = repo.accountApiUsage([...order, ...order], now)
      assert.deepEqual([...result.keys()], [...new Set(order.filter(Boolean))])
      for (const [key, row] of result) {
        const { latest, cost } = native.get(key)
        assert.deepEqual(row, {
          ...idle(latest),
          today_requests: recent && cost != null ? 2 : 0,
          today_cost: recent ? (cost ?? 0) : 0,
        })
      }
    }),
    {
      seed: 1250604,
      numRuns: 24,
      examples: [
        [keys, false],
        [keys, true],
      ],
    },
  )
})

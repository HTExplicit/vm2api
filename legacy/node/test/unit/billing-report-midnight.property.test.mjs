import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import * as database from '../../src/lib/db/database.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'

// ed56c1f2e. A new reporting day changes the daily bill before the ordinary
// snapshot TTL expires. The same property also runs on the SQLite releases.
test('a cached account bill observes midnight and an intervening write within ten seconds', async (t) => {
  let db
  if (typeof database.createDatabase === 'function') {
    db = database.createDatabase({ dbPath: ':memory:' })
    t.after(() => db.close())
  } else {
    const { openTestDatabase } = await import('../lib/pg-test-db.mjs')
    const fixture = await openTestDatabase({ prefix: 'billing_midnight' })
    db = fixture.db
    t.after(fixture.close)
  }
  const midnight = Date.parse('2026-10-26T16:00:00.000Z')
  const iso = (ms) => new Date(ms).toISOString()
  t.mock.timers.enable({ apis: ['Date'], now: midnight - 5000 })
  const put = db.prepare(`INSERT INTO usage_logs
    (id, request_id, created_at, account_id, vm_id, status, input_tokens, total_cost, pricing_model)
    VALUES (?, ?, ?, 'A', 'V', 200, 1, ?, 'priced')`)
  const options = { accountWindows: [{ account_id: 'A', vm_id: 'V', reset_5h: iso(midnight + 3600000) }] }
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 5000 }),
      fc.integer({ min: 0, max: 4999 }),
      fc.integer({ min: 1, max: 512 }),
      (before, after, units) => {
        const repo = new UsageLogsRepo(db)
        db.exec('DELETE FROM usage_logs')
        t.mock.timers.setTime(midnight - before)
        put.run('yesterday', 'yesterday', iso(Date.now()), units / 8)
        const first = repo.billingStats(options)
        assert.deepEqual(
          [first.today_start, first.today.requests, first.today.total_cost],
          [iso(midnight - 86400000), 1, units / 8],
        )
        t.mock.timers.setTime(midnight + after)
        put.run('today', 'today', iso(midnight), (units + 1) / 8)
        const next = repo.billingStats(options)
        assert.deepEqual(
          [next.today_start, next.today.requests, next.today.total_cost, next.total.requests],
          [iso(midnight), 1, (units + 1) / 8, 2],
        )
      },
    ),
    { seed: 976231, numRuns: 24, examples: [[1, 0, 1]], includeErrorInReport: true },
  )
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import fc from 'fast-check'
import { closeCacheRuntime, initCacheRuntime } from '../../src/lib/cache/index.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

const HOUR = 3_600_000
const NOW = Date.UTC(2030, 5, 12, 8)
const iso = (ms) => new Date(ms).toISOString()

async function ledger(t, times = [NOW - 4 * HOUR, NOW]) {
  const fixture = await openTestDatabase({ prefix: 'billing_rule' })
  t.after(() => fixture.close())
  const repo = new UsageLogsRepo(fixture.db, { pgPool: fixture.pgPool })
  for (const [i, time] of times.entries()) {
    repo.insertSummary({
      id: String(i),
      request_id: String(i),
      created_at: iso(time),
      log_mode: 'summary',
      account_id: 'A',
      vm_id: 'V',
      model: 'Fable-fixture',
      status: 200,
      input_tokens: 1,
      total_cost: 1,
      pricing_model: 'fixture',
    })
  }
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  return repo
}

for (const read of ['billingStatsReadOnly', 'billingStatsAsync']) {
  test(read + ' preserves first-match precedence in cached account and VM fallbacks', async (t) => {
    const repo = await ledger(t)
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 30 }), async (byAccount, minutes) => {
        const rule = (tag, reset) => ({
          account_id: byAccount ? 'A' : tag,
          vm_id: byAccount ? tag : 'V',
          reset_5h: iso(reset),
        })
        const early = rule('a', NOW + minutes * 60_000)
        const late = rule('z', NOW + 4 * HOUR)
        for (const [rules, count] of [
          [[early, late], 2],
          [[late, early], 1],
          [[early, late], 2],
        ]) {
          const bill = await repo[read]({ accountWindows: rules })
          assert.equal(bill.accounts.length, 1)
          assert.equal(bill.accounts[0].window_5h.requests, count)
          assert.equal(bill.window_5h.requests, count)
        }
      }),
      {
        seed: 259410,
        numRuns: 6,
        examples: [
          [true, 1],
          [false, 1],
        ],
      },
    )
  })

  test(read + ' changes periods on the reset millisecond inside the snapshot TTL', async (t) => {
    const repo = await ledger(t, [NOW - HOUR, NOW + 1000])
    const options = { accountWindows: [{ account_id: 'A', vm_id: 'V', reset_5h: iso(NOW + 1000) }] }
    for (const [offset, count] of [
      [999, 2],
      [1000, 1],
      [1001, 1],
    ]) {
      t.mock.timers.setTime(NOW + offset)
      const bill = await repo[read](options)
      assert.equal(bill.accounts[0].window_5h.requests, count)
    }
  })
}

test('a pending asynchronous bill retains the window rules and reporting day of its caller', async (t) => {
  const midnight = Date.UTC(2030, 5, 12, 16)
  const repo = await ledger(t, [midnight - 4 * HOUR, midnight])
  t.mock.timers.setTime(midnight - 1)
  const rules = [{ account_id: 'A', vm_id: 'V', reset_5h: iso(midnight + 60_000) }]
  const pending = repo.billingStatsAsync({ accountWindows: rules })
  rules[0].reset_5h = iso(midnight + 4 * HOUR)
  t.mock.timers.setTime(midnight)
  const first = await pending
  const next = await repo.billingStatsAsync({ accountWindows: rules })
  assert.deepEqual(
    [first.today_start, first.accounts[0].window_5h_start],
    [iso(midnight - 24 * HOUR), iso(midnight + 60_000 - 5 * HOUR)],
  )
  assert.deepEqual([next.today_start, next.accounts[0].window_5h_start], [iso(midnight), iso(midnight - HOUR)])
})

test('Redis returns the same first matching window as a fresh PG read before and after the reset', {
  skip: !process.env.VM2API_TEST_REDIS_URL,
}, async (t) => {
  await closeCacheRuntime()
  const runtime = await initCacheRuntime({
    redisConfig: { url: process.env.VM2API_TEST_REDIS_URL, keyPrefix: 'bill-' + randomUUID() + ':' },
  })
  t.after(closeCacheRuntime)
  assert.equal(runtime.client.hasRedis, true)
  const repo = await ledger(t)
  const early = { account_id: 'A', vm_id: 'other-1', reset_5h: iso(NOW + 1000) }
  const late = { account_id: 'A', vm_id: 'other-2', reset_5h: iso(NOW + 4 * HOUR) }
  const observed = []
  for (const [offset, rules] of [
    [0, [early, late]],
    [0, [late, early]],
    [0, [early, late]],
    [1000, [early, late]],
  ]) {
    t.mock.timers.setTime(NOW + offset)
    runtime.client.l1.clear()
    const shared = await repo.billingStatsAsync({ accountWindows: rules })
    const fresh = repo.billingStatsReadOnly({ accountWindows: rules, now: NOW + offset })
    assert.deepEqual(shared.accounts[0].window_5h, fresh.accounts[0].window_5h)
    observed.push(shared.window_5h.requests)
  }
  assert.deepEqual(observed, [2, 1, 2, 0])
})

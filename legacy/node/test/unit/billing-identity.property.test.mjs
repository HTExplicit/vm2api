import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const hour = 3600000
const now = Date.UTC(2031, 0, 3, 10)
const at = (offset) => new Date(now + offset * hour).toISOString()
const rule = ([account_id, vm_id, start, include]) => ({
  account_id,
  vm_id,
  reset_5h: at(5 - start),
  reset_7d: at(168 - start),
  reset_7d_oi: include ? at(168 - start) : null,
})
const slots = [
  ['A', 'x'],
  ['A', 'y'],
  ['B', 'x'],
  ['B', null],
  ['a,b', 'c'],
  ['a', 'b,c'],
]
const byAccount = fc.constantFrom('A', 'B', 'a', 'a,b')
const byVm = fc.constantFrom('x', 'y', 'c', 'b,c', null)
const rules = fc.array(fc.tuple(byAccount, byVm, fc.integer({ min: 1, max: 4 }), fc.boolean()), {
  minLength: 1,
  maxLength: 14,
})

function expectedRule(entries, account, vm) {
  return (
    entries.find((r) => r[0] === account && r[1] === vm) ||
    entries.find((r) => r[0] === account) ||
    (vm && entries.find((r) => r[1] === vm))
  )
}

test('one distinct pair per account needs no exact join, even with repeated rules and different resets', async (t) => {
  const { db } = await openTestConnections(t, 'single_rule')
  const repo = new UsageLogsRepo(db)
  const clock = { now, todayStart: at(-18), fiveHStart: at(-5), sevenDStart: at(-168) }
  await fc.assert(
    fc.asyncProperty(rules, async (entries) => {
      const first = new Map()
      const simple = entries.map(([account, vm, ...rest]) => {
        if (!first.has(account)) first.set(account, vm)
        return [account, first.get(account), ...rest]
      })
      const { sql, params } = repo._billingRollupQuery({ ...clock, accountWindows: simple.map(rule) })
      assert.deepEqual(db.prepare(sql).all(...params), [])
      assert.ok(!sql.includes('win_exact'), 'the account fallback already represents every pair')
      assert.ok(!sql.includes('scoped AS MATERIALIZED'), 'a simple raw report should stream its rows')
    }),
    {
      seed: 183624,
      numRuns: 15,
      examples: [
        [
          [
            ['A', 'x', 1, true],
            ['A', 'x', 4, false],
          ],
        ],
      ],
    },
  )
})

test('the first exact pair outranks the first account and VM rules without confusing nullable identities', async (t) => {
  const { db, pgPool } = await openTestConnections(t, 'window_precedence')
  const repo = new UsageLogsRepo(db, { pgPool })
  t.mock.timers.enable({ apis: ['Date'], now })
  const put = db.prepare(
    'INSERT INTO usage_logs (id,created_at,status,model,account_id,vm_id,usage_account_id,input_tokens,total_cost,pricing_model) ' +
      "VALUES(?,?,200,'Fable-fixture',?,?,?,?,?,'fixture')",
  )
  slots.forEach(([account, vm], i) => {
    for (let h = 0; h <= 5; h++) {
      put.run(i + '-' + h, at(-h), account, vm, h % 2 ? 'life,one' : 'life{two}', i + 1, (i + 1) / 8)
    }
  })
  await fc.assert(
    fc.asyncProperty(rules, async (entries) => {
      const accountWindows = entries.map(rule)
      for (const method of ['billingStatsReadOnly', 'billingStatsAsync']) {
        const report = await repo[method]({ accountWindows, now })
        assert.equal(report.total.requests, slots.length * 6)
        assert.equal(report.total.total_cost, 126 / 8)
        assert.equal(report.accounts.length, slots.length)
        assert.deepEqual(report.lifetime_accounts.map((r) => [r.account_id, r.total_tokens]).sort(), [
          ['life,one', 63],
          ['life{two}', 63],
        ])
        slots.forEach(([account, vm], i) => {
          const row = report.accounts.find((a) => a.account_id === account && a.vm_id === vm)
          assert.ok(row)
          const selected = expectedRule(entries, account, vm)
          const count = selected ? 1 + selected[2] : 6
          assert.equal(row.window_5h.requests, count)
          assert.equal(row.window_7d.requests, count)
          assert.equal(row.window_5h.total_cost, (count * (i + 1)) / 8)
          if (selected?.[3]) assert.equal(row.window_fable.requests, count)
          else assert.equal(row.window_fable, null)
        })
      }
    }),
    {
      seed: 183625,
      includeErrorInReport: true,
      numRuns: 24,
      examples: [
        [
          [
            ['A', 'x', 1, false],
            ['A', 'y', 4, true],
            ['A', 'x', 3, true],
          ],
        ],
        [
          [
            ['A', 'x', 1, false],
            ['A', 'x', 3, true],
            ['B', 'x', 2, true],
          ],
        ],
        [
          [
            ['B', null, 2, true],
            ['a,b', 'c', 1, true],
            ['a', 'b,c', 4, false],
          ],
        ],
      ],
    },
  )
})

test('shared reset instants are formatted once per query without losing repeated account rules', (t) => {
  const repo = Object.create(UsageLogsRepo.prototype)
  const clock = { now, todayStart: at(-18), fiveHStart: at(-5), sevenDStart: at(-168) }
  const format = t.mock.method(Date.prototype, 'toISOString')
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 250 }), fc.boolean(), (count, fable) => {
      const windows = Array.from({ length: count }, (_, i) =>
        Object.freeze({
          account_id: 'a-' + i,
          vm_id: 'v-' + i,
          since5h: now - ((i % 2) + 1) * hour,
          since7d: now - 60 * hour,
          sinceFable: fable ? now - 60 * hour : undefined,
        }),
      )
      const before = format.mock.callCount()
      const result = repo._billingRollupQuery({ ...clock, windows })
      assert.ok(format.mock.callCount() - before <= 3, 'repeated timestamp conversion')
      const params = new Set(result.params)
      for (const window of windows) {
        assert.ok(params.has(window.account_id))
        assert.ok(params.has(window.vm_id))
      }
      assert.ok(params.has(at(-1)) && params.has(at(-2)) && params.has(at(-60)))
      assert.equal(result.wantFable, fable)
    }),
    {
      seed: 1250477,
      numRuns: 42,
      examples: [
        [2, false],
        [250, true],
      ],
    },
  )
})

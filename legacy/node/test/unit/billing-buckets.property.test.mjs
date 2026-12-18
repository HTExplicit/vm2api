import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { getCacheRuntime } from '../../src/lib/cache/index.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const repo = Object.create(UsageLogsRepo.prototype)
const signed = fc.integer({ min: -100_000, max: 100_000 })
const part = fc.record({
  input: signed,
  output: signed,
  read: signed,
  write: signed,
  prompt: signed,
  cost: signed,
  empty: fc.boolean(),
  unpriced: fc.boolean(),
})
const list = fc.array(part, { minLength: 1, maxLength: 20 })
const round = (value) => Math.round((Number(value) || 0) * 1e8) / 1e8
const fields = [
  'requests',
  'success',
  'errors',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_creation_tokens',
  'prompt_tokens',
  'input_cost',
  'output_cost',
  'cache_read_cost',
  'cache_creation_cost',
  'total_cost',
  'unpriced',
]
const amounts = ['input_cost', 'output_cost', 'cache_read_cost', 'cache_creation_cost', 'total_cost']
const narrow = [
  'requests',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_creation_tokens',
  'total_cost',
  'unpriced',
]
const example = { input: -7, output: 4, read: -2, write: 3, prompt: -8, cost: 37, empty: false, unpriced: true }

function populate(row, prefix, value, factor, empty) {
  const values = [
    1,
    Number(value.input >= 0),
    Number(value.input < 0),
    value.input,
    value.output,
    value.read,
    value.write,
    value.prompt,
    ...amounts.map((_, i) => (value.cost * (i + 1)) / 1e9),
    Number(value.unpriced),
  ]
  fields.forEach((key, index) => {
    if (prefix === 'wf' && !narrow.includes(key)) return
    row[prefix + '_' + key] = String(empty ? 0 : values[index] * (index < 3 || key === 'unpriced' ? 1 : factor))
  })
}

function receipt(value, index) {
  const row = { account_id: 'a', vm_id: 'slot', lifetime_account_id: 'life-' + index }
  populate(row, 'all', value, 1, false)
  populate(row, 'today', value, 2, value.empty)
  populate(row, 'w5', value, 3, value.empty)
  populate(row, 'w7', value, 4, false)
  populate(row, 'wf', value, 5, value.empty)
  return Object.freeze(row)
}

// Compute each metric independently down a column, preserving report order.
function expected(rows, prefix, aligned) {
  const keys = prefix === 'wf' ? narrow : fields
  const result = {}
  for (const key of keys) {
    if (aligned && key === 'prompt_tokens' && rows.every((r) => r[prefix + '_requests'] === '0')) continue
    const values = rows.map((r) => Number(r[prefix + '_' + key]))
    if (prefix === 'wf' && key === 'total_cost') {
      result[key] = values.reduce((a, b) => round(a + b), 0)
    } else if (aligned && amounts.includes(key)) {
      result[key] = values.map(round).reduce((a, b) => round(a + b))
    } else {
      result[key] = values.reduce((a, b) => a + b)
    }
  }
  return result
}

test('billing windows preserve signed partials, zero-window shape and distinct rounding rules', () => {
  fc.assert(
    fc.property(list, fc.boolean(), (parts, aligned) => {
      const rows = Object.freeze(parts.map(receipt))
      const periods = repo._unpackBillingRollupRows(rows, { aligned, wantFable: aligned })
      const key = 'a\0slot'
      const five = expected(rows, 'w5', aligned)
      const seven = expected(rows, 'w7', aligned)
      assert.deepEqual(periods.fiveById.get(key), five)
      assert.deepEqual(periods.sevenById.get(key), seven)
      assert.equal(periods.allAccountRows.length, parts.length)
      const today = expected(rows, 'today', false)
      assert.deepEqual(periods.accountsToday, today.requests ? [{ account_id: 'a', vm_id: 'slot', ...today }] : [])
      if (aligned) {
        assert.deepEqual(periods.fableById.get(key), expected(rows, 'wf', true))
        assert.equal(periods.window5hFallback, null)
        assert.equal(periods.window7dFallback, null)
      } else {
        assert.equal(periods.fableById, null)
        for (const [fallback, bucket] of [
          [periods.window5hFallback, five],
          [periods.window7dFallback, seven],
        ]) {
          for (const field of fields) assert.equal(fallback[field], bucket[field])
          assert.notEqual(fallback, bucket)
        }
      }
    }),
    {
      seed: 1250474,
      numRuns: 160,
      examples: [
        [[example, example], false],
        [[{ ...example, empty: true }], true],
        [[{ ...example, empty: true }, example], true],
        [
          [
            { ...example, cost: 1 },
            { ...example, cost: 2 },
          ],
          true,
        ],
      ],
    },
  )
})

test('folding lifetime identities preserves signed totals, stable tie order and caller-owned rows', () => {
  fc.assert(
    fc.property(list, fc.integer({ min: 1, max: 5 }), (parts, groups) => {
      const source = parts.map((p, i) =>
        Object.freeze({
          account_id: 'A',
          vm_id: 'vm-' + (i % groups),
          lifetime_account_id: 'life-' + (i % 3),
          requests: 1,
          total_cost: p.cost / 8,
          input_tokens: p.input,
          output_tokens: p.output,
          cache_read_tokens: p.read,
          cache_creation_tokens: p.write,
          prompt_tokens: p.prompt,
          unpriced: Number(p.unpriced),
        }),
      )
      const archive = Object.freeze({ account_id: 'life-1', total_tokens: '11', total_cost: '2.5' })
      const input = {
        windows: null,
        allAccountRows: Object.freeze(source),
        accountsToday: [],
        lifetimeRows: [archive],
        health: new Map(),
        fiveById: new Map(),
        sevenById: new Map(),
      }
      const report = repo._assembleBillingStats(input)
      const slots = [...new Set(source.map((r) => r.vm_id))]
        .map((id) => {
          const rows = source.filter((r) => r.vm_id === id)
          return [
            id,
            rows.length,
            rows.reduce((a, r) => a + r.total_cost, 0),
            rows.reduce((a, r) => a + r.input_tokens, 0),
          ]
        })
        .sort((a, b) => b[2] - a[2])
      assert.deepEqual(
        report.accounts.map((r) => [r.vm_id, r.requests, r.total_cost, r.input_tokens]),
        slots,
      )
      for (const life of report.lifetime_accounts) {
        const rows = source.filter((r) => r.lifetime_account_id === life.account_id)
        const stored = life.account_id === archive.account_id
        const tokens = rows.reduce(
          (n, r) => n + r.input_tokens + r.output_tokens + r.cache_read_tokens + r.cache_creation_tokens,
          0,
        )
        assert.equal(life.total_tokens, tokens + (stored ? 11 : 0))
        assert.equal(
          life.total_cost,
          rows.reduce((n, r) => n + r.total_cost, stored ? 2.5 : 0),
        )
      }
      assert.equal(
        report.lifetime_accounts.length,
        new Set([archive.account_id, ...source.map((r) => r.lifetime_account_id)]).size,
      )
      const saved = structuredClone(report)
      report.accounts[0].requests++
      assert.deepEqual(repo._assembleBillingStats(input), saved)
    }),
    {
      seed: 1250475,
      numRuns: 100,
      examples: [
        [[example, example], 1],
        [[example, example], 2],
      ],
    },
  )
})

test('PostgreSQL invalidation keeps a late old snapshot from replacing later cost corrections', async (t) => {
  const { db, pgPool } = await openTestConnections(t, 'billing_snapshot')
  const repo = new UsageLogsRepo(db, { pgPool })
  const dashboard = getCacheRuntime().dashboard
  t.mock.getter(dashboard.cache, 'enabled', () => false)
  t.mock.method(dashboard, 'invalidateNamespaces', async () => {})
  t.mock.method(repo, '_scheduleBillingBackfillAsync', async () => {})
  const load = repo._computeBillingStatsAsync.bind(repo)
  const insert =
    db.prepare(`INSERT INTO usage_logs (id, created_at, account_id, model, input_tokens, total_cost, pricing_model)
    VALUES (?, ?, 'slot', 'fixture', ?, ?, 'fixture')`)
  const stamp = new Date().toISOString()
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 30 }), fc.boolean(), async (amount, delayed) => {
      db.exec('DELETE FROM usage_logs')
      insert.run('before', stamp, 50, 50 / 8)
      repo.invalidateBillingCache()
      const captured = Promise.withResolvers()
      const gate = Promise.withResolvers()
      let reads = 0
      repo._computeBillingStatsAsync = async (opts) => {
        const first = ++reads === 1
        const bill = await load(opts)
        if (first) {
          captured.resolve()
          await gate.promise
        }
        return bill
      }
      const earlier = repo.billingStatsAsync()
      try {
        await Promise.race([captured.promise, earlier])
        insert.run('after', stamp, -amount, -amount / 8)
        repo.invalidateBillingCache()
        const current = repo.billingStatsAsync()
        if (!delayed || reads < 2) gate.resolve()
        const fresh = await current
        gate.resolve()
        assert.equal((await earlier).total.requests, 1)
        assert.equal(reads, 2)
        assert.equal(fresh.total.requests, 2)
        assert.equal(fresh.accounts[0].total_cost, (50 - amount) / 8)
        assert.equal(repo.billingStatsReadOnly(), fresh)
      } finally {
        gate.resolve()
      }
    }),
    {
      seed: 1250476,
      numRuns: 8,
      examples: [
        [1, true],
        [30, false],
      ],
    },
  )
})

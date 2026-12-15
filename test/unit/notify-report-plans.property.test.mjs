import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import pg from 'pg'
import { NotifyAuditRepo } from '../../src/lib/db/repos/notify-audit-repo.mjs'
import { getTestPgUrl, openTestConnections } from '../lib/pg-test-db.mjs'

const now = Date.parse('2030-01-03T02:11:12.123Z')
const hour = 3600_000
const ranges = ['24h', '7d', '30d']
const result = { rows: [] }
const stubPool = (query) => Object.assign(Object.create(pg.Pool.prototype), { query })
const repo = (pgPool) => new NotifyAuditRepo({ engine: 'postgres' }, { pgPool })
const methods = ['getSummaryAsync', 'getEfficiencyAsync']

test('native report requests bind each window separately under exactly three statement names', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: -48, max: 48 }), fc.boolean(), async (shift, reverse) => {
      const calls = []
      const store = repo(
        stubPool(async (request) => {
          calls.push(request)
          return result
        }),
      )
      const requests = methods.flatMap((method) => ranges.map((range) => ({ method, range })))
      if (reverse) requests.reverse()
      await Promise.all(requests.map(({ method, range }, i) => store[method]({ range, now: now + (shift + i) * hour })))
      assert.equal(calls.length, 6)
      const shapes = new Map()
      for (const [i, { method, range }] of requests.entries()) {
        const { name, text, values } = calls[i]
        assert.match(name, /^vm2api_audit_[a-f0-9]{32}$/)
        const detailed = method === 'getEfficiencyAsync'
        const shape = detailed ? (range === '24h' ? 'hour' : 'day') : 'summary'
        if (!shapes.has(shape)) shapes.set(shape, { name, text })
        assert.deepEqual({ name, text }, shapes.get(shape))
        const end = now + (shift + i) * hour
        const step = range === '24h' ? hour : 24 * hour
        const span = (range === '24h' ? 24 : parseInt(range, 10)) * step
        const start = (detailed ? Math.floor(end / step) * step + step : end) - span
        assert.deepEqual(
          values.slice(detailed ? 2 : 0, detailed ? 4 : 2),
          [start, end].map((ms) => new Date(ms).toISOString()),
        )
        assert.equal(values.length, detailed ? 4 : 6)
        assert.ok(!text.includes(values[0]))
      }
      assert.equal(new Set(calls.map((q) => q.name)).size, 3)
      assert.equal(new Set(calls.map((q) => q.values)).size, calls.length)
    }),
    { seed: 1251201, numRuns: 12 },
  )
})

test('lost and duplicate report names retry once and disable names only for that pool', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('26000', '42P05'),
      fc.constantFrom(...methods),
      fc.boolean(),
      async (code, method, failAgain) => {
        const calls = []
        const repeated = Object.assign(new Error('second failure'), { code })
        const pool = stubPool(async (q, args) => {
          calls.push([q, args])
          if (calls.length === 1) throw Object.assign(new Error('name unavailable'), { code })
          if (failAgain && calls.length === 2) throw repeated
          return result
        })
        const pending = repo(pool)[method]({ now })
        if (failAgain) await assert.rejects(pending, (error) => error === repeated)
        else await pending
        assert.equal(calls.length, 2)
        const request = calls[0][0]
        assert.deepEqual(calls[1], [request.text, request.values])
        await repo(pool).getSummaryAsync({ now: now + hour })
        assert.equal(typeof calls[2][0], 'string')
        assert.equal(calls[2][1][1], new Date(now + hour).toISOString())
        const other = repo(
          stubPool(async (q) => {
            assert.ok(q.name)
            return result
          }),
        )
        await other[method]({ now })
      },
    ),
    {
      seed: 1251202,
      numRuns: 12,
      examples: [
        ['26000', methods[0], false],
        ['42P05', methods[1], true],
      ],
    },
  )
})

test('report errors unrelated to statement identity propagate without retry', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('57014', '08006', 'XX000', '0A000', undefined),
      fc.constantFrom(...methods),
      async (code, method) => {
        const failed = Object.assign(new Error('query failed'), { code })
        let calls = 0
        const view = repo(
          stubPool(async () => {
            calls++
            throw failed
          }),
        )
        await assert.rejects(view[method]({ now }), (e) => e === failed)
        assert.equal(calls, 1)
      },
    ),
    { seed: 1251203, numRuns: 12 },
  )
})

test('custom report adapters keep positional SQL and transaction reads stay on their owner', async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(...ranges), fc.constantFrom(...methods), async (range, method) => {
      const calls = []
      const db = {
        engine: 'postgres',
        isTransaction: false,
        prepare(sql) {
          return {
            all(...args) {
              calls.push(['owner', sql, args])
              return []
            },
          }
        },
      }
      const store = new NotifyAuditRepo(db, {
        pgPool: {
          async query(sql, values) {
            calls.push(['adapter', sql, values])
            return result
          },
        },
      })
      const outside = await store[method]({ range, now })
      db.isTransaction = true
      assert.deepEqual(await store[method]({ range, now }), outside)
      assert.deepEqual(
        calls.map((c) => c[0]),
        ['adapter', 'owner'],
      )
      assert.match(calls[0][1], /\$1/)
      assert.match(calls[1][1], /\?/)
      assert.deepEqual(calls[0][2], calls[1][2])
    }),
    { seed: 1251204, numRuns: 9 },
  )
})

test('native PostgreSQL reuses reports across writes and recovers after a session reset', {
  skip: !getTestPgUrl(),
}, async (t) => {
  const { db, schemaUrl } = await openTestConnections(t, 'notify_report_plans')
  const pool = new pg.Pool({ connectionString: schemaUrl, max: 1 })
  const store = new NotifyAuditRepo(db, { pgPool: pool })
  const plans = async () =>
    (
      await pool.query(
        "SELECT name, statement FROM pg_prepared_statements WHERE left(name, 13) = 'vm2api_audit_' ORDER BY name",
      )
    ).rows
  try {
    let inserted = 0
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (count) => {
        for (let i = 0; i < count; i++)
          store.recordDelivery({
            id: String(++inserted),
            created_at: new Date(now - inserted * hour).toISOString(),
            decision: 'sent',
          })
        for (const range of ranges) {
          const opts = { range, now: now + inserted * 1000 }
          assert.deepEqual(await store.getSummaryAsync(opts), store.getSummary(opts))
          assert.deepEqual(await store.getEfficiencyAsync(opts), store.getEfficiency(opts))
        }
        const prepared = await plans()
        assert.equal(prepared.length, 3)
        assert.equal(new Set(prepared.map((p) => p.statement)).size, 3)
      }),
      { seed: 1251205, numRuns: 7 },
    )
    // Only this test's private single-connection pool has these statements.
    await pool.query('DEALLOCATE ALL')
    assert.deepEqual(await store.getSummaryAsync({ now }), store.getSummary({ now }))
    assert.deepEqual(await store.getEfficiencyAsync({ now }), store.getEfficiency({ now }))
    assert.deepEqual(await plans(), [])
  } finally {
    await pool.end()
  }
})

import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { JevUsageRepo } from '../../src/lib/db/repos/jev-usage-repo.mjs'
import { normalizeJevUsage } from '../../src/lib/protocol/jev-usage.mjs'

test('closing a usage queue waits for one ordered retry after a transient write failure', async (t) => {
  t.mock.method(console, 'warn', () => {})
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 6 }),
      fc.integer({ min: 0, max: 4 }),
      fc.nat(40),
      async (batchSize, batches, extra) => {
        const first = Promise.withResolvers()
        const retry = Promise.withResolvers()
        let attempts = 0
        let writing = 0
        let peak = 0
        let closed = false
        const persisted = []
        const pgPool = {
          async query(sql, params) {
            if (!sql.startsWith('INSERT INTO jev_usage_events')) return { rows: [] }
            const ids = params[0]
            peak = Math.max(peak, ++writing)
            try {
              if (++attempts === 1) {
                await first.promise
                throw new Error('one transient write failure')
              }
              await retry.promise
              persisted.push(...ids)
              return { rows: ids.map((id) => ({ id })) }
            } finally {
              writing--
            }
          },
        }
        const limit = batchSize * (batches + 1)
        const repo = new JevUsageRepo({ pgPool }, { batchSize, maxPending: limit })
        const events = Array.from({ length: limit + extra }, () => normalizeJevUsage())
        for (const event of events) repo.record(event)
        const flush = repo.flush()
        const closing = repo.close().then(() => {
          closed = true
        })
        first.resolve()
        await new Promise((resolve) => setImmediate(resolve))
        const premature = closed
        retry.resolve()
        await Promise.all([flush, closing])
        assert.equal(premature, false)
        assert.equal(peak, 1)
        assert.equal(repo.droppedEvents, extra)
        assert.equal(repo.flushErrors, 1)
        assert.deepEqual(
          persisted,
          events.slice(-limit).map((e) => e.id),
        )
      },
    ),
    {
      seed: 1251704,
      numRuns: 80,
      examples: [
        [1, 1, 0],
        [1, 0, 40],
        [4, 2, 17],
      ],
    },
  )
})

test('committed usage survives a lost acknowledgement with no duplicate detail or daily totals', async (t) => {
  const { openTestConnections } = await import('../lib/pg-test-db.mjs')
  const { pgPool } = await openTestConnections(t, 'jev_close_retry')
  t.mock.method(console, 'warn', () => {})
  const event = fc.record({
    tokens: fc.nat(4096),
    secondDay: fc.boolean(),
    successful: fc.boolean(),
  })
  await fc.assert(
    fc.asyncProperty(
      fc.array(event, { minLength: 2, maxLength: 18 }),
      fc.integer({ min: 1, max: 5 }),
      async (inputs, size) => {
        await pgPool.query('TRUNCATE jev_usage_events, jev_usage_totals')
        let loseFirst = true
        const pool = {
          query: (...args) => pgPool.query(...args),
          async connect() {
            const client = await pgPool.connect()
            return {
              release: (err) => client.release(err),
              async query(sql, params) {
                const result = await client.query(sql, params)
                if (sql === 'COMMIT' && loseFirst) {
                  loseFirst = false
                  throw new Error('reply lost after commit')
                }
                return result
              },
            }
          },
        }
        const batchSize = Math.min(inputs.length, size)
        const repo = new JevUsageRepo({ pgPool: pool }, { batchSize })
        const expected = new Map()
        for (const [i, { tokens, secondDay, successful }] of inputs.entries()) {
          const created_at = secondDay ? '2026-10-24T16:00:00.000Z' : '2026-10-24T15:59:59.999Z'
          const e = normalizeJevUsage({
            created_at,
            request_id: 'r' + i,
            usage: { input_tokens: tokens },
            outcome: successful ? 'success' : 'http_error',
            official_typesafe: true,
          })
          for (const period of ['all', secondDay ? '2026-10-25' : '2026-10-24']) {
            const row = expected.get(period) || { period, n: 0, ok: 0, tokens: 0, cost: 0 }
            row.n++
            row.ok += Number(successful)
            row.tokens += tokens
            row.cost += tokens * 42
            expected.set(period, row)
          }
          repo.record(e)
        }
        const flush = repo.flush()
        const closing = repo.close()
        await Promise.all([flush, closing])
        const { rows } = await pgPool.query(`
        SELECT period, requests::int n, successful::int ok, input_tokens::int tokens, estimated_cost_nano_usd::int cost
        FROM jev_usage_totals ORDER BY period`)
        assert.deepEqual(
          rows,
          [...expected.values()].sort((a, b) => a.period.localeCompare(b.period)),
        )
        const detail = await pgPool.query('SELECT request_id FROM jev_usage_events')
        assert.deepEqual(detail.rows.map((r) => r.request_id).sort(), inputs.map((_, i) => 'r' + i).sort())
        assert.equal(repo.droppedEvents, 0)
        assert.equal(repo.flushErrors, 1)
      },
    ),
    { seed: 1251705, numRuns: 20 },
  )
})

test('a stalled writer keeps bounded work even after the usage queue fills', async (t) => {
  const gate = Promise.withResolvers()
  const written = []
  const pgPool = {
    async query(sql, params) {
      await gate.promise
      if (!sql.startsWith('INSERT INTO jev_usage_events')) return { rows: [] }
      written.push(...params[0])
      return { rows: params[0].map((id) => ({ id })) }
    },
  }
  const repo = new JevUsageRepo({ pgPool }, { batchSize: 2, maxPending: 8 })
  const flush = t.mock.method(repo, 'flush')
  const event = normalizeJevUsage()
  for (let i = 0; i < 2048; i++) repo.record({ ...event, id: String(i) })
  const writers = flush.mock.callCount()
  gate.resolve()
  await repo.close()
  assert.equal(writers, 1)
  assert.deepEqual(written, ['0', '1', ...Array.from({ length: 8 }, (_, i) => String(2040 + i))])
  assert.equal(repo.droppedEvents, 2048 - 2 - 8)
  assert.equal(repo.flushErrors, 0)
})

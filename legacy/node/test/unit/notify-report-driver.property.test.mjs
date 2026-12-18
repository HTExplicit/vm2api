import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { NotifyAuditRepo } from '../../src/lib/db/repos/notify-audit-repo.mjs'

const now = Date.parse('2029-01-03T02:00:00.000Z')
const hour = 3600_000
const iso = (ms) => new Date(ms).toISOString()

function store(t, count) {
  const db = createFrozenSqliteDatabase(':memory:')
  t.after(() => db.close())
  const writer = new NotifyAuditRepo(db)
  for (let i = 0; i < count; i++)
    writer.recordDelivery({
      id: 'key-' + i,
      created_at: iso(now - i * hour),
      category: 'daily',
      decision: 'sent',
    })
  let prepares = 0,
    executions = 0
  const wrapper = {
    prepare(sql) {
      prepares++
      const statement = db.prepare(sql)
      return {
        all(...args) {
          executions++
          return statement.all(...args)
        },
      }
    },
  }
  return {
    wrapper,
    writer,
    reset() {
      prepares = executions = 0
    },
    stats: () => [prepares, executions],
  }
}

test('audit reports prepare each SQLite query shape once and rebind changing windows', async (t) => {
  const data = store(t, 48)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 18 }), fc.boolean(), async (shift, reverse) => {
      data.reset()
      const repo = new NotifyAuditRepo(data.wrapper)
      const ranges = ['24h', '7d', '30d', '24h']
      if (reverse) ranges.reverse()
      for (const [i, range] of ranges.entries()) {
        const opts = { range, now: now + (shift + i) * hour }
        assert.deepEqual(await repo.getSummaryAsync(opts), data.writer.getSummary(opts))
        assert.deepEqual(repo.getEfficiency(opts), data.writer.getEfficiency(opts))
      }
      assert.deepEqual(data.stats(), [3, 8])
    }),
    { seed: 1251006, numRuns: 8 },
  )
})

test('SQLite audit statement reuse observes commits, late inserts and a replacement connection', (t) => {
  const a = store(t, 3),
    b = store(t, 1)
  const repo = new NotifyAuditRepo(a.wrapper)
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 4 }), (n) => {
      const opts = { now }
      repo._db = a.wrapper
      const before = repo.getSummary(opts).sent
      for (let i = 0; i < n; i++)
        a.writer.recordDelivery({ id: 'late-' + (before + i), created_at: iso(now), decision: 'sent' })
      assert.equal(repo.getSummary(opts).sent, before + n)
      assert.equal(repo.getEfficiency(opts).kpi.sent, before + n)
      repo._db = b.wrapper
      assert.equal(repo.getSummary(opts).sent, 1)
      assert.equal(repo.getEfficiency(opts).kpi.sent, 1)
      assert.equal(repo.listDeliveries().items.length, 1)
    }),
    { seed: 1251007, numRuns: 8 },
  )
})

test('PostgreSQL-shaped delivery rows keep literal tag prefixes and expose only public fields', async () => {
  const raw = {
    id: '\x01["value","ff"]',
    created_at: '\x01[1,2]',
    category: 'daily',
    event_type: 'fixture',
    severity: 'info',
    platform: '',
    fingerprint: 'f',
    decision: 'sent',
    channel: 'all',
    merged_count: '0',
    reason: '',
    title: '',
    payload_preview: '',
    latency_ms: '0',
    error_message: '',
  }
  const expected = {
    ...raw,
    platform: 'all',
    reason: null,
    title: null,
    payload_preview: null,
    latency_ms: 0,
    error_message: null,
  }
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 25 }), fc.boolean(), async (count, extra) => {
      const input = Object.freeze({ ...raw, merged_count: String(count), ...(extra ? { internal: 'private' } : {}) })
      const rows = Object.freeze([input])
      const repo = new NotifyAuditRepo(
        { engine: 'postgres', prepare: () => ({ all: () => rows }) },
        { pgPool: { query: async () => ({ rows }) } },
      )
      const want = { items: [{ ...expected, merged_count: count }], next_cursor: null, has_more: false }
      assert.deepEqual(repo.listDeliveries(), want)
      assert.deepEqual(await repo.listDeliveriesAsync(), want)
    }),
    { seed: 1251008, numRuns: 16 },
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { NotifyAuditRepo } from '../../src/lib/db/repos/notify-audit-repo.mjs'

const stamp = '2030-01-03T00:00:00.000Z'
const min = -(1n << 63n)
const max = (1n << 63n) - 1n
const edge = fc.constantFrom(min, -1n, 0n, 1n, max - 10n)
const bytes = (s) => Buffer.from(s)
const fields = [
  'id',
  'created_at',
  'category',
  'event_type',
  'severity',
  'platform',
  'fingerprint',
  'decision',
  'channel',
  'merged_count',
  'reason',
  'title',
  'payload_preview',
  'latency_ms',
  'error_message',
].sort()

function fixture(t) {
  const db = createFrozenSqliteDatabase(':memory:')
  t.after(() => db.close())
  const repo = new NotifyAuditRepo(db)
  const add = db.prepare(`INSERT INTO notify_deliveries(rowid,id,created_at,category,event_type,severity,fingerprint,
    decision,channel,payload_preview) VALUES (?,?,?,?,'sample','p1',?,?,?,?)`)
  const remove = db.prepare('DELETE FROM notify_deliveries WHERE fingerprint = ?')
  const ordered = db.prepare('SELECT fingerprint FROM notify_deliveries ORDER BY created_at DESC, id DESC, rowid DESC')
  return async (data, { start = 0n, limit = 1, erase = false, filters = {} } = {}) => {
    db.exec('DELETE FROM notify_deliveries')
    const records = new Map()
    for (const [i, row] of data.entries()) {
      const { id, at = stamp, decision = 'sent', category = 'daily', channel = 'all' } = row
      const fingerprint = 'sample-' + i
      add.run(start + BigInt(i), id, at, category, fingerprint, decision, channel, 'payload-' + i)
      records.set(fingerprint, { id, at, decision, category, channel, fingerprint, payload: 'payload-' + i })
    }
    const expected = ordered
      .all()
      .map((r) => records.get(r.fingerprint))
      .filter(
        (r) =>
          (!filters.category || filters.category === r.category) &&
          (!filters.channel || filters.channel === r.channel) &&
          (!filters.decision ||
            (filters.decision === 'suppressed'
              ? r.decision.startsWith('suppressed_')
              : r.decision === filters.decision)),
      )
    let cursor = ''
    const used = new Set()
    const ids = []
    do {
      const args = { ...filters, cursor, limit }
      const page = repo.listDeliveries(args)
      assert.deepEqual(await repo.listDeliveriesAsync(args), page)
      const want = expected.slice(ids.length, ids.length + limit)
      assert.deepEqual(
        page.items.map((row) => row.fingerprint),
        want.map((row) => row.fingerprint),
      )
      for (const [i, row] of page.items.entries()) {
        assert.deepEqual(Object.keys(row).sort(), fields)
        for (const [value, key] of [
          [row.id, want[i].id],
          [row.created_at, want[i].at],
        ]) {
          if (key instanceof Uint8Array) assert.deepEqual(Buffer.from(value), key)
          else assert.equal(value, key)
        }
        assert.equal(row.payload_preview, want[i].payload)
        ids.push(row.fingerprint)
      }
      assert.equal(page.has_more, ids.length < expected.length)
      if (!page.has_more) {
        assert.equal(page.next_cursor, null)
        break
      }
      assert.ok(page.next_cursor && !used.has(page.next_cursor))
      used.add(page.next_cursor)
      assert.ok(used.size <= data.length)
      cursor = page.next_cursor
      if (erase) remove.run(page.items.at(-1).fingerprint)
    } while (true)
    assert.deepEqual(
      ids,
      expected.map((row) => row.fingerprint),
    )
  }
}

test('sqlite delivery pages retain null IDs after a non-null boundary', async (t) => {
  const check = fixture(t)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.boolean(), async (limit, erase) => {
      const head = Array.from({ length: limit }, (_, i) => ({ id: 'key-' + i }))
      await check([...head, { id: null }, { id: 'older', at: '2021' }], { limit, erase })
    }),
    { seed: 1250901, numRuns: 10 },
  )
})

test('sqlite delivery pages order all null IDs by signed rowid without cycling', async (t) => {
  const check = fixture(t)
  await fc.assert(
    fc.asyncProperty(edge, fc.integer({ min: 2, max: 10 }), fc.boolean(), async (start, count, erase) => {
      await check(
        Array.from({ length: count }, () => ({ id: null })),
        { start, erase },
      )
    }),
    {
      seed: 1250902,
      numRuns: 24,
      examples: [
        [min, 2, false],
        [max - 1n, 2, true],
        [-1n, 3, true],
      ],
    },
  )
})

test('sqlite delivery page keys preserve embedded zeroes in IDs and timestamps', async (t) => {
  const check = fixture(t)
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), fc.integer({ min: 0, max: 3 }), async (clock, erase, n) => {
      const prefix = 'x' + ' '.repeat(n)
      const keys = [prefix + '\0z', prefix + '\0a', prefix, 'w']
      await check(
        keys.map((value, i) => (clock ? { id: String(i), at: value } : { id: value })),
        { erase },
      )
    }),
    {
      seed: 1250903,
      numRuns: 16,
      examples: [
        [false, false, 0],
        [true, true, 0],
      ],
    },
  )
})

test('sqlite delivery page keys keep binary and textual values distinct', async (t) => {
  const check = fixture(t)
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), async (clock, erase) => {
      const keys = [bytes('x'), bytes(''), Buffer.from([255, 0]), 'x', '', '0']
      await check(
        keys.map((value, i) => (clock ? { id: String(i), at: value } : { id: value })),
        { erase },
      )
    }),
    {
      seed: 1250904,
      numRuns: 8,
      examples: [
        [false, false],
        [true, true],
      ],
    },
  )
})

test('sqlite delivery pages match database order under mixed filters and opaque keys', async (t) => {
  const check = fixture(t)
  const keys = [null, null, null, '', 'a', 'a ', '|', 'a|b', ' ~', '😸', '中', 'e\u0301', '\0', 'x\0a', bytes('a')]
  const line = fc.record({
    at: fc.constantFrom(stamp, 'a|z', '', ' old ', 'a\0b', bytes('abc')),
    decision: fc.constantFrom('sent', 'failed', 'suppressed_dedup', 'suppressed_quiet_hours'),
    category: fc.constantFrom('daily', 'incident'),
    channel: fc.constantFrom('mail', 'all'),
  })
  const filter = fc.record({
    decision: fc.constantFrom('', 'suppressed', 'sent'),
    category: fc.constantFrom('', 'daily'),
    channel: fc.constantFrom('', 'mail'),
  })
  await fc.assert(
    fc.asyncProperty(
      fc.array(line, { maxLength: keys.length }),
      filter,
      fc.integer({ min: 1, max: 6 }),
      fc.boolean(),
      async (rows, filters, limit, erase) => {
        await check(
          rows.map((row, i) => ({ ...row, id: keys[i] })),
          { limit, erase, filters },
        )
      },
    ),
    { seed: 1250905, numRuns: 60 },
  )
})

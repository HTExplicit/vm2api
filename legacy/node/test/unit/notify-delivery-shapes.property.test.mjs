import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { NotifyAuditRepo } from '../../src/lib/db/repos/notify-audit-repo.mjs'

const stamp = '2030-01-03T00:00:00.000Z'
const token = (key) => '~' + Buffer.from(JSON.stringify(key)).toString('base64url')
const raw = (value) => ['text', Buffer.from(value).toString('hex')]

function cursors(id) {
  const values = [{ cursor: '' }, { cursor: stamp, pastOnly: true }]
  for (const at of [stamp, raw(stamp)]) {
    values.push(
      { cursor: token([at, id]) },
      { cursor: token([at, raw(id)]) },
      { cursor: token([at, null, '-1']), pastOnly: true },
    )
  }
  return values
}

test('SQLite page templates keep all filter and cursor shapes separate and rebind every value', (t) => {
  const db = createFrozenSqliteDatabase(':memory:')
  t.after(() => db.close())
  const put = db.prepare(`INSERT INTO notify_deliveries(id,created_at,category,event_type,severity,fingerprint,
    decision,channel) VALUES (?,?,?,'sample','info',?,?,?)`)
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']) {
    const n = id.charCodeAt(0)
    put.run(
      id,
      stamp,
      n % 2 ? 'daily' : 'incident',
      'row-' + id,
      ['sent', 'suppressed_dedup', 'failed'][n % 3],
      n % 4 < 2 ? 'mail' : 'all',
    )
  }
  put.run(null, stamp, 'daily', 'missing', 'sent', 'mail')
  put.run('past', '2029', 'incident', 'earlier', 'suppressed_cooldown', 'all')
  const ordered = db
    .prepare(`SELECT id, created_at, fingerprint, category, decision, channel
    FROM notify_deliveries ORDER BY created_at DESC, id DESC, rowid DESC`)
    .all()
  const shapes = new Set()
  const repo = new NotifyAuditRepo({
    prepare(sql) {
      assert.ok(!shapes.has(sql))
      shapes.add(sql)
      return db.prepare(sql)
    },
  })
  fc.assert(
    fc.property(
      fc.constantFrom('d', 'g', 'i'),
      fc.boolean(),
      fc.integer({ min: 1, max: 5 }),
      (id, alternate, limit) => {
        const tokens = cursors(id)
        for (const decision of ['', alternate ? 'failed' : 'sent', 'suppressed']) {
          for (const category of ['', alternate ? 'incident' : 'daily']) {
            for (const channel of ['', alternate ? 'all' : 'mail']) {
              for (const { cursor, pastOnly } of tokens) {
                const page = repo.listDeliveries({ cursor, decision, category, channel, limit })
                const expected = ordered.filter((row) => {
                  if ((category && category !== row.category) || (channel && channel !== row.channel)) return false
                  const matches =
                    decision === 'suppressed' ? row.decision.startsWith('suppressed_') : decision === row.decision
                  if (decision && !matches) return false
                  if (!cursor || row.created_at < stamp) return true
                  return !pastOnly && (row.id === null || row.id < id)
                })
                assert.deepEqual(
                  page.items.map((row) => row.fingerprint),
                  expected.slice(0, limit).map((row) => row.fingerprint),
                )
                assert.equal(page.has_more, expected.length > limit)
                assert.equal(page.next_cursor !== null, page.has_more)
              }
            }
          }
        }
        assert.equal(shapes.size, 96)
      },
    ),
    {
      seed: 1251101,
      numRuns: 7,
      examples: [
        ['d', false, 1],
        ['i', true, 4],
      ],
    },
  )
})

test('PostgreSQL projections ignore driver metadata even when a literal key resembles SQLite wire text', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('\x01["spoof","41"]', '\x01bad', '\ufffd', 'plain'),
      fc.constantFrom(0, '42', -1),
      fc.boolean(),
      async (id, rowid, asyncRead) => {
        const record = Object.freeze({
          id,
          created_at: stamp,
          category: 'daily',
          event_type: 'audit',
          severity: 'info',
          platform: 'all',
          fingerprint: 'primary',
          decision: 'sent',
          channel: 'mail',
          merged_count: 7,
          reason: 'note',
          title: 'title',
          payload_preview: 'data',
          latency_ms: 12,
          error_message: 'detail',
        })
        const rows = Object.freeze([Object.freeze({ ...record, _rowid: rowid, hidden: true }), { ...record, id: 'a' }])
        const repo = new NotifyAuditRepo(
          { engine: 'postgres', prepare: () => ({ all: () => rows }) },
          { pgPool: { query: async () => ({ rows }) } },
        )
        const page = asyncRead ? await repo.listDeliveriesAsync({ limit: 1 }) : repo.listDeliveries({ limit: 1 })
        assert.deepEqual(page, { items: [record], next_cursor: stamp + '|' + id, has_more: true })
      },
    ),
    {
      seed: 1251102,
      numRuns: 16,
      examples: [
        ['\x01["spoof","41"]', 0, false],
        ['\ufffd', -1, true],
      ],
    },
  )
})

test('positional and named SQLite projections preserve every public delivery field', (t) => {
  const db = createFrozenSqliteDatabase(':memory:')
  t.after(() => db.close())
  const positional = new NotifyAuditRepo(db)
  const named = new NotifyAuditRepo({
    prepare(sql) {
      const stmt = db.prepare(sql)
      return { all: (...args) => stmt.all(...args) }
    },
  })
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 10000 }), fc.boolean(), fc.boolean(), (n, extended, empty) => {
      db.exec('DELETE FROM notify_deliveries')
      const entry = {
        id: extended ? 'a\0' + n : 'key-' + n,
        created_at: stamp,
        category: 'daily',
        event_type: 'event-' + n,
        severity: 'info',
        platform: 'service-' + n,
        fingerprint: 'row-' + n,
        decision: 'sent',
        channel: 'mail',
        merged_count: n,
        reason: empty ? null : 'reason-' + n,
        title: 'title-' + n,
        payload_preview: 'preview-' + n,
        latency_ms: empty ? null : n + 1,
        error_message: 'detail-' + n,
      }
      positional.recordDelivery(entry)
      const expected = { items: [entry], next_cursor: null, has_more: false }
      assert.deepEqual(positional.listDeliveries(), expected)
      assert.deepEqual(named.listDeliveries(), expected)
    }),
    { seed: 1251103, numRuns: 20 },
  )
})

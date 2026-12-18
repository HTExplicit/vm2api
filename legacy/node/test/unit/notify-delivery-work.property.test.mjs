import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { NotifyAuditRepo } from '../../src/lib/db/repos/notify-audit-repo.mjs'

const stamp = '2028-07-26T14:00:00.000Z'
const suppressed = ['suppressed_debounce', 'suppressed_dedup', 'suppressed_cooldown', 'suppressed_quiet_hours']

function store(t) {
  const db = createFrozenSqliteDatabase(':memory:')
  t.after(() => db.close())
  return db
}

test('sqlite audit cursors survive non-UTF8 text followed by a deleted page anchor', async (t) => {
  const db = store(t)
  const repo = new NotifyAuditRepo(db)
  const insert =
    db.prepare(`INSERT INTO notify_deliveries(id,created_at,category,event_type,severity,fingerprint,decision,channel)
    VALUES (CAST(? AS TEXT),CAST(? AS TEXT),'incident','sample','info',?,'sent','all')`)
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.integer({ min: 128, max: 190 }), async (clock, byte) => {
      db.exec('DELETE FROM notify_deliveries')
      for (const [i, value] of [Buffer.from([byte + 1]), Buffer.from([byte]), Buffer.from('a')].entries()) {
        insert.run(clock ? 'key' + i : value, clock ? value : stamp, 'row' + i)
      }
      let cursor = ''
      for (let i = 0; i < 3; i++) {
        const page = await repo.listDeliveriesAsync({ cursor, limit: 1 })
        assert.deepEqual(
          page.items.map((row) => row.fingerprint),
          ['row' + i],
        )
        db.prepare('DELETE FROM notify_deliveries WHERE fingerprint = ?').run('row' + i)
        cursor = page.next_cursor
        assert.equal(page.has_more, i < 2)
      }
      assert.equal(cursor, null)
    }),
    { seed: 1250906, numRuns: 16 },
  )
})

test('sqlite suppressed pages use each decision range and merge before applying one lookahead', (t) => {
  const db = store(t)
  const fill = db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < ?)
    INSERT INTO notify_deliveries(id,created_at,category,event_type,severity,fingerprint,decision,channel)
    SELECT printf('other-%05d',i), printf('time-%05d',i), 'incident','sample','info','f','sent','mail' FROM seq`)
  const writer = new NotifyAuditRepo(db)
  for (let i = 0; i < 24; i++)
    writer.recordDelivery({
      id: 'key-' + String(i).padStart(2, '0'),
      created_at: stamp,
      decision: suppressed[i % 4],
      category: i % 7 === 0 ? 'daily' : 'incident',
      channel: i % 9 === 0 ? 'all' : 'mail',
    })
  const want = db
    .prepare(`SELECT id FROM notify_deliveries WHERE category='incident' AND channel='mail'
    ORDER BY created_at DESC, id DESC`)
    .all()
    .map((row) => row.id)
  fc.assert(
    fc.property(fc.integer({ min: 512, max: 4500 }), fc.integer({ min: 1, max: 8 }), (count, limit) => {
      db.exec("DELETE FROM notify_deliveries WHERE decision='sent'")
      fill.run(count)
      db.exec('ANALYZE notify_deliveries')
      let calls = 0
      const view = new NotifyAuditRepo({
        prepare(sql) {
          const statement = db.prepare(sql)
          return {
            all(...args) {
              const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args)
              const seeks = plan.filter((row) => /SEARCH .*idx_notify_deliv_decision.*decision=/.test(row.detail))
              assert.ok(seeks.length >= suppressed.length, 'each suppressed decision needs its own ordered seek')
              const rows = statement.all(...args)
              assert.ok(rows.length <= limit + 1)
              calls++
              return rows
            },
          }
        },
      })
      const seen = []
      let cursor = ''
      do {
        const before = calls
        const page = view.listDeliveries({
          cursor,
          decision: 'suppressed',
          category: 'incident',
          channel: 'mail',
          limit,
        })
        assert.equal(calls, before + 1)
        seen.push(...page.items.map((row) => row.id))
        assert.ok(seen.length <= want.length)
        cursor = page.next_cursor
      } while (cursor)
      assert.deepEqual(seen, want)
    }),
    { seed: 1250907, numRuns: 8 },
  )
})

test('sqlite audit page statements rebind all filters and discard a replaced connection', (t) => {
  const db = store(t)
  const other = store(t)
  const old = new NotifyAuditRepo(db)
  const fresh = new NotifyAuditRepo(other)
  for (let i = 0; i < 16; i++) {
    old.recordDelivery({ id: String(i), created_at: stamp, decision: suppressed[i % 4], channel: 'c' + (i % 3) })
    fresh.recordDelivery({ id: 'new-' + i, created_at: stamp, decision: suppressed[i % 4], channel: 'c' + (i % 3) })
  }
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 0, max: 2 }), (limit, channel) => {
      const view = new NotifyAuditRepo(db)
      const prepare = db.prepare.bind(db)
      let calls = 0
      const proxy = {
        prepare(sql) {
          calls++
          return prepare(sql)
        },
      }
      view._db = proxy
      for (let offset = 0; offset < 3; offset++) {
        const args = { limit: limit + offset, channel: 'c' + ((channel + offset) % 3), decision: 'suppressed' }
        assert.deepEqual(view.listDeliveries(args), old.listDeliveries(args))
      }
      assert.equal(calls, 1)
      view._db = other
      const args = { limit, channel: 'c' + channel, decision: 'suppressed' }
      assert.deepEqual(view.listDeliveries(args), fresh.listDeliveries(args))
    }),
    { seed: 1250908, numRuns: 9 },
  )
})

test('sqlite audit pages retain existing plain and opaque cursors with either statement row format', (t) => {
  const db = store(t)
  const writer = new NotifyAuditRepo(db)
  for (const id of ['a', 'b', 'b|extra', 'c']) writer.recordDelivery({ id, created_at: stamp })
  writer.recordDelivery({ id: 'old', created_at: '2019' })
  const named = new NotifyAuditRepo({
    prepare(sql) {
      const statement = db.prepare(sql)
      return { all: (...args) => statement.all(...args) }
    },
  })
  fc.assert(
    fc.property(fc.constantFrom('a', 'b', 'b|extra', 'c'), (id) => {
      const opaque = '~' + Buffer.from(JSON.stringify([stamp, id])).toString('base64url')
      const plain = stamp + '|' + id
      const expected = db
        .prepare('SELECT id FROM notify_deliveries WHERE (created_at,id) < (?,?) ORDER BY created_at DESC,id DESC')
        .all(stamp, id)
        .map((row) => row.id)
      for (const read of [writer, named]) {
        assert.deepEqual(
          read.listDeliveries({ cursor: plain }).items.map((row) => row.id),
          expected,
        )
        assert.deepEqual(
          read.listDeliveries({ cursor: opaque }).items.map((row) => row.id),
          expected,
        )
        assert.deepEqual(
          read.listDeliveries({ cursor: ' ' + stamp + ' ' }).items.map((row) => row.id),
          ['old'],
        )
        assert.equal(read.listDeliveries({ limit: 1 }).next_cursor, stamp + '|c')
      }
    }),
    { seed: 1250909, numRuns: 8 },
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { NotifyAuditRepo } from '../../src/lib/db/repos/notify-audit-repo.mjs'

const stamp = '2030-01-03T00:00:00.000Z'
const opaque = (key) => '~' + Buffer.from(JSON.stringify(key)).toString('base64url')

test('a legacy delivery cursor with no recorded null tie position advances to the previous timestamp', (t) => {
  const db = createFrozenSqliteDatabase(':memory:')
  t.after(() => db.close())
  const repo = new NotifyAuditRepo(db)
  const put =
    db.prepare(`INSERT INTO notify_deliveries(id,created_at,category,event_type,severity,fingerprint,decision,channel)
    VALUES (null,?,'daily','sample','info',?,'sent','all')`)
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 8 }), (n) => {
      db.exec('DELETE FROM notify_deliveries')
      put.run('2029', 'older')
      for (let i = 0; i < n; i++) put.run(stamp, String(i))
      const page = repo.listDeliveries({ cursor: opaque([stamp, null, null]) })
      assert.deepEqual(
        page.items.map((row) => row.fingerprint),
        ['older'],
      )
      assert.equal(page.next_cursor, null)
    }),
    { seed: 1250910, numRuns: 8 },
  )
})

test('distinct undecodable delivery text keys advance even when the previous page still exists', (t) => {
  const db = createFrozenSqliteDatabase(':memory:')
  t.after(() => db.close())
  const repo = new NotifyAuditRepo(db)
  const put =
    db.prepare(`INSERT INTO notify_deliveries(id,created_at,category,event_type,severity,fingerprint,decision,channel)
    VALUES (CAST(? AS TEXT),CAST(? AS TEXT),'daily','sample','info',?,'sent','all')`)
  fc.assert(
    fc.property(fc.boolean(), fc.integer({ min: 128, max: 190 }), (clock, byte) => {
      db.exec('DELETE FROM notify_deliveries')
      for (const [i, value] of [Buffer.from([byte + 1]), Buffer.from([byte]), Buffer.from('a')].entries()) {
        put.run(clock ? 'key' + i : value, clock ? value : stamp, 'row' + i)
      }
      let cursor = ''
      for (let i = 0; i < 3; i++) {
        const result = repo.listDeliveries({ cursor, limit: 1 })
        assert.deepEqual(
          result.items.map((row) => row.fingerprint),
          ['row' + i],
        )
        cursor = result.next_cursor
      }
      assert.equal(cursor, null)
    }),
    { seed: 1250911, numRuns: 12 },
  )
})

test('sqlite delivery pages read wide previews only for the selected prefix and one lookahead', (t) => {
  const db = createFrozenSqliteDatabase(':memory:')
  t.after(() => db.close())
  let previews = 0
  db.function('read_preview', (text) => {
    previews++
    return text
  })
  db.exec(`CREATE TEMP VIEW notify_deliveries AS SELECT rowid AS rowid, id, created_at, category, event_type, severity,
    platform, fingerprint, decision, channel, merged_count, reason, title, read_preview(payload_preview) AS payload_preview,
    latency_ms, error_message FROM main.notify_deliveries`)
  const fill = db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < ?)
    INSERT INTO main.notify_deliveries(id,created_at,category,event_type,severity,fingerprint,decision,channel,payload_preview)
    SELECT printf('%08d',i),?,'daily','sample','info','f','sent','all',printf('%08d',i) FROM seq`)
  const repo = new NotifyAuditRepo(db)
  fc.assert(
    fc.property(fc.integer({ min: 120, max: 500 }), fc.integer({ min: 1, max: 40 }), (n, limit) => {
      db.exec('DELETE FROM main.notify_deliveries')
      fill.run(n, stamp)
      let cursor = ''
      for (let page = 0; page < 2; page++) {
        previews = 0
        const result = repo.listDeliveries({ cursor, limit })
        assert.equal(result.items.length, limit)
        assert.ok(result.items.every((row) => row.id === row.payload_preview))
        assert.ok(previews >= limit && previews <= limit + 1, 'wide projection must follow the limit')
        cursor = result.next_cursor
      }
    }),
    { seed: 1250912, numRuns: 10 },
  )
})

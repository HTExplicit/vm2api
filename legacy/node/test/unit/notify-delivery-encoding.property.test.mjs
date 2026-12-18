import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import fc from 'fast-check'
import { NotifyAuditRepo } from '../../src/lib/db/repos/notify-audit-repo.mjs'

const ddl = readFileSync(new URL('../../../../test/fixtures/sqlite-last-schema.sql', import.meta.url), 'utf8')
const at = '2030-01-03T00:00:00.000Z'
const keys = [
  'a',
  'a ',
  'a\0',
  'a\0z',
  '中',
  '😸',
  'é',
  'e\u0301',
  '\ufffd',
  '\u0001',
  '\u0001["a","41"]',
  '\t',
  '~id',
  'a|b',
  '',
  Buffer.from('a'),
  Buffer.from([255, 0]),
  Buffer.alloc(0),
  null,
  null,
]
const values = (v) => (v instanceof Uint8Array ? new Uint8Array(v) : v)

function open(t, encoding) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`PRAGMA encoding = '${encoding}'`)
  db.exec(ddl)
  assert.equal(db.prepare('PRAGMA encoding').get().encoding.toLowerCase(), encoding.toLowerCase())
  const insert = db.prepare(`INSERT INTO notify_deliveries(rowid,id,created_at,category,event_type,severity,fingerprint,
    decision,channel) VALUES (?,?,?,'daily','sample','info',?,'suppressed_dedup','all')`)
  const order = db.prepare('SELECT fingerprint FROM notify_deliveries ORDER BY created_at DESC, id DESC, rowid DESC')
  const remove = db.prepare('DELETE FROM notify_deliveries WHERE fingerprint=?')
  const writer = new NotifyAuditRepo(db)
  const named = new NotifyAuditRepo({
    prepare(sql) {
      const statement = db.prepare(sql)
      return { all: (...args) => statement.all(...args) }
    },
  })
  return async (rows, limit, erase, suppressed) => {
    db.exec('DELETE FROM notify_deliveries')
    const byName = new Map()
    for (const [i, [id, stamp]] of rows.entries()) {
      const name = 'r-' + i
      insert.run(-(1n << 63n) + BigInt(i), id, stamp, name)
      byName.set(name, [values(id), values(stamp), name])
    }
    const all = order.all().map((row) => byName.get(row.fingerprint))
    let cursor = ''
    for (let offset = 0; offset < all.length; offset += limit) {
      const opts = { cursor, limit, decision: suppressed ? 'suppressed' : '' }
      const page = writer.listDeliveries(opts)
      assert.deepEqual(await named.listDeliveriesAsync(opts), page)
      assert.deepEqual(
        page.items.map((row) => [row.id, row.created_at, row.fingerprint]),
        all.slice(offset, offset + limit),
      )
      assert.equal(page.has_more, offset + limit < all.length)
      if (page.has_more) {
        assert.ok(page.next_cursor && cursor !== page.next_cursor)
        if (erase) remove.run(page.items.at(-1).fingerprint)
      } else assert.equal(page.next_cursor, null)
      cursor = page.next_cursor
    }
    return writer
  }
}

for (const encoding of ['UTF-8', 'UTF-16le', 'UTF-16be']) {
  test(encoding + ' audit pages preserve text IDs, binary ties and exact clocks', async (t) => {
    const check = open(t, encoding)
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 6 }), fc.boolean(), fc.boolean(), async (limit, erase, suppressed) => {
        await check(
          keys.map((id) => [id, at]),
          limit,
          erase,
          suppressed,
        )
      }),
      {
        seed: 1251001,
        numRuns: 12,
        examples: [
          [1, false, false],
          [3, true, true],
        ],
      },
    )
  })

  test(encoding + ' audit timestamps use database order after deleting earlier anchors', async (t) => {
    const check = open(t, encoding)
    const stamps = [at, 'x\0a', 'x\0b', 'x', '老', '😀', ' old ', 'x|y', '', 'x\0', Buffer.from([0, 3])]
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.boolean(), async (limit, erase) => {
        await check(
          stamps.map((stamp, i) => [String(i), stamp]),
          limit,
          erase,
          true,
        )
      }),
      { seed: 1251002, numRuns: 8, examples: [[1, true]] },
    )
  })

  test(encoding + ' ordinary audit keys retain the portable plain cursor', async (t) => {
    const check = open(t, encoding)
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 6 }), async (n) => {
        const rows = Array.from({ length: n + 1 }, (_, i) => [String(i), at])
        const repo = await check(rows, n, false, false)
        assert.equal(repo.listDeliveries({ limit: n }).next_cursor, at + '|1')
      }),
      { seed: 1251003, numRuns: 6 },
    )
  })
}

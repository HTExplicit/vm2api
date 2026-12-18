import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import fc from 'fast-check'
import { NotifyAuditRepo } from '../../src/lib/db/repos/notify-audit-repo.mjs'

const ddl = readFileSync(new URL('../../../../test/fixtures/sqlite-last-schema.sql', import.meta.url), 'utf8')
const now = Date.parse('2029-01-03T02:00:00.000Z')
const iso = (ms) => new Date(ms).toISOString()
const stamp = iso(now - 3600_000)
const settings = { range: '24h', now }

function fixture(t, encoding) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`PRAGMA encoding = '${encoding}'`)
  db.exec(ddl)
  const sizes = []
  const repo = new NotifyAuditRepo({
    prepare(sql) {
      const stmt = db.prepare(sql)
      return {
        all(...args) {
          const rows = stmt.all(...args)
          sizes.push(rows.length)
          return rows
        },
      }
    },
  })
  const put = db.prepare(`INSERT INTO notify_deliveries(id,created_at,category,event_type,severity,fingerprint,
    decision,channel) VALUES (?,?,'daily','sample','info','f','sent','all')`)
  return { db, repo, sizes, add: (i, time) => put.run(String(i), time) }
}

for (const encoding of ['UTF-8', 'UTF-16le', 'UTF-16be']) {
  test(encoding + ' audit reports reject NUL-tailed clocks without deleting history', async (t) => {
    const { db, repo, add } = fixture(t, encoding)
    const malformed = ['2029-01-03', '2029-01-03T01:00:00', stamp, '2029-01-03T01:00:00+01:00'].map(
      (value) => value + '\0untrusted',
    )
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 9 }), async (kind, copies) => {
        db.exec('DELETE FROM notify_deliveries')
        add('plain', stamp)
        add('offset', '2029-01-03T03:00:00+02:00')
        for (let i = 0; i < copies; i++) add(i, malformed[kind])
        const summary = repo.getSummary(settings)
        const detail = await repo.getEfficiencyAsync(settings)
        assert.equal(summary.sent, 2)
        assert.deepEqual(detail.kpi, summary)
        assert.equal(
          detail.series.reduce((count, row) => count + row.sent, 0),
          2,
        )
        assert.equal(detail.by_event_type[0].total, 2)
        const page = await repo.listDeliveriesAsync()
        assert.equal(page.items.length, copies + 2)
        assert.equal(page.items.filter((r) => r.created_at === malformed[kind]).length, copies)
      }),
      { seed: 1251004, numRuns: 15, examples: malformed.map((_, i) => [i, 1]) },
    )
  })

  test(encoding + ' canonical audit timestamps aggregate before crossing the driver boundary', async (t) => {
    const { db, repo, sizes, add } = fixture(t, encoding)
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 4, max: 600 }), fc.constantFrom('24h', '7d', '30d'), async (n, range) => {
        db.exec('DELETE FROM notify_deliveries')
        for (let i = 0; i < n; i++) add(i, iso(now - 3600_000 + i))
        sizes.length = 0
        const summary = await repo.getSummaryAsync({ range, now })
        const detail = repo.getEfficiency({ range, now })
        assert.equal(summary.sent, n)
        assert.deepEqual(detail.kpi, summary)
        assert.deepEqual(sizes, [1, 1])
      }),
      { seed: 1251005, numRuns: 10 },
    )
  })
}

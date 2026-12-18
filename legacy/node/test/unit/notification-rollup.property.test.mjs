import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { computeEfficiencyKpi, NOTIFY_DECISIONS, NotifyAuditRepo } from '../../src/lib/db/repos/notify-audit-repo.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const hour = 3600_000
const day = 24 * hour
const now = Date.parse('2028-03-01T04:23:15.423Z')
const iso = (ms) => new Date(ms).toISOString()
const runs = { numRuns: 26, seed: 183510, includeErrorInReport: true }

async function open(t, competing = false) {
  const { db, pgPool, writer: second } = await openTestConnections(t, 'notify_rollup', { withWriter: competing })
  const sqlite = createFrozenSqliteDatabase(':memory:')
  t.after(() => sqlite.close())
  const repo = new NotifyAuditRepo(db, { pgPool })
  return {
    db,
    pgPool,
    second,
    repo,
    stores: [
      [db, repo],
      [sqlite, new NotifyAuditRepo(sqlite)],
    ],
  }
}

function expectedGroups(rows, field) {
  const groups = new Map()
  for (const row of rows) {
    const key = row[field]
    const group = groups.get(key) || { [field]: key, sent: 0, suppressed: 0, failed: 0, total: 0 }
    if (field === 'event_type') group.merged ??= 0
    const action = row.decision
    const direct = action === 'sent' || action === 'failed' || (field === 'event_type' && action === 'merged')
    group[direct ? action : 'suppressed']++
    group.total++
    groups.set(key, group)
  }
  return [...groups.values()].sort((a, b) => b.total - a.total)
}

// Independent per-delivery reference. No query fragments, aggregate rows or date
// parsing are shared with the report. An unknown decision counts in the per-event
// and per-platform views, but has no public time-series bucket or decision share.
function checkReport(report, rows, range) {
  const size = range === '24h' ? hour : day
  const length = range === '24h' ? 24 : range === '7d' ? 7 : 30
  const start = Math.floor(now / size) * size - (length - 1) * size
  const visible = rows.filter((r) => r.ms >= start && r.ms <= now)
  const kpi = computeEfficiencyKpi(visible, 2)
  assert.equal(report.window_start, iso(start))
  assert.equal(report.window_end, iso(now))
  assert.equal(report.range, range)
  assert.deepEqual(report.kpi, kpi)
  assert.deepEqual(
    report.active_incidents.map((row) => row.fingerprint),
    ['last', 'first'],
  )
  assert.deepEqual(report.by_event_type, expectedGroups(visible, 'event_type').slice(0, 12))
  assert.deepEqual(report.by_platform, expectedGroups(visible, 'platform'))
  assert.deepEqual(
    report.by_decision,
    NOTIFY_DECISIONS.map((decision) => {
      const count = visible.filter((row) => row.decision === decision).length
      return { decision, count, pct: Number((count / Math.max(1, kpi.total_evaluated)).toFixed(4)) }
    }),
  )
  assert.equal(report.series.length, length)
  report.series.forEach((bucket, i) => {
    const at = start + i * size
    const stamp = iso(at)
    const totals = computeEfficiencyKpi(visible.filter((r) => r.ms >= at && r.ms < at + size))
    const { sent, merged, failed, skipped_healthy, suppressed } = totals
    const label = range === '24h' ? stamp.slice(11, 13) + ':00' : stamp.slice(5, 10)
    assert.deepEqual(bucket, { bucket: stamp, label, sent, merged, failed, skipped_healthy, suppressed })
  })
}

test('hour and day rollups agree with the per-delivery reference on both storage engines', async (t) => {
  const { stores } = await open(t)
  for (const [, repo] of stores) {
    for (const [i, fingerprint] of ['first', 'last', 'ignored'].entries()) {
      repo.upsertIncidentState({ fingerprint, state: i === 2 ? 'resolved' : 'firing', last_seen_at: iso(now + i) })
    }
  }
  const action = fc.record({
    decision: fc.constantFrom(...NOTIFY_DECISIONS, 'unrecognized', 'constructor', '__proto__'),
    severity: fc.constantFrom('p0', 'p1', 'p2'),
    category: fc.constantFrom('daily', 'incident', 'recovery', 'other'),
    platform: fc.constantFrom('all', 'panel', '主机'),
    event_type: fc.constantFrom('ping', 'clock', 'status', '__proto__'),
    merged_count: fc.integer({ min: 1, max: 10 }),
    age: fc.constantFrom(0, 1, 23, 24, 53, 144, 145, 168, 697, 721),
    copies: fc.integer({ min: 1, max: 5 }),
  })
  await fc.assert(
    fc.asyncProperty(
      fc.array(action, { maxLength: 18 }),
      fc.constantFrom('24h', '7d', '30d'),
      async (inputs, range) => {
        const rows = inputs
          .flatMap((entry, i) =>
            Array.from({ length: entry.copies }, (_, j) => {
              const ms = now - entry.age * hour - i * 10 - j
              return { ...entry, ms, id: i + '-' + j, created_at: iso(ms) }
            }),
          )
          .sort((a, b) => a.ms - b.ms)
        const span = range === '24h' ? day : range === '7d' ? 7 * day : 30 * day
        const expected = computeEfficiencyKpi(
          rows.filter((r) => r.ms >= now - span),
          2,
        )
        for (const [db, repo] of stores) {
          db.exec('DELETE FROM notify_deliveries')
          rows.forEach((row) => repo.recordDelivery(row))
          const report = repo.getEfficiency({ range, now })
          checkReport(report, rows, range)
          assert.deepEqual(await repo.getEfficiencyAsync({ range, now }), report)
          assert.deepEqual(repo.getSummary({ range, now }), expected)
          assert.deepEqual(await repo.getSummaryAsync({ range, now }), expected)
        }
      },
    ),
    { ...runs, examples: [[[], '24h']] },
  )
})

test('nonexistent calendar days stay invalid with and without fractional seconds or offsets', async (t) => {
  const { stores } = await open(t)
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('2028-02-30', '2028-02-31', '2027-02-29', '2028-04-31'),
      fc.constantFrom('T00:00:00Z', 'T00:00:00.000Z', 'T00:00:00.00001Z', 'T02:00:00+02:00', '', ' 00:00:00'),
      async (bad, clock) => {
        const end = Date.parse(bad.slice(0, 7) + '-28T00:00:00Z') + 5 * day
        for (const [db, repo] of stores) {
          db.exec('DELETE FROM notify_deliveries')
          repo.recordDelivery({ id: 'invalid', created_at: bad + clock })
          repo.recordDelivery({ id: 'valid', created_at: iso(end) })
          const opts = { range: '7d', now: end }
          assert.equal(repo.getSummary(opts).sent, 1)
          assert.equal(repo.getEfficiency(opts).kpi.sent, 1)
          assert.equal((await repo.getSummaryAsync(opts)).sent, 1)
          assert.equal((await repo.getEfficiencyAsync(opts)).kpi.sent, 1)
          assert.equal(repo.listDeliveries({}).items.length, 2)
        }
      },
    ),
    { ...runs, examples: [['2028-02-30', 'T00:00:00Z']] },
  )
})

test('repeated audit rows cross the database boundary as a bounded set of groups', async (t) => {
  const { db, pgPool, repo } = await open(t)
  const sync = db._rpc.bind(db)
  const query = pgPool.query.bind(pgPool)
  let reads = []
  t.mock.method(db, '_rpc', (op, sql, args) => {
    const result = sync(op, sql, args)
    if (op === 'all' && sql.includes('notify_deliveries')) reads.push(result.length)
    return result
  })
  t.mock.method(pgPool, 'query', async (sql, args) => {
    const result = await query(sql, args)
    if ((sql.text ?? sql).includes('notify_deliveries')) reads.push(result.rows.length)
    return result
  })
  repo.upsertIncidentState({ fingerprint: 'issue', state: 'firing' })
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 64, max: 3000 }), async (count) => {
      db.exec('DELETE FROM notify_deliveries')
      await query(
        `INSERT INTO notify_deliveries(id,created_at,category,event_type,severity,fingerprint,decision,channel)
      SELECT i::text,'2028-03-01T04:00:' || lpad((i % 60)::text,2,'0') || '.000Z',
        'incident','probe','p1','issue','sent','all' FROM generate_series(1,$1::int) i`,
        [count],
      )
      reads = []
      const report = repo.getEfficiency({ now })
      assert.deepEqual(await repo.getEfficiencyAsync({ now }), report)
      assert.equal(report.kpi.sent, count)
      assert.equal(report.kpi.active_incidents, 1)
      assert.equal(report.series.at(-1).sent, count)
      assert.equal(report.by_event_type[0].sent, count)
      assert.equal(reads.length, 2)
      assert.ok(
        reads.every((n) => n <= 2),
        JSON.stringify(reads),
      )
    }),
    { ...runs, numRuns: 7 },
  )
})

test('an incident write returns its own row even across a competing commit', async (t) => {
  const { db, second, repo } = await open(t, true)
  const rival = new NotifyAuditRepo(second)
  const rpc = db._rpc.bind(db)
  let afterWrite
  let calls = 0
  t.mock.method(db, '_rpc', (op, sql, args) => {
    const result = rpc(op, sql, args)
    if (sql.includes('notify_incident_state')) calls++
    if (sql.startsWith('INSERT INTO notify_incident_state')) afterWrite()
    return result
  })
  await fc.assert(
    fc.asyncProperty(fc.nat(4095), fc.boolean(), async (n, remove) => {
      const fingerprint = 'case-' + n
      const mine = { fingerprint, first_seen_at: iso(now), state: 'firing', sent_count: n, meta: { n } }
      afterWrite = () =>
        remove
          ? rival.deleteIncidentState(fingerprint)
          : rival.upsertIncidentState({ fingerprint, state: 'resolved', sent_count: n + 1 })
      calls = 0
      const result = repo.upsertIncidentState(mine)
      assert.equal(result?.state, 'firing')
      assert.equal(result.sent_count, n)
      assert.deepEqual(result.meta, { n })
      assert.equal(calls, 1)
      assert.equal(rival.getIncidentState(fingerprint)?.state, remove ? undefined : 'resolved')
    }),
    { ...runs, numRuns: 16 },
  )
})

test('incident RETURNING follows transaction commit and rollback for content and notifications', async (t) => {
  const { db, repo } = await open(t)
  const events = []
  db.setMutationHook((tables) => events.push(tables))
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 12 }), async (commit, count) => {
      const fingerprint = 'probe'
      db.exec('DELETE FROM notify_incident_state')
      events.length = 0
      db.exec('BEGIN')
      try {
        for (let i = 0; i < count; i++) {
          const input = { fingerprint, sent_count: i, first_seen_at: i ? null : iso(now) }
          const row = i % 2 ? await repo.upsertIncidentStateAsync(input) : repo.upsertIncidentState(input)
          assert.equal(row.sent_count, i)
          assert.equal(row.first_seen_at, iso(now))
        }
        assert.deepEqual(events, [])
        db.exec(commit ? 'COMMIT' : 'ROLLBACK')
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK')
      }
      assert.deepEqual(events, commit ? [['notify_incident_state']] : [])
      assert.equal(repo.getIncidentState(fingerprint)?.sent_count, commit ? count - 1 : undefined)
    }),
    { ...runs, numRuns: 16 },
  )
})

test('corrections and grouped counts remain exact at both ends of a partially filled UTC bucket', async (t) => {
  const { stores } = await open(t)
  const stamps = [
    ['2028-02-29T04:23:15.423Z', false, true],
    ['2028-02-29T04:23:15.422Z', false, false],
    ['2028-02-29T05:00:00.000Z', true, true],
    ['2028-02-29T03:00:00-02:00', true, true],
    ['2028-02-29T04:59:59.999Z', false, true],
    ['2028-03-01T04:23:15.4230001Z', true, true],
    ['2028-03-01T04:23:15.424Z', false, false],
    ['2028-03-01T15:23:15.423+11:00', true, true],
    ['2028-02-29T23:59:59.000-12:00', false, false],
    ['2028-02-29T24:00:00.000Z', true, true],
    ['2028-02-29T14:xx:59.000Z', false, false],
  ]
  await fc.assert(
    fc.asyncProperty(fc.array(fc.integer({ min: 0, max: stamps.length - 1 }), { maxLength: 30 }), async (ids) => {
      const expected = ids.filter((i) => stamps[i][1]).length
      const rolling = ids.filter((i) => stamps[i][2]).length
      for (const [db, repo] of stores) {
        db.exec('DELETE FROM notify_deliveries')
        ids.forEach((v, i) => repo.recordDelivery({ id: String(i), created_at: stamps[v][0], event_type: 'one' }))
        const chart = repo.getEfficiency({ now })
        assert.equal(chart.kpi.sent, expected)
        assert.equal(
          chart.series.reduce((sum, b) => sum + b.sent, 0),
          expected,
        )
        assert.equal(chart.by_event_type[0]?.sent || 0, expected)
        assert.equal(repo.getSummary({ now }).sent, rolling)
        assert.deepEqual(await repo.getEfficiencyAsync({ now }), chart)
        assert.equal((await repo.getSummaryAsync({ now })).sent, rolling)
      }
    }),
    { ...runs, numRuns: 18, examples: [[stamps.map((_, i) => i)]] },
  )
})

test('the first twelve equally frequent event types have consistent ties on both read paths', async (t) => {
  const { stores } = await open(t)
  const labels = Array.from({ length: 18 }, (_, i) => 'type-' + String(i).padStart(2, '0'))
  await fc.assert(
    fc.asyncProperty(fc.shuffledSubarray(labels, { minLength: labels.length }), async (order) => {
      for (const [db, repo] of stores) {
        db.exec('DELETE FROM notify_deliveries')
        for (const name of order) repo.recordDelivery({ id: name, event_type: name, created_at: iso(now) })
        const sync = repo.getEfficiency({ now })
        assert.deepEqual(
          sync.by_event_type.map((row) => row.event_type),
          labels.slice(0, 12),
        )
        assert.deepEqual(await repo.getEfficiencyAsync({ now }), sync)
      }
    }),
    { ...runs, seed: 183512, numRuns: 7 },
  )
})

test('one unknown decision per receipt cannot grow the summary beyond a single unknown group', async (t) => {
  const { db, pgPool, repo } = await open(t)
  const query = pgPool.query.bind(pgPool)
  let transferred
  t.mock.method(pgPool, 'query', async (sql, args) => {
    const result = await query(sql, args)
    if ((sql.text ?? sql).includes('notify_deliveries')) transferred = result.rows.length
    return result
  })
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 5, max: 250 }), async (count) => {
      db.exec('DELETE FROM notify_deliveries')
      await query(
        `INSERT INTO notify_deliveries(id,created_at,category,event_type,severity,fingerprint,decision,channel)
      SELECT i::text, $1, 'incident','probe','p2','issue','other-' || i,'all' FROM generate_series(1,$2::integer) i`,
        [iso(now), count],
      )
      repo.recordDelivery({ id: 'hidden', created_at: iso(now), decision: 'suppressed_debounce' })
      const summary = await repo.getSummaryAsync({ now })
      assert.equal(summary.total_evaluated, 1)
      assert.equal(summary.debounce_suppression_rate, Number((1 / (count + 1)).toFixed(4)))
      assert.ok(transferred <= 2)
    }),
    { ...runs, seed: 183513, numRuns: 7 },
  )
})

// The repository accepts imported rows with combinations the normal noise
// engine does not emit. The historical numerator covers all categories.
test('a debounce rate above one is possible when a non-incident also reports debounce', async (t) => {
  const { stores } = await open(t)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 6 }), async (extra) => {
      for (const [db, repo] of stores) {
        db.exec('DELETE FROM notify_deliveries')
        for (let i = 0; i <= extra; i++) {
          repo.recordDelivery({
            id: String(i),
            created_at: iso(now),
            category: i ? 'daily' : 'incident',
            decision: 'suppressed_debounce',
          })
        }
        const totals = await repo.getSummaryAsync({ now })
        assert.equal(totals.debounce_suppression_rate, extra + 1)
        assert.deepEqual(repo.getEfficiency({ now }).kpi, totals)
        assert.equal(totals.noise_reduction_rate, 1)
      }
    }),
    { ...runs, seed: 183514, numRuns: 6 },
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { getTestPgUrl, openTestDatabase } from '../lib/pg-test-db.mjs'
import { computeEfficiencyKpi, NOTIFY_DECISIONS, NotifyAuditRepo } from '../../src/lib/db/repos/notify-audit-repo.mjs'
const pgUrl = getTestPgUrl()
const at = '2030-01-03T00:00:00.000Z'
const day = 86_400_000
const time = Date.parse(at)

async function open(t) {
  const fixture = await openTestDatabase({ prefix: 'notify_audit' })
  t.after(() => fixture.close())
  return { db: fixture.db, repo: new NotifyAuditRepo(fixture.db, { pgPool: fixture.pgPool }) }
}

async function collect(read, filters, maxPages) {
  const items = []
  let cursor = ''
  for (let page = 0; page < maxPages; page++) {
    const result = await read({ ...filters, cursor })
    items.push(...result.items)
    if (!result.has_more) {
      assert.equal(result.next_cursor, null)
      return items
    }
    assert.ok(result.items.length && result.next_cursor && result.next_cursor !== cursor)
    cursor = result.next_cursor
  }
  assert.fail('pagination did not finish')
}

const options = { skip: !pgUrl }

test(
  'PostgreSQL delivery cursors preserve every stored key across ties, filters and page sizes',
  options,
  async (t) => {
    const { db, repo } = await open(t)
    const keys = ['a', 'a ', 'a  ', 'a\t', '|', 'a|b', '😀', '中', 'e\u0301', 'constructor', '~text', '[1]']
    const stamps = [at, '2029-01-01', '2030|original', '  old ']
    const record = fc.record({
      id: fc.constantFrom(...keys),
      created_at: fc.constantFrom(...stamps),
      decision: fc.constantFrom('sent', 'failed', 'suppressed_dedup', 'suppressed_debounce'),
      category: fc.constantFrom('incident', 'daily'),
      channel: fc.constantFrom('all', 'telegram'),
    })
    const filter = fc.record({
      decision: fc.constantFrom('', 'sent', 'suppressed'),
      category: fc.constantFrom('', 'daily'),
      channel: fc.constantFrom('', 'all'),
      limit: fc.integer({ min: 1, max: 4 }),
    })
    const entry = (id) => ({ id, created_at: at, decision: 'sent', category: 'incident', channel: 'all' })
    const every = { decision: '', category: '', channel: '', limit: 1 }
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(record, { selector: (r) => r.id, maxLength: 12 }),
        filter,
        async (rows, filters) => {
          db.exec('DELETE FROM notify_deliveries')
          for (const row of rows) repo.recordDelivery(row)
          // Respect the database's native collation on PostgreSQL test clusters.
          const byId = new Map(rows.map((r) => [r.id, r]))
          const ordered = db
            .prepare('SELECT id FROM notify_deliveries ORDER BY created_at DESC, id DESC')
            .all()
            .map((row) => byId.get(row.id))
          const sorted = ordered.filter(
            (r) =>
              (!filters.decision ||
                (filters.decision === 'suppressed'
                  ? r.decision.startsWith('suppressed_')
                  : r.decision === filters.decision)) &&
              (!filters.category || filters.category === r.category) &&
              (!filters.channel || filters.channel === r.channel),
          )
          const reads = [(args) => repo.listDeliveries(args)]
          if (repo.listDeliveriesAsync) reads.push((args) => repo.listDeliveriesAsync(args))
          for (const read of reads) {
            const got = await collect(read, filters, rows.length + 2)
            assert.deepEqual(
              got.map((r) => [r.created_at, r.id]),
              sorted.map((r) => [r.created_at, r.id]),
            )
          }
        },
      ),
      {
        seed: 561103,
        numRuns: 48,
        examples: [
          [[entry('a '), entry('a')], every],
          [
            [
              { ...entry('a'), created_at: '20|30' },
              { ...entry('b'), created_at: '20|30' },
            ],
            every,
          ],
        ],
      },
    )
    db.exec('DELETE FROM notify_deliveries')
    for (const [created_at, id] of [
      [at, 'b'],
      [at, 'a'],
      ['2029', 'z'],
    ])
      repo.recordDelivery({ created_at, id })
    assert.equal(repo.listDeliveries({ limit: 1 }).next_cursor, at + '|b')
    assert.deepEqual(
      repo.listDeliveries({ cursor: '  ' + at + '  ' }).items.map((r) => r.id),
      ['z'],
    )
  },
)

test(
  'PostgreSQL rolling notification totals exclude future deliveries and match the per-row KPI',
  options,
  async (t) => {
    const { db, repo } = await open(t)
    const gen = fc.record({
      offset: fc.constantFrom(-day - 1, -day, -1, 0, 1, day),
      decision: fc.constantFrom(...NOTIFY_DECISIONS, '__proto__', 'unmapped'),
      category: fc.constantFrom('incident', 'daily', 'weekly', 'monthly', 'recovery', 'other'),
      severity: fc.constantFrom('p0', 'p1', 'p2', 'info'),
    })
    repo.upsertIncidentState({ fingerprint: 'f', event_type: 'fixture', state: 'firing' })
    repo.upsertIncidentState({ fingerprint: 'r', event_type: 'fixture', state: 'resolved' })
    await fc.assert(
      fc.asyncProperty(fc.array(gen, { maxLength: 22 }), async (rows) => {
        db.exec('DELETE FROM notify_deliveries')
        rows.forEach((row, i) =>
          repo.recordDelivery({ ...row, id: String(i), created_at: new Date(time + row.offset).toISOString() }),
        )
        const expected = computeEfficiencyKpi(
          rows.filter((r) => r.offset >= -day && r.offset <= 0),
          1,
        )
        assert.deepEqual(repo.getSummary({ range: '24h', now: time }), expected)
        const efficiency = repo.getEfficiency({ range: '24h', now: time })
        const chartRows = rows.filter((r) => time + r.offset >= Date.parse(efficiency.window_start) && r.offset <= 0)
        assert.deepEqual(efficiency.kpi, computeEfficiencyKpi(chartRows, 1))
        if (repo.getSummaryAsync) assert.deepEqual(await repo.getSummaryAsync({ range: '24h', now: time }), expected)
        if (repo.getEfficiencyAsync)
          assert.deepEqual(await repo.getEfficiencyAsync({ range: '24h', now: time }), efficiency)
      }),
      {
        seed: 289041,
        numRuns: 30,
        examples: [[[{ offset: 1, decision: 'sent', category: 'incident', severity: 'p0' }]]],
      },
    )
  },
)

test('PostgreSQL unknown range keys fall back to the rolling 24-hour report', options, async (t) => {
  const { repo } = await open(t)
  for (const range of ['constructor', '__proto__', 'toString', 'unknown']) {
    assert.deepEqual(repo.getSummary({ range, now: time }), repo.getSummary({ range: '24h', now: time }))
  }
})

test('PostgreSQL reports use the instant of an ISO offset and keep its written audit key', options, async (t) => {
  const { db, repo } = await open(t)
  const rows = [
    ['2030-01-03T00:00:00Z', true],
    ['2030-01-03T00:00:00.0000999Z', true],
    ['2030-01-03T01:00:00+01:00', true],
    ['2030-01-02T18:59:59.999-05:00', true],
    ['2030-01-02T19:00:00.001-05:00', false],
    ['2030-01-01T22:00:00-02:00', true],
    ['2030-01-02T00:00:00.000+01:00', false],
    ['2030-01-02Tbad', false],
  ]
  for (const [created_at, matches] of rows) {
    db.exec('DELETE FROM notify_deliveries')
    repo.recordDelivery({ id: 'r', created_at })
    assert.equal(repo.listDeliveries().items[0].created_at, created_at)
    assert.equal(repo.getSummary({ now: time }).sent, Number(matches), created_at)
    const report = repo.getEfficiency({ now: time })
    const inChart = matches && Date.parse(created_at) >= Date.parse(report.window_start)
    assert.equal(report.kpi.sent, Number(inChart), created_at)
    assert.equal(
      report.series.reduce((count, bucket) => count + bucket.sent, 0),
      Number(inChart),
    )
  }
})

test('PostgreSQL rolling counts correct mixed offsets and malformed clocks exactly once', options, async (t) => {
  const { db, repo } = await open(t)
  const end = Date.parse('2028-03-01T00:00:00.000Z')
  const stamps = [
    ['2028-02-29T00:00:00.000Z', true],
    ['2028-03-01T00:00:00.000Z', true],
    ['2028-03-01T00:00:00.001Z', false],
    ['2028-02-29T16:30:00+02:00', true],
    ['2028-02-29T23:59:00-03:00', false],
    ['2028-02-28T22:00:00-02:00', true],
    ['2028-03-01T02:00:00+02:00', true],
    ['2028-02-30T00:00:00.000Z', false],
    ['2028-02-29T00:xx:00.000Z', false],
    ['2028-02-29T24:00:00.000Z', true],
    ['2028-02-29T23:59:59.999987Z', true],
    ['2028-02-29', true],
  ]
  const gen = fc.record({
    clock: fc.integer({ min: 0, max: stamps.length - 1 }),
    decision: fc.constantFrom(...NOTIFY_DECISIONS, 'unrecognized'),
    category: fc.constantFrom('incident', 'recovery', 'daily'),
    severity: fc.constantFrom('info', 'p1'),
  })
  const everyClock = stamps.map((_, clock) => ({ clock, decision: 'sent', category: 'incident', severity: 'p1' }))
  repo.upsertIncidentState({ fingerprint: 'running', state: 'firing' })
  await fc.assert(
    fc.asyncProperty(fc.array(gen, { maxLength: 32 }), async (entries) => {
      db.exec('DELETE FROM notify_deliveries')
      entries.forEach(({ clock, ...entry }, i) => {
        repo.recordDelivery({ ...entry, id: String(i), created_at: stamps[clock][0] })
      })
      const expected = computeEfficiencyKpi(
        entries.filter((entry) => stamps[entry.clock][1]),
        1,
      )
      assert.deepEqual(repo.getSummary({ now: end }), expected)
      if (repo.getSummaryAsync) assert.deepEqual(await repo.getSummaryAsync({ now: end }), expected)
    }),
    { seed: 414520, numRuns: 35, examples: [[everyClock], [everyClock.concat(everyClock)], [[]]] },
  )
})

test('PostgreSQL range correction can seek exceptional timestamps at different history sizes', options, async (t) => {
  const { db } = await open(t)
  const postgres = db.engine === 'postgres'
  let plan
  const explain = postgres ? 'EXPLAIN (FORMAT JSON) ' : 'EXPLAIN QUERY PLAN '
  const view = new NotifyAuditRepo({
    engine: db.engine,
    prepare(sql) {
      const statement = db.prepare(sql)
      return {
        all(...params) {
          plan = db.prepare(explain + sql).all(...params)
          return statement.all(...params)
        },
      }
    },
  })
  fc.assert(
    fc.property(fc.integer({ min: 512, max: 4096 }), (size) => {
      db.exec('BEGIN')
      try {
        // Check index eligibility independently of the planner's cost settings. The
        // end-to-end benchmark also records the naturally selected execution plan.
        if (postgres) db.exec('SET LOCAL enable_seqscan = off')
        db.prepare(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i < ?)
        INSERT INTO notify_deliveries(id,created_at,category,event_type,severity,fingerprint,decision,channel)
        SELECT CAST(i AS TEXT), CASE WHEN i = 1 THEN '2030-01-03T02:00:00+02:00' ELSE ? END,
               'incident','fixture','info','f','sent','all' FROM ids`).run(size, at)
        db.exec('ANALYZE notify_deliveries')
        assert.equal(view.getSummary({ now: time }).sent, size)
        assert.match(JSON.stringify(plan), /idx_notify_deliv_exception_clock/)
      } finally {
        db.exec('ROLLBACK')
      }
    }),
    { seed: 754613, numRuns: 4, includeErrorInReport: true },
  )
})

test(
  'PostgreSQL each audit report reads counts and active incident details from one committed state',
  options,
  async (t) => {
    const { db, repo } = await open(t)
    for (const method of ['getSummary', 'getEfficiency']) {
      db.exec('DELETE FROM notify_deliveries; DELETE FROM notify_incident_state')
      repo.recordDelivery({ id: 'prior', created_at: at })
      repo.upsertIncidentState({ fingerprint: 'prior', state: 'firing' })
      let advanced = false
      function afterRead(sql, result) {
        if (!advanced && sql.includes('notify_deliveries')) {
          advanced = true
          db.exec("BEGIN; DELETE FROM notify_deliveries; UPDATE notify_incident_state SET state='resolved'; COMMIT")
        }
        return result
      }
      const view = new NotifyAuditRepo({
        engine: db.engine,
        prepare(sql) {
          const q = db.prepare(sql)
          return { all: (...args) => afterRead(sql, q.all(...args)), get: (...args) => afterRead(sql, q.get(...args)) }
        },
      })
      const report = view[method]({ now: time })
      assert.ok(advanced)
      const kpi = report.kpi ?? report
      assert.equal(kpi.sent, 1)
      assert.equal(kpi.active_incidents, 1)
      if (method === 'getEfficiency')
        assert.deepEqual(
          report.active_incidents.map((row) => row.fingerprint),
          ['prior'],
        )
    }
  },
)

test('PostgreSQL stored delivery fields survive both read paths and caller-owned transactions', options, async (t) => {
  const { db, repo } = await open(t)
  const write = repo.recordDeliveryAsync ? (row) => repo.recordDeliveryAsync(row) : (row) => repo.recordDelivery(row)
  const read = repo.listDeliveriesAsync ? (args) => repo.listDeliveriesAsync(args) : (args) => repo.listDeliveries(args)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 160 }), fc.integer({ min: 1, max: 10000 }), async (n, latency) => {
      const input = {
        id: 'receipt ' + n,
        created_at: at,
        category: 'daily',
        event_type: 'report',
        severity: 'p1',
        platform: 'all',
        fingerprint: 'finger-' + n,
        decision: 'merged',
        channel: 'local',
        merged_count: n,
        reason: '理由' + n,
        title: '题目' + n,
        payload_preview: 'row\n' + n,
        latency_ms: latency,
        error_message: 'error ' + n,
      }
      db.exec('BEGIN')
      try {
        assert.deepEqual(await write(input), input)
        assert.deepEqual((await read({})).items, [input])
        if (repo.getSummaryAsync) assert.equal((await repo.getSummaryAsync({ now: time })).merged, 1)
      } finally {
        db.exec('ROLLBACK')
      }
      assert.deepEqual((await read({})).items, [])
    }),
    { seed: 6185, numRuns: 12 },
  )
})

test('upstream 095520ba5 preserves the first observation until explicitly corrected', { skip: !pgUrl }, async (t) => {
  const { db, repo } = await open(t)
  const f = 'observed'
  fc.assert(
    fc.property(
      fc.array(fc.option(fc.integer({ min: 1, max: 276 }), { nil: null }), { minLength: 1, maxLength: 12 }),
      (changes) => {
        db.exec('DELETE FROM notify_incident_state')
        let first = at
        repo.upsertIncidentState({ fingerprint: f, first_seen_at: first })
        for (const [i, change] of changes.entries()) {
          const step = { fingerprint: f, event_type: 'probe', sent_count: i, meta: { i }, state: 'firing' }
          if (change !== null) step.first_seen_at = first = new Date(time + change * day).toISOString()
          assert.equal(repo.upsertIncidentState(step).first_seen_at, first)
          assert.equal(repo.getIncidentState(f).first_seen_at, first)
        }
        for (const fingerprint of [undefined, null, '', ' \t'])
          assert.equal(repo.upsertIncidentState({ fingerprint }), null)
        assert.equal(repo.listIncidentStates().length, 1)
      },
    ),
    { seed: 221583, numRuns: 32, examples: [[[null]]] },
  )
})

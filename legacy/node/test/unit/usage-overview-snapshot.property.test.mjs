import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const stamp = (ms) => new Date(ms).toISOString()
const runs = { seed: 186026, numRuns: 9, includeErrorInReport: true }

test('a concurrent insert cannot appear only in the rolling counts of a synchronous overview', async (t) => {
  const { db } = await openTestConnections(t, 'overview_consistency')
  const view = new UsageLogsView(db, { cache: {} })
  const rpc = db._rpc.bind(db)
  const now = Date.parse('2031-02-16T12:00:00Z')
  let pending = false
  let reads = 0
  const add = (id) =>
    db
      .prepare(
        'INSERT INTO usage_logs(id,request_id,created_at,status,outbound_session_id,user_id) ' +
          "VALUES(?,?,?,200,?,'tenant')",
      )
      .run(id, id, stamp(now), id)
  t.mock.method(db, '_rpc', (op, sql, params) => {
    const rows = rpc(op, sql, params)
    if (op === 'get' && sql.includes('FROM usage_logs')) {
      reads++
      if (pending) {
        pending = false
        add('late')
      }
    }
    return rows
  })
  await fc.assert(
    fc.property(fc.nat(8), fc.boolean(), (n, owned) => {
      db.exec('DELETE FROM usage_logs')
      for (let i = 0; i < n; i++) add('first-' + i)
      reads = 0
      pending = true
      const opts = { now, owner_user_id: owned ? 'tenant' : null }
      const current = view.overview(opts)
      assert.equal(pending, false)
      assert.deepEqual([current.todayRequests, current.activeSessions, current.rpm], [n, n, n])
      assert.equal(reads, 2)
      const next = view.overview(opts)
      assert.deepEqual([next.todayRequests, next.activeSessions, next.rpm], [n + 1, n + 1, n + 1])
    }),
    {
      ...runs,
      examples: [
        [0, false],
        [2, true],
      ],
    },
  )
})

test('today, matched yesterday, five minutes and one minute keep independent half-open boundaries', async (t) => {
  const { db, pgPool } = await openTestConnections(t, 'overview_windows')
  const local = createFrozenSqliteDatabase(':memory:')
  t.after(() => local.close())
  const frozen = new UsageLogsView(local, { cache: {} })
  const view = new UsageLogsView(db, { pgPool, cache: {} })
  const starts = [
    ['UTC', '2031-02-16T00:00Z', '2031-02-15T00:00Z'],
    ['Asia/Kolkata', '2031-02-15T18:30Z', '2031-02-14T18:30Z'],
    ['America/New_York', '2026-03-09T04:00Z', '2026-03-08T05:00Z'],
    ['America/New_York', '2026-11-02T05:00Z', '2026-11-01T04:00Z'],
  ]
  const sync = db._rpc.bind(db)
  let reads = 0
  t.mock.method(db, '_rpc', (op, sql, params) => {
    if (op === 'get' && sql.includes('FROM usage_logs')) reads++
    return sync(op, sql, params)
  })
  const sql =
    'INSERT INTO usage_logs(id,request_id,created_at,status,user_id,outbound_session_id,total_cost,duration_ms) ' +
    'VALUES(?,?,?,200,?,?,1,47)'
  const inserts = [db, local].map((base) => base.prepare(sql))
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 3 }),
      fc.integer({ min: 0, max: 86399999 }),
      fc.boolean(),
      async (zone, elapsed, owner) => {
        const [tz, a, b] = starts[zone]
        const today = Date.parse(a)
        const yesterday = Date.parse(b)
        const now = today + elapsed
        const end = Math.min(today, yesterday + elapsed)
        db.exec('DELETE FROM usage_logs')
        local.exec('DELETE FROM usage_logs')
        const points = [yesterday, end, today, now - 300000, now - 60000, now].flatMap((ms) => [ms - 1, ms, ms + 1])
        for (const [i, time] of points.entries()) {
          for (const put of inserts) put.run('log-' + i, 'req-' + i, stamp(time), i % 3 ? 'tenant' : 'other', 's-' + i)
        }
        const opts = { tz, now, owner_user_id: owner ? 'tenant' : null }
        const count = (start, stop) =>
          points.filter((time, i) => (!owner || i % 3) && time >= start && time < stop).length
        reads = 0
        const result = view.overview(opts)
        assert.equal(reads, elapsed === 0 ? 1 : 2)
        assert.deepEqual(result, frozen.overview(opts))
        assert.deepEqual(await view.overviewAsync({ ...opts, bypass: true }), {
          ...result,
          inflightCount: 0,
          inflight_count: 0,
        })
        assert.equal(result.todayRequests, count(today, now + 1))
        assert.equal(result.todayCost, result.todayRequests)
        assert.equal(result.yesterdayRequests, count(yesterday, end))
        assert.equal(result.yesterdayCost, result.yesterdayRequests)
        assert.equal(result.activeSessions, count(now - 300000, now + 1))
        assert.equal(result.rpm, count(now - 60000, now + 1))
      },
    ),
    {
      ...runs,
      seed: 186027,
      examples: [
        [0, 0, false],
        [1, 60000, true],
        [2, 86399999, true],
        [3, 299999, false],
      ],
    },
  )
})

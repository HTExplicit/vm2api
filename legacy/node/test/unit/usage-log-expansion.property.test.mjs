import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const stamp = '2031-02-17T00:00:00.000Z'
const id = (n) => String(3000 - n).padStart(6, '0')
const options = { seed: 186024, numRuns: 8, includeErrorInReport: true }

async function fixture(t) {
  const { db, pgPool } = await openTestConnections(t, 'log_expand')
  const sync = db._rpc.bind(db)
  const query = pgPool.query.bind(pgPool)
  const view = new UsageLogsView(db, { pgPool, cache: {} })
  const results = []
  let change
  function record(sql, rows) {
    if (!sql.includes('FROM usage_logs') || !rows.length) return
    const wide = 'user_agent' in rows[0]
    results.push({ wide, rows: rows.map((r) => r.id) })
    if (!wide && change && rows.some((r) => r.id === id(271))) {
      const field = change
      change = null
      db.prepare('UPDATE usage_logs SET ' + field + ' WHERE id=?').run(id(271))
    }
  }
  t.mock.method(db, '_rpc', (op, sql, params) => {
    const rows = sync(op, sql, params)
    if (op === 'all') record(sql, rows)
    return rows
  })
  t.mock.method(pgPool, 'query', async (sql, params) => {
    const result = await query(sql, params)
    record(sql, result.rows)
    return result
  })
  await query(
    'INSERT INTO usage_logs(id,created_at,request_id,user_id,model,requested_model,status,error_message,user_agent) ' +
      "SELECT lpad((3000-i)::text,6,'0'),$1,'r-'||i,'tenant',CASE WHEN i%2=0 THEN 'm' END,'m',400,'invalid_api_key',repeat('q',2048) " +
      'FROM generate_series(1,2020) i',
    [stamp],
  )
  return {
    query,
    results,
    change: (field) => {
      change = field
    },
    drivers: [(f) => view.listBatch(f), (f) => view.listBatchAsync(f), (f) => view.listBatch({ ...f, _rawRows: true })],
  }
}

test('sparse class expansion returns only visible wide keys and one lookahead', async (t) => {
  const { query, results, drivers } = await fixture(t)
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 3, max: 30 }),
      fc.integer({ min: 41, max: 311 }),
      fc.boolean(),
      async (limit, stride, split) => {
        await query(
          'UPDATE usage_logs SET status=CASE WHEN (2999-id::int)%$1=0 THEN 408 ELSE 400 END,' +
            "error_message=CASE WHEN (2999-id::int)%$1=0 THEN 'deadline' ELSE 'invalid_api_key' END",
          [stride],
        )
        const count = Math.ceil(2000 / stride)
        const visible = Array.from({ length: Math.min(count, limit) }, (_, i) => id(1 + i * stride))
        for (const load of drivers) {
          results.length = 0
          const page = await load({
            limit,
            error_class: 'timeout',
            owner_user_id: 'tenant',
            ...(split && { model: 'm' }),
          })
          assert.deepEqual(
            (page.rows ?? page.logs).map((r) => r.id),
            visible,
          )
          assert.equal(page.hasMore, true)
          assert.deepEqual(page.nextCursor, { createdAt: stamp, id: count > limit ? visible.at(-1) : id(2000) })
          const fetched = results.filter((r) => r.wide).flatMap((r) => r.rows)
          assert.equal(fetched.length, limit + 1 + Math.min(count - 1, limit))
          assert.deepEqual(
            fetched.slice(limit + 1),
            Array.from({ length: Math.min(count - 1, limit) }, (_, i) => id(1 + (i + 1) * stride)),
          )
        }
      },
    ),
    {
      ...options,
      examples: [
        [10, 250, false],
        [10, 41, true],
        [3, 311, false],
      ],
    },
  )
})

test('expansion rechecks ownership, ordering, model and classification after concurrent changes', async (t) => {
  const { query, results, drivers, change } = await fixture(t)
  await query("UPDATE usage_logs SET status=408,error_message='deadline' WHERE id=ANY($1::text[])", [
    [1, 271, 501, 705, 900].map(id),
  ])
  const mutations = [
    "user_id='other'",
    "requested_model='other'",
    "status=400,error_message='invalid_api_key'",
    "created_at='2031-02-16T00:00:00.000Z'",
  ]
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(...mutations), fc.integer({ min: 0, max: 2 }), async (mutate, i) => {
      results.length = 0
      change(mutate)
      try {
        const page = await drivers[i]({ limit: 3, model: 'm', owner_user_id: 'tenant', error_class: 'timeout' })
        const rows = page.logs ?? page.rows
        assert.deepEqual(
          rows.map((r) => r.id),
          [1, 501, 705].map(id),
        )
        assert.deepEqual(page.nextCursor, { createdAt: stamp, id: id(705) })
        assert.equal(page.hasMore, true)
        assert.ok(results.some((r) => !r.wide && r.rows.includes(id(271))))
        if (mutate.startsWith('user_id') || mutate.startsWith('requested_model')) {
          assert.ok(!results.some((r) => r.wide && r.rows.includes(id(271))))
        }
      } finally {
        await query(
          "UPDATE usage_logs SET status=408,error_message='deadline',user_id='tenant',requested_model='m',created_at=$1 WHERE id=$2",
          [stamp, id(271)],
        )
      }
    }),
    { ...options, seed: 186025, numRuns: 12, examples: mutations.flatMap((m) => [0, 1, 2].map((i) => [m, i])) },
  )
})

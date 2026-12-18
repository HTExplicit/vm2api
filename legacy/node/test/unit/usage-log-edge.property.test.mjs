import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'

const stamp = '2031-02-13T00:00:00.000Z'
const id = (n) => String(n).padStart(6, '0')
const options = { seed: 183901, numRuns: 9, includeErrorInReport: true }

async function fixture(t) {
  const { db, pgPool } = await openTestConnections(t, 'edge_scan')
  const query = pgPool.query.bind(pgPool)
  const reads = []
  t.mock.method(pgPool, 'query', async (sql, args) => {
    const { rows } = await query(sql, args)
    if (sql.includes('FROM usage_logs')) reads.push({ sql, args, rows })
    return { rows }
  })
  const view = new UsageLogsView(db, { pgPool, cache: {} })
  await query(
    'INSERT INTO usage_logs(id, request_id, created_at, user_id, model, requested_model, status, error_message) ' +
      "SELECT lpad(i::text,6,'0'), 'r-'||i, $1, 'mine', CASE WHEN i % 2 = 1 THEN 'm' END, 'm', 400, " +
      "'invalid_api_key' FROM generate_series(1,4096) i",
    [stamp],
  )
  await query('ANALYZE usage_logs')
  return { view, query, reads }
}

test('factored rejection tuples keep a single boundary when five to twenty-two messages alternate', async (t) => {
  const { view, query, reads } = await fixture(t)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 5, max: 22 }), fc.boolean(), async (kinds, split) => {
      await query("UPDATE usage_logs SET error_message=$1::text || (id::int % $2) WHERE id >= '002097'", [
        "invalid_api_key ☁ ? ' $2 ",
        kinds,
      ])
      const opts = { limit: kinds - 1, owner_user_id: 'mine', ...(split ? { model: 'm' } : {}) }
      reads.length = 0
      const page = await view.listBatchAsync(opts)
      assert.deepEqual(page, { logs: [], hasMore: true, nextCursor: { id: id(2097), createdAt: stamp } })
      assert.deepEqual(
        reads.map((r) => r.rows.length),
        [kinds, 1],
      )
      const probe = reads[1]
      assert.equal(probe.rows[0].skipped, 2000 - kinds)
      assert.ok(probe.args.length <= 28 + reads[0].args.length + 4)
      assert.ok(!probe.sql.includes('☁'))
      assert.deepEqual(view.listBatch(opts), page)
    }),
    {
      ...options,
      examples: [
        [8, false],
        [22, true],
        [5, false],
      ],
    },
  )
})

test('the first unknown tuple ends PostgreSQL window evaluation near the visible gap', async (t) => {
  const { view, query, reads } = await fixture(t)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 600 }), async (extra) => {
      const gap = id(4096 - 11 - extra)
      await query("UPDATE usage_logs SET error_message='deadline exceeded' WHERE id=$1", [gap])
      try {
        reads.length = 0
        const page = await view.listBatchAsync({ limit: 10 })
        assert.deepEqual(
          page.logs.map((r) => r.id),
          [gap],
        )
        assert.deepEqual(page.nextCursor, { id: id(2097), createdAt: stamp })
        const probe = reads[1]
        assert.equal(probe.rows[0]?.skipped ?? 0, extra)
        const result = await query('EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ' + probe.sql, probe.args)
        const nodes = [result.rows[0]['QUERY PLAN'][0].Plan]
        for (const node of nodes) nodes.push(...(node.Plans ?? []))
        const windows = nodes.filter((node) => node['Node Type'] === 'WindowAgg')
        assert.ok(windows.length > 0)
        for (const node of windows)
          assert.ok(
            node['Actual Rows'] <= extra + 2,
            `window produced ${node['Actual Rows']} rows for a prefix of ${extra}`,
          )
      } finally {
        await query("UPDATE usage_logs SET error_message='invalid_api_key' WHERE id=$1", [gap])
      }
    }),
    { ...options, seed: 183902, numRuns: 6, examples: [[0], [1], [489]] },
  )
})

test('a nullable or unfamiliar tuple never bridges a visible gap across SQLite and PostgreSQL', async (t) => {
  const { view, query } = await fixture(t)
  const local = createFrozenSqliteDatabase(':memory:')
  t.after(() => local.close())
  const sqlite = new UsageLogsView(local)
  const put = local.prepare(
    'INSERT INTO usage_logs(id, request_id, created_at, user_id, status, error_message) VALUES(?,?,?,?,?,?)',
  )
  await query('DELETE FROM usage_logs')
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 5, max: 18 }),
      fc.integer({ min: 0, max: 28 }),
      fc.boolean(),
      async (kinds, extra, empty) => {
        const prefix = kinds + extra
        const material = Array.from({ length: prefix + 17 }, (_, i) => {
          const hidden = i < prefix || (i > prefix && i < prefix + 6)
          const message = hidden ? "invalid_api_key ? ' $4 风 " + (i % kinds) : empty ? '' : null
          return [id(5000 - i), 'req-' + i, stamp, 'mine', 400, message]
        })
        local.exec('DELETE FROM usage_logs')
        await query('DELETE FROM usage_logs')
        for (const row of material) put.run(...row)
        await query(
          'INSERT INTO usage_logs(id,request_id,created_at,user_id,status,error_message) ' +
            'SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::integer[], $6::text[])',
          material[0].map((_, j) => material.map((r) => r[j])),
        )
        const opts = { limit: kinds - 1, user_id: 'mine' }
        const baseline = view.listBatch(opts)
        assert.equal(baseline.logs[0].id, id(5000 - prefix))
        for (const page of [await view.listBatchAsync(opts), sqlite.listBatch(opts)]) {
          assert.deepEqual(
            page.logs.map((r) => r.id),
            baseline.logs.map((r) => r.id),
          )
          assert.deepEqual(page.nextCursor, baseline.nextCursor)
          assert.equal(page.hasMore, baseline.hasMore)
        }
      },
    ),
    {
      ...options,
      seed: 183903,
      examples: [
        [8, 0, true],
        [10, 1, false],
      ],
    },
  )
})

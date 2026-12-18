import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'

const stamp = '2031-02-16T00:00:00.000Z'
const id = (position) => String(3000 - position).padStart(6, '0')
const index = (n) => Array.from({ length: n }, (_, i) => i + 1)
const options = { seed: 186021, numRuns: 9, includeErrorInReport: true }
async function fixture(t) {
  const { db, pgPool } = await openTestConnections(t, 'log_sparse')
  const sync = db._rpc.bind(db)
  const query = pgPool.query.bind(pgPool)
  const reads = []
  function note(sql, rows) {
    if (sql.includes('FROM usage_logs'))
      reads.push({
        count: rows.length,
        wide: rows.length > 0 && 'user_agent' in rows[0],
        skipped: rows[0]?.skipped || 0,
      })
  }
  t.mock.method(db, '_rpc', (op, sql, args) => {
    const result = sync(op, sql, args)
    if (op === 'all') note(sql, result)
    return result
  })
  t.mock.method(pgPool, 'query', async (sql, args) => {
    const result = await query(sql, args)
    note(sql, result.rows)
    return result
  })
  const view = new UsageLogsView(db, { pgPool, cache: {} })
  await query(
    'INSERT INTO usage_logs(id,request_id,created_at,status,model,requested_model,user_id,error_message,user_agent,workspace) ' +
      "SELECT lpad((3000-i)::text,6,'0'),'req-'||i,$1,408,CASE WHEN i%2=0 THEN 'm' END,'m','tenant','deadline'," +
      "repeat('w',2048),'ws-'||i FROM generate_series(1,2020) i",
    [stamp],
  )
  const drivers = [
    (f) => view.listBatch(f),
    (f) => view.listBatchAsync(f),
    (f) => view.listBatch({ ...f, _rawRows: true }),
  ]
  return { query, reads, drivers }
}

test('explicit class filters on dense pages fetch only the requested rows and one lookahead', async (t) => {
  const { reads, drivers } = await fixture(t)
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 100 }),
      fc.nat(1500),
      fc.boolean(),
      fc.boolean(),
      async (limit, start, include, split) => {
        const filters = {
          owner_user_id: 'tenant',
          limit,
          ...(split && { model: 'm' }),
          ...(start && { cursor_id: id(start), cursor_created_at: stamp }),
          ...(include ? { error_class: 'timeout' } : { exclude_error_class: 'transport' }),
        }
        for (const load of drivers) {
          reads.length = 0
          const result = await load(filters)
          assert.deepEqual(
            (result.logs ?? result.rows).map((row) => row.id),
            index(limit).map((n) => id(start + n)),
          )
          assert.deepEqual(result.nextCursor, { id: id(start + limit), createdAt: stamp })
          assert.equal(result.hasMore, true)
          assert.deepEqual(
            reads.map((row) => row.count),
            [limit + 1],
          )
        }
      },
    ),
    {
      ...options,
      examples: [
        [1, 0, true, false],
        [10, 1000, false, true],
        [100, 0, true, true],
      ],
    },
  )
})

test('one visible receipt before a long rejected run keeps its row and the exact budget cursor', async (t) => {
  const { query, reads, drivers } = await fixture(t)
  await query("UPDATE usage_logs SET status=400,error_message='invalid_api_key' WHERE id <> $1", [id(1)])
  await query(
    'INSERT INTO usage_logs(id,request_id,created_at,status,user_id,model) VALUES ' +
      "('002870a','foreign',$1,408,'outside','m'),('002860a','wrong-model',$1,408,'tenant','other')",
    [stamp],
  )
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 100 }),
      fc.boolean(),
      fc.boolean(),
      async (limit, distinct, explicit) => {
        await query(
          "UPDATE usage_logs SET error_message='invalid_api_key' || CASE WHEN $1 THEN id ELSE '' END WHERE status=400",
          [distinct],
        )
        for (const load of drivers) {
          reads.length = 0
          const opts = { limit, model: 'm', owner_user_id: 'tenant', ...(explicit && { error_class: 'timeout' }) }
          const result = await load(opts)
          assert.deepEqual(
            (result.logs ?? result.rows).map((r) => r.id),
            [id(1)],
          )
          assert.deepEqual(result.nextCursor, { id: id(2000), createdAt: stamp })
          assert.equal(result.hasMore, true)
          if (result.rows) assert.equal(result.rows[0].workspace, 'ws-1')
          const wide = reads.filter((r) => r.wide).reduce((sum, r) => sum + r.count, 0)
          assert.ok(wide <= 2 * limit + 1, `${wide} wide rows for limit ${limit}`)
          assert.ok(reads.length <= 4)
          assert.equal(
            reads.reduce((sum, r) => sum + (r.skipped || r.count), 0),
            2000,
          )
          const tail = await load({ ...opts, cursor_id: id(2000), cursor_created_at: stamp })
          assert.deepEqual(tail.logs ?? tail.rows, [])
          assert.equal(tail.hasMore, false)
          assert.equal(tail.nextCursor, null)
        }
      },
    ),
    {
      ...options,
      seed: 186022,
      examples: [
        [1, false, false],
        [1, true, true],
        [10, true, false],
        [40, true, true],
        [100, false, true],
      ],
    },
  )
})

test('a later survivor at either side of the cap is returned once after partial pages', async (t) => {
  const { query, drivers } = await fixture(t)
  const local = createFrozenSqliteDatabase(':memory:')
  t.after(() => local.close())
  const frozen = new UsageLogsView(local)
  const insert = local.prepare(
    "INSERT INTO usage_logs(id,request_id,created_at,status,error_message) VALUES(?,?,?,400,'invalid_api_key')",
  )
  for (const i of index(2020)) insert.run(id(i), 'req-' + i, stamp)
  const change = local.prepare('UPDATE usage_logs SET status=?,error_message=? WHERE id=?')
  await query("UPDATE usage_logs SET status=400,error_message='invalid_api_key'")
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 40 }),
      fc.integer({ min: 2, max: 2020 }),
      fc.boolean(),
      async (limit, gap, include) => {
        const offered = [1, gap]
        const keys = offered.map(id)
        await query("UPDATE usage_logs SET status=408,error_message='deadline' WHERE id=ANY($1::text[])", [keys])
        for (const k of keys) change.run(408, 'deadline', k)
        try {
          for (const load of [...drivers, (f) => frozen.listBatch(f)]) {
            let opts = { limit, ...(include ? { error_class: 'timeout' } : { exclude_error_class: 'auth' }) }
            const found = []
            for (let page = 0; page < 4; page++) {
              const result = await load(opts)
              found.push(...(result.logs ?? result.rows).map((row) => row.id))
              if (!result.hasMore) {
                assert.equal(result.nextCursor, null)
                break
              }
              assert.ok(result.nextCursor && page < 3)
              if (!page) {
                const cursor = limit === 1 && gap <= 2000 ? 1 : 2000
                assert.deepEqual(result.nextCursor, { id: id(cursor), createdAt: stamp })
              }
              opts = { ...opts, cursor_id: result.nextCursor.id, cursor_created_at: stamp }
            }
            assert.deepEqual(found, keys)
          }
        } finally {
          await query("UPDATE usage_logs SET status=400,error_message='invalid_api_key' WHERE id=ANY($1::text[])", [
            keys,
          ])
          for (const k of keys) change.run(400, 'invalid_api_key', k)
        }
      },
    ),
    {
      ...options,
      seed: 186023,
      examples: [
        [1, 2, true],
        [1, 4, false],
        [1, 2000, true],
        [2, 2000, true],
        [1, 2001, false],
        [7, 1999, true],
        [10, 22, false],
      ],
    },
  )
})

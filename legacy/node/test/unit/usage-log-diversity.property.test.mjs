import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'

const stamp = '2031-02-14T00:00:00.000Z'
const key = (n) => String(n).padStart(6, '0')
const options = { seed: 183931, numRuns: 7, includeErrorInReport: true }
const context = [
  'id',
  'created_at',
  'status',
  'error_code',
  'error_message',
  'error_details',
  'final_state',
  'vm_id',
  'via',
].sort()

async function fixture(t) {
  const { db, pgPool } = await openTestConnections(t, 'log_diversity')
  const sync = db._rpc.bind(db)
  const query = pgPool.query.bind(pgPool)
  const reads = []
  function note(sql, rows) {
    if (sql.includes('FROM usage_logs') && rows.length) {
      reads.push({ rows: rows.length, wide: 'user_agent' in rows[0], columns: Object.keys(rows[0]).sort() })
    }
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
  const drivers = [(f) => view.listBatch(f), (f) => view.listBatchAsync(f)]
  await query(
    'INSERT INTO usage_logs (id,request_id,created_at,user_id,model,requested_model,status,error_message,user_agent,workspace) ' +
      "SELECT lpad(i::text,6,'0'),'req-'||i,$1,'mine',CASE WHEN i%2=0 THEN 'm' END,'m',400," +
      "'invalid_api_key '||i, repeat('w',2048), repeat('x',1024) FROM generate_series(1,2020) i",
    [stamp],
  )
  return { view, query, reads, drivers }
}

test('distinct messages scan only classifier fields past the initial display batch', async (t) => {
  const { view, query, reads, drivers } = await fixture(t)
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 22, max: 100 }),
      fc.boolean(),
      fc.integer({ min: 0, max: 2100 }),
      async (limit, split, extra) => {
        const kinds = limit + 1 + extra
        await query("UPDATE usage_logs SET error_message='invalid_api_key ' || (id::int % $1) WHERE id > '000020'", [
          kinds,
        ])
        const opts = { owner_user_id: 'mine', limit, ...(split ? { model: 'm' } : {}) }
        for (const load of [...drivers, (f) => view.listBatch({ ...f, _rawRows: true })]) {
          reads.length = 0
          const first = await load(opts)
          assert.deepEqual(first.logs ?? first.rows, [])
          assert.equal(first.hasMore, true)
          assert.deepEqual(first.nextCursor, { id: key(21), createdAt: stamp })
          assert.equal(
            reads.filter((r) => r.wide).reduce((sum, r) => sum + r.rows, 0),
            limit + 1,
          )
          assert.ok(reads.length <= 3)
          for (const r of reads.filter((r) => !r.wide)) {
            if (!r.columns.includes('skipped')) assert.deepEqual(r.columns, context)
          }
        }
      },
    ),
    {
      ...options,
      examples: [
        [40, false, 0],
        [40, true, 459],
        [40, false, 2000],
        [22, true, 0],
      ],
    },
  )
})

test('multi-field rejection overflow retains the last charged key and does not read wide rejected tails', async (t) => {
  const { query, reads, drivers } = await fixture(t)
  await query(
    "UPDATE usage_logs SET status=408, error_message='deadline '||id, error_code='timeout', " +
      "via='route-' || (id::int % 7), error_details='detail-' || id",
  )
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), async (split, include) => {
      const opts = {
        limit: 10,
        ...(split ? { model: 'm' } : {}),
        ...(include ? { error_class: 'transport' } : { exclude_error_class: 'timeout' }),
      }
      for (const load of drivers) {
        reads.length = 0
        const first = await load(opts)
        assert.deepEqual(first, { logs: [], hasMore: true, nextCursor: { id: key(21), createdAt: stamp } })
        assert.equal(
          reads.filter((r) => r.wide).reduce((sum, r) => sum + r.rows, 0),
          opts.limit + 1,
        )
        for (const r of reads.filter((r) => !r.wide)) assert.deepEqual(r.columns, context)
      }
    }),
    {
      ...options,
      seed: 183932,
      numRuns: 4,
      examples: [
        [false, false],
        [true, true],
      ],
    },
  )
})

test('a novel visible receipt is fetched intact at either side of the budget and can never be skipped', async (t) => {
  const { view, query, drivers } = await fixture(t)
  await query(
    'INSERT INTO request_attempts (request_id,attempt_no,started_at,selection_notes_json) ' +
      "SELECT request_id,1,created_at,'original attempt' FROM usage_logs",
  )
  await query(
    "INSERT INTO usage_logs(id,request_id,created_at,user_id,model,status) VALUES('001221a','foreign',$1,'other','m',200)",
    [stamp],
  )
  const local = createFrozenSqliteDatabase(':memory:')
  t.after(() => local.close())
  const frozen = new UsageLogsView(local)
  const put =
    local.prepare(`INSERT INTO usage_logs(id,request_id,created_at,user_id,model,requested_model,status,error_message,user_agent)
    VALUES(?,?,?,'mine',?,'m',400,?,?)`)
  for (let i = 1; i <= 2020; i++)
    put.run(key(i), 'req-' + i, stamp, i % 2 ? null : 'm', 'invalid_api_key ' + i, 'w'.repeat(2048))
  const change = local.prepare('UPDATE usage_logs SET error_message=? WHERE id=?')
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 42, max: 2019 }), fc.boolean(), async (rank, split) => {
      const id = key(2021 - rank)
      const opts = { owner_user_id: 'mine', limit: 40, ...(split ? { model: 'm' } : {}) }
      const visible = 'deadline exceeded at ' + rank
      await query('UPDATE usage_logs SET error_message=$1 WHERE id=$2', [visible, id])
      change.run(visible, id)
      try {
        for (const load of [...drivers, (f) => frozen.listBatch(f)]) {
          const first = await load(opts)
          assert.deepEqual(
            first.logs.map((row) => row.id),
            rank <= 2000 ? [id] : [],
          )
          assert.equal(first.hasMore, true)
          assert.deepEqual(first.nextCursor, { id: key(21), createdAt: stamp })
          const second = await load({ ...opts, cursor_id: key(21), cursor_created_at: stamp })
          const rows = first.logs.concat(second.logs)
          assert.deepEqual(
            rows.map((row) => [row.id, row.errorClass, row.errorMessage, row.userAgent]),
            [[id, 'timeout', visible, 'w'.repeat(2048)]],
          )
          assert.equal(second.hasMore, false)
          assert.equal(second.nextCursor, null)
        }
        const raw = view.listBatch({
          ...opts,
          _rawRows: true,
          ...(rank > 2000 ? { cursor_id: key(21), cursor_created_at: stamp } : {}),
        })
        assert.equal(raw.rows[0].workspace, 'x'.repeat(1024))
        assert.equal(raw.attempts[0].selection_notes_json, 'original attempt')
      } finally {
        const old = 'invalid_api_key ' + (2021 - rank)
        await query('UPDATE usage_logs SET error_message=$1 WHERE id=$2', [old, id])
        change.run(old, id)
      }
    }),
    {
      ...options,
      seed: 183933,
      numRuns: 9,
      examples: [
        [42, false],
        [43, true],
        [800, true],
        [1999, false],
        [2000, true],
        [2001, true],
      ],
    },
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'

const stamp = '2031-02-11T00:00:00.000Z'
const id = (n) => String(n).padStart(6, '0')
const options = { seed: 183621, numRuns: 15, includeErrorInReport: true }
const watch = (reads, sql, rows) => {
  if (sql.includes('FROM usage_logs') && Array.isArray(rows))
    reads.push({
      count: rows.length,
      skipped: Number(rows[0]?.skipped ?? 0),
      wide: !!rows[0] && 'user_agent' in rows[0],
      columns: Object.keys(rows[0] ?? {}),
    })
  return rows
}

async function fixture(t) {
  const { db, pgPool } = await openTestConnections(t, 'dense_filter')
  const sync = db._rpc.bind(db)
  const query = pgPool.query.bind(pgPool)
  const reads = []
  t.mock.method(db, '_rpc', (operation, sql, args) => watch(reads, sql, sync(operation, sql, args)))
  t.mock.method(pgPool, 'query', async (sql, args) => {
    const result = await query(sql, args)
    watch(reads, sql, result.rows)
    return result
  })
  const view = new UsageLogsView(db, { pgPool, cache: {} })
  const drivers = [(opts) => view.listBatch(opts), (opts) => view.listBatchAsync(opts)]
  async function seed(size, prefix, message = 'invalid_api_key') {
    await query('DELETE FROM usage_logs')
    await query(
      'INSERT INTO usage_logs (id, request_id, created_at, status, model, requested_model, user_id, error_message, user_agent) ' +
        "SELECT lpad(i::text,6,'0'), 'r-' || i, $1, CASE WHEN i > $3 THEN 400 ELSE 200 END, " +
        "CASE WHEN i % 2 = 1 THEN 'm' END, 'm', 'tenant', CASE WHEN i > $3 THEN $4::text END, " +
        "repeat('w',2048) FROM generate_series(1,$2::integer) i",
      [stamp, size, size - prefix, message],
    )
  }
  return { query, reads, drivers, seed }
}

test('repeated muted rows consume the 2000-row budget without loading their display payloads', async (t) => {
  const { seed, reads, drivers } = await fixture(t)
  await seed(2012, 2000)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 100 }), fc.boolean(), async (limit, split) => {
      const opts = { limit, ...(split ? { model: 'm' } : {}), owner_user_id: 'tenant' }
      for (const load of drivers) {
        reads.length = 0
        const first = await load(opts)
        assert.deepEqual(first, { logs: [], hasMore: true, nextCursor: { id: id(13), createdAt: stamp } })
        assert.equal(
          reads.reduce((sum, r) => sum + (r.skipped || r.count), 0),
          2000,
        )
        assert.ok(reads.length <= 4, 'avoid a fifth round trip')
        assert.equal(
          reads.filter((r) => r.wide).reduce((sum, r) => sum + r.count, 0),
          limit + 1,
        )
        for (const r of reads.filter((r) => r.count && !r.wide))
          assert.deepEqual(r.columns.sort(), ['created_at', 'id', 'skipped'])
        const rest = await load({ ...opts, cursor_id: id(13), cursor_created_at: stamp })
        assert.deepEqual(
          rest.logs.map((r) => r.id),
          Array.from({ length: Math.min(12, limit) }, (_, i) => id(12 - i)),
        )
      }
    }),
    {
      ...options,
      numRuns: 7,
      examples: [
        [1, false],
        [100, true],
      ],
    },
  )
})

test('the first changed rejection input ends a run even when later receipts repeat the original failure', async (t) => {
  const { seed, reads, drivers, query } = await fixture(t)
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 11 }),
      fc.integer({ min: 0, max: 140 }),
      fc.constantFrom('vm_id', 'error_message', 'status', 'error_code', 'final_state', 'via'),
      async (limit, extra, key) => {
        const field = {
          vm_id: "vm_id='vm-test'",
          error_message: "error_message='deadline exceeded'",
          status: 'status=200',
          error_code: "error_code='timeout'",
          final_state: "final_state='cancelled'",
          via: 'via=NULL',
        }[key]
        const hidden = (key === 'via' ? 500 : limit + 1) + extra
        await seed(hidden + 14, hidden + 10, key === 'via' ? 'missing credentials' : "invalid_api_key ' ? $4")
        if (key === 'via') await query("UPDATE usage_logs SET status=401, via='api-kernel' WHERE status=400")
        if (key === 'final_state') await query('UPDATE usage_logs SET status=499 WHERE status=400')
        await query('UPDATE usage_logs SET ' + field + " WHERE id='000014'")
        const opts = {
          limit,
          model: 'm',
          user_id: 'tenant',
          ...(key === 'via' ? { exclude_error_class: 'credential' } : {}),
        }
        for (const load of drivers) {
          reads.length = 0
          const first = await load(opts)
          const expected = [14, 4, 3, 2, 1]
          assert.deepEqual(
            first.logs.map((r) => r.id),
            expected.slice(0, limit).map(id),
          )
          assert.ok(reads.reduce((s, r) => s + (r.skipped || r.count), 0) <= 2000)
          assert.equal(reads[0].count, limit + 1)
          assert.equal(reads[1].skipped, hidden - limit - 1)
          assert.equal(first.hasMore, limit < expected.length)
          if (first.hasMore) assert.equal(first.nextCursor.id, id(expected[limit - 1]))
        }
      },
    ),
    {
      ...options,
      examples: ['vm_id', 'error_message', 'status', 'error_code', 'final_state', 'via'].map((key) => [1, 21, key]),
    },
  )
})

test('changing only model identity cannot hide the first genuine mismatch', async (t) => {
  const { seed, query, drivers } = await fixture(t)
  await seed(508, 0)
  await query("UPDATE usage_logs SET model_mismatch=1, upstream_model=CASE WHEN id='000008' THEN 'other' ELSE 'm' END")
  for (const load of drivers) {
    const page = await load({ model_mismatch: true, limit: 1 })
    assert.deepEqual(
      page.logs.map((r) => r.id),
      [id(8)],
    )
    assert.equal(page.hasMore, false)
  }
})

test('SQLite and PostgreSQL agree on tied pages with mixed owners, model branches and a hidden prefix', async (t) => {
  const { seed, query, drivers } = await fixture(t)
  const sqlite = createFrozenSqliteDatabase(':memory:')
  t.after(() => sqlite.close())
  const local = new UsageLogsView(sqlite)
  const put = sqlite.prepare(
    'INSERT INTO usage_logs(id,request_id,created_at,status,model,requested_model,user_id,error_message) VALUES(?,?,?,?,?,?,?,?)',
  )
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 20, max: 200 }), fc.integer({ min: 1, max: 8 }), async (prefix, limit) => {
      const size = prefix + 15
      await seed(size, prefix)
      await query("UPDATE usage_logs SET user_id='other' WHERE id::int % 7 = 0")
      await query("UPDATE usage_logs SET requested_model='other' WHERE id::int % 3 = 0")
      sqlite.exec('DELETE FROM usage_logs')
      const expected = []
      for (let i = 1; i <= size; i++) {
        put.run(
          id(i),
          'r-' + i,
          stamp,
          i > 15 ? 400 : 200,
          i % 2 ? 'm' : null,
          i % 3 ? 'm' : 'other',
          i % 7 ? 'tenant' : 'other',
          i > 15 ? 'invalid_api_key' : null,
        )
        if (i <= 15 && i % 7 && (i % 3 || i % 2)) expected.unshift(id(i))
      }
      for (const load of [...drivers, (opts) => local.listBatch(opts)]) {
        let opts = { limit, owner_user_id: 'tenant', model: 'm' }
        const result = []
        for (let i = 0; i < 16; i++) {
          const page = await load(opts)
          result.push(...page.logs.map((r) => r.id))
          if (!page.hasMore) break
          assert.ok(page.nextCursor && page.nextCursor.id !== opts.cursor_id)
          opts = { ...opts, cursor_created_at: stamp, cursor_id: page.nextCursor.id }
        }
        assert.deepEqual(result, expected)
      }
    }),
    { ...options, numRuns: 8, seed: 183622 },
  )
})

test('compact cursors return a single boundary for mixed rejected messages without disclosing their text', async (t) => {
  const { seed, reads, drivers, query } = await fixture(t)
  await seed(2012, 2000)
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 2, max: 100 }),
      fc.integer({ min: 1, max: 4 }),
      fc.boolean(),
      async (limit, kinds, split) => {
        // The first page must actually contain every template to qualify for the shortcut.
        const size = Math.min(kinds, limit + 1)
        await query('UPDATE usage_logs SET error_message = $1::text || (id::int % $2) WHERE status = 400', [
          "invalid_api_key ' ? $3 🐾 ",
          size,
        ])
        const opts = { limit, ...(split ? { model: 'm' } : {}), owner_user_id: 'tenant' }
        for (const load of drivers) {
          reads.length = 0
          const first = await load(opts)
          assert.deepEqual(first, { logs: [], hasMore: true, nextCursor: { id: id(13), createdAt: stamp } })
          assert.deepEqual(
            reads.map((r) => r.count),
            [limit + 1, 1],
          )
          assert.deepEqual(reads[1].columns.sort(), ['created_at', 'id', 'skipped'])
          assert.equal(reads[1].skipped, 2000 - limit - 1)
          const rest = await load({ ...opts, cursor_id: id(13), cursor_created_at: stamp })
          assert.deepEqual(
            rest.logs.map((r) => r.id),
            Array.from({ length: Math.min(12, limit) }, (_, i) => id(12 - i)),
          )
        }
      },
    ),
    {
      ...options,
      seed: 183811,
      numRuns: 9,
      examples: [
        [2, 3, true],
        [100, 4, false],
        [10, 1, true],
      ],
    },
  )
})

test('compact cursors must stop at a previously unseen combination of known classifier fields', async (t) => {
  const { seed, reads, drivers, query } = await fixture(t)
  await seed(2012, 2000)
  // (408, NULL) and (400, invalid_api_key) are muted. (400, NULL) is visible.
  await query('UPDATE usage_logs SET status=408, error_message=NULL WHERE id::int > 12 AND id::int % 2 = 0')
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 501, max: 2000 }), async (position) => {
      const gap = id(2013 - position)
      await query('UPDATE usage_logs SET status=400, error_message=NULL WHERE id=$1', [gap])
      try {
        for (const load of drivers) {
          reads.length = 0
          const opts = { exclude_error_class: 'timeout,auth', model: 'm', limit: 3 }
          const first = await load(opts)
          assert.deepEqual(
            first.logs.map((r) => r.id),
            [gap],
          )
          assert.equal(first.hasMore, true)
          assert.deepEqual(first.nextCursor, { id: id(13), createdAt: stamp })
          assert.equal(reads[0].count, opts.limit + 1)
          assert.equal(reads[1].count, 1)
          assert.equal(reads[1].skipped, position - 1 - reads[0].count)
          assert.equal(
            reads.reduce((n, r) => n + (r.skipped || r.count), 0),
            2000,
          )
          const next = await load({ ...opts, cursor_id: id(13), cursor_created_at: stamp })
          assert.deepEqual(
            next.logs.map((r) => r.id),
            [id(12), id(11), id(10)],
          )
        }
      } finally {
        await query(
          'UPDATE usage_logs SET status=CASE WHEN id::int % 2 = 0 THEN 408 ELSE 400 END, ' +
            "error_message=CASE WHEN id::int % 2 = 1 THEN 'invalid_api_key' END WHERE id=$1",
          [gap],
        )
      }
    }),
    { ...options, seed: 183812, numRuns: 7, examples: [[501], [502], [1999], [2000]] },
  )
})

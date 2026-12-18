import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const now = Date.UTC(2031, 0, 1)
const at = new Date(now).toISOString()
const key = (n) => String(n).padStart(6, '0')
const cacheWith = (entries) => ({ liveLogs: { listLiveAndRecent: async () => entries } })
const runs = { seed: 183602, numRuns: 18, includeErrorInReport: true }

async function fixture(t) {
  const { db, pgPool } = await openTestConnections(t, 'log_scan')
  const view = new UsageLogsView(db, { pgPool, cache: cacheWith([]) })
  const reads = []
  const rpc = db._rpc.bind(db)
  const query = pgPool.query.bind(pgPool)
  function record(driver, sql, rows) {
    if (/FROM (usage_logs|request_attempts)\b/i.test(sql) && Array.isArray(rows))
      reads.push({
        driver,
        sql,
        count: rows.length,
        visited: Number(rows[0]?.skipped ?? rows.length),
        columns: Object.keys(rows[0] || {}),
      })
  }
  t.mock.method(db, '_rpc', (operation, sql, params) => {
    const result = rpc(operation, sql, params)
    record('sync', sql, result)
    return result
  })
  t.mock.method(pgPool, 'query', async (sql, params) => {
    const result = await query(sql, params)
    record('native', sql, result.rows)
    return result
  })
  async function seed(size, hidden = 0) {
    db.exec('DELETE FROM usage_logs; DELETE FROM request_attempts')
    await query(
      `INSERT INTO usage_logs (id,request_id,created_at,status,model,requested_model,error_message,duration_ms)
      SELECT lpad(i::text,6,'0'), 'r-' || i, $1, CASE WHEN i > $3 THEN 400 ELSE 200 END,
             CASE WHEN i % 2 = 0 THEN 'm' END, 'm', CASE WHEN i > $3 THEN 'invalid_api_key' END, 10
        FROM generate_series(1,$2::integer) i`,
      [at, size, size - hidden],
    )
  }
  return { db, view, query, seed, reads }
}

test('ordinary first and deep pages fetch just the visible rows and one lookahead', async (t) => {
  const { view, reads, seed } = await fixture(t)
  await seed(2400)
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 100 }),
      fc.boolean(),
      fc.integer({ min: 0, max: 2000 }),
      async (limit, split, skip) => {
        const cursor = { cursor_created_at: at, cursor_id: key(2401 - skip) }
        const filters = { limit, ...(split ? { model: 'm' } : {}), ...(skip ? cursor : {}) }
        const expected = Array.from({ length: limit }, (_, i) => key(2400 - skip - i))
        for (const native of [false, true]) {
          reads.length = 0
          const page = native ? await view.listBatchAsync(filters) : view.listBatch(filters)
          assert.deepEqual(
            page.logs.map((r) => r.id),
            expected,
          )
          assert.deepEqual(page.nextCursor, { createdAt: at, id: expected.at(-1) })
          assert.equal(page.hasMore, true)
          const scans = reads.filter((r) => r.sql.includes('FROM usage_logs'))
          assert.deepEqual(
            scans.map((r) => r.count),
            [limit + 1],
          )
          assert.equal(scans[0].driver, native ? 'native' : 'sync')
          if (skip) assert.match(scans[0].sql, /\(created_at, id\)\s*</)
        }
      },
    ),
    {
      ...runs,
      examples: [
        [1, false, 0],
        [10, true, 1800],
        [100, false, 1],
      ],
    },
  )
})

test('fallback scans honor the exact 2000-row budget and never lose a tied receipt', async (t) => {
  const { view, reads, seed } = await fixture(t)
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(0, 1, 2, 15, 499, 500, 999, 1499, 1999, 2000, 2001),
      fc.integer({ min: 1, max: 9 }),
      async (hidden, limit) => {
        await seed(hidden + 14, hidden)
        for (const native of [false, true]) {
          const ids = []
          let filters = { limit, model: 'm' }
          for (let i = 0; i < 17; i++) {
            reads.length = 0
            const page = native ? await view.listBatchAsync(filters) : view.listBatch(filters)
            const visited = reads.filter((r) => r.sql.includes('FROM usage_logs')).reduce((n, r) => n + r.visited, 0)
            assert.ok(visited <= 2000)
            if (i === 0 && hidden >= 2000) {
              assert.equal(visited, 2000)
              assert.deepEqual(page.logs, [])
              assert.deepEqual(page.nextCursor, { createdAt: at, id: key(hidden + 14 - 1999) })
            }
            ids.push(...page.logs.map((row) => row.id))
            if (!page.hasMore) {
              assert.equal(page.nextCursor, null)
              break
            }
            assert.ok(page.nextCursor && page.nextCursor.id !== filters.cursor_id)
            filters = { ...filters, cursor_created_at: at, cursor_id: page.nextCursor.id }
          }
          assert.deepEqual(
            ids,
            Array.from({ length: 14 }, (_, i) => key(14 - i)),
          )
        }
      },
    ),
    {
      ...runs,
      numRuns: 9,
      examples: [
        [2000, 1],
        [1999, 2],
        [1, 3],
        [0, 9],
      ],
    },
  )
})

test('classification summaries omit display-only columns and preserve all cost and timing fields', async (t) => {
  const { db, view, reads } = await fixture(t)
  const sqlite = createFrozenSqliteDatabase(':memory:')
  t.after(() => sqlite.close())
  const local = new UsageLogsView(sqlite)
  const input = fc.record({
    fail: fc.boolean(),
    billed: fc.nat(8),
    tokens: fc.nat(40),
    duration: fc.option(fc.nat(1000)),
    first: fc.option(fc.nat(90)),
    mismatch: fc.boolean(),
  })
  const sample = { fail: true, billed: 5, tokens: 9, duration: 7, first: 2, mismatch: true }
  await fc.assert(
    fc.asyncProperty(fc.array(input, { minLength: 1, maxLength: 20 }), fc.boolean(), async (entries, mismatch) => {
      for (const dbRef of [db, sqlite]) {
        dbRef.exec('DELETE FROM usage_logs')
        const put = dbRef.prepare(`INSERT INTO usage_logs
          (id, created_at, status, error_code, error_message, model_mismatch, model, requested_model, upstream_model,
           input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, cache_creation_5m_tokens,
           cache_creation_1h_tokens, total_cost, actual_cost, duration_ms, first_token_ms, user_agent)
          VALUES (?, ?, ?, ?, ?, ?, 'm', 'm', ?, ?, 3, 5, 7, 2, 3, ?, ?, ?, ?, ?)`)
        entries.forEach((row, i) =>
          put.run(
            key(i),
            at,
            row.fail ? 504 : 200,
            row.fail ? 'timeout' : null,
            row.fail ? 'deadline exceeded' : null,
            1,
            row.mismatch ? 'other' : 'm',
            row.tokens,
            row.billed,
            row.billed / 2,
            row.duration,
            row.first,
            'large'.repeat(800),
          ),
        )
      }
      const filters = mismatch ? { model_mismatch: true } : { error_class: 'timeout' }
      const wanted = entries.filter((row) => (mismatch ? row.mismatch : row.fail))
      const sum = (fn) => wanted.reduce((n, row) => n + fn(row), 0)
      function avg(field) {
        const count = wanted.filter((r) => r[field] != null).length
        return count ? Math.round(sum((r) => r[field] || 0) / count) : null
      }
      const prompt = sum((r) => r.tokens + 12)
      const expected = {
        totalRequests: wanted.length,
        successRequests: sum((r) => Number(!r.fail)),
        errorRequests: sum((r) => Number(r.fail)),
        totalCost: sum((r) => r.billed),
        totalActualCost: sum((r) => r.billed / 2),
        totalTokens: prompt + 3 * wanted.length,
        totalInputTokens: sum((r) => r.tokens),
        totalOutputTokens: 3 * wanted.length,
        totalCacheCreationTokens: 5 * wanted.length,
        totalCacheReadTokens: 7 * wanted.length,
        totalCacheCreation5mTokens: 2 * wanted.length,
        totalCacheCreation1hTokens: 3 * wanted.length,
        cacheHitRate: prompt ? (7 * wanted.length) / prompt : 0,
        avgDurationMs: avg('duration'),
        avgTtftMs: avg('first'),
      }
      reads.length = 0
      assert.deepEqual(view.summary(filters), expected)
      assert.deepEqual(await view.summaryAsync(filters), expected)
      assert.deepEqual(local.summary(filters), expected)
      assert.equal(reads.length, 2)
      for (const read of reads) {
        assert.doesNotMatch(read.sql, /SELECT\s+\*/i)
        assert.ok(!read.columns.includes('user_agent'))
      }
    }),
    {
      ...runs,
      seed: 183603,
      examples: [
        [[sample], false],
        [[sample], true],
      ],
    },
  )
})

test('transaction-local pages and summaries read their own writes and never escape to the pool', async (t) => {
  const { db, view, reads } = await fixture(t)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 7 }), async (count) => {
      db.exec('BEGIN')
      try {
        for (let i = 0; i < count; i++) {
          db.prepare('INSERT INTO usage_logs(id,request_id,created_at,status) VALUES(?,?,?,200)').run(
            key(i),
            'id-' + i,
            at,
          )
        }
        reads.length = 0
        const page = await view.listBatchAsync({ limit: 10 })
        assert.equal(page.logs.length, count)
        assert.deepEqual(
          page.logs.map((r) => r.id),
          view.listBatch().logs.map((r) => r.id),
        )
        assert.equal((await view.summaryAsync()).totalRequests, count)
        assert.equal(
          reads.some((r) => r.driver === 'native'),
          false,
        )
      } finally {
        db.exec('ROLLBACK')
      }
      assert.equal((await view.summaryAsync()).totalRequests, 0)
    }),
    { ...runs, numRuns: 6 },
  )
})

test('live rows that displace stored rows also displace their attempt reads', async (t) => {
  const { view, reads, query, seed } = await fixture(t)
  await seed(20)
  await query(`INSERT INTO request_attempts (request_id, attempt_no, started_at)
    SELECT request_id, 1, created_at FROM usage_logs`)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 10 }), fc.nat(12), async (limit, live) => {
      const entries = Array.from({ length: live }, (_, i) => ({
        request_id: 'live-' + i,
        in_flight: true,
        created_at: new Date(now + i + 1).toISOString(),
      }))
      reads.length = 0
      const page = await view.listBatchAsync({ limit }, { cache: cacheWith(entries), now: now + 100 })
      const visible = Math.max(0, limit - live)
      assert.equal(page.logs.length, limit)
      assert.equal(page.logs.filter((r) => !r.inFlight).length, visible)
      const attempts = reads.filter((r) => r.sql.includes('FROM request_attempts'))
      assert.deepEqual(
        attempts.map((r) => r.count),
        visible ? [visible] : [],
      )
      for (const row of page.logs.filter((r) => !r.inFlight)) assert.equal(row.providerChain.length, 1)
      const next = await view.listBatchAsync(
        { limit, cursor_created_at: page.nextCursor.createdAt, cursor_id: page.nextCursor.id },
        { cache: cacheWith(entries), now: now + 100 },
      )
      assert.deepEqual(
        next.logs.map((r) => r.id),
        Array.from({ length: limit }, (_, i) => key(20 - visible - i)),
      )
    }),
    {
      ...runs,
      seed: 183604,
      examples: [
        [1, 1],
        [8, 3],
        [10, 0],
      ],
    },
  )
})

test('failed-only stays consistent while a prewarm moves from live cache to history', async (t) => {
  const { db, view } = await fixture(t)
  const filter = { failed_only: true, include_muted: true }
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(200, 400, 503), fc.boolean(), async (status, warm) => {
      const final_state = warm ? 'siwc-prewarm' : 'transport_error'
      db.exec('DELETE FROM usage_logs')
      const entry = { request_id: 'sample', created_at: at, status, final_state }
      const cached = await view.listBatchAsync(filter, { cache: cacheWith([entry]), now })
      db.prepare('INSERT INTO usage_logs (id,request_id,created_at,status,final_state) VALUES (?,?,?,?,?)').run(
        'log',
        entry.request_id,
        at,
        status,
        final_state,
      )
      const expected = warm ? [] : ['sample']
      assert.deepEqual(
        view.listBatch(filter).logs.map((r) => r.requestId),
        expected,
      )
      assert.deepEqual(
        cached.logs.map((r) => r.requestId),
        expected,
      )
    }),
    {
      ...runs,
      numRuns: 10,
      examples: [
        [200, true],
        [503, false],
      ],
    },
  )
})

test('a concurrent first page cannot hide a request behind an irrelevant live duplicate', async (t) => {
  const { view } = await fixture(t)
  const entries = [
    { request_id: 'one', created_at: at, status: 200, model: 'other' },
    { request_id: 'one', created_at: at, status: 200, model: 'wanted' },
    { request_id: 'two', created_at: at, status: 200, model: 'wanted' },
  ]
  await fc.assert(
    fc.asyncProperty(fc.shuffledSubarray(entries, { minLength: 3 }), async (recent) => {
      const page = await view.listBatchAsync({ model: 'wanted', limit: 3 }, { cache: cacheWith(recent), now })
      assert.deepEqual(page.logs.map((r) => r.requestId).sort(), ['one', 'two'])
      assert.equal(page.hasMore, false)
    }),
    { ...runs, numRuns: 8 },
  )
})

test('a repeated session below the last winner proves a complete prefix without rescanning history', async (t) => {
  const { db, view, reads, query } = await fixture(t)
  const sqlite = createFrozenSqliteDatabase(':memory:')
  t.after(() => sqlite.close())
  const local = new UsageLogsView(sqlite)
  const put = sqlite.prepare('INSERT INTO usage_logs (id,created_at,outbound_session_id) VALUES(?,?,?)')
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 24 }), fc.boolean(), async (limit, prefix) => {
      db.exec('DELETE FROM usage_logs')
      sqlite.exec('DELETE FROM usage_logs')
      const expected = Array.from({ length: limit }, (_, i) => 'q%' + key(i))
      const times = Array.from({ length: 130 }, (_, i) => new Date(now - i).toISOString())
      const sessions = times.map((_, i) => expected[i % limit])
      await query(
        `INSERT INTO usage_logs (id, created_at, outbound_session_id)
      SELECT i::text, ts, sid FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS u(ts, sid, i)`,
        [times, sessions],
      )
      times.forEach((time, i) => put.run(key(i), time, sessions[i]))
      const opts = { q: prefix ? 'q%' : '', limit }
      reads.length = 0
      assert.deepEqual(view.sessionSuggestions(opts), expected)
      assert.deepEqual(await view.sessionSuggestionsAsync(opts), expected)
      assert.deepEqual(local.sessionSuggestions(opts), expected)
      assert.deepEqual(
        reads.map((r) => r.driver),
        ['sync', 'native'],
      )
      assert.ok(reads.every((r) => r.count <= Math.max(16, 2 * limit + 1)))
    }),
    {
      ...runs,
      seed: 183605,
      numRuns: 12,
      examples: [
        [1, true],
        [20, false],
      ],
    },
  )
})

test('an unseen tie at the edge of a full sample still falls back to one exact result', async (t) => {
  const { db, view, reads, query } = await fixture(t)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 10 }), async (limit) => {
      db.exec('DELETE FROM usage_logs')
      const times = Array.from({ length: 60 }, (_, i) => new Date(now - Math.min(i, limit - 1)).toISOString())
      const ids = times.map((_, i) => 's' + Math.min(i, limit - 1))
      await query(
        `INSERT INTO usage_logs (id, created_at, outbound_session_id)
      SELECT i::text, ts, sid FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS u(ts, sid, i)`,
        [times, ids],
      )
      reads.length = 0
      const got = await view.sessionSuggestionsAsync({ q: 's', limit })
      assert.deepEqual(got, [...new Set(ids)])
      assert.equal(reads.length, 2)
    }),
    { ...runs, seed: 183606, numRuns: 8 },
  )
})

test('one text-only exclusion requires exactly one replacement on a dense page', async (t) => {
  const { view, reads, seed } = await fixture(t)
  await seed(700, 1)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 100 }), async (limit) => {
      for (const native of [true, false]) {
        reads.length = 0
        const page = native ? await view.listBatchAsync({ limit }) : view.listBatch({ limit })
        assert.deepEqual(
          page.logs.map((r) => r.id),
          Array.from({ length: limit }, (_, i) => key(699 - i)),
        )
        assert.deepEqual(page.nextCursor, { createdAt: at, id: key(700 - limit) })
        assert.deepEqual(
          reads.filter((r) => r.sql.includes('FROM usage_logs')).map((r) => r.count),
          [limit + 1, 1],
        )
      }
    }),
    { ...runs, seed: 183607, numRuns: 10, examples: [[1], [100]] },
  )
})

test('alternating and all-distinct messages advance exactly to the budget and resume at the next tied row', async (t) => {
  const { view, reads, seed, query } = await fixture(t)
  await seed(2015, 2000)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 5, max: 70 }), fc.boolean(), async (kinds, split) => {
      await query("UPDATE usage_logs SET error_message='invalid_api_key ' || (id::int % $1)::text WHERE status=400", [
        kinds,
      ])
      const opts = { limit: 40, ...(split ? { model: 'm' } : {}) }
      for (const load of [(f) => view.listBatch(f), (f) => view.listBatchAsync(f)]) {
        reads.length = 0
        const first = await load(opts)
        assert.deepEqual(first, { logs: [], hasMore: true, nextCursor: { id: key(16), createdAt: at } })
        assert.equal(
          reads.reduce((sum, read) => sum + read.visited, 0),
          2000,
        )
        if (kinds >= 41) assert.ok(reads.every((r) => !r.columns.includes('skipped')))
        else
          assert.deepEqual(
            reads.map((r) => r.count),
            [41, 1],
          )
        const next = await load({ ...opts, cursor_id: key(16), cursor_created_at: at })
        assert.deepEqual(
          next.logs.map((r) => r.id),
          Array.from({ length: 15 }, (_, i) => key(15 - i)),
        )
      }
    }),
    {
      ...runs,
      seed: 183814,
      numRuns: 4,
      examples: [
        [5, true],
        [10, false],
        [22, true],
        [23, false],
        [35, true],
        [40, false],
        [41, true],
        [60, false],
      ],
    },
  )
})

test('the display fast path preserves raw enrichment and never suppresses a late failure or cancellation', async (t) => {
  const { view, seed, query } = await fixture(t)
  await seed(9)
  const inputs = fc.tuple(
    fc.constantFrom(null, 200, 201, 299, 400, 499, 504),
    fc.constantFrom(null, 'verified', 'transport_error', 'cancelled', 'incomplete'),
    fc.constantFrom(null, '', 'client_aborted', 'timeout', 'upstream_error'),
  )
  await fc.assert(
    fc.asyncProperty(inputs, async ([status, state, code]) => {
      await query('UPDATE usage_logs SET status=$1, final_state=$2, error_code=$3 WHERE id=$4', [
        status,
        state,
        code,
        key(9),
      ])
      const opts = { limit: 3, include_muted: true }
      const raw = view.listBatch({ ...opts, _rawRows: true })
      const sync = view.listBatch(opts)
      const native = await view.listBatchAsync(opts)
      const expected = raw.rows.map((row) => {
        for (const column of ['error_class', 'error_owner', 'error_label']) assert.ok(Object.hasOwn(row, column))
        return [
          row.id,
          row.error_class,
          row.error_owner,
          row.error_label,
          row.error_code || null,
          row.final_state ?? null,
        ]
      })
      for (const page of [sync, native]) {
        assert.deepEqual(
          page.logs.map((r) => [r.id, r.errorClass, r.errorOwner, r.errorLabel, r.errorCode, r.finalState]),
          expected,
        )
        assert.deepEqual(page.nextCursor, raw.nextCursor)
      }
    }),
    {
      ...runs,
      seed: 183815,
      numRuns: 24,
      examples: [
        [[200, 'transport_error', null]],
        [[200, null, 'client_aborted']],
        [[200, null, null]],
        [[null, null, null]],
        [[200, null, 'timeout']],
      ],
    },
  )
})

test('repeated single-field values beyond the scalar budget use one membership list and keep the first gap', async (t) => {
  const { view, reads, seed, query } = await fixture(t)
  const local = createFrozenSqliteDatabase(':memory:')
  t.after(() => local.close())
  const frozen = new UsageLogsView(local)
  const insert = local.prepare(
    'INSERT INTO usage_logs(id,request_id,created_at,status,error_message) VALUES(?,?,?,400,?)',
  )
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 23, max: 98 }), fc.boolean(), async (kinds, gap) => {
      const limit = kinds + 1
      const visibleId = key(20)
      const size = 2020
      const message = (i) => (gap && i === 20 ? null : 'invalid_api_key \',? $1 你好 " \\' + (i % kinds))
      await seed(size, size)
      const texts = Array.from({ length: size }, (_, i) => message(i + 1))
      await query(
        'UPDATE usage_logs l SET error_message=m.message FROM unnest($1::text[]) WITH ORDINALITY AS m(message,pos) WHERE l.id::int=m.pos',
        [texts],
      )
      local.exec('DELETE FROM usage_logs')
      for (let i = 1; i <= size; i++) insert.run(key(i), 'r-' + i, at, message(i))
      const opts = { limit }
      for (const load of [(f) => view.listBatch(f), (f) => view.listBatchAsync(f), (f) => frozen.listBatch(f)]) {
        reads.length = 0
        const first = await load(opts)
        assert.deepEqual(first, { logs: [], hasMore: true, nextCursor: { id: key(21), createdAt: at } })
        if (reads.length) {
          assert.deepEqual(
            reads.map((r) => r.count),
            [limit + 1, 1],
          )
          assert.equal(reads[1].visited, 2000 - limit - 1)
          assert.ok(!reads[1].sql.includes('你好'))
        }
        const rest = await load({ ...opts, cursor_id: key(21), cursor_created_at: at })
        assert.deepEqual(
          rest.logs.map((r) => r.id),
          gap ? [visibleId] : [],
        )
        assert.equal(rest.hasMore, false)
      }
    }),
    {
      ...runs,
      seed: 183917,
      numRuns: 6,
      examples: [
        [23, true],
        [40, false],
        [98, true],
      ],
    },
  )
})

test('nullable single-field membership and integer status codes stop at an unseen receipt', async (t) => {
  const { view, seed, query } = await fixture(t)
  const local = createFrozenSqliteDatabase(':memory:')
  t.after(() => local.close())
  const frozen = new UsageLogsView(local)
  const insert = local.prepare(
    'INSERT INTO usage_logs(id,request_id,created_at,status,error_message) VALUES(?,?,?,?,?)',
  )
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 55 }), async (numeric, extra) => {
      // All non-gap rows are timeouts, including the NULL message when status is 408.
      const size = 510 + extra
      const data = Array.from({ length: size }, (_, i) => {
        const gap = i === 4
        if (numeric) return [gap ? 400 : i % 2 ? 408 : 504, null]
        return [408, gap ? 'proxy error' : i % 2 ? null : 'timed out']
      })
      await seed(size, size)
      await query(
        'UPDATE usage_logs l SET status=m.status,error_message=m.message FROM ' +
          'unnest($1::integer[],$2::text[]) WITH ORDINALITY AS m(status,message,pos) WHERE l.id::int=m.pos',
        [data.map((r) => r[0]), data.map((r) => r[1])],
      )
      local.exec('DELETE FROM usage_logs')
      data.forEach((r, i) => insert.run(key(i + 1), 'r-' + (i + 1), at, ...r))
      const opts = { limit: 3, exclude_error_class: 'timeout' }
      for (const page of [view.listBatch(opts), await view.listBatchAsync(opts), frozen.listBatch(opts)]) {
        assert.deepEqual(
          page.logs.map((r) => r.id),
          [key(5)],
        )
        assert.equal(page.hasMore, false)
      }
    }),
    {
      ...runs,
      seed: 183918,
      numRuns: 5,
      examples: [
        [true, 1],
        [false, 20],
      ],
    },
  )
})

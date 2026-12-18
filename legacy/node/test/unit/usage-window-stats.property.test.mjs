import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const when = (minute) => new Date(Date.UTC(2026, 6, 4, 23, 58) + minute * 60_000).toISOString()
const since = when(0)
const until = when(12)

function expected(samples, owner) {
  const minutes = new Map()
  let total = 0,
    requests = 0
  for (const [minute, tokens, user, warm] of samples) {
    if (warm || minute < 0 || minute > 12 || (owner && owner !== user)) continue
    const bucket = minutes.get(minute) ?? { requests: 0, tokens: 0 }
    bucket.requests++
    bucket.tokens += tokens + 6
    minutes.set(minute, bucket)
    total += tokens + 6
    requests++
  }
  const last = minutes.get(Math.max(...minutes.keys()))
  const rates = (key, sum) => ({
    current: (last?.[key] ?? 0) / 60,
    peak: Math.max(0, ...Array.from(minutes.values(), (bucket) => bucket[key])) / 60,
    avg: sum / 720,
  })
  return { requests, qps: rates('requests', requests), tps: rates('tokens', total) }
}

test('window counts, models and minute rates ignore prewarming across both databases and tenant scopes', async (t) => {
  const { db, pgPool } = await openTestConnections(t, 'stats_window')
  const store = new RequestLogStore({ db, pgPool, cache: {} })
  const sqlite = createFrozenSqliteDatabase(':memory:')
  t.after(() => sqlite.close())
  const frozen = new UsageLogsRepo(sqlite)
  const sample = fc.tuple(
    fc.integer({ min: -2, max: 14 }),
    fc.integer({ min: -15, max: 1_000 }),
    fc.constantFrom('a', 'b'),
    fc.boolean(),
  )
  await fc.assert(
    fc.asyncProperty(
      fc.array(sample, { maxLength: 20 }),
      fc.constantFrom(null, 'a', 'b'),
      async (samples, owner_user_id) => {
        db.exec('DELETE FROM usage_logs')
        sqlite.exec('DELETE FROM usage_logs')
        for (const [id, [minute, input_tokens, user_id, warm]] of samples.entries()) {
          const row = {
            id: String(id),
            request_id: 'r' + id,
            created_at: when(minute),
            model: warm ? 'warm' : 'visible',
            user_id,
            status: 200,
            final_state: warm ? 'siwc-prewarm' : 'verified',
            input_tokens,
            output_tokens: 3,
            cache_read_tokens: 2,
            cache_creation_tokens: 1,
            first_token_ms: 10,
            duration_ms: 30,
          }
          store.repo.insertSummary(row)
          // The frozen schema predates some writer-only columns.
          const fields = Object.keys(row)
          sqlite
            .prepare(`INSERT INTO usage_logs (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`)
            .run(...Object.values(row))
        }
        const opts = { since, until, owner_user_id }
        const reference = expected(samples, owner_user_id)
        const native = await store.windowStatsAsync({ ...opts, useCache: false })
        for (const result of [store.windowStats(opts), frozen.windowStats(opts), native]) {
          const { requests, qps, tps, by_model } = result
          assert.deepEqual({ requests, qps, tps }, reference)
          assert.equal(result.success, requests)
          assert.equal(result.duration.samples, requests)
          assert.equal(result.ttft.samples, requests)
          assert.deepEqual(
            by_model.map((r) => [r.model, r.requests]),
            requests ? [['visible', requests]] : [],
          )
        }
      },
    ),
    {
      seed: 201845,
      numRuns: 32,
      examples: [
        [[[0, 0, 'a', true]], null],
        [
          [
            [0, 700, 'a', false],
            [1, 0, 'a', false],
            [1, 1, 'a', false],
            [12, 4, 'a', false],
          ],
          'a',
        ],
        [[[4, -15, 'b', false]], 'b'],
        [[], null],
      ],
    },
  )
})

test('window rates transfer at most one minute for a long sparse series, with independent peaks', async (t) => {
  const { db, pgPool } = await openTestConnections(t, 'stats_volume')
  const store = new RequestLogStore({ db, pgPool, cache: {} })
  await pgPool.query(`INSERT INTO usage_logs (id,created_at,status,model,input_tokens)
    SELECT i::text,to_char(timestamp '2026-01-01' + i * interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        200, 'm', CASE WHEN i = 1 THEN 900 ELSE 1 END FROM generate_series(1,4096) i`)
  const counts = []
  const query = pgPool.query.bind(pgPool)
  t.mock.method(pgPool, 'query', async (sql, params) => {
    const result = await query(sql, params)
    if (/AS minute\b/i.test(sql)) counts.push(result.rows.length)
    return result
  })
  const stats = await store.windowStatsAsync({ useCache: false })
  assert.equal(stats.requests, 4096)
  assert.equal(stats.tps.current, 1 / 60)
  assert.equal(stats.tps.peak, 15)
  assert.deepEqual(counts, [1])
})

test('native attempt bounds are inclusive and only receipt matching gets the one-hour padding', async (t) => {
  const { db, pgPool } = await openTestConnections(t, 'stats_scope')
  const store = new RequestLogStore({ db, pgPool, cache: {} })
  const at = (delta) => new Date(Date.parse(since) + delta).toISOString()
  const hour = 3_600_000
  const fixtures = [
    [0, -hour, 'a', 'session_hit'],
    [0, -hour - 1, 'a', 'session_hit'],
    [0, hour, 'a', 'tier_ranked'],
    [0, hour + 1, 'a', 'tier_ranked'],
    [1, 0, 'a', 'session_hit'],
    [-1, 0, 'a', 'session_hit'],
    [0, 0, 'b', 'tier_ranked'],
  ]
  for (const [i, [start, receipt, owner, reason]] of fixtures.entries()) {
    await pgPool.query(
      'INSERT INTO request_attempts (request_id, attempt_no, started_at, selection_reason) VALUES ($1,1,$2,$3)',
      [String(i), at(start), reason],
    )
    await pgPool.query(
      'INSERT INTO usage_logs (id, request_id, created_at, user_id, status) VALUES ($1,$1,$2,$3,200)',
      [String(i), at(receipt), owner],
    )
  }
  for (const owner of [null, 'a', 'b', 'empty']) {
    for (const left of [null, 0]) {
      for (const right of [null, 0]) {
        const window = await store.windowStatsAsync({
          since: left == null ? null : since,
          until: right == null ? null : since,
          owner_user_id: owner,
          useCache: false,
        })
        const inside = (ms, padding = 0) => (left == null || ms >= -padding) && (right == null || ms <= padding)
        const rows = fixtures.filter(
          ([start, receipt, user]) => inside(start) && (!owner || (user === owner && inside(receipt, hour))),
        )
        const hits = rows.filter((r) => r[3] === 'session_hit').length
        assert.deepEqual(window.sticky, {
          hits,
          selections: rows.length,
          rate: rows.length ? hits / rows.length : null,
        })
        assert.equal(
          window.requests,
          fixtures.filter(([, ms, user]) => inside(ms) && (!owner || owner === user)).length,
        )
      }
    }
  }
})

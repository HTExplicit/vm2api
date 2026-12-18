import assert from 'node:assert/strict'
import test from 'node:test'
import { getTestPgUrl, openTestDatabase } from '../lib/pg-test-db.mjs'
import { runRetentionCleanupAsync } from '../../src/lib/db/pg/pg-log-writer.mjs'

const pgOnly = { skip: !getTestPgUrl() }
const old = '2029-01-01T00:00:00.000Z'
const cutoff = '2030-01-01T00:00:00.000Z'
const fresh = '2031-01-01T00:00:00.000Z'
const options = { usageCutoff: cutoff, debugCutoff: cutoff, now: Date.parse(fresh) }

async function open(t) {
  const db = await openTestDatabase({ prefix: 'log_retention' })
  t.after(() => db.close())
  await db.pgPool.query('UPDATE usage_dashboard_aggregation_watermark SET last_aggregated_at = $1 WHERE id = 1', [fresh])
  await db.pgPool.query(
    "INSERT INTO settings (key, value, updated_at) VALUES ('dashboard_rollup_v2_watermark', $1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    [JSON.stringify(fresh), fresh],
  )
  return db.pgPool
}

test('one cleanup batch keeps fresh rows at the same tuple position in another table', pgOnly, async (t) => {
  const pool = await open(t)
  const tables = ['usage_logs', 'request_log_debug', 'request_attempts']
  for (const table of tables) await pool.query(`CREATE TABLE ${table}_child () INHERITS (${table})`)
  for (const olderInChild of [false, true]) {
    for (const bySize of [false, true]) {
      await pool.query('TRUNCATE usage_logs, request_log_debug, request_attempts, account_lifetime_usage_archive')
      for (const expired of [true, false]) {
        const suffix = expired === olderInChild ? '_child' : ''
        const id = expired ? 'old' : 'live'
        const args = [id, expired ? old : fresh]
        await pool.query(
          `INSERT INTO usage_logs${suffix}(id, request_id, created_at, usage_account_id, total_cost)
          VALUES ($1, $1, $2, $1, 1)`,
          args,
        )
        await pool.query(
          `INSERT INTO request_log_debug${suffix}(request_id, ts, record_json) VALUES ($1, $2, '1234')`,
          args,
        )
        await pool.query(
          `INSERT INTO request_attempts${suffix}(request_id, attempt_no, started_at) VALUES ($1, 1, $2)`,
          args,
        )
      }
      for (const table of tables) {
        const { rows } = await pool.query(`SELECT count(DISTINCT ctid)::int AS positions,
          count(DISTINCT tableoid)::int AS relations FROM ${table}`)
        assert.deepEqual(rows[0], { positions: 1, relations: 2 })
      }
      const result = await runRetentionCleanupAsync(pool, {
        ...options,
        debugCutoff: bySize ? old : cutoff,
        maxBytes: bySize ? 4 : 0,
        batchSize: 1,
        maxBatches: 1,
      })
      assert.deepEqual(
        [result.usage_logs, result.request_attempts, result.debug_by_age, result.debug_by_size],
        [1, 1, bySize ? 0 : 1, bySize ? 1 : 0],
      )
      for (const table of tables) {
        assert.deepEqual((await pool.query(`SELECT request_id FROM ${table}`)).rows, [{ request_id: 'live' }])
      }
      assert.deepEqual((await pool.query('SELECT account_id, total_cost FROM account_lifetime_usage_archive')).rows, [
        { account_id: 'old', total_cost: 1 },
      ])
    }
  }
})

test('one size batch removes only the oldest part exceeding the UTF-8 byte budget', pgOnly, async (t) => {
  const pool = await open(t)
  const payloads = ['', 'aa', '中🌙']
  const histories = payloads.flatMap((first) =>
    payloads.flatMap((second) => payloads.map((third) => [first, second, third])),
  )
  for (const records of histories) {
    for (const maxBytes of [1, 2, 7]) {
      for (const batchSize of [1, 3]) {
        await pool.query('TRUNCATE request_log_debug')
        await pool.query(
          `INSERT INTO request_log_debug(request_id, ts, record_json)
          SELECT id::text, $1, payload FROM unnest($2::text[]) WITH ORDINALITY AS r(payload, id)`,
          [fresh, records],
        )
        let total = records.reduce((sum, record) => sum + Buffer.byteLength(record), 0)
        let removed = 0
        while (total > maxBytes && removed < batchSize) {
          total -= Buffer.byteLength(records[removed])
          removed++
        }
        const result = await runRetentionCleanupAsync(pool, { ...options, maxBytes, batchSize, maxBatches: 1 })
        assert.equal(result.debug_by_size, removed, JSON.stringify({ records, maxBytes, batchSize }))
        const { rows } = await pool.query('SELECT request_id FROM request_log_debug ORDER BY request_id')
        assert.deepEqual(
          rows.map((row) => row.request_id),
          ['1', '2', '3'].slice(removed),
        )
      }
    }
  }
})

test('a later committed change to retained bytes is visible to the next size batch', pgOnly, async (t) => {
  const pool = await open(t)
  await pool.query(
    `INSERT INTO request_log_debug(request_id, ts, record_json)
    VALUES ('a',$1,'aaaa'), ('b',$1,'bbbb'), ('c',$1,'cccc')`,
    [fresh],
  )
  let shrunk = false
  const runner = {
    async query(sql, params) {
      const result = await pool.query(sql, params)
      if (!shrunk && sql.includes('DELETE FROM request_log_debug') && Number(result.rows[0]?.deleted_count) === 1) {
        shrunk = true
        await pool.query("UPDATE request_log_debug SET record_json='' WHERE request_id='c'")
      }
      return result
    },
  }
  const result = await runRetentionCleanupAsync(runner, { ...options, maxBytes: 4, batchSize: 1, advisoryLock: false })
  assert.ok(shrunk)
  assert.equal(result.debug_by_size, 1)
  assert.deepEqual((await pool.query('SELECT request_id FROM request_log_debug ORDER BY request_id')).rows, [
    { request_id: 'b' },
    { request_id: 'c' },
  ])
})

test(
  'a receipt, its lifetime charge, and its prune boundary commit together and survive retries',
  pgOnly,
  async (t) => {
    const pool = await open(t)
    await pool.query(
      `INSERT INTO usage_logs(id, created_at, usage_account_id, total_cost, input_tokens)
    VALUES ('a',$1,'owner',0.25,4), ('b',$1,'owner',0.25,4)`,
      [old],
    )
    const config = { ...options, batchSize: 1, maxBatches: 1 }
    const balance = async () =>
      (
        await pool.query(`SELECT
    (SELECT count(*)::int FROM usage_logs) AS live,
    (SELECT COALESCE(sum(total_cost), 0) FROM account_lifetime_usage_archive) AS cost,
    (SELECT COALESCE(sum(total_tokens), 0)::int FROM account_lifetime_usage_archive) AS tokens,
    (SELECT value FROM settings WHERE key='usage_logs_pruned_through') AS boundary`)
      ).rows[0]
    await pool.query("ALTER TABLE settings ADD CONSTRAINT hold_boundary CHECK (key <> 'usage_logs_pruned_through')")
    await assert.rejects(runRetentionCleanupAsync(pool, config), { code: '23514' })
    assert.deepEqual(await balance(), { live: 2, cost: 0, tokens: 0, boundary: null })
    await pool.query('ALTER TABLE settings DROP CONSTRAINT hold_boundary')
    assert.equal((await runRetentionCleanupAsync(pool, config)).usage_logs, 1)
    assert.deepEqual(await balance(), { live: 1, cost: 0.25, tokens: 4, boundary: JSON.stringify(cutoff) })
    const earlier = '2029-06-01T00:00:00.000Z'
    assert.equal((await runRetentionCleanupAsync(pool, { ...config, usageCutoff: earlier })).usage_logs, 1)
    assert.equal((await runRetentionCleanupAsync(pool, { ...config, usageCutoff: fresh })).usage_logs, 0)
    assert.deepEqual(await balance(), { live: 0, cost: 0.5, tokens: 8, boundary: JSON.stringify(cutoff) })
  },
)

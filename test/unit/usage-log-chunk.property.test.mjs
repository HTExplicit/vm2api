import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

test('a short or empty classifier chunk ends at the same row for raw and displayed pages', async (t) => {
  const { db, pgPool } = await openTestConnections(t, 'log_chunk')
  const view = new UsageLogsView(db, { pgPool, cache: {} })
  const stamp = '2031-02-15T00:00:00.000Z'
  const id = (i) => String(3000 - i).padStart(6, '0')
  await pgPool.query(
    'INSERT INTO usage_logs(id,request_id,created_at,status,error_message,user_id,model,requested_model,workspace) ' +
      "SELECT lpad((3000-i)::text,6,'0'),'req-'||i,$1,400,'invalid_api_key '||i,'mine'," +
      "CASE WHEN i%2=0 THEN 'm' END,'m','ws-'||i FROM generate_series(1,1100) i",
    [stamp],
  )
  await pgPool.query(
    'INSERT INTO usage_logs(id,request_id,created_at,status,user_id,model) VALUES ' +
      "('002459a','other',$1,400,'other','m'),('002459b','filtered',$1,200,'mine','m')",
    [stamp],
  )
  const base = { owner_user_id: 'mine', model: 'm', errors_only: true, limit: 40 }
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 41, max: 1100 }), fc.boolean(), async (size, visible) => {
      const rank = Math.min(size, 545)
      const start = 1100 - size
      const opts = { ...base, cursor_id: id(start), cursor_created_at: stamp }
      const key = id(start + rank)
      if (visible) await pgPool.query("UPDATE usage_logs SET error_message='deadline exceeded' WHERE id=$1", [key])
      try {
        const expected = visible ? [key] : []
        const display = view.listBatch(opts)
        assert.deepEqual(
          display.logs.map((r) => r.id),
          expected,
        )
        assert.equal(display.hasMore, false)
        assert.equal(display.nextCursor, null)
        // The async live overlay marks every stored row explicitly as settled.
        assert.deepEqual(await view.listBatchAsync(opts), {
          ...display,
          logs: display.logs.map((row) => ({ ...row, inFlight: false, in_flight: false })),
        })
        const raw = view.listBatch({ ...opts, _rawRows: true })
        assert.deepEqual(
          raw.rows.map((r) => r.workspace),
          visible ? ['ws-' + (start + rank)] : [],
        )
        assert.equal(raw.nextCursor, null)
      } finally {
        if (visible)
          await pgPool.query("UPDATE usage_logs SET error_message='invalid_api_key '||$1::int WHERE id=$2", [
            start + rank,
            key,
          ])
      }
    }),
    {
      seed: 183936,
      includeErrorInReport: true,
      numRuns: 9,
      examples: [41, 42, 540, 541, 542, 543, 1100].flatMap((n) => [
        [n, true],
        [n, false],
      ]),
    },
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const now = Date.UTC(2031, 0, 1)
const empty = async () => ({ logs: [], hasMore: false, nextCursor: null })

test('live-only ownership follows active key IDs on the frozen SQLite schema and both PostgreSQL readers', async (t) => {
  const local = createFrozenSqliteDatabase(':memory:')
  t.after(() => local.close())
  const { db, pgPool } = await openTestConnections(t, 'live_readers')
  const readers = [new UsageLogsView(local), new UsageLogsView(db), new UsageLogsView(db, { pgPool })]
  const records = fc.array(
    fc.record({
      owner: fc.constantFrom('A', 'B', null),
      removed: fc.boolean(),
      direct: fc.constantFrom('A', 'B', null),
      suffix: fc.constantFrom('simple', '问号?', 'a,b', '🌷', '$1', "q'"),
    }),
    { minLength: 1, maxLength: 14 },
  )
  const one = { owner: 'A', removed: false, direct: null, suffix: 'simple' }
  await fc.assert(
    fc.asyncProperty(records, async (input) => {
      const ids = input.map((r, i) => i + '-' + r.suffix)
      for (const conn of [local, db]) {
        conn.exec('DELETE FROM api_keys')
        const insert = conn.prepare('INSERT INTO api_keys (id, name, key, user_id, deleted_at) VALUES (?,?,?,?,?)')
        input.forEach((r, i) =>
          insert.run(ids[i], ids[i], 'fixture-' + i, r.owner, r.removed ? new Date(now).toISOString() : null),
        )
      }
      const entries = input.map((r, i) => ({
        request_id: 'r' + i,
        api_key_id: ids[i],
        user_id: r.direct,
        in_flight: true,
        created_at: new Date(now - i).toISOString(),
        session_id: 'session' + i,
      }))
      const cache = { liveLogs: { listLiveAndRecent: async () => entries } }
      for (const owner of ['A', 'B']) {
        const expected = entries.filter(
          (entry, i) => entry.user_id === owner || (input[i].owner === owner && !input[i].removed),
        )
        for (const view of readers) {
          const page = await view.listBatchAsync({ owner_user_id: owner }, { baseLoader: empty, cache, now })
          assert.deepEqual(
            page.logs.map((r) => r.requestId),
            expected.map((r) => r.request_id),
          )
        }
      }
    }),
    {
      seed: 183813,
      numRuns: 14,
      includeErrorInReport: true,
      examples: [[[one]], [[one, { ...one, removed: true }, { ...one, owner: 'B' }]]],
    },
  )
})

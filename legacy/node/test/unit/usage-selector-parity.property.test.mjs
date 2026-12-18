import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const stamp = '2031-02-13T00:00:00.000Z'
const options = { seed: 183910, numRuns: 12, includeErrorInReport: true }
const absent = fc.array(fc.constantFrom(null, ''), { minLength: 1, maxLength: 4 })

function frozen(t) {
  const local = createFrozenSqliteDatabase(':memory:')
  t.after(() => local.close())
  return local
}

function populate(db, withAccounts = false) {
  const put = db.prepare(`INSERT INTO usage_logs(id,request_id,created_at,status,session_id,outbound_session_id,
    user_id,account_id,final_account_id,model,requested_model,path) VALUES (?,?,?,200,?,?,?,?,?,?,?,?)`)
  for (const [i, sid, outbound] of [
    [1, 'match', 'out'],
    [2, 'in', 'match'],
    [3, 'in', 'out'],
    [4, 'match', 'match'],
  ]) {
    const account = withAccounts ? (i === 3 ? 'other' : 'chosen') : null
    put.run(
      'log-' + i,
      'r-' + i,
      stamp,
      sid,
      outbound,
      i === 4 ? 'other' : 'tenant',
      i === 2 ? null : account,
      i === 2 ? account : null,
      i === 1 ? 'm' : 'alt',
      'm',
      '/query',
    )
  }
}

async function assertSelection(view, filters, ids) {
  const sync = view.listBatch(filters)
  const native = await view.listBatchAsync(filters)
  assert.deepEqual(
    sync.logs.map((r) => r.id),
    ids,
  )
  assert.deepEqual(
    native.logs.map((r) => r.id),
    ids,
  )
  assert.deepEqual(native.nextCursor, sync.nextCursor)
  assert.equal(view.summary(filters).totalRequests, ids.length)
  assert.equal((await view.summaryAsync(filters)).totalRequests, ids.length)
  const exported = view.exportRows(filters)
  assert.equal(exported.total, ids.length)
  assert.deepEqual(
    exported.items.map((r) => r.id),
    ids,
  )
}

for (const backend of ['sqlite', 'postgres']) {
  test(backend + ' rejects empty explicit session selectors without shifting later filters', async (t) => {
    const { db, pgPool } = backend === 'sqlite' ? { db: frozen(t) } : await openTestConnections(t, 'empty_selector')
    populate(db)
    const cache = {
      liveLogs: {
        listLiveAndRecent: async () => [
          { request_id: 'live', session_id: 'match', user_id: 'tenant', created_at: stamp, in_flight: true },
        ],
      },
    }
    const view = new UsageLogsView(db, { pgPool, cache })
    await fc.assert(
      fc.asyncProperty(absent, fc.boolean(), async (empty, split) => {
        const filters = {
          session_ids: empty,
          session_id: 'match',
          user_id: 'tenant',
          ...(split ? { model: 'm', q: 'query', status_code: 200 } : {}),
        }
        await assertSelection(view, filters, [])
      }),
      {
        ...options,
        examples: [
          [[''], false],
          [[null, ''], true],
        ],
      },
    )
  })
}

test('frozen history can resolve ordinary account names without an endpoint binding', async (t) => {
  const db = frozen(t)
  populate(db, true)
  db.exec("INSERT INTO accounts(id,name) VALUES ('chosen','First')")
  const view = new UsageLogsView(db, { cache: {} })
  await fc.assert(
    fc.asyncProperty(fc.constantFrom('First', '收据 2', 'example.invalid', 'new name'), async (name) => {
      db.prepare("UPDATE accounts SET name=? WHERE id='chosen'").run(name)
      const filters = { account_id: 'chosen', user_id: 'tenant', model: 'm', q: 'query' }
      const expected = [
        ['log-2', name],
        ['log-1', name],
      ]
      for (const page of [view.listBatch(filters), await view.listBatchAsync(filters)]) {
        assert.deepEqual(
          page.logs.map((r) => [r.id, r.providerName]),
          expected,
        )
      }
    }),
    { ...options, seed: 183911, numRuns: 5 },
  )
})

test('inbound and outbound session matches respect later model, account, status and text binds', async (t) => {
  const { db, pgPool } = await openTestConnections(t, 'selector_order')
  populate(db, true)
  const view = new UsageLogsView(db, { pgPool, cache: {} })
  await fc.assert(
    fc.asyncProperty(absent, fc.boolean(), fc.boolean(), fc.boolean(), async (empty, several, account, miss) => {
      const session_ids = [...empty, 'match', 'match', ...(several ? ["x' ? $4"] : [])]
      const filters = {
        session_ids,
        user_id: 'tenant',
        ...(account ? { account_id: 'chosen' } : {}),
        model: 'm',
        status_code: 200,
        q: miss ? 'absent' : 'QUERY',
      }
      await assertSelection(view, filters, miss ? [] : ['log-2', 'log-1'])
    }),
    { ...options, seed: 183912, numRuns: 16 },
  )
  await assertSelection(view, { session_ids: [], user_id: 'tenant' }, ['log-3', 'log-2', 'log-1'])
  await assertSelection(view, { session_ids: [], session_id: 'match', user_id: 'tenant' }, ['log-2', 'log-1'])
})

test('a live retry belongs to the selected source only during its own request lifetime on both engines', async (t) => {
  const local = frozen(t)
  const { db, pgPool } = await openTestConnections(t, 'live_history')
  const readers = [new UsageLogsView(local), new UsageLogsView(db), new UsageLogsView(db, { pgPool })]
  const now = Date.parse(stamp)
  const request = "req ? $4, ' 天"
  const cache = {
    liveLogs: {
      listLiveAndRecent: async () => [
        {
          request_id: request,
          source_account_id: 'other',
          user_id: 'tenant',
          duration_ms: 2000,
          created_at: stamp,
          status: 200,
        },
        {
          request_id: 'direct',
          source_account_id: 'chosen',
          user_id: 'tenant',
          created_at: new Date(now - 5).toISOString(),
          status: 200,
        },
        { request_id: 'foreign', source_account_id: 'chosen', user_id: 'other', created_at: stamp, status: 200 },
      ],
    },
  }
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(-3001, -3000, -2999, 0, 999, 1000, 1001), fc.boolean(), async (shift, same) => {
      for (const conn of [local, db]) {
        conn.exec('DELETE FROM request_attempts')
        conn
          .prepare('INSERT INTO request_attempts(request_id,attempt_no,started_at,source_account_id) VALUES(?,1,?,?)')
          .run(request, new Date(now + shift).toISOString(), same ? 'chosen' : 'other')
      }
      const expected = same && shift >= -3000 && shift <= 1000 ? [request, 'direct'] : ['direct']
      for (const view of readers) {
        const page = await view.listBatchAsync({ owner_user_id: 'tenant', source_account_id: 'chosen' }, { cache, now })
        assert.deepEqual(
          page.logs.map((r) => r.requestId),
          expected,
        )
      }
    }),
    {
      ...options,
      seed: 183913,
      examples: [
        [0, true],
        [-3000, true],
        [1000, true],
        [-3001, true],
        [1001, true],
      ],
    },
  )
})

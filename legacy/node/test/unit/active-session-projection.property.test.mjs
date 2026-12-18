import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { getPgPool } from '../../src/lib/db/database.mjs'
import { getTestPgUrl, openTestDatabase } from '../lib/pg-test-db.mjs'
import { EntityCache, MultiTierCacheClient } from '../../src/lib/cache/index.mjs'
import { UsageLogsView, loadOwnerKeyIdsAsync } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { LiveLogCache } from '../../src/lib/cache/live-log-cache.mjs'

function testView(name, run) {
  test('postgres ' + name, { skip: !getTestPgUrl() }, async (t) => {
    const fixture = await openTestDatabase({ prefix: 'active_projection', global: true })
    t.after(() => fixture.close())
    await run(fixture.db)
  })
}

const now = Date.parse('2030-01-03T00:00:00Z')
const emptySessions = async () => ({ minutes: 1, total: 0, oneOffTotal: 0, sessions: [] })
const emptyLogs = async () => ({ logs: [], hasMore: false, nextCursor: null })
const iso = (ms) => new Date(ms).toISOString()

testView('active sessions resolve names only for the latest request of each visible live conversation', async (db) => {
  const entry = fc.record({
    group: fc.integer({ min: 0, max: 8 }),
    age: fc.integer({ min: 0, max: 50 }),
  })
  await fc.assert(
    fc.asyncProperty(
      fc.array(entry, { minLength: 1, maxLength: 40 }),
      fc.integer({ min: 1, max: 6 }),
      async (input, limit) => {
        const entries = input.map(({ group, age }, i) => ({
          request_id: 'r' + i,
          session_id: 's' + group,
          in_flight: true,
          started_at: now - age,
          user_id: 'u' + i,
          api_key_id: 'k' + i,
          model: 'm' + i,
          vm_id: 'old-vm',
          account_id: 'old-account',
          _live: { vm_id: 'v' + i, account_id: 'a' + i },
        }))
        const fetched = new Map()
        const cache = {
          liveLogs: { listLiveAndRecent: async () => entries },
          entity: {
            async getEntityNames(table, ids) {
              fetched.set(table, [...(fetched.get(table) ?? []), ...ids])
              return new Map(ids.map((id) => [id, table + '/' + id]))
            },
          },
        }
        const result = await new UsageLogsView(db, { cache }).activeSessionsAsync(
          { minutes: 1, limit, now },
          { baseLoader: emptySessions, cache },
        )
        const groups = new Map()
        for (const row of entries) {
          if (!groups.has(row.session_id)) groups.set(row.session_id, [])
          groups.get(row.session_id).push(row)
        }
        // Among equal start times within a conversation, the later observation wins.
        // Across conversations, equal recency retains first-observed group order.
        const latest = (rows) => rows.reduce((a, b) => (a.started_at > b.started_at ? a : b))
        const page = [...groups.values()].sort((a, b) => latest(b).started_at - latest(a).started_at).slice(0, limit)
        const winners = page.map(latest)
        assert.equal(result.total, groups.size)
        assert.equal(result.oneOffTotal, 0)
        assert.deepEqual(
          result.sessions.map((s) => [
            s.sessionId,
            s.requests,
            s.inflightCount,
            s.firstAt,
            s.lastAt,
            s.lastDurationMs,
            s.userName,
            s.keyName,
            s.vmId,
            s.providerName,
            s.model,
          ]),
          page.map((rows, i) => {
            const row = winners[i]
            return [
              row.session_id,
              rows.length,
              rows.length,
              iso(Math.min(...rows.map((r) => r.started_at))),
              iso(row.started_at),
              now - row.started_at,
              'users/' + row.user_id,
              'api_keys/' + row.api_key_id,
              row._live.vm_id,
              'accounts/' + row._live.account_id,
              row.model,
            ]
          }),
        )
        for (const [table, ids] of [
          ['users', winners.map((r) => r.user_id)],
          ['api_keys', winners.map((r) => r.api_key_id)],
          ['vms', winners.map((r) => r._live.vm_id)],
          ['accounts', winners.map((r) => r._live.account_id)],
        ]) {
          assert.deepEqual((fetched.get(table) ?? []).toSorted(), ids.toSorted(), 'visible identifiers for ' + table)
        }
      },
    ),
    {
      seed: 796302,
      numRuns: 32,
      examples: [
        [
          [
            { group: 1, age: 1 },
            { group: 1, age: 0 },
          ],
          1,
        ],
        [
          [
            { group: 2, age: 1 },
            { group: 1, age: 0 },
          ],
          1,
        ],
      ],
      includeErrorInReport: true,
    },
  )
})

testView('one live log page expands the session selector once, including exact comma-containing IDs', async (db) => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 3, max: 36 }),
      fc.constantFrom('session_id', 'outbound_session_id', 'session_key'),
      async (length, field) => {
        const entries = Array.from({ length }, (_, i) => ({
          request_id: 'r' + i,
          [field]: ['a,b', 'a', 'b', 'missing'][i % 4],
          created_at: iso(now - i),
          in_flight: true,
        }))
        const cache = { liveLogs: { listLiveAndRecent: async () => entries } }
        let expansions = 0
        const selector = {
          toString() {
            expansions++
            return 'a,b'
          },
        }
        const result = await new UsageLogsView(db, { cache }).listBatchAsync(
          { session_id: selector, include_muted: true, limit: 100 },
          { cache, now, baseLoader: emptyLogs },
        )
        assert.deepEqual(
          result.logs.map((r) => r.requestId),
          entries.filter((_, i) => i % 4 !== 3).map((r) => r.request_id),
        )
        assert.equal(expansions, 1, 'a page has one immutable session selection')
      },
    ),
    { seed: 622107, numRuns: 23, includeErrorInReport: true },
  )
})

testView(
  'a live conversation below the stored page retains its history and excludes future observations',
  async (db) => {
    const put = db.prepare(`INSERT INTO usage_logs
    (id,created_at,outbound_session_id,session_id,user_id,input_tokens,has_tools) VALUES (?,?,?,?,?,?,1)`)
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 256 }), fc.constantFrom(0, now), async (tokens, at) => {
        db.exec('DELETE FROM usage_logs')
        put.run('older', iso(at - 400), 'old-out', 'older', 'mine', tokens)
        put.run('newer', iso(at - 200), 'new-out', 'newer', 'mine', 3)
        put.run('future', iso(at + 1), 'out-future', 'future', 'mine', 1300)
        put.run('private', iso(at - 10), 'out-foreign', 'foreign', 'other', 900)
        const cache = {
          liveLogs: {
            listLiveAndRecent: async () => [
              { request_id: 'live-old', in_flight: true, session_id: 'older', user_id: 'mine', started_at: at },
              {
                request_id: 'live-future',
                in_flight: true,
                session_id: 'not-yet',
                user_id: 'mine',
                started_at: at + 1,
              },
            ],
          },
        }
        const view = new UsageLogsView(db, { cache })
        const filters = { owner_user_id: 'mine', minutes: 1, now: at, limit: 1, bypass: true }
        assert.deepEqual(
          view.activeSessions(filters).sessions.map((s) => s.sessionId),
          ['newer'],
        )
        const result = await view.activeSessionsAsync(filters, { cache })
        assert.equal(result.total, 2)
        assert.deepEqual(
          result.sessions.map((s) => [s.sessionId, s.totalTokens, s.requests, s.inflightCount, s.lastAt]),
          [['older', tokens, 1, 1, iso(at)]],
        )
      }),
      { seed: 757518, numRuns: 10, examples: [[7, 0]], includeErrorInReport: true },
    )
  },
)

testView('explicit outbound aliases preserve the same opaque IDs on stored and live log pages', async (db) => {
  const put = db.prepare('INSERT INTO usage_logs(id,request_id,created_at,outbound_session_id) VALUES(?,?,?,?)')
  const ids = ['a', 'b', 'a,b', ' a ', ' d,e ', '观察']
  await fc.assert(
    fc.asyncProperty(fc.uniqueArray(fc.constantFrom(...ids), { minLength: 1 }), async (wanted) => {
      db.exec('DELETE FROM usage_logs')
      const entries = ids.map((id, i) => {
        put.run('d' + i, 'stored' + i, iso(now - i), id)
        return { request_id: 'live' + i, outbound_session_id: id, created_at: iso(now - i), in_flight: true }
      })
      const cache = { liveLogs: { listLiveAndRecent: async () => entries } }
      const view = new UsageLogsView(db, { cache })
      const filters = { session_ids: wanted, session_id: 'unused', include_muted: true, limit: 100 }
      const page = await view.listBatchAsync(filters, { cache, now })
      const expected = ids.flatMap((id, i) => (wanted.includes(id) ? ['stored' + i, 'live' + i] : []))
      assert.deepEqual(page.logs.map((r) => r.requestId).sort(), expected.sort())
    }),
    { seed: 803211, numRuns: 15, examples: [[['a,b']], [[' a ']]], includeErrorInReport: true },
  )
})

testView(
  'fork 25216f59f keeps sent and reported model names distinct throughout the recent-to-stored transition',
  async (db) => {
    const put = db.prepare(
      'INSERT INTO usage_logs(id,request_id,created_at,sent_model,upstream_response_model) VALUES(?,?,?,?,?)',
    )
    const model = fc.constantFrom(null, '', 'model-A', 'model-a', 'tier/high', '模型')
    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(model, model), { minLength: 1, maxLength: 12 }), async (pairs) => {
        db.exec('DELETE FROM usage_logs')
        const at = Date.now()
        const cache = { liveLogs: new LiveLogCache(null) }
        const view = new UsageLogsView(db, { cache })
        for (const [i, [sent, reported]] of pairs.entries()) {
          await cache.liveLogs.finishRequest('r' + i, {
            id: 'd' + i,
            created_at: iso(at - i),
            completed_at: at,
            sent_model: sent,
            upstream_response_model: reported,
            status: 200,
          })
        }
        const observed = pairs.map(([sent, reported], i) => ['r' + i, sent, reported])
        const mismatch = observed.filter(([, a, b]) => a && b && a !== b)
        const fields = (page) => page.logs.map((r) => [r.requestId, r.sentModel, r.actualResponseModel])
        const read = (flagged) =>
          view.listBatchAsync({ include_muted: true, response_model_mismatch: flagged }, { cache, now: at })
        assert.deepEqual(fields(await read(false)), observed)
        assert.deepEqual(fields(await read(true)), mismatch)
        pairs.forEach(([a, b], i) => put.run('d' + i, 'r' + i, iso(at - i), a, b))
        assert.deepEqual(fields(await read(false)), observed)
        assert.deepEqual(fields(await read(true)), mismatch)
      }),
      {
        seed: 2521659,
        numRuns: 18,
        examples: [
          [
            [
              ['model-A', 'model-A'],
              ['model-A', 'model-a'],
              [null, 'model-a'],
            ],
          ],
        ],
        includeErrorInReport: true,
      },
    )
  },
)

testView(
  'the source filter agrees before and after a receipt is stored, including only attempts in its lifetime',
  async (db) => {
    const put =
      db.prepare(`INSERT INTO usage_logs(id,request_id,created_at,status,user_id,duration_ms,source_account_id)
    VALUES(?,?,?,200,'mine',2000,?)`)
    const attempt = db.prepare(
      'INSERT INTO request_attempts(request_id,attempt_no,started_at,source_account_id) VALUES(?,1,?,?)',
    )
    const source = fc.constantFrom(null, 'A', 'B')
    const row = fc.record({ direct: source, retry: source, shift: fc.constantFrom(-4000, -2990, -10, 990, 2000) })
    await fc.assert(
      fc.asyncProperty(fc.array(row, { minLength: 1, maxLength: 12 }), async (rows) => {
        const at = Date.now()
        db.exec('DELETE FROM usage_logs; DELETE FROM request_attempts')
        const cache = { liveLogs: new LiveLogCache(null) }
        const view = new UsageLogsView(db, { cache })
        for (const [i, r] of rows.entries()) {
          const end = at - i
          await cache.liveLogs.finishRequest('r' + i, {
            id: 'd' + i,
            created_at: iso(end),
            completed_at: at,
            status: 200,
            user_id: 'mine',
            duration_ms: 2000,
            source_account_id: r.direct,
            source_vm_id: 'v' + i,
            source_email: 'f' + i + '@example.invalid',
          })
          if (r.retry) attempt.run('r' + i, iso(end + r.shift), r.retry)
        }
        const expected = rows.flatMap((r, i) =>
          r.direct === 'A' || (r.retry === 'A' && r.shift >= -3000 && r.shift <= 1000) ? ['r' + i] : [],
        )
        const filters = { owner_user_id: 'mine', source_account_id: 'A', include_muted: true }
        const live = (await view.listBatchAsync(filters, { cache, now: at })).logs
        assert.deepEqual(
          live.map((r) => r.requestId),
          expected,
        )
        live.forEach((r) => {
          const i = Number(r.requestId.slice(1))
          assert.deepEqual(
            [r.sourceAccountId, r.sourceVmId, r.sourceEmail],
            [rows[i].direct, 'v' + i, 'f' + i + '@example.invalid'],
          )
        })
        rows.forEach((r, i) => put.run('d' + i, 'r' + i, iso(at - i), r.direct))
        assert.deepEqual(
          view.listBatch(filters).logs.map((r) => r.requestId),
          expected,
        )
        assert.deepEqual(
          (await view.listBatchAsync(filters, { cache, now: at })).logs.map((r) => r.requestId),
          expected,
        )
      }),
      {
        seed: 514188,
        numRuns: 18,
        examples: [
          [[{ direct: 'B', retry: null, shift: 0 }]],
          [
            [
              { direct: 'B', retry: 'A', shift: -4000 },
              { direct: 'B', retry: 'A', shift: -10 },
            ],
          ],
        ],
        includeErrorInReport: true,
      },
    )
  },
)

testView('the source attempt window includes both clock boundaries before and after persistence', async (db) => {
  const putReceipt = db.prepare(`INSERT INTO usage_logs(id, request_id, created_at, user_id, duration_ms, status)
    VALUES('receipt', 'request', ?, 'mine', ?, 200)`)
  const putAttempt = db.prepare(`INSERT INTO request_attempts(request_id, attempt_no, started_at, source_account_id)
    VALUES('request', 1, ?, 'selected')`)
  let recent = []
  const cache = { liveLogs: { listLiveAndRecent: async () => recent } }
  const view = new UsageLogsView(db, { cache })
  const filters = { owner_user_id: 'mine', source_account_id: 'selected', include_muted: true }
  const baseDay = fc.constantFrom(Date.UTC(2025, 0, 1), Date.UTC(2000, 1, 29), 0)
  const durationMs = fc.option(fc.integer({ min: 0, max: 86_400_000 }), { nil: null })
  await fc.assert(
    fc.asyncProperty(
      baseDay,
      fc.integer({ min: 0, max: 999 }),
      durationMs,
      fc.boolean(),
      fc.integer({ min: -1, max: 1 }),
      async (day, offset, duration, lower, adjustment) => {
        const end = day + offset
        const start = end + (lower ? -(duration ?? 86_400_000) - 1000 : 1000) + adjustment
        const matches = start <= end + 1000 && (duration === null || start >= end - duration - 1000)
        const expected = matches ? ['request'] : []
        db.exec('DELETE FROM usage_logs; DELETE FROM request_attempts')
        putAttempt.run(iso(start))
        recent = [{ request_id: 'request', user_id: 'mine', created_at: iso(end), duration_ms: duration, status: 200 }]
        const readPage = async () =>
          (await view.listBatchAsync(filters, { cache, now: end })).logs.map((r) => r.requestId)
        assert.deepEqual(await readPage(), expected, 'recent receipt')
        putReceipt.run(iso(end), duration)
        recent = []
        assert.deepEqual(
          view.listBatch(filters).logs.map((r) => r.requestId),
          expected,
          'stored receipt',
        )
        assert.deepEqual(await readPage(), expected, 'stored async page')
        const options = view.filterOptions({ owner_user_id: 'mine' }).sourceAccounts.map((account) => account.id)
        assert.deepEqual(options, matches ? ['selected'] : [], 'source dropdown')
      },
    ),
    {
      seed: 460901,
      numRuns: 32,
      examples: [
        [Date.UTC(2025, 0, 1), 1, 2000, true, 0],
        [Date.UTC(2025, 0, 1), 4, 2000, false, 0],
        [0, 0, null, true, -1],
      ],
    },
  )
})

testView('active and archived source filters require a matching request and observation interval', async (db) => {
  const cache = { liveLogs: new LiveLogCache(null) }
  const view = new UsageLogsView(db, { cache })
  const at = Date.now()
  await cache.liveLogs.startRequest('running', { started_at: at - 8000, user_id: 'mine', source_account_id: 'other' })
  const sql = 'INSERT INTO request_attempts(request_id,attempt_no,started_at,source_account_id) VALUES(?,1,?,?)'
  db.prepare(sql).run('running', iso(at - 1000), 'selected')
  const filters = { source_account_id: 'selected', owner_user_id: 'mine', include_muted: true }
  assert.deepEqual(
    (await view.listBatchAsync(filters, { cache, now: at })).logs.map((r) => r.requestId),
    ['running'],
  )
  db.prepare('UPDATE request_attempts SET started_at = ? WHERE request_id = ?').run(iso(at - 11000), 'running')
  assert.deepEqual((await view.listBatchAsync(filters, { cache, now: at })).logs, [])

  const summary = {
    id: 'archive',
    request_id: 'archive',
    user_id: 'mine',
    source_account_id: 'other',
    created_at: iso(at),
    duration_ms: 2000,
    status: 200,
  }
  const archived = { ...filters, request_id: 'archive' }
  const persist =
    db.prepare(`INSERT INTO refusal_evidence_logs(request_id,summary_json,attempts_json,created_at,updated_at)
    VALUES('archive',?,?,?,?)`)
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom(-4000, -2990, -10, 990, 2000),
      async (sameId, source, delta) => {
        db.exec('DELETE FROM refusal_evidence_logs')
        const attempts = [
          {
            request_id: sameId ? 'archive' : 'older',
            source_account_id: source ? 'selected' : 'other',
            started_at: iso(at + delta),
          },
        ]
        persist.run(JSON.stringify(summary), JSON.stringify(attempts), iso(at), iso(at))
        const expected = sameId && source && delta >= -3000 && delta <= 1000 ? ['archive'] : []
        assert.deepEqual(
          view.listBatch(archived).logs.map((r) => r.requestId),
          expected,
        )
        assert.deepEqual(
          (await view.listBatchAsync(archived, { cache, now: at })).logs.map((r) => r.requestId),
          expected,
        )
      },
    ),
    {
      seed: 618441,
      numRuns: 15,
      examples: [
        [true, true, -10],
        [false, true, -10],
      ],
      includeErrorInReport: true,
    },
  )
})

testView('tenant log reads resolve only the candidate key IDs and preserve each ownership path', async (db) => {
  db.exec(`INSERT INTO users(id,email,username,password_hash) VALUES
    ('A','a@example.test','tenant-a','fixture'), ('B','b@example.test','tenant-b','fixture')`)
  const insert = db.prepare('INSERT INTO api_keys(id, name, key, user_id, deleted_at) VALUES (?,?,?,?,?)')
  for (const [id, owner, retired] of [
    ['mine', 'A', false],
    ['other', 'B', false],
    ['old', 'A', true],
    ['spare', 'A', false],
  ]) {
    insert.run(id, id, 'fixture-' + id, owner, retired ? iso(now) : null)
  }
  const cases = fc.record({
    direct: fc.constantFrom('none', 'user_id', 'owner_user_id', 'vm_owner_user_id'),
    key: fc.constantFrom('mine', 'other', 'old', 'not-a-key', null),
    inflight: fc.boolean(),
  })
  const view = new UsageLogsView(db)
  const client = new MultiTierCacheClient({ redisConfig: null, cacheConfig: { enabled: true } })
  const entity = new EntityCache(client)
  await fc.assert(
    fc.asyncProperty(
      fc.array(cases, { minLength: 1, maxLength: 14 }),
      fc.boolean(),
      fc.boolean(),
      async (records, reassigned, warm) => {
        db.prepare("UPDATE api_keys SET user_id = ? WHERE id = 'mine'").run(reassigned ? 'B' : 'A')
        const entries = records.map(({ direct, key, inflight }, i) => ({
          request_id: 'entry-' + i,
          session_id: 'session-' + i,
          api_key_id: key,
          created_at: iso(now - i),
          in_flight: inflight,
          status: inflight ? null : 200,
          ...(direct === 'none' ? {} : { [direct]: 'A' }),
        }))
        await entity.invalidateNames('api_keys')
        const cache = { client, liveLogs: { listLiveAndRecent: async () => entries } }
        if (warm) await loadOwnerKeyIdsAsync(db, 'A', { cache })
        const opts = { owner_user_id: 'A', include_muted: true, limit: 50, now }
        const visible = entries.filter(
          (e, i) => records[i].direct !== 'none' || (e.api_key_id === 'mine' && !reassigned),
        )
        const page = await view.listBatchAsync(opts, { cache, now, baseLoader: emptyLogs })
        assert.deepEqual(page.logs.map((row) => row.requestId).sort(), visible.map((row) => row.request_id).sort())
        const overview = await view.overviewAsync(opts, { cache, baseLoader: async () => ({}) })
        const active = visible.filter((e) => e.in_flight)
        assert.equal(overview.inflightCount, active.length)
        const sessions = await view.activeSessionsAsync(opts, { cache, baseLoader: emptySessions })
        assert.deepEqual(
          sessions.sessions.map((row) => row.sessionId).sort(),
          active.map((row) => row.session_id).sort(),
        )
        // The complete set must still include an owned key never mentioned by any live row.
        assert.deepEqual(
          await loadOwnerKeyIdsAsync(db, 'A', { cache }),
          new Set(reassigned ? ['spare'] : ['mine', 'spare']),
        )
      },
    ),
    {
      seed: 14823,
      numRuns: 32,
      examples: [
        [
          [
            { direct: 'none', key: 'mine', inflight: true },
            { direct: 'none', key: 'other', inflight: true },
            { direct: 'vm_owner_user_id', key: 'old', inflight: false },
          ],
          false,
          false,
        ],
        [[{ direct: 'none', key: 'mine', inflight: true }], true, true],
      ],
    },
  )
})

testView('a late owner lookup cannot restore a revoked key to subsequent log pages', async (db) => {
  db.exec(`INSERT INTO users(id,email,username,password_hash) VALUES
    ('before','before@example.test','before','fixture'), ('after','after@example.test','after','fixture')`)
  db.exec("INSERT INTO api_keys(id,name,key,user_id) VALUES ('moving','moving','fixture-moving','before')")
  const client = new MultiTierCacheClient({ redisConfig: null, cacheConfig: { enabled: true } })
  const entity = new EntityCache(client)
  const cache = {
    client,
    liveLogs: {
      listLiveAndRecent: async () => [
        { request_id: 'live', api_key_id: 'moving', created_at: iso(now), in_flight: true },
      ],
    },
  }
  const view = new UsageLogsView(db, { cache })
  const page = async (owner) =>
    (
      await view.listBatchAsync({ owner_user_id: owner, include_muted: true }, { cache, now, baseLoader: emptyLogs })
    ).logs.map((row) => row.requestId)
  const pool = getPgPool()
  const original = pool.query
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let reads = 0
  pool.query = async function (sql, ...args) {
    const result = await original.call(this, sql, ...args)
    if (/^SELECT id FROM api_keys WHERE user_id/.test(sql) && ++reads === 1) {
      started.resolve()
      await resume.promise
    }
    return result
  }
  const pending = page('before')
  try {
    await Promise.race([started.promise, pending.then(() => assert.fail('expected an owner query'))])
    db.prepare("UPDATE api_keys SET user_id = 'after' WHERE id = 'moving'").run()
    await entity.invalidateNames('api_keys')
    assert.deepEqual(await page('before'), [])
    assert.deepEqual(await page('after'), ['live'])
    resume.resolve()
    assert.deepEqual(await pending, ['live'])
    assert.deepEqual(await page('before'), [])
    assert.deepEqual(await page('after'), ['live'])
    assert.equal(reads, 3, 'each tenant reuses the lookup made after invalidation')
  } finally {
    resume.resolve()
    await pending.catch(() => {})
    pool.query = original
  }
})

test('a custom live page loader without a database handle preserves direct ownership', async () => {
  const cache = {
    client: new MultiTierCacheClient({ redisConfig: null, cacheConfig: { enabled: true } }),
    liveLogs: {
      listLiveAndRecent: async () => [
        { request_id: 'direct', user_id: 'owner', created_at: iso(now), in_flight: true },
        { request_id: 'key', api_key_id: 'candidate', created_at: iso(now - 1), in_flight: true },
      ],
    },
    entity: { getEntityNames: async () => new Map() },
  }
  const view = new UsageLogsView(null, { cache })
  const filters = { owner_user_id: 'owner', include_muted: true }
  const load = async (pgPool) =>
    (await view.listBatchAsync(filters, { now, cache, pgPool, baseLoader: emptyLogs })).logs.map((r) => r.requestId)
  assert.deepEqual(await load(null), ['direct'])
  const reader = (rows) => ({
    async query(sql) {
      assert.match(sql, /^SELECT id FROM api_keys WHERE user_id/)
      return { rows }
    },
  })
  const withKey = reader([{ id: 'candidate' }])
  const withoutKey = reader([])
  for (let pass = 0; pass < 2; pass++) {
    assert.deepEqual(await load(withKey), ['direct', 'key'])
    assert.deepEqual(await load(withoutKey), ['direct'])
  }
})

test('session counts are loaded only for stored rows or a possible history expansion', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 30 }), fc.boolean(), fc.boolean(), async (length, stored, expand) => {
      const entries = Array.from({ length }, (_, i) => ({
        request_id: 'r' + i,
        session_id: 's' + (i % 3),
        in_flight: true,
        started_at: now - i,
      }))
      let calls = 0
      const cache = {
        liveLogs: {
          listLiveAndRecent: async () => entries,
          async getActiveSessionCounts(ids) {
            calls++
            assert.ok(ids.includes('s0'))
            return new Map([['s0', 100]])
          },
        },
      }
      const history = [{ sessionId: 's0', requests: 2, lastAt: iso(now - 100) }]
      const baseLoader = async (opts) => ({
        sessions: stored || (expand && opts._includeSessionIds) ? history : [],
        total: stored || expand ? 1 : 0,
        oneOffTotal: 0,
      })
      const view = new UsageLogsView(null, { cache })
      const page = await view.activeSessionsAsync({ now, limit: 3 }, { baseLoader, cache })
      assert.equal(calls, Number(stored || expand))
      const first = page.sessions.find((row) => row.sessionId === 's0')
      assert.equal(first.inflightCount, stored || expand ? 100 : Math.ceil(length / 3))
      assert.equal(first.inProgress, true)
      assert.equal(page.total, Math.min(3, length))
    }),
    {
      seed: 183816,
      numRuns: 20,
      includeErrorInReport: true,
      examples: [
        [1, false, false],
        [10, false, true],
        [8, true, false],
      ],
    },
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { getTestPgUrl, openTestDatabase } from '../lib/pg-test-db.mjs'
import { getCacheRuntime } from '../../src/lib/cache/index.mjs'
import { lookupNames, lookupNamesAsync, UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'

async function open(t) {
  const fixture = await openTestDatabase({ prefix: 'suggestions' })
  t.after(() => fixture.close())
  return fixture
}

const timestamp = (n) => new Date(Date.UTC(2030, 0, 1) + n).toISOString()
const runs = (seed, numRuns) => ({ seed, numRuns, includeErrorInReport: true })

test('fork 7f73d02b5 shows the account endpoint name without inventing a VM identity', {
  skip: !getTestPgUrl(),
}, async (t) => {
  const { db } = await open(t)
  db.exec(
    "INSERT INTO api_endpoints (id,name,base_url,kind,created_at,updated_at) VALUES ('ep','fixture','http://fixture.invalid','openai','2030','2030')",
  )
  db.exec(
    "INSERT INTO api_endpoint_keys (id,endpoint_id,api_key,source_account_id,created_at) VALUES ('bound','ep','fixture','acct','2030'),('plain','ep','fixture2','','2030')",
  )
  const put = db.prepare(
    'INSERT INTO usage_logs(id, request_id, created_at, account_id, final_account_id, status, via) VALUES (?, ?, ?, ?, ?, 200, ?)',
  )
  const view = new UsageLogsView(db)
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 1000 }), fc.boolean(), (number, final) => {
      const name = '日志端点 ' + number
      db.prepare("UPDATE api_endpoints SET name=? WHERE id='ep'").run(name)
      db.exec('DELETE FROM usage_logs')
      for (const [i, id] of ['bound', 'plain'].entries())
        put.run(id, id, timestamp(i), final ? null : id, final ? id : null, 'api-kernel')
      const logs = view.listBatch({ include_muted: true }).logs
      assert.deepEqual(
        logs.map((r) => [r.accountId, r.providerName, r.vmId]),
        [
          ['plain', 'plain', null],
          ['bound', name, null],
        ],
        'account endpoint display preserves identity',
      )
    }),
    runs(100001, 25),
  )
})

test('fork 4fe19b587 lists source account options from tenant-scoped PostgreSQL history', {
  skip: !getTestPgUrl(),
}, async (t) => {
  const { db } = await open(t)
  const put = db.prepare(
    'INSERT INTO usage_logs(id, request_id, created_at, user_id, source_account_id, source_email) VALUES (?, ?, ?, ?, ?, ?)',
  )
  const view = new UsageLogsView(db)
  fc.assert(
    fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 12 }), (owners) => {
      db.exec('DELETE FROM usage_logs')
      owners.forEach((mine, i) =>
        put.run(String(i), String(i), timestamp(i), mine ? 'mine' : 'other', 'acct-' + i, 'account ' + i),
      )
      let options
      try {
        options = view.filterOptions({ owner_user_id: 'mine' })
      } catch (err) {
        assert.fail('scoped source account options query: ' + err.message)
      }
      assert.deepEqual(
        options.sourceAccounts.map((r) => r.id),
        owners.flatMap((mine, i) => (mine ? ['acct-' + i] : [])).reverse(),
      )
    }),
    runs(100003, 25),
  )
})

test('independent PostgreSQL databases resolve their own display names for identical IDs', {
  skip: !getTestPgUrl(),
}, async (t) => {
  const fixtures = [await open(t), await open(t)]
  for (const [i, { db }] of fixtures.entries()) {
    db.prepare('INSERT INTO users (id, email, username, password_hash) VALUES (?, ?, ?, ?)').run(
      'shared',
      'local@fixture.test',
      'schema-' + i,
      'x',
    )
  }
  await fc.assert(
    fc.asyncProperty(fc.array(fc.boolean(), { minLength: 2, maxLength: 12 }), async (choices) => {
      for (const second of choices) {
        const i = Number(second)
        const { db, pgPool } = fixtures[i]
        const ids = { userIds: ['shared'] }
        assert.equal(lookupNames(db, ids).users.get('shared'), 'schema-' + i)
        assert.equal((await lookupNamesAsync(db, ids, { pgPool })).users.get('shared'), 'schema-' + i)
      }
    }),
    { seed: 35132, numRuns: 8, includeErrorInReport: true, examples: [[[false, true, false]]] },
  )
})

test('a transaction reads its own display names and suggestions without publishing rolled-back rows', {
  skip: !getTestPgUrl(),
}, async (t) => {
  const { db, pgPool } = await open(t)
  const cache = getCacheRuntime()
  const ids = { userIds: ['tx-owner'] }
  const opts = { cache, pgPool }
  const view = new UsageLogsView(db, opts)
  db.exec("INSERT INTO users (id,email,username,password_hash) VALUES ('tx-owner','tx@fixture.test','initial','x')")
  assert.equal(lookupNames(db, ids, opts).users.get('tx-owner'), 'initial')
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 999 }), async (number) => {
      const name = 'label-' + number,
        sid = 'session-' + number
      let syncName, asyncName, suggestions
      db.exec('BEGIN')
      try {
        db.prepare("UPDATE users SET username=? WHERE id='tx-owner'").run(name)
        db.prepare('INSERT INTO usage_logs(id,created_at,outbound_session_id) VALUES(?,?,?)').run(
          'pending',
          timestamp(0),
          sid,
        )
        syncName = lookupNames(db, ids, opts).users.get('tx-owner')
        asyncName = (await lookupNamesAsync(db, ids, opts)).users.get('tx-owner')
        suggestions = await view.sessionSuggestionsAsync({ q: 'session-' })
      } finally {
        db.exec('ROLLBACK')
      }
      assert.deepEqual({ syncName, asyncName, suggestions }, { syncName: name, asyncName: name, suggestions: [sid] })
      assert.equal(lookupNames(db, ids, opts).users.get('tx-owner'), 'initial')
      assert.deepEqual(await view.sessionSuggestionsAsync({ q: 'session-' }), [])
    }),
    { seed: 35133, numRuns: 7, includeErrorInReport: true },
  )
})

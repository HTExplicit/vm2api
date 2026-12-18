import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { DashboardCache } from '../../src/lib/cache/dashboard-cache.mjs'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

const methods = ['filterOptionsAsync', 'activeSessionsAsync', 'overviewAsync']

function panel() {
  const values = new Map()
  const dashboard = new DashboardCache({
    enabled: true,
    async getOrSetSWR(key, load, { bypass }) {
      if (bypass || !values.has(key)) values.set(key, await load())
      return values.get(key)
    },
  })
  return new UsageLogsView({ engine: 'sqlite' }, { cache: { dashboard } })
}

test('cached options, sessions and overview keep every owner separate from an unscoped read', async () => {
  const owner = fc.oneof(fc.constantFrom(null, '__all__', 'null', '0', 'ordinary', '全局'), fc.uuid())
  await fc.assert(
    fc.asyncProperty(fc.array(owner, { minLength: 2, maxLength: 18 }), async (ids) => {
      const view = panel()
      for (const method of methods) {
        const loaded = []
        const baseLoader = async ({ owner_user_id }) => {
          loaded.push(owner_user_id)
          return { total: 1, sessions: [{ sessionId: JSON.stringify(owner_user_id) }] }
        }
        for (const id of [...ids, ...ids.toReversed()]) {
          const response = await view[method]({ owner_user_id: id }, { baseLoader })
          assert.equal(response.sessions[0].sessionId, JSON.stringify(id), method)
        }
        assert.deepEqual(loaded, [...new Set(ids)])
      }
    }),
    { seed: 571902, numRuns: 72, examples: [[[null, '__all__']], [['__all__', null]], [['null', null]]] },
  )
})

test('only an explicitly empty scope can request global cached statistics', async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(' ', '\n', '\t ', '\u3000', '\u00a0'), async (blank) => {
      const view = panel()
      for (const name of ['filterOptions', 'activeSessions', 'overview']) {
        assert.throws(() => view[name]({ owner_user_id: blank }), /nonblank dashboard owner/)
      }
      for (const method of methods) {
        let loaded = false
        const baseLoader = async () => {
          loaded = true
        }
        await assert.rejects(view[method]({ owner_user_id: blank }, { baseLoader }), TypeError)
        assert.equal(loaded, false)
      }
    }),
    { seed: 827413, numRuns: 12 },
  )
})

test('one recent log selection feeds every option list under identical scope on both databases', async (t) => {
  const sqlite = createFrozenSqliteDatabase(':memory:')
  t.after(() => sqlite.close())
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'dropdown_parity' })
  t.after(() => close())
  const views = [new UsageLogsView(sqlite), new UsageLogsView(db, { pgPool })]
  const at = (i) => new Date(Date.UTC(2026, 9, 1) + i).toISOString()
  const statements = views.map(({ db }) => {
    db.exec(
      "INSERT INTO users (id, email, username, password_hash) VALUES ('A','a@fixture.test','A','x'),('B','b@fixture.test','B','x')",
    )
    db.exec(
      "INSERT INTO api_keys (id, key, name, user_id) VALUES ('key-a','fixture-1','first','A'),('key-b','fixture-2','second','B')",
    )
    return db.prepare(`INSERT INTO usage_logs
      (id, created_at, user_id, api_key_id, vm_owner_user_id, account_id, final_account_id, model, requested_model,
        protocol, path, status, vm_id, source_account_id, source_email)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  })
  const sample = fc.record({
    user: fc.constantFrom('A', 'B', null),
    key: fc.constantFrom('A', 'B', null),
    slot: fc.constantFrom(null, 'A', 'B'),
    status: fc.constantFrom(null, 0, 200, 429, 503),
    i: fc.integer({ min: 0, max: 6 }),
  })
  await fc.assert(
    fc.asyncProperty(fc.array(sample, { maxLength: 24 }), async (rows) => {
      views.forEach(({ db }, engine) => {
        db.exec('DELETE FROM usage_logs')
        rows.forEach(({ user, key, slot, status, i }, index) =>
          statements[engine].run(
            'r' + index,
            at(index),
            user,
            key && 'key-' + key.toLowerCase(),
            slot,
            'a' + i,
            'final' + i,
            'm' + i,
            'r' + i,
            'p' + i,
            '/path/' + i,
            status,
            'slot' + i,
            'source' + i,
            'n' + i,
          ),
        )
      })
      for (const owner_user_id of [null, 'A', 'B']) {
        const owned = rows.filter((r) => !owner_user_id || [r.user, r.key, r.slot].includes(owner_user_id))
        const distinct = [...new Set(owned.map((r) => r.i))]
        const opts = { owner_user_id, _rawRows: true }
        const result = views[0].filterOptions(opts)
        assert.deepEqual(result.models, distinct.flatMap((i) => ['m' + i, 'r' + i]).sort())
        assert.deepEqual(result.protocols, distinct.map((i) => 'p' + i).sort())
        assert.deepEqual(result.endpoints, distinct.map((i) => '/path/' + i).sort())
        assert.deepEqual(
          result.statusCodes,
          [...new Set(owned.map((r) => r.status).filter((v) => v != null))].sort((a, b) => a - b),
        )
        const recent = [...new Set(owned.toReversed().map((r) => r.i))]
        assert.deepEqual(
          result.sourceAccounts,
          recent.map((i) => ({ id: 'source' + i, name: 'n' + i })),
        )
        if (owner_user_id) {
          assert.deepEqual(
            result.vmIds,
            recent.map((i) => 'slot' + i),
          )
          assert.deepEqual(result.accountIds, [...recent.map((i) => 'final' + i), ...recent.map((i) => 'a' + i)])
        }
        assert.deepEqual(views[1].filterOptions(opts), result)
        assert.deepEqual(await views[1]._filterOptionsPgAsync(pgPool, opts), result)
      }
    }),
    { seed: 163024, numRuns: 22, examples: [[[]]] },
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import fc from 'fast-check'
import {
  classifyRequestError,
  excludeErrorClassSql,
  INGRESS_AUTH_ERROR_CODES,
} from '../../src/lib/admin/error-class.mjs'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const options = { seed: 183710, numRuns: 20, includeErrorInReport: true }
const at = '2031-02-11T00:00:00.000Z'
const ingress = [...INGRESS_AUTH_ERROR_CODES]
const other = ['upstream_auth_error', 'http_401', 'license_invalid', 'key_group_mismatch', 'refusal_guard', 'unknown']
const optional = fc.constantFrom(null, '')

test('a repeated class selector does not repeat the SQL predicate or compile the unrelated taxonomy', () => {
  const once = excludeErrorClassSql('auth')
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom('auth', 'quota', 'unknown', '', 'transport'), { maxLength: 50 }),
      (entries) => {
        const expected = entries.includes('auth') ? once : ''
        assert.equal(excludeErrorClassSql(entries), expected)
        assert.equal(excludeErrorClassSql(entries.join(' , ')), expected)
        if (entries.includes('auth'))
          assert.ok(!once.includes('image_too_large') && !once.includes('worker_transport_error'))
      },
    ),
    { ...options, examples: [[['auth']], [['auth', 'quota', 'auth']]] },
  )
})

test('the three-column predicate always gives a definite answer for nullable status, code and slot', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const keep = db.prepare(
    'SELECT ' + excludeErrorClassSql('auth') + ' AS visible FROM (SELECT ? AS status, ? AS error_code, ? AS vm_id)',
  )
  fc.assert(
    fc.property(
      fc.constantFrom(null, 0, 200, 400, 401, 403, 499, 500),
      fc.constantFrom(null, '', ...ingress, ...other),
      fc.constantFrom(null, '', 'slot'),
      (status, code, vm) => {
        const hidden = ingress.includes(code) || (!code && !vm && [401, 403].includes(status))
        assert.equal(keep.get(status, code, vm).visible, Number(!hidden))
      },
    ),
    {
      ...options,
      numRuns: 300,
      examples: [
        [null, null, null],
        [null, '', ''],
        [403, '', ''],
        [401, 'http_401', null],
      ],
    },
  )
})

async function stores(t) {
  const { db, pgPool } = await openTestConnections(t, 'log_mute')
  const sqlite = createFrozenSqliteDatabase(':memory:')
  t.after(() => sqlite.close())
  const views = [new UsageLogsView(db, { pgPool, cache: {} }), new UsageLogsView(sqlite, { cache: {} })]
  const insert = views.map((v) =>
    v.db.prepare(
      'INSERT INTO usage_logs ' +
        '(id,request_id,created_at,status,error_code,vm_id,via,final_state,user_id) VALUES(?,?,?,?,?,?,?,?,?)',
    ),
  )
  // The frozen SQLite schema predates columns required by the PG writer.
  // Run the same offset read directly, without preparing those inserts.
  const offsets = [new UsageLogsRepo(db), { db: sqlite }]
  return async (row, visible, expectedClass) => {
    const { status, error_code, vm_id, via, final_state } = row
    assert.equal(classifyRequestError(row)?.error_class ?? null, expectedClass)
    const expected = visible ? ['a'] : []
    for (const [i, view] of views.entries()) {
      view.db.exec('DELETE FROM usage_logs')
      const opts = { owner_user_id: 'mine' }
      const entry = { ...row, created_at: at, request_id: 'a', user_id: 'mine' }
      const cache = {
        liveLogs: { listLiveAndRecent: async () => [entry, { ...entry, request_id: 'b', user_id: 'other' }] },
      }
      const live = await view.listBatchAsync(opts, { cache })
      assert.deepEqual(
        live.logs.map((r) => r.requestId),
        expected,
      )
      for (const [id, user] of [
        ['a', 'mine'],
        ['b', 'other'],
      ]) {
        insert[i].run(id, id, at, status, error_code, vm_id, via, final_state, user)
      }
      const page = view.listBatch(opts)
      assert.deepEqual(
        page.logs.map((r) => r.requestId),
        expected,
      )
      assert.deepEqual(
        (await view.listBatchAsync(opts)).logs.map((r) => r.requestId),
        expected,
      )
      if (visible) assert.equal(page.logs[0].errorClass, expectedClass)
      const exported = view.exportRows(opts)
      assert.equal(exported.total, expected.length)
      assert.deepEqual(
        exported.items.map((r) => r.request_id),
        expected,
      )
      assert.equal(view.summary(opts).totalRequests, expected.length)
      assert.equal((await view.summaryAsync(opts)).totalRequests, expected.length)
      const offset = UsageLogsRepo.prototype.query.call(offsets[i], { ...opts, exclude_error_class: 'auth' })
      assert.equal(offset.total, expected.length)
      assert.deepEqual(
        offset.items.map((r) => r.request_id),
        expected,
      )
      assert.deepEqual(
        view.listBatch({ ...opts, include_muted: true }).logs.map((r) => r.requestId),
        ['a'],
      )
    }
  }
}

test('a missing HTTP status preserves incomplete and interrupted receipts during persistence', async (t) => {
  const check = await stores(t)
  await fc.assert(
    fc.asyncProperty(
      optional,
      optional,
      fc.constantFrom('transport_error', 'incomplete', null),
      async (error_code, vm_id, final_state) => {
        const expected = final_state === 'transport_error' ? 'transport' : final_state
        await check({ status: null, error_code, vm_id, via: null, final_state }, true, expected)
      },
    ),
    {
      ...options,
      numRuns: 8,
      examples: [
        [null, null, 'transport_error'],
        ['', '', 'incomplete'],
        [null, null, null],
      ],
    },
  )
})

test('stored 401 and 403 failures on an upstream route remain visible while client ingress stays muted', async (t) => {
  const check = await stores(t)
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(401, 403),
      fc.constantFrom(null, '', ...ingress),
      fc.constantFrom(null, '', 'slot'),
      fc.constantFrom('api-kernel', null, 'local'),
      async (status, error_code, vm_id, via) => {
        const upstream = !!vm_id || via === 'api-kernel'
        await check({ status, error_code, vm_id, via, final_state: null }, upstream, upstream ? 'credential' : 'auth')
      },
    ),
    {
      ...options,
      seed: 183711,
      examples: [
        [401, 'invalid_api_key', 'slot', null],
        [403, null, null, 'api-kernel'],
        [401, 'invalid_api_key', '', 'api-kernel'],
        [403, null, null, null],
        [401, 'auth_failed', null, 'local'],
      ],
    },
  )
})

test('a cancellation cannot become a muted error solely because it retains an earlier ingress code', async (t) => {
  const check = await stores(t)
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(null, 200, 204, 499), fc.constantFrom(...ingress), async (status, error_code) => {
      await check({ status, error_code, vm_id: null, via: null, final_state: 'cancelled' }, true, null)
    }),
    { ...options, seed: 183712, numRuns: 8 },
  )
})

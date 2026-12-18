import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { UsageLogsView, lookupNames } from '../../src/lib/db/repos/usage-logs-view.mjs'
import {
  USAGE_LOG_COLUMNS,
  USAGE_LOG_COLUMN_TYPES,
  REQUEST_ATTEMPT_COLUMNS,
  REQUEST_ATTEMPT_COLUMN_TYPES,
} from '../../src/lib/db/pg/pg-log-writer.mjs'
import { createFailureDiagnostics, parseFailureDiagnostics } from '../../src/lib/transport/failure-diagnostics.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const stamp = '2031-02-11T00:00:00.000Z'
const options = { seed: 183715, numRuns: 18, includeErrorInReport: true }
const attributes = (names, types, n) =>
  Object.fromEntries(
    names.map((k, i) => [k, types[i] === 'text' ? k + '-' + n : types[i] === 'double precision' ? n / 8 : n]),
  )

async function fixture(t) {
  const { db, pgPool } = await openTestConnections(t, 'log_projection')
  const view = new UsageLogsView(db, { pgPool, cache: {} })
  const reads = []
  const rpc = db._rpc.bind(db)
  const query = pgPool.query.bind(pgPool)
  function watch(sql, rows) {
    if (rows?.[0] && /FROM (usage_logs|request_attempts)\b/.test(sql))
      reads.push({ table: sql.includes('FROM usage_logs') ? 'log' : 'attempt', columns: Object.keys(rows[0]) })
  }
  t.mock.method(db, '_rpc', (op, sql, params) => {
    const result = rpc(op, sql, params)
    if (op === 'all') watch(sql, result)
    return result
  })
  t.mock.method(pgPool, 'query', async (sql, params) => {
    const result = await query(sql, params)
    watch(sql, result.rows)
    return result
  })
  async function insert(table, record) {
    const values = Object.values(record)
    const binds = values.map((_, i) => '$' + (i + 1))
    await query(
      'INSERT INTO ' + table + '(' + Object.keys(record).join(',') + ') VALUES(' + binds.join(',') + ')',
      values,
    )
  }
  const payload = JSON.stringify({ fixture: 'x'.repeat(24000) })
  for (let i = 1; i <= 12; i++) {
    const request_id = 'r-' + i
    await insert('usage_logs', {
      ...attributes(USAGE_LOG_COLUMNS, USAGE_LOG_COLUMN_TYPES, i),
      id: 'log-' + i,
      request_id,
      created_at: stamp,
      log_mode: 'summary',
      via: 'local',
      model: i % 2 ? 'sample' : 'alt',
      requested_model: 'sample',
      upstream_model: 'other',
      status: i % 3 ? 200 : 504,
      error_code: i % 3 ? null : 'upstream_timeout',
      error_details: '{"type":"fixture"}',
      user_id: 'mine',
      api_key_id: null,
      vm_id: null,
      final_account_id: null,
      account_id: null,
      failure_diagnostics_json: JSON.stringify({ phase: 'stream', lastEventAgoMs: i }),
      workspace: payload,
      image_usage: payload,
      advisor_usage: payload,
      duration_ms: 20,
      method: 'POST',
      intercept: '{"reason":"test"}',
      final_state: i % 3 ? 'verified' : 'transport_error',
    })
    await insert('request_attempts', {
      ...attributes(REQUEST_ATTEMPT_COLUMNS, REQUEST_ATTEMPT_COLUMN_TYPES, i),
      request_id,
      attempt_no: 1,
      started_at: stamp,
      completed_at: stamp,
      vm_id: null,
      account_id: null,
      usage_json: '{"input_tokens":999}',
      selection_notes_json: payload,
      error_details_json: '{"upstream_type":"test"}',
    })
  }
  return { view, reads, db, payload }
}

test('hydrated pages omit unused billing and selection payloads without trimming raw pages or exports', async (t) => {
  const { view, reads, payload } = await fixture(t)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 10 }), fc.boolean(), async (limit, split) => {
      const filter = { owner_user_id: 'mine', limit, ...(split ? { model: 'sample' } : {}) }
      const raw = view.listBatch({ ...filter, _rawRows: true })
      assert.equal(raw.rows.length, limit)
      assert.equal(raw.attempts.length, limit)
      const exported = view.exportRows(filter)
      assert.equal(exported.total, 12)
      for (const row of [...raw.rows, ...exported.items]) {
        assert.equal(row.image_usage, payload)
        assert.equal(row.advisor_usage, payload)
        assert.equal(row.workspace, payload)
      }
      for (const a of raw.attempts) assert.equal(a.selection_notes_json, payload)
      for (const async of [false, true]) {
        reads.length = 0
        const result = async ? await view.listBatchAsync(filter) : view.listBatch(filter)
        assert.deepEqual(result.nextCursor, raw.nextCursor)
        assert.equal(result.logs.length, limit)
        assert.deepEqual(
          reads.map((r) => r.table),
          ['log', 'attempt'],
        )
        for (const read of reads) {
          for (const key of ['image_usage', 'advisor_usage', 'workspace', 'selection_notes_json'])
            assert.ok(!read.columns.includes(key), key + ' is not rendered on a page')
        }
      }
    }),
    {
      ...options,
      numRuns: 8,
      examples: [
        [1, false],
        [10, true],
      ],
    },
  )
})

test('the SQL page projection agrees with hydration from complete writer rows including retries and tie cursors', async (t) => {
  const { view, db } = await fixture(t)
  const names = lookupNames(db)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 12 }), fc.boolean(), fc.boolean(), async (limit, split, deep) => {
      const opts = {
        limit,
        ...(split ? { model: 'sample' } : {}),
        ...(deep ? { cursor_created_at: stamp, cursor_id: 'log-6' } : {}),
      }
      const raw = view.listBatch({ ...opts, _rawRows: true })
      const expected = view._hydrateWithNames(raw.rows, raw.attempts, names)
      const sync = view.listBatch(opts)
      const native = await view.listBatchAsync(opts)
      assert.deepEqual(sync, { logs: expected, nextCursor: raw.nextCursor, hasMore: raw.hasMore })
      assert.deepEqual(native, {
        ...sync,
        logs: expected.map((row) => ({ ...row, inFlight: false, in_flight: false })),
      })
      for (const log of sync.logs) {
        assert.equal(log.providerChain.length, 1)
        assert.equal(log.actualInputTokens, 999)
      }
    }),
    {
      ...options,
      seed: 183716,
      examples: [
        [12, false, false],
        [1, true, true],
      ],
    },
  )
})

test('malformed optional diagnostics cannot break neighboring receipts, exports or the original stored text', async (t) => {
  const { db, view } = await fixture(t)
  const repo = new UsageLogsRepo(db)
  const update = db.prepare('UPDATE usage_logs SET failure_diagnostics_json=? WHERE request_id=?')
  const original = db.prepare('SELECT failure_diagnostics_json AS body FROM usage_logs WHERE request_id=?')
  const malformed = fc.oneof(
    fc.constantFrom('', '{', 'not json', '[1,', 'null!'),
    fc.string({ maxLength: 40 }).map((s) => JSON.stringify({ detail: s }).slice(0, -1)),
  )
  await fc.assert(
    fc.asyncProperty(malformed, fc.nat(300), async (text, index) => {
      const other = { phase: 'stream', lastEventAgoMs: index }
      update.run(text, 'r-1')
      update.run(JSON.stringify(other), 'r-2')
      const opts = { limit: 12, include_muted: true }
      for (const page of [view.listBatch(opts), await view.listBatchAsync(opts)]) {
        assert.equal(page.logs.length, 12)
        assert.equal(page.logs.find((r) => r.requestId === 'r-1').failureDiagnostics, null)
        assert.deepEqual(page.logs.find((r) => r.requestId === 'r-2').failureDiagnostics, other)
      }
      const offset = repo.query({ limit: 12 })
      for (const page of [view.exportRows(opts), offset]) {
        assert.equal(page.total, 12)
        assert.equal(page.items.find((r) => r.request_id === 'r-1').failure_diagnostics, null)
        assert.deepEqual(page.items.find((r) => r.request_id === 'r-2').failure_diagnostics, other)
      }
      assert.equal(original.get('r-1').body, text)
    }),
    { ...options, seed: 183717, numRuns: 8, examples: [['{', 0]] },
  )
})

test('failure snapshots retain the latest observed usage and never mutate earlier diagnostics', () => {
  const finals = ['response.completed', 'response.done', 'response.failed', 'response.incomplete', 'message_stop']
  const step = fc.record({
    type: fc.constantFrom(...finals, 'response.delta', 'message_delta', 'message_start', 'extra'),
    done: fc.boolean(),
    usage: fc.constantFrom('direct', 'message', 'response', null),
    at: fc.integer({ min: 0, max: 100 }),
  })
  fc.assert(
    fc.property(fc.array(step, { maxLength: 30 }), fc.boolean(), (steps, committed) => {
      const tracker = createFailureDiagnostics('test-kernel')
      const initial = tracker.snapshot(false)
      assert.deepEqual(initial, {
        kernelRequestId: 'test-kernel',
        phase: 'connect',
        lastEventType: null,
        lastEventAgoMs: null,
        responseCommitted: false,
        usageState: 'missing',
      })
      tracker.connected()
      assert.equal(tracker.snapshot(false).phase, 'headers')
      tracker.headers()
      assert.equal(tracker.snapshot(false).phase, 'first_event')
      let state = 'missing'
      const history = []
      for (const { type, done, usage, at } of steps) {
        const event = { type, delta: { stop_reason: done ? 'stop' : null } }
        if (usage === 'direct') event.usage = {}
        else if (usage) event[usage] = { usage: {} }
        tracker.observe(event, Date.now() + 100000 + at)
        const terminal = finals.includes(type) || (type === 'message_delta' && done)
        if (usage) state = terminal ? 'final' : 'partial'
        const snapshot = tracker.snapshot(committed)
        const expected = {
          kernelRequestId: 'test-kernel',
          phase: terminal ? 'finalize' : 'stream',
          lastEventType: type,
          lastEventAgoMs: 0,
          responseCommitted: committed,
          usageState: state,
        }
        history.push([snapshot, expected])
        assert.deepEqual(parseFailureDiagnostics(JSON.stringify(snapshot)), expected)
      }
      for (const [snapshot, expected] of history) assert.deepEqual(snapshot, expected)
      assert.equal(initial.phase, 'connect')
    }),
    { ...options, seed: 183718, numRuns: 100 },
  )
})

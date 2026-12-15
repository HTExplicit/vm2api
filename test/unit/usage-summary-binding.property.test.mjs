import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { USAGE_LOG_COLUMNS, usageLogToRow } from '../../src/lib/db/pg/pg-log-writer.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'

// Capture the named INSERT actually issued by both repository entry points.
function captureInsert(method, record) {
  let bound
  const repo = new UsageLogsRepo({
    prepare(sql) {
      return {
        run(...values) {
          const columns = /INTO usage_logs\s*\(([^)]+)\)/i
            .exec(sql)[1]
            .split(',')
            .map((col) => col.trim())
          assert.equal(new Set(columns).size, values.length)
          assert.deepEqual(columns.toSorted(), USAGE_LOG_COLUMNS.toSorted())
          bound = Object.fromEntries(columns.map((col, i) => [col, values[i]]))
          return { changes: 1 }
        },
      }
    },
  })
  assert.equal(repo[method](record), method === 'insertSummary' ? record : true)
  return bound
}

test('summary inserts observe source, model and diagnostic fields in the established synchronous order', () => {
  const order = [
    'account_id',
    'source_account_id',
    'source_vm_id',
    'source_email',
    'workspace',
    'error_message',
    'failure_diagnostics',
    'user_agent',
    'requested_model',
    'upstream_model',
    'sent_model',
    'upstream_response_model',
    'first_token_ms',
  ]
  fc.assert(
    fc.property(fc.shuffledSubarray(order), fc.boolean(), (selected, ignoreConflict) => {
      const reads = []
      const row = { id: 'id', request_id: 'request', created_at: '2025-01-01T00:00:00.000Z' }
      for (const field of selected) {
        Object.defineProperty(row, field, {
          get() {
            reads.push(field)
            return 'value-' + reads.length
          },
        })
      }
      const bound = captureInsert(ignoreConflict ? 'insertSummaryIfAbsent' : 'insertSummary', row)
      const expected = order.filter((field) => selected.includes(field))
      assert.deepEqual([...new Set(reads)], expected)
      for (const field of expected) {
        const last = 'value-' + (reads.lastIndexOf(field) + 1)
        if (field === 'failure_diagnostics') assert.equal(bound.failure_diagnostics_json, JSON.stringify(last))
        else assert.equal(bound[field], last)
      }
    }),
    {
      seed: 136044,
      numRuns: 48,
      examples: [
        [['source_account_id', 'workspace'], false],
        [order, true],
      ],
    },
  )
})

test('synchronous JSON fields bind the value observed during serialization', () => {
  fc.assert(
    fc.property(fc.constantFrom('error_details', 'advisor_usage'), fc.nat(1000), fc.boolean(), (field, n, ignore) => {
      let revision = n
      const row = {
        id: 'id',
        get [field]() {
          return { revision: ++revision }
        },
      }
      const stored = captureInsert(ignore ? 'insertSummaryIfAbsent' : 'insertSummary', row)
      assert.deepEqual(JSON.parse(stored[field]), { revision: n + 4 })
      revision = n
      const batch = usageLogToRow(row)
      assert.deepEqual(JSON.parse(batch[USAGE_LOG_COLUMNS.indexOf(field)]), { revision: n + 1 })
    }),
    { seed: 463219, numRuns: 20 },
  )
})

test('both summary inserts keep synchronous defaults and named values while the batch writer applies its own conversions', () => {
  const value = fc.constantFrom(null, '', '12', 0, 7, false, 'a\0b')
  fc.assert(
    fc.property(value, fc.boolean(), fc.boolean(), (input, aliases, ignoreConflict) => {
      const at = '2025-01-01T00:00:00.001Z'
      const record = {
        id: 'id',
        request_id: 'req',
        [aliases ? 'ts' : 'created_at']: at,
        [aliases ? 'ip' : 'ip_address']: input,
        source_account_id: input,
        sent_model: input,
        actual_reasoning_effort: input,
        upstream_response_model: 'observed',
        stream: input,
        model_mismatch: input,
        long_context: input,
        input_tokens: input,
        cache_creation_tokens: input,
        image_usage: '',
        failure_diagnostics: { label: 'a\0b' },
        advisor_usage: { count: 7 },
        error_details: { tag: 'test' },
      }
      const sync = captureInsert(ignoreConflict ? 'insertSummaryIfAbsent' : 'insertSummary', record)
      const batch = Object.fromEntries(usageLogToRow(record).map((cell, i) => [USAGE_LOG_COLUMNS[i], cell]))
      for (const row of [sync, batch]) {
        assert.equal(row.created_at, at)
        assert.equal(row.upstream_response_model, 'observed')
        assert.equal(row.input_tokens, Number(input) || 0)
        assert.equal(row.cache_creation_tokens, input == null ? null : Number(input) || 0)
        assert.equal(row.stream, input ? 1 : 0)
        assert.deepEqual(JSON.parse(row.advisor_usage), { count: 7 })
        assert.deepEqual(JSON.parse(row.error_details), { tag: 'test' })
      }
      for (const field of ['ip_address', 'sent_model', 'source_account_id', 'actual_reasoning_effort']) {
        assert.equal(sync[field], input)
        assert.equal(batch[field], typeof input === 'string' ? input.replaceAll('\0', '') : input)
      }
      assert.equal(sync.model_mismatch, input)
      assert.equal(sync.long_context, input)
      assert.equal(batch.model_mismatch, input == null ? null : input ? 1 : 0)
      assert.equal(batch.long_context, batch.model_mismatch)
      assert.equal(sync.image_usage, '')
      assert.equal(batch.image_usage, null)
      assert.equal(JSON.parse(sync.failure_diagnostics_json).label, 'a\0b')
      assert.equal(JSON.parse(batch.failure_diagnostics_json).label, 'ab')
    }),
    { seed: 550283, numRuns: 40 },
  )
})

test('summary writes prepare independently on first use and retry a failed preparation', () => {
  const operation = fc.record({ ignore: fc.boolean(), changed: fc.boolean(), failRun: fc.boolean() })
  fc.assert(
    fc.property(fc.array(operation, { minLength: 1, maxLength: 16 }), (ops) => {
      const attempts = [0, 0]
      const failure = new Error('prepare failed')
      const writeError = new Error('write failed')
      let current
      const repo = new UsageLogsRepo({
        prepare(sql) {
          if (!/INTO usage_logs\s*\(/i.test(sql)) return {}
          const index = Number(/INSERT OR IGNORE/i.test(sql))
          if (++attempts[index] === 1) throw failure
          return {
            run() {
              assert.equal(index, Number(current.ignore))
              if (current.failRun) throw writeError
              return { changes: Number(current.changed) }
            },
          }
        },
      })
      assert.deepEqual(attempts, [0, 0])
      const expected = [0, 0]
      for (const op of ops) {
        current = op
        const index = Number(op.ignore)
        const row = { id: 'one' }
        const insert = () => (op.ignore ? repo.insertSummaryIfAbsent(row) : repo.insertSummary(row))
        if (!expected[index]) {
          assert.throws(insert, (err) => err === failure)
          expected[index] = 2
        }
        if (op.failRun) assert.throws(insert, (err) => err === writeError)
        else assert.equal(insert(), op.ignore ? op.changed : row)
        assert.deepEqual(attempts, expected)
      }
    }),
    { seed: 1250506, numRuns: 40 },
  )
})

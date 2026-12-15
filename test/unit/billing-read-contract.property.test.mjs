import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import fc from 'fast-check'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { SLA_ERROR_PRED, SLA_SUCCESS_PRED } from '../../src/lib/db/repos/usage-log-preds.mjs'

test('2de3646b4 fast clean-response counts and money agree with direct classification', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE usage_logs(status INTEGER, error_code TEXT, final_state TEXT,
    vm_id TEXT, account_id TEXT, final_account_id TEXT, usage_account_id TEXT, via TEXT, pricing_model TEXT,
    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER,
    input_cost REAL, output_cost REAL, cache_read_cost REAL, cache_creation_cost REAL, total_cost REAL)`)
  const repo = Object.assign(Object.create(UsageLogsRepo.prototype), { db })
  const insert = db.prepare(`INSERT INTO usage_logs (status, error_code, final_state,
    vm_id, account_id, final_account_id, input_tokens, cache_read_tokens, total_cost)
    VALUES (?, ?, ?, 'v', 'requested', 'served', ?, 2, ?)`)
  const count = db.prepare(`SELECT SUM(CASE WHEN ${SLA_SUCCESS_PRED} THEN 1 ELSE 0 END) AS success,
    SUM(CASE WHEN ${SLA_ERROR_PRED} THEN 1 ELSE 0 END) AS errors FROM usage_logs`)
  const sample = fc.tuple(
    fc.constantFrom(200, 201, 399, 400, 429, 499, 503, null),
    fc.constantFrom(null, '', 'client_cancelled', 'ECONNRESET'),
    fc.constantFrom(null, 'siwc-prewarm', 'cancelled', 'transport_error', 'verified'),
    fc.integer({ min: -8, max: 50 }),
  )
  fc.assert(
    fc.property(fc.array(sample, { maxLength: 30 }), fc.boolean(), (rows, withLifetime) => {
      db.exec('DELETE FROM usage_logs')
      insert.run(200, null, null, 0, 0)
      let sum = 0
      for (const [status, code, state, tokens] of rows) {
        insert.run(status, code, state, tokens, tokens / 8)
        sum += tokens
      }
      const result = repo.costByAccount({ withLifetime })
      assert.equal(result.length, 1)
      const [row] = result
      assert.deepEqual({ success: row.success, errors: row.errors }, { ...count.get() })
      assert.equal(row.account_id, 'served')
      assert.equal(row.requests, rows.length + 1)
      assert.equal(row.input_tokens, sum)
      assert.equal(row.prompt_tokens, sum + 2 * row.requests)
      assert.equal(row.total_cost, sum / 8)
    }),
    { seed: 85329, numRuns: 72 },
  )
})

test('5de1a3389 off-pool async billing calls preserve the result, failure and time bounds of one repository read', async () => {
  const method = fc.constantFrom('costByModel', 'costBetween', 'vmUsageStats')
  await fc.assert(
    fc.asyncProperty(method, fc.nat(86400), fc.boolean(), async (name, delay, fails) => {
      const since = new Date(Date.UTC(2026, 0, 1) + delay * 1000).toISOString()
      const options = Object.freeze({ since, vmId: 'v' })
      const failure = new Error('test read unavailable')
      const rows = [{ since }]
      let calls = 0
      const store = Object.assign(Object.create(RequestLogStore.prototype), {
        db: {},
        repo: {
          [name](args) {
            calls++
            assert.deepEqual(args, options)
            if (fails) throw failure
            return rows
          },
        },
      })
      const read = store[name + 'Async']
      assert.equal(typeof read, 'function')
      const pending = read.call(store, options)
      assert.ok(pending instanceof Promise)
      if (fails) await assert.rejects(pending, (error) => error === failure)
      else assert.deepEqual(await pending, rows)
      assert.equal(calls, 1)
    }),
    { seed: 69025, numRuns: 48 },
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { buildOpenaiApiKeyList } from '../../src/lib/admin/openai-apikey.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const midnight = Date.parse('2026-11-02T16:00:00.000Z') // Midnight in Singapore.
const now = midnight + 10000
const iso = (ms) => new Date(ms).toISOString()
const usageFields = ({ today_requests, today_cost, last_used_at, unpriced_requests }) => ({
  today_requests,
  today_cost,
  last_used_at,
  unpriced_requests,
})

async function ledger(t) {
  const fixture = await openTestConnections(t, 'account_activity')
  return { ...fixture, repo: new UsageLogsRepo(fixture.db) }
}

test('panel activity counts dispatched attempts once, charges final summaries, and preserves local-day boundaries', async (t) => {
  const { db, repo } = await ledger(t)
  t.mock.timers.enable({ apis: ['Date'], now })
  const putAttempt = db.prepare(`INSERT INTO request_attempts (request_id, attempt_no, source_account_id, started_at)
    VALUES (?, ?, ?, ?)`)
  const putLog =
    db.prepare(`INSERT INTO usage_logs (id, request_id, created_at, duration_ms, source_account_id, total_cost, input_tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const event = fc.record({
    end: fc.constantFrom(-2000, -1, 0, 3, 1000, 9999, 10000, 10001),
    duration: fc.constantFrom(null, 0, 20),
    attempts: fc.array(
      fc.record({ actor: fc.constantFrom(null, 'A', 'B'), gap: fc.constantFrom(-1, 0, 999, 1000, 1001, 1020, 1021) }),
      { maxLength: 3 },
    ),
    source: fc.constantFrom('A', 'B'),
    cost: fc.constantFrom(null, 0, 0.125, -0.25),
    input: fc.nat(2),
  })
  const ids = ['B', 'A', 'missing', 'B']
  await fc.assert(
    fc.asyncProperty(fc.array(event, { maxLength: 15 }), async (rows) => {
      db.exec('DELETE FROM request_attempts; DELETE FROM usage_logs')
      const calls = new Map(),
        costs = new Map(),
        unpriced = new Map()
      const activity = (account, at) => {
        if (!calls.has(account)) calls.set(account, [])
        calls.get(account).push(at)
      }
      for (const [i, row] of rows.entries()) {
        const end = midnight + row.end,
          id = 'receipt-' + i
        let attributed = false
        for (const [j, { actor, gap }] of row.attempts.entries()) {
          const start = end - gap
          putAttempt.run(id, j + 1, actor, iso(start))
          if (actor && start <= now) activity(actor, start)
          if (actor && gap >= 0 && (row.duration == null || gap <= row.duration + 1000)) attributed = true
        }
        putLog.run(id, id, iso(end), row.duration, row.source, row.cost, row.input)
        if (end > now) continue
        if (!attributed) activity(row.source, end)
        if (end < midnight) continue
        if (row.cost != null) costs.set(row.source, (costs.get(row.source) || 0) + row.cost)
        else if (row.input) unpriced.set(row.source, (unpriced.get(row.source) || 0) + 1)
      }
      const stats = repo.accountApiUsage(ids, now, 'Asia/Singapore')
      assert.deepEqual([...stats.keys()], [...new Set(ids)])
      const manager = { view: (vm) => ({ account_id: vm.id, pro_eligible: true }) }
      const { items } = buildOpenaiApiKeyList(
        ids.map((id) => ({ id })),
        manager,
        repo,
        'Asia/Singapore',
      )
      for (const [i, id] of ids.entries()) {
        const seen = calls.get(id) || []
        const expected = {
          today_requests: seen.filter((at) => at >= midnight).length,
          today_cost: costs.get(id) ?? (unpriced.has(id) ? null : 0),
          last_used_at: seen.length ? iso(Math.max(...seen)) : null,
          unpriced_requests: unpriced.get(id) || 0,
        }
        assert.deepEqual(stats.get(id), expected)
        assert.deepEqual(usageFields(items[i]), expected)
      }
    }),
    {
      seed: 976225,
      numRuns: 55,
      includeErrorInReport: true,
      examples: [
        [[{ end: 3, duration: 0, attempts: [{ actor: 'B', gap: 1000 }], source: 'A', cost: null, input: 2 }]],
        [[{ end: 0, duration: 2147483647, attempts: [{ actor: 'A', gap: 1 }], source: 'A', cost: 0.25, input: 1 }]],
      ],
    },
  )
})

test('a concurrently committed attempt and its charge appear in the same activity snapshot', async (t) => {
  const { db, writer } = await openTestConnections(t, 'account_activity', { withWriter: true })
  const writeAttempt = writer.prepare(
    'INSERT INTO request_attempts (request_id, attempt_no, source_account_id, started_at) VALUES (?, 1, ?, ?)',
  )
  const writeLog = writer.prepare(
    'INSERT INTO usage_logs (id, request_id, created_at, source_account_id, total_cost) VALUES (?, ?, ?, ?, ?)',
  )
  let writeAfterRead
  const prepare = db.prepare.bind(db)
  t.mock.method(db, 'prepare', (sql) => {
    const statement = prepare(sql)
    if (!/\bFROM request_attempts\b/.test(sql)) return statement
    const all = statement.all.bind(statement)
    statement.all = (...params) => {
      const rows = all(...params)
      if (writeAfterRead) {
        const write = writeAfterRead
        writeAfterRead = null
        write()
      }
      return rows
    }
    return statement
  })
  const repo = new UsageLogsRepo(db)
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 256 }), fc.integer({ min: 0, max: 9999 }), (units, offset) => {
      db.exec('DELETE FROM request_attempts; DELETE FROM usage_logs')
      const end = iso(midnight + offset)
      writeAfterRead = () => {
        writer.exec('BEGIN')
        try {
          writeAttempt.run('write', 'A', end)
          writeLog.run('write', 'write', end, 'A', units / 8)
          writer.exec('COMMIT')
        } catch (error) {
          writer.exec('ROLLBACK')
          throw error
        }
      }
      const stats = () => repo.accountApiUsage(['A'], now, 'Asia/Singapore').get('A')
      const earlier = stats()
      assert.equal(writeAfterRead, null, 'the second session committed after the first query result')
      assert.deepEqual(earlier, { today_requests: 0, today_cost: 0, last_used_at: null, unpriced_requests: 0 })
      assert.deepEqual(stats(), { today_requests: 1, today_cost: units / 8, last_used_at: end, unpriced_requests: 0 })
    }),
    { seed: 976226, numRuns: 12, includeErrorInReport: true },
  )
})

test('large mixed-ID inventories retain direct database binding semantics and first requested order', async (t) => {
  const { repo, db } = await ledger(t)
  const insert = db.prepare(
    'INSERT INTO usage_logs (id, request_id, created_at, source_account_id, total_cost) VALUES (?, ?, ?, ?, ?)',
  )
  const native = db.prepare('SELECT SUM(total_cost) AS cost FROM usage_logs WHERE source_account_id = ?')
  const special = [
    'alpha',
    'al\u0000pha',
    'end\ud800',
    'end\ufffd',
    23,
    23n,
    '23',
    Buffer.from('alpha'),
    'quoted"\\id',
    '__proto__',
  ]
  for (const [i, id] of ['alpha', 'end\ufffd', '23', 'quoted"\\id', '__proto__'].entries()) {
    insert.run(String(i), String(i), iso(now), id, i + 1)
  }
  const ids = [...special, ...Array.from({ length: 66000 }, (_, i) => 'unused-' + i), ...special, null, '']
  const result = repo.accountApiUsage(ids, now)
  assert.deepEqual([...result.keys()], [...new Set(ids.filter(Boolean))])
  for (const id of special) {
    const cost = Number(native.get(id).cost || 0)
    assert.equal(result.get(id).today_cost, cost)
    assert.equal(result.get(id).today_requests, Number(cost > 0))
  }
})

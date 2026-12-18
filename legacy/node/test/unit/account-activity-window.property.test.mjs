import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { translateSqliteToPg } from '../../src/lib/db/pg/sql-compat.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const now = Date.UTC(2031, 0, 3, 10)
const iso = (ms) => new Date(ms).toISOString()
const high = (1n << 63n) - 1n
const duration = fc.oneof(
  fc.bigInt({ min: high - 1000n, max: high }),
  fc.bigInt({ min: -high - 1n, max: -high + 100n }),
  fc.bigInt({ min: -2000n, max: 2000n }),
)
const gap = fc.constantFrom(0, 1, 999, 1000, 1001, 2001)

async function ledger(t, label) {
  const { db, pgPool } = await openTestConnections(t, label)
  db.prepare(`INSERT INTO usage_logs(id, request_id, created_at, source_account_id, user_id, total_cost, status)
    VALUES ('receipt', 'ref', ?, 'final', 'tenant', 0.125, 200)`).run(iso(now))
  db.prepare(`INSERT INTO request_attempts(request_id, attempt_no, started_at, source_account_id)
    VALUES ('ref', 1, ?, 'first')`).run(iso(now))
  const length = db.prepare("UPDATE usage_logs SET duration_ms = ? WHERE id = 'receipt'")
  const start = db.prepare("UPDATE request_attempts SET started_at = ? WHERE request_id = 'ref'")
  const update = (ms, elapsed) => {
    length.run(ms.toString())
    start.run(iso(now - elapsed))
  }
  return { db, pgPool, update }
}

test('account activity handles the full BIGINT duration range without billing an attributed receipt twice', async (t) => {
  const { db, update } = await ledger(t, 'activity_duration')
  const repo = new UsageLogsRepo(db)
  fc.assert(
    fc.property(duration, gap, (ms, elapsed) => {
      update(ms, elapsed)
      const result = repo.accountApiUsage(['first', 'final'], now)
      const matched = BigInt(elapsed) <= ms + 1000n
      assert.deepEqual(result.get('first'), {
        today_requests: 1,
        today_cost: 0,
        last_used_at: iso(now - elapsed),
        unpriced_requests: 0,
      })
      assert.deepEqual(result.get('final'), {
        today_requests: Number(!matched),
        today_cost: 0.125,
        last_used_at: matched ? null : iso(now),
        unpriced_requests: 0,
      })
    }),
    {
      seed: 1250501,
      numRuns: 32,
      examples: [
        [high, 1000],
        [-high - 1n, 0],
        [1n, 1001],
      ],
    },
  )
})

test('source filters and option labels retain the inclusive retry window at extreme durations', async (t) => {
  const { db, pgPool, update } = await ledger(t, 'source_duration')
  const view = new UsageLogsView(db, { pgPool })
  const filters = { owner_user_id: 'tenant', source_account_id: 'first', include_muted: true }
  await fc.assert(
    fc.asyncProperty(duration, fc.oneof(gap, fc.constantFrom(-1001, -1000)), async (ms, elapsed) => {
      update(ms, elapsed)
      const matched = elapsed >= -1000 && BigInt(elapsed) <= ms + 1000n
      assert.equal(view.summary(filters).totalRequests, Number(matched))
      assert.equal((await view.summaryAsync(filters)).totalRequests, Number(matched))
      const options = await view.filterOptionsAsync({ owner_user_id: 'tenant', bypass: true })
      assert.equal(
        options.sourceAccounts.some((row) => row.id === 'first'),
        matched,
      )
      assert.equal(
        options.sourceAccounts.some((row) => row.id === 'final'),
        true,
      )
      assert.equal(view.summary({ ...filters, owner_user_id: 'other' }).totalRequests, 0)
    }),
    {
      seed: 1250502,
      numRuns: 24,
      examples: [
        [high, 0],
        [high, -1001],
        [0n, -1000],
      ],
    },
  )
})

function executedScans(plan) {
  return [plan, ...(plan.Plans ?? []).flatMap(executedScans)].filter(
    (node) => node['Relation Name'] === 'usage_logs' && node['Actual Loops'] > 0,
  )
}

test('an all-active page reads daily receipts once and avoids per-account history probes', async (t) => {
  const { db, pgPool } = await openTestConnections(t, 'activity_plan')
  const insert = db.prepare(`INSERT INTO usage_logs(id,request_id,source_account_id,created_at,total_cost)
    VALUES (?,?,?,?,0.125)`)
  const attempt = db.prepare(`INSERT INTO request_attempts(request_id,attempt_no,started_at,source_account_id)
    VALUES (?,1,?,?)`)
  let statement
  const capture = Object.create(UsageLogsRepo.prototype)
  capture.db = {
    engine: 'postgres',
    prepare(sql) {
      return {
        all(...params) {
          statement = { sql: translateSqliteToPg(sql).sql, params }
          return []
        },
      }
    },
  }
  const repo = new UsageLogsRepo(db)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 2, max: 12 }), fc.boolean(), async (size, detailed) => {
      db.exec('DELETE FROM usage_logs; DELETE FROM request_attempts')
      const ids = Array.from({ length: size }, (_, i) => 'fixture-' + i)
      for (const id of ids) {
        insert.run(id, id, id, iso(now))
        if (detailed) attempt.run(id, iso(now - 1), id)
      }
      const result = repo.accountApiUsage(ids, now)
      for (const id of ids) {
        assert.equal(result.get(id).last_used_at, iso(detailed ? now - 1 : now))
        assert.equal(result.get(id).today_requests, 1)
      }
      capture.accountApiUsage(ids, now)
      const { rows } = await pgPool.query(
        'EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ' + statement.sql,
        statement.params,
      )
      const scans = executedScans(rows[0]['QUERY PLAN'][0].Plan)
      assert.equal(scans.length, 1, 'expected one executed receipt scan')
    }),
    {
      seed: 1250503,
      numRuns: 10,
      examples: [
        [2, false],
        [3, true],
      ],
    },
  )
})

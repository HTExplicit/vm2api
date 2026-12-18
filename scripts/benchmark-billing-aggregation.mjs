/**
 * Synthetic billing benchmark against the fixed 028 read reference.
 * Run with a disposable local VM2API_TEST_PG_URL, as for the billing tests.
 * No repository history, application database or external requests are needed.
 */
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { UsageLogsRepo as Candidate } from '../legacy/node/src/lib/db/repos/usage-logs-repo.mjs'
import { ReferenceBillingRepo as Original } from '../test/fixtures/billing-stats-028-reference.mjs'
import { openTestDatabase } from '../legacy/node/test/lib/pg-test-db.mjs'
import { localTestUrl, median } from './benchmark-helpers.mjs'
import { HOUR, DAY, iso, vmId, billingWindows, seedBilling } from './benchmark-billing-fixture.mjs'

const BASE = '77b72613c90f2eda0f90165d524d7a247b9d1974'
const fixture = await openTestDatabase({ prefix: 'billing_bench', baseUrl: localTestUrl() })
const { db, close } = fixture

const ROWS = 60_000
const SLOTS = 32
const TRIALS = 5
const NOW = Date.parse('2026-10-26T12:00:00.000Z')
const windows = billingWindows(SLOTS, NOW)
let expectedHealth

// Today is deliberately wall-clock based, independently of opts.now.
const NativeDate = Date
globalThis.Date = class FixedDate extends NativeDate {
  constructor(...args) {
    super(...(args.length ? args : [NOW]))
  }
  static now() {
    return NOW
  }
}

function repository(Repo) {
  const repo = new Repo(db)
  if (Repo === Candidate) repo.billingStats = repo.billingStatsReadOnly
  return repo
}

function measured(Repo) {
  const repo = repository(Repo)
  const start = performance.now()
  const value = repo.billingStats({ accountWindows: windows, now: NOW })
  return { value, repo, elapsed_ms: performance.now() - start }
}

function observeQueries(repo) {
  const counts = {}
  for (const method of ['costByAccount', '_billingRollupQuery', 'healthBuckets']) {
    if (!repo[method]) continue
    const original = repo[method].bind(repo)
    counts[method] = 0
    repo[method] = (...args) => {
      counts[method]++
      return original(...args)
    }
  }
  return counts
}

function comparable(report) {
  // Decimal money uses the same eight-place precision as the parity tests.
  // PostgreSQL may order equal-cost accounts differently between plans.
  const result = JSON.parse(
    JSON.stringify(report, (key, value) =>
      typeof value === 'number' && (key === 'cost' || key.endsWith('_cost')) ? Number(value.toFixed(8)) : value,
    ),
  )
  for (let i = 1; i < result.accounts.length; i++) {
    assert.ok(result.accounts[i - 1].total_cost >= result.accounts[i].total_cost)
  }
  result.accounts.sort((a, b) => b.total_cost - a.total_cost || a.account_id.localeCompare(b.account_id))
  result.lifetime_accounts.sort((a, b) => a.account_id.localeCompare(b.account_id))
  return result
}

function expectedBillingStats(original) {
  // This fixture has one account per slot, no identity overrides and no archive.
  // The added lifetime totals therefore equal the baseline's all-time buckets.
  // Keep every original field in the complete result comparison below.
  return {
    ...original,
    accounts: original.accounts.map((account) => ({
      ...account,
      health_24h: expectedHealth.get(account.account_id + '\0' + account.vm_id) || null,
    })),
    lifetime_accounts: original.accounts.map((account) => ({
      account_id: account.account_id,
      total_cost: account.total_cost,
      total_tokens:
        account.input_tokens + account.output_tokens + account.cache_read_tokens + account.cache_creation_tokens,
    })),
  }
}

const ms = (value) => Math.round(value * 100) / 100

try {
  expectedHealth = await seedBilling(fixture, ROWS, SLOTS, NOW, { includeUnpriced: true })
  const timings = { original_ms: [], candidate_ms: [] }
  let lastCandidate
  for (let trial = 0; trial < TRIALS; trial++) {
    // Alternate execution order to reduce systematic warm-page/JIT bias.
    let original
    let candidate
    if (trial % 2 === 0) {
      original = measured(Original)
      candidate = measured(Candidate)
    } else {
      candidate = measured(Candidate)
      original = measured(Original)
    }
    assert.deepStrictEqual(
      comparable(candidate.value),
      comparable(expectedBillingStats(original.value)),
      `complete billingStats result, trial ${trial + 1}`,
    )
    timings.original_ms.push(original.elapsed_ms)
    timings.candidate_ms.push(candidate.elapsed_ms)
    lastCandidate = candidate.repo
  }

  const queryPlans = {}
  const clock = {
    todayStart: iso(NOW - 20 * HOUR),
    fiveHStart: iso(NOW - 5 * HOUR),
    sevenDStart: iso(NOW - 7 * DAY),
    now: NOW,
  }
  for (const [name, plan] of [
    ['aligned', lastCandidate._billingRollupQuery({ ...clock, accountWindows: windows })],
    ['rolling', lastCandidate._billingRollupQuery(clock)],
    ['health', lastCandidate._healthBucketsGroupedQuery({ now: NOW })],
    ['slotHealth', lastCandidate._healthBucketsGroupedQuery({ now: NOW, vmId: vmId(0) })],
  ]) {
    const rows = db.prepare('EXPLAIN (COSTS OFF) ' + plan.sql).all(...plan.params)
    queryPlans[name] = rows.map((row) => row['QUERY PLAN'])
    assert.ok(
      queryPlans[name].some((line) => line.includes('usage_logs')),
      name,
    )
  }

  const original = repository(Original)
  const candidate = repository(Candidate)
  const originalQueries = observeQueries(original)
  const candidateQueries = observeQueries(candidate)
  const scopes = [windows, [windows[0]], [windows[1]], [windows[2]]]
  let firstCandidate
  for (let i = 0; i < scopes.length; i++) {
    const opts = { accountWindows: scopes[i] }
    const actual = candidate.billingStats(opts)
    assert.deepStrictEqual(
      comparable(actual),
      comparable(expectedBillingStats(original.billingStats(opts))),
      `cross-scope complete result ${i + 1}`,
    )
    if (i === 0) firstCandidate = actual
  }
  assert.strictEqual(candidate.billingStats({ accountWindows: scopes[0] }), firstCandidate)
  assert.equal(originalQueries.costByAccount, 2 * scopes.length)
  assert.deepEqual(candidateQueries, { costByAccount: 0, _billingRollupQuery: scopes.length, healthBuckets: 1 })

  const originalMedian = median(timings.original_ms)
  const candidateMedian = median(timings.candidate_ms)
  const improvement = 1 - candidateMedian / originalMedian
  console.log(
    JSON.stringify(
      {
        baseline: BASE,
        node: process.version,
        database: 'disposable PostgreSQL',
        synthetic_rows: ROWS,
        slots: SLOTS,
        cold_trials_each: TRIALS,
        cold_definition: 'fresh repository; explicit opts.now bypasses both caches; no maintenance backfill',
        complete_results_equal: true,
        original_ms: timings.original_ms.map(ms),
        candidate_ms: timings.candidate_ms.map(ms),
        original_median_ms: ms(originalMedian),
        candidate_median_ms: ms(candidateMedian),
        median_improvement_pct: ms(improvement * 100),
        target_improvement_pct: 50,
        target_met: improvement >= 0.5,
        prepared_statement_shapes: Object.keys(queryPlans).length,
        query_plans: queryPlans,
        cross_scope: {
          scopes: scopes.length,
          original_queries: originalQueries,
          candidate_queries: candidateQueries,
          repeated_scope_hit: true,
        },
        production_writes: 0,
      },
      null,
      2,
    ),
  )
  assert.ok(improvement >= 0.5, 'candidate median cold calculation must improve by at least 50%')
} finally {
  globalThis.Date = NativeDate
  await close()
}

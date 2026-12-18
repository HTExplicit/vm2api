/**
 * Measure event-loop stalls for synchronous versus asynchronous billing.
 * Set VM2API_TEST_PG_URL to a disposable local PostgreSQL 18 server on v2.
 * Run: node scripts/benchmark-billing-worker.mjs --warmup 5 --rounds 5
 * --root selects the checkout under test. The legacy SQLite path uses a
 * private WAL database. Neither path uses the application database.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { benchmarkDatabase, median } from './benchmark-helpers.mjs'
import { billingWindows, seedBilling } from './benchmark-billing-fixture.mjs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    root: { type: 'string', default: fileURLToPath(new URL('../', import.meta.url)) },
    output: { type: 'string' },
    rows: { type: 'string', default: '60000' },
    slots: { type: 'string', default: '32' },
    warmup: { type: 'string', default: '5' },
    rounds: { type: 'string', default: '5' },
    target: { type: 'string', default: '80' },
    'timer-ms': { type: 'string', default: '1' },
    help: { type: 'boolean', default: false },
  },
})
if (values.help) {
  console.log(
    'Usage: node scripts/benchmark-billing-worker.mjs [--root PATH] [--output FILE] [--rows 60000] [--slots 32] [--warmup 5] [--rounds 5] [--target 80] [--timer-ms 1]',
  )
  process.exit(0)
}
function integer(name, minimum, maximum) {
  const value = Number(values[name])
  assert.ok(Number.isInteger(value) && value >= minimum && value <= maximum, `invalid --${name}`)
  return value
}
const ROOT = path.resolve(values.root)
const ROWS = integer('rows', 1, 10_000_000)
const SLOTS = integer('slots', 1, 10_000)
const WARMUP = integer('warmup', 0, 100)
const ROUNDS = integer('rounds', 1, 100)
const TARGET = integer('target', 0, 100)
const TIMER_MS = integer('timer-ms', 1, 100)
const moduleAt = (relative) => pathToFileURL(path.join(ROOT, relative)).href
const { UsageLogsRepo } = await import(moduleAt('legacy/node/src/lib/db/repos/usage-logs-repo.mjs'))
const { startSqlitePool, stopSqlitePool, usageRead, readAll } = await import(moduleAt('legacy/node/src/lib/db/sqlite-pool.mjs'))
assert.equal(typeof UsageLogsRepo.prototype.billingStatsReadOnly, 'function', 'checkout lacks read-only billing query')

const NOW = Date.now()
const opts = { accountWindows: billingWindows(SLOTS, NOW), now: NOW }
const rounded = (value) => Math.round(value * 1000) / 1000
const mib = (bytes) => rounded(bytes / 1024 / 1024)
const threadCpu = () => (typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : null)
const cpuMs = (end, start) =>
  start && end ? rounded((end.user + end.system - start.user - start.system) / 1000) : null
let poolStarted = false

async function measured(query) {
  // Arm and exercise the heartbeat before the query. Keep it alive after a
  // synchronous query so its first overdue callback records the entire stall.
  let previous = performance.now()
  let gaps = []
  let peakRss = process.memoryUsage.rss()
  const timer = setInterval(() => {
    const now = performance.now()
    gaps.push(now - previous)
    previous = now
    peakRss = Math.max(peakRss, process.memoryUsage.rss())
  }, TIMER_MS)
  try {
    await sleep(Math.max(10, TIMER_MS * 3))
    gaps = []
    previous = performance.now()
    const rssBefore = process.memoryUsage.rss()
    const processBefore = process.cpuUsage()
    const threadBefore = threadCpu()
    const started = performance.now()
    const value = await query()
    const elapsed = performance.now() - started
    const threadAfter = threadCpu()
    const processAfter = process.cpuUsage()
    const rssAfter = process.memoryUsage.rss()
    peakRss = Math.max(peakRss, rssAfter)
    await sleep(Math.max(5, TIMER_MS * 2))
    return {
      value,
      metrics: {
        elapsed_ms: rounded(elapsed),
        main_thread_max_gap_ms: rounded(Math.max(0, ...gaps)),
        heartbeat_callbacks: gaps.length,
        process_cpu_ms: cpuMs(processAfter, processBefore),
        main_thread_cpu_ms: cpuMs(threadAfter, threadBefore),
        rss_before_mib: mib(rssBefore),
        rss_after_mib: mib(rssAfter),
        rss_peak_observed_mib: mib(peakRss),
      },
    }
  } finally {
    clearInterval(timer)
  }
}

const fixture = await benchmarkDatabase(ROOT, 'billing_isolation')
const { db, dbPath, pgPool } = fixture
try {
  await seedBilling(fixture, ROWS, SLOTS, NOW)
  const direct = () => new UsageLogsRepo(db).billingStatsReadOnly(opts)
  const reference = direct()
  const rssBeforePool = process.memoryUsage.rss()
  let worker
  if (pgPool) {
    // v2 uses the native async repository. No SQLite reader or worker dispatch.
    const repo = new UsageLogsRepo(db, { pgPool })
    worker = () => {
      repo._billingBackfillAt = Date.now()
      return repo.billingStatsAsync({ ...opts, bypass: true })
    }
    await pgPool.query('SELECT 1')
  } else {
    startSqlitePool(dbPath)
    poolStarted = true
    await readAll('SELECT 1 AS ready')
    worker = () => usageRead({ kind: 'repo', method: 'billingStatsReadOnly', args: [opts] })
  }
  const rssAfterPool = process.memoryUsage.rss()

  for (let round = 0; round < WARMUP; round++) {
    assert.deepStrictEqual(direct(), reference, `direct warmup ${round + 1}`)
    assert.deepStrictEqual(await worker(), reference, `worker warmup ${round + 1}`)
  }
  const trials = { direct: [], worker: [] }
  for (let round = 0; round < ROUNDS; round++) {
    for (const mode of round % 2 === 0 ? ['direct', 'worker'] : ['worker', 'direct']) {
      const result = await measured(mode === 'direct' ? direct : worker)
      assert.deepStrictEqual(result.value, reference, `${mode} complete result, round ${round + 1}`)
      trials[mode].push(result.metrics)
    }
  }
  const summarize = (mode) => {
    const samples = trials[mode]
    return Object.fromEntries(
      [
        'elapsed_ms',
        'main_thread_max_gap_ms',
        'heartbeat_callbacks',
        'process_cpu_ms',
        'main_thread_cpu_ms',
        'rss_before_mib',
        'rss_after_mib',
        'rss_peak_observed_mib',
      ].map((key) => [
        key,
        samples.every((sample) => sample[key] === null) ? null : rounded(median(samples.map((sample) => sample[key]))),
      ]),
    )
  }
  const directMedian = summarize('direct')
  const workerMedian = summarize('worker')
  const reduction =
    directMedian.main_thread_max_gap_ms > 0
      ? 100 * (1 - workerMedian.main_thread_max_gap_ms / directMedian.main_thread_max_gap_ms)
      : 0
  const report = {
    schema_version: 1,
    benchmark: 'billing aggregation event-loop isolation',
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    module_root: ROOT,
    synthetic_rows: ROWS,
    slots: SLOTS,
    database: pgPool ? 'disposable local PostgreSQL 18' : 'temporary SQLite WAL',
    warmup_rounds_each: WARMUP,
    measured_rounds_each: ROUNDS,
    timer_interval_ms: TIMER_MS,
    cold_definition:
      'Fresh repository for each direct read. Fixed query time bypasses result caches. No historical cost maintenance.',
    complete_results_equal: true,
    baseline: 'UsageLogsRepo.billingStatsReadOnly on main thread',
    candidate: pgPool ? 'UsageLogsRepo.billingStatsAsync with pg.Pool' : 'SQLite reader pool billingStatsReadOnly',
    pool_start_rss_mib: {
      before: mib(rssBeforePool),
      after: mib(rssAfterPool),
      delta: mib(rssAfterPool - rssBeforePool),
    },
    median: { direct: directMedian, worker: workerMedian },
    main_thread_gap_reduction_pct: rounded(reduction),
    target_reduction_pct: TARGET,
    target_met: reduction >= TARGET,
    samples: trials,
    limitations: [
      'The same checkout runs both paths. Measurements cover synthetic aggregation only.',
      'PostgreSQL uses a pre-opened local test pool. The pool RSS fields describe reader setup only.',
      'Process CPU and RSS include Node workers. PostgreSQL server CPU and memory are separate.',
      'Observed RSS omits peaks between samples. Thread CPU requires Node support.',
      'External network requests exclude loopback database traffic.',
    ],
    network_requests: 0,
    real_model_calls: 0,
    production_writes: 0,
  }
  const json = JSON.stringify(report, null, 2)
  if (values.output) {
    const output = path.resolve(values.output)
    fs.mkdirSync(path.dirname(output), { recursive: true })
    fs.writeFileSync(output, `${json}\n`)
  }
  console.log(json)
  assert.ok(report.target_met, `main-thread heartbeat max-gap reduction must reach ${TARGET}%`)
} finally {
  try {
    if (poolStarted) await stopSqlitePool()
  } finally {
    await fixture.close()
  }
}

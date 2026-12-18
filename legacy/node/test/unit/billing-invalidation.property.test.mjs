import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { getCacheRuntime } from '../../src/lib/cache/index.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'

// A controllable read exercises the real repository cache without touching any database.
function pendingReads() {
  const starts = []
  const repo = Object.create(UsageLogsRepo.prototype)
  Object.assign(repo, {
    db: {},
    _billingStatsCache: new Map(),
    _billingStatsInflight: new Map(),
    _coverageMetaGen: 0,
    _scheduleBillingBackfillAsync: async () => {},
    _computeBillingStatsAsync() {
      const job = Promise.withResolvers()
      starts.push(job)
      return job.promise
    },
    _computeBillingStats() {
      return 'uncached'
    },
  })
  return { repo, starts }
}

function localDashboard(t, enabled = false) {
  const dashboard = getCacheRuntime().dashboard
  t.mock.method(dashboard, 'invalidateNamespaces', async () => {})
  t.mock.getter(dashboard.cache, 'enabled', () => enabled)
  return dashboard
}

test('invalidating billing isolates in-flight readers while callers in the new generation still share one load', async (t) => {
  localDashboard(t)
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 5 }), fc.boolean(), async (late, count, fail) => {
      const { repo, starts } = pendingReads()
      const first = repo.billingStatsAsync()
      const done = fail ? assert.rejects(first, /obsolete/) : first
      repo.invalidateBillingCache()
      const readers = Array.from({ length: count }, () => repo.billingStatsAsync())
      assert.equal(starts.length, 2)
      const settleOld = async () => {
        if (fail) starts[0].reject(new Error('obsolete'))
        else starts[0].resolve('old')
        const result = await done
        if (!fail) assert.equal(result, 'old')
      }
      if (!late) {
        await settleOld()
        assert.equal(repo._billingStatsCache.size, 0)
        readers.push(repo.billingStatsAsync())
        assert.equal(starts.length, 2)
      }
      starts[1].resolve('new')
      assert.deepEqual(await Promise.all(readers), Array(readers.length).fill('new'))
      if (late) await settleOld()
      assert.equal(repo.billingStatsReadOnly(), 'new')
      assert.equal(repo._billingStatsInflight.size, 0)
    }),
    {
      seed: 1250471,
      numRuns: 48,
      examples: [
        [false, 1, false],
        [true, 2, true],
      ],
    },
  )
})

test('an invalidated report finishing without a successor cannot refill the synchronous cache', async (t) => {
  localDashboard(t)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 6 }), fc.boolean(), async (times, bypass) => {
      const { repo, starts } = pendingReads()
      const first = repo.billingStatsAsync({ bypass })
      for (let i = 0; i < times; i++) repo.invalidateBillingCache()
      starts[0].resolve('old')
      assert.equal(await first, 'old')
      assert.equal(repo.billingStatsReadOnly(), 'uncached')
    }),
    { seed: 1250472, numRuns: 24, examples: [[1, false]] },
  )
})

test('a queued dashboard loader retains its original generation even if it starts after invalidation', async (t) => {
  const dashboard = localDashboard(t, true)
  const queue = []
  t.mock.method(dashboard, 'getOrSetSWR', (ns, key, load) => {
    const call = Promise.withResolvers()
    queue.push(() => call.resolve(load()))
    return call.promise
  })
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), async (currentFirst, finishFirst) => {
      const { repo, starts } = pendingReads()
      const older = repo.billingStatsAsync()
      repo.invalidateBillingCache()
      const current = repo.billingStatsAsync()
      const [a, b] = queue.splice(0)
      for (const run of currentFirst ? [b, a] : [a, b]) run()
      assert.equal(starts.length, 2)
      const releaseCurrent = async () => {
        starts[Number(!currentFirst)].resolve('new')
        assert.equal(await current, 'new')
      }
      if (finishFirst) await releaseCurrent()
      starts[Number(currentFirst)].resolve('old')
      assert.equal(await older, 'old')
      if (!finishFirst) await releaseCurrent()
      assert.equal(repo.billingStatsReadOnly(), 'new')
    }),
    {
      seed: 1250473,
      numRuns: 24,
      examples: [
        [false, false],
        [true, true],
      ],
    },
  )
})

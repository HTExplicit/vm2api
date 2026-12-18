import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import { test } from 'node:test'
import { runLoadStep } from '../../../../scripts/bench-20k/load-runner.mjs'
import { evaluateStepHealth } from '../../../../scripts/bench-20k/run-phase0.mjs'
import { evaluateClosedLoopAssertions, verifyClosedLoop } from '../../../../scripts/bench-20k/verify-closed-loop.mjs'

for (const workers of [1, 2, 4]) {
  test(`open-loop windows keep their duration and request count with ${workers} worker(s)`, async (t) => {
    const seen = new Set()
    const server = http.createServer((req, res) => {
      seen.add(req.headers['x-request-id'])
      req.resume()
      res.end('{}')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise((resolve) => server.close(resolve)))
    for (const [durationSec, expected] of [
      [0.125, 1],
      [0.375, 3],
    ]) {
      const before = seen.size
      const result = await runLoadStep({
        templates: [{ body: {} }],
        sutUrls: [`http://127.0.0.1:${server.address().port}`],
        apiKeys: ['bench-fixture'],
        targetRpm: 480,
        durationSec,
        workers,
        maxInflight: 8,
        panelPollers: 0,
      })
      assert.equal(result.scheduledCount, expected)
      assert.equal(result.completedCount, expected)
      assert.equal(seen.size - before, expected)
      assert.ok(result.dispatchDurationSec >= durationSec, JSON.stringify(result.dispatchDurationSec))
      assert.ok(result.totalDurationSec >= result.dispatchDurationSec)
      assert.ok(result.achievedRpm <= 480.001, String(result.achievedRpm))
      const wallMs = Date.parse(result.endWallIso) - Date.parse(result.startWallIso)
      assert.ok(Math.abs(wallMs - result.totalDurationSec * 1000) <= 1.5)
    }
  })
}

test('a positive loss is rejected at every tolerance below its measured fraction', () => {
  for (const total of [7, 100_000, 2_000_001, 10_000_001]) {
    for (const missing of [1, 2, 5]) {
      const fraction = missing / total
      for (const tolerance of [0, fraction * 0.99, fraction, fraction * 1.01]) {
        const result = evaluateClosedLoopAssertions(
          {
            expectedCompleted: total,
            actualUsageLogs: total - missing,
            apiKeyBilling: { passed: true },
          },
          { maxLossRate: tolerance },
        )
        assert.equal(result.passed, fraction <= tolerance, JSON.stringify({ total, missing, tolerance }))
        // Previously saved reports have a six-decimal rate and the original counts.
        const step = {
          load: {
            completedCount: total,
            nonInjectedErrors: missing,
            nonInjectedErrorRate: Number(fraction.toFixed(6)),
          },
        }
        assert.equal(evaluateStepHealth(step, { maxNonInjectedErrorRate: tolerance }).healthy, fraction <= tolerance)
      }
    }
  }
})

test('the inflight budget is shared across workers, including the remainder', async (t) => {
  const server = http.createServer((req, res) => {
    req.resume()
    setTimeout(() => res.end('{}'), 750)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  for (const [workers, maxInflight] of [
    [4, 0],
    [4, 1],
    [2, 3],
  ]) {
    const result = await runLoadStep({
      templates: [{ body: {} }],
      sutUrls: [`http://127.0.0.1:${server.address().port}`],
      apiKeys: ['bench-fixture'],
      targetRpm: 4800,
      durationSec: 0.125,
      workers,
      maxInflight,
      panelPollers: 0,
    })
    assert.equal(result.peakInflight, maxInflight)
    assert.equal(result.scheduledCount, result.completedCount + result.saturatedDrops)
    assert.ok(result.saturatedDrops > 0)
  }
})

test('billing counters can settle after logs drain, and a persistent difference still fails', async () => {
  for (const readyAfter of [1, 2, 4, Infinity]) {
    let reads = 0
    const pgClient = {
      async query(sql) {
        if (sql.includes('GROUP BY COALESCE(status')) return { rows: [{ status: 200, cnt: 10 }] }
        if (sql.includes('GROUP BY api_key_id'))
          return { rows: [{ api_key_id: 'sample', total_logs: 10, ok_logs: 10 }] }
        if (sql.includes('SELECT id, quota_requests_used')) {
          reads++
          const used = reads >= readyAfter ? 10 : 9
          return { rows: [{ id: 'sample', requests: used, quota_requests_used: used }] }
        }
        return { rows: [{ cnt: 10 }] }
      },
    }
    const result = await verifyClosedLoop({
      pgClient,
      expectedCompleted: 10,
      pollIntervalMs: 2,
      stableChecks: 1,
      drainTimeoutMs: Number.isFinite(readyAfter) ? 3000 : 30,
    })
    assert.equal(result.passed, Number.isFinite(readyAfter), String(readyAfter))
    assert.equal(result.checks.apiKeyBilling.passed, result.passed)
    if (result.passed) assert.equal(reads, readyAfter)
  }
})

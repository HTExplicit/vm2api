import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { MinuteWindow } from '../../src/lib/core/rpm-window.mjs'
import { ApiKeyStore } from '../../src/lib/admin/api-keys.mjs'
import { getCacheRuntime } from '../../src/lib/cache/index.mjs'
import { AccountQuota } from '../../src/lib/pool/account-quota.mjs'

const minute = 60_000
const epoch = 1_700_000_000_000
const db = { prepare: () => ({ get: () => null, all: () => [], run: () => ({ changes: 0 }) }) }
const key = (id, rpm) => ({ id, rpm, status: 'active' })
const makeStore = () => new ApiKeyStore({ db, writeBehindUsage: false })

test('key admission, quota display and account RPM agree with a per-identity minute of accepted events', async () => {
  const command = fc.record({
    id: fc.constantFrom('one', 'two', 'constructor'),
    delta: fc.oneof(fc.integer({ min: -50, max: 100 }), fc.constantFrom(0, 0, minute - 1, minute, minute + 1)),
    limit: fc.integer({ min: 0, max: 5 }),
    mode: fc.constantFrom('read', 'sync', 'async'),
  })
  await fc.assert(
    fc.asyncProperty(fc.array(command, { minLength: 4, maxLength: 80 }), async (commands) => {
      const store = makeStore()
      const quota = new AccountQuota({ db, writeBehindQuota: false })
      const history = new Map()
      let now = epoch
      for (const { id, delta, limit, mode } of commands) {
        now += delta
        const rec = key(id, limit)
        const live = (history.get(id) || []).filter((time) => now - time < minute)
        history.set(id, live)
        const blocked = limit > 0 && live.length >= limit
        const expected = blocked
          ? {
              ok: false,
              code: 'api_key_rate_limit',
              message: `API key rate limit exceeded (${limit}/min)`,
              status: 429,
              limit_type: 'rpm',
              current: live.length,
              limit,
              remaining: 0,
              reset_at: new Date(live[live.length - limit] + minute).toISOString(),
              retry_after: Math.max(1, Math.ceil((live[live.length - limit] + minute - now) / 1000)),
              detail: { rpm: limit, current: live.length },
            }
          : { ok: true }
        assert.deepEqual(store.canAccept(rec, now), expected)
        assert.deepEqual(await store.canAcceptAsync(rec, now), expected)
        if (mode !== 'read') {
          const got = mode === 'sync' ? store.acquire(rec, now) : await store.acquireAsync(rec, now)
          assert.deepEqual(got, expected)
          if (got.ok) {
            live.push(now)
            live.sort((a, b) => a - b)
            quota._rpmTouch(id, now)
            store.release(rec)
          }
        }
        assert.deepEqual(store._rpmState(id, now), { count: live.length, timestamps: live })
        assert.deepEqual(quota._rpmCount(id, now), { n: live.length, resetAt: live.length ? live[0] + minute : null })
        assert.equal(store.selfQuota(rec, now).rpm.current, live.length)
      }
    }),
    { seed: 1261201, numRuns: 120 },
  )
})

function checkDeadline(times, limit) {
  const store = makeStore()
  for (const time of times) store.acquire(key('hot', 0), time)
  const deadline = times.toSorted((a, b) => a - b)[times.length - limit] + minute
  const rec = key('hot', limit)
  assert.equal(store.canAccept(rec, epoch + 1000).reset_at, new Date(deadline).toISOString())
  assert.equal(store.canAccept(rec, deadline - 1).ok, false)
  assert.equal(store.canAccept(rec, deadline).ok, true)
}

test('upstream 953c259dd reports the first time a lowered RPM limit has room', () => {
  fc.assert(
    fc.property(
      fc.array(fc.integer({ min: 0, max: 950 }), { minLength: 2, maxLength: 32 }),
      fc.nat(30),
      (offsets, draw) => {
        const limit = 1 + (draw % offsets.length)
        checkDeadline(
          offsets.map((offset) => epoch + offset).sort((a, b) => a - b),
          limit,
        )
      },
    ),
    {
      seed: 1261202,
      numRuns: 80,
      examples: [
        [[20, 10, 10], 0],
        [[10, 10, 10], 1],
      ],
    },
  )
})

test('overlapping admissions use timestamp order for every reported expiry', () => {
  fc.assert(
    fc.property(fc.shuffledSubarray([0, 3, 5, 5, 8, 11], { minLength: 3 }), (offsets) => {
      const times = offsets.map((t) => epoch + t)
      for (let limit = 1; limit <= times.length; limit++) checkDeadline(times, limit)
    }),
    { seed: 1261203, numRuns: 55, examples: [[[8, 3, 0]]] },
  )
})

test('idle reads allocate no buckets and one sweep clears expired identities without visiting the fleet on each admission', () => {
  const store = makeStore()
  for (let i = 0; i < 2048; i++) {
    assert.equal(store._rpmCount('missing-' + i, epoch), 0)
    store.acquire(key('active-' + i, 0), epoch)
  }
  assert.equal(store.rpmBuckets.size, 2048)
  let visits = 0
  const entries = store.rpmBuckets[Symbol.iterator].bind(store.rpmBuckets)
  store.rpmBuckets[Symbol.iterator] = function* () {
    for (const entry of entries()) {
      visits++
      yield entry
    }
  }
  for (let i = 0; i < 64; i++) store.acquire(key('active-1', 0), epoch + 1)
  assert.ok(visits <= 2048, 'a burst in the same window triggered repeated full inventory scans')
  store.acquire(key('fresh', 0), epoch + minute)
  assert.equal(store.rpmBuckets.size, 2)
  assert.equal(store._rpmCount('active-1', epoch + minute), 64)
  assert.equal(store._rpmCount('active-1', epoch + minute + 1), 0)
})

test('distributed RPM uses its own reset and records only admitted requests in the local view', async (t) => {
  const store = makeStore()
  const cache = getCacheRuntime()
  t.mock.getter(cache.client, 'hasRedis', () => true)
  const rec = key('distributed', 3)
  const count = t.mock.method(cache.concurrency, 'getRpmCount', async () => 3)
  const check = t.mock.method(cache.concurrency, 'checkAndIncrRpm', async () => ({
    allowed: false,
    current: 4,
    resetAt: epoch + 4567,
    retryAfterSec: 5,
  }))
  const gate = await store.canAcceptAsync(rec, epoch)
  assert.equal(gate.reset_at, new Date((Math.floor(epoch / minute) + 1) * minute).toISOString())
  const denied = await store.acquireAsync(rec, epoch)
  assert.deepEqual(
    [denied.status, denied.current, denied.reset_at, denied.retry_after],
    [429, 4, new Date(epoch + 4567).toISOString(), 5],
  )
  assert.deepEqual(count.mock.calls[0].arguments, ['key', rec.id, 60])
  assert.deepEqual(check.mock.calls[0].arguments, ['key', rec.id, 3, 60])
  assert.equal(store._rpmCount(rec.id, epoch), 0)
  check.mock.mockImplementation(async () => ({ allowed: true }))
  assert.deepEqual(await store.acquireAsync(rec, epoch), { ok: true })
  assert.equal(store._rpmCount(rec.id, epoch), 1)
})

test('keys with no configured RPM retain only the observed minute while recording traffic', () => {
  const store = makeStore()
  const rec = key('unlimited', 0)
  for (let i = 0; i < 5000; i++) {
    const now = epoch + i * 1000
    assert.ok(store.acquire(rec, now).ok)
    store.release(rec)
    const bucket = store.rpmBuckets.get(rec.id)
    assert.ok(bucket.length <= 60)
    if (bucket.times) assert.ok(bucket.times.length <= 2 * bucket.length)
  }
  assert.equal(store.selfQuota(rec, epoch + 4_999_000).rpm.current, 60)
})

test('expiry visits the original sorted prefix exactly once across compaction, ties and clock rollback', () => {
  const operation = fc.record({
    elapsed: fc.constantFrom(-1000, -1, 0, 1, 59_999, 60_000),
    burst: fc.nat(6),
  })
  fc.assert(
    fc.property(fc.array(operation, { minLength: 3, maxLength: 64 }), (steps) => {
      const window = new MinuteWindow()
      let remaining = []
      let now = epoch
      for (const { elapsed, burst } of steps) {
        now += elapsed
        const visited = []
        window.expireEach(now, (time) => visited.push(time))
        assert.deepEqual(
          visited,
          remaining.filter((time) => now - time >= minute),
        )
        remaining = remaining.filter((time) => now - time < minute)
        for (let i = 0; i < burst; i++) {
          window.add(now)
          remaining.push(now)
        }
        remaining.sort((a, b) => a - b)
        assert.deepEqual(
          Array.from({ length: window.length }, (_, i) => window.at(i)),
          remaining,
        )
        assert.ok(window.times.length <= 2 * remaining.length)
      }
    }),
    { seed: 1251710, numRuns: 128 },
  )
})

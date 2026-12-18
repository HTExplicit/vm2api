import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { summarizePoolAvailability } from '../../src/lib/admin/notify.mjs'
import { dayStartIsoInTz } from '../../src/lib/admin/notify/snapshot.mjs'
import { isWithinQuietHours } from '../../src/lib/admin/notify/noise-engine.mjs'
import { createReportScheduler } from '../../src/lib/admin/notify/report-scheduler.mjs'
import { zonedWallToMs } from '../../src/lib/core/timezone.mjs'

const MINUTE = 60_000
const DAY = 86_400_000
const cases = [
  ['Australia/Sydney', '2024-10-06'],
  ['Australia/Sydney', '2024-04-07'],
  ['Australia/Lord_Howe', '2024-04-07'],
  ['Australia/Lord_Howe', '2024-10-06'],
  ['America/Santiago', '2026-09-06'],
  ['America/St_Johns', '2006-10-28'],
  ['America/St_Johns', '2006-10-29'],
  ['Asia/Kathmandu', '1986-01-01'],
  ['Pacific/Apia', '2011-12-29'],
  ['Pacific/Apia', '2011-12-31'],
  ['Pacific/Kwajalein', '1969-09-30'],
  ['Africa/Monrovia', '1972-01-07'],
  ['Asia/Shanghai', '1991-04-14'],
  ['Asia/Shanghai', '2028-02-29'],
  ['UTC', '2026-01-01'],
]

const boundaries = new Map()
// Observe the local date on the instant timeline. Includes dates that disappear
// and return during a rollback. Bisection refines the first/last sampled minute.
function dateBounds(zone, day) {
  const key = zone + '/' + day
  if (boundaries.has(key)) return boundaries.get(key)
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const belongs = (at) => fmt.format(at) === day
  const noon = Date.parse(day + 'T12:00:00Z')
  let first = null,
    last = null
  for (let at = noon - 2 * DAY; at <= noon + 2 * DAY; at += MINUTE) {
    if (belongs(at)) {
      first ??= at
      last = at
    }
  }
  function edge(lo, hi, matchesLeft) {
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (belongs(mid) === matchesLeft) lo = mid
      else hi = mid
    }
    return hi
  }
  const result = first == null ? null : [edge(first - MINUTE, first, false), edge(last, last + MINUTE, true) - 1]
  boundaries.set(key, result)
  return result
}

test('notification days start at the earliest actual instant of the observed local date', () => {
  fc.assert(
    fc.property(fc.constantFrom(...cases), fc.integer({ min: 0, max: 1 }), ([zone, day], edge) => {
      const bounds = dateBounds(zone, day)
      assert.ok(bounds)
      assert.equal(Date.parse(dayStartIsoInTz(bounds[edge], zone)), bounds[0], zone + ' ' + day)
      const [year, month, date] = day.split('-').map(Number)
      assert.equal(zonedWallToMs({ year, month, day: date }, zone), bounds[0])
    }),
    {
      seed: 35121,
      numRuns: 32,
      examples: cases.flatMap((c) => [
        [c, 0],
        [c, 1],
      ]),
    },
  )
  assert.equal(dayStartIsoInTz(Date.parse('2026-04-02T03:04:05Z'), 'not/a-zone'), '2026-04-02T00:00:00.000Z')
})

test('quiet hours use local clock minutes on both sides of folds, and keep the end exclusive', () => {
  const hhmm = (n) => String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0')
  fc.assert(
    fc.property(
      fc.constantFrom(...cases),
      fc.integer({ min: -16 * 60, max: 16 * 60 }),
      fc.integer({ min: 0, max: 1439 }),
      fc.integer({ min: 0, max: 1439 }),
      ([zone, day], offset, a, b) => {
        const at = Date.parse(day + 'T12:00:00Z') + offset * MINUTE
        const clock = new Intl.DateTimeFormat('en-GB', {
          timeZone: zone,
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
        }).format(at)
        const [hour, minute] = clock.split(':').map(Number)
        const cur = hour * 60 + minute
        for (const [start, end] of [
          [a, b],
          [cur, (cur + 1) % 1440],
          [(cur + 1439) % 1440, cur],
          [cur, cur],
        ]) {
          const wanted = start !== end && (cur - start + 1440) % 1440 < (end - start + 1440) % 1440
          assert.equal(isWithinQuietHours(at, { enabled: true, start: hhmm(start), end: hhmm(end) }, zone), wanted)
        }
      },
    ),
    { seed: 35122, numRuns: 50 },
  )
})

test('pool availability reuses a snapshot day boundary and preserves per-slot issue flags', (t) => {
  const utc = Date.parse('2026-06-01T16:00:00Z')
  const Native = Intl.DateTimeFormat
  let constructs = 0
  t.mock.method(Intl, 'DateTimeFormat', function (...args) {
    constructs++
    return new Native(...args)
  })
  fc.assert(
    fc.property(
      fc.array(fc.tuple(fc.boolean(), fc.constantFrom(-1, 0, 1, 3600000)), { minLength: 1, maxLength: 80 }),
      (rows) => {
        const vms = rows.map(([revoked, offset], i) => ({
          id: 'slot-' + i,
          has_token: true,
          status: 'running',
          availability: {
            key: 'bad',
            usable: false,
            reason: revoked ? 'revoked' : 'unavailable',
            probed_at: new Date(utc + offset).toISOString(),
          },
        }))
        constructs = 0
        const snapshot = summarizePoolAvailability(vms, utc + 3600000)
        assert.deepEqual(
          snapshot.accounts.map((a) => [a.today_unavailable, a.today_revoked, a.today_invalid]),
          rows.map(([revoked, offset]) => [offset >= 0, revoked && offset >= 0, !revoked && offset >= 0]),
        )
        assert.equal(snapshot.today_unavailable, rows.filter(([, offset]) => offset >= 0).length)
        assert.ok(constructs <= 2, 'timezone formatter constructions: ' + constructs)
      },
    ),
    { seed: 35123, numRuns: 30, examples: [[Array.from({ length: 64 }, () => [true, 0])]] },
  )
})

test('overlapping automatic reports deliver once per period and every forced resend still runs', async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 12 }), async (flags) => {
      let count = 0,
        active = 0,
        peak = 0
      const s = createReportScheduler({
        now: () => Date.UTC(2026, 0, 1, 12),
        onTrigger: async () => {
          count++
          peak = Math.max(peak, ++active)
          await new Promise((resolve) => setImmediate(resolve))
          active--
          return { ok: true }
        },
      })
      const replies = await Promise.all(flags.map((force) => s.triggerReport('daily', { force })))
      assert.equal(peak, 1)
      assert.equal(count, flags.filter(Boolean).length + Number(!flags[0]))
      assert.ok(replies.every((r) => r.ok))
      assert.equal((await s.triggerReport('daily', { force: false })).reason, 'already_sent_for_period')
    }),
    { seed: 35124, numRuns: 28, examples: [[[false, false]], [[false, true, false, true]]] },
  )
})

test('failed deliveries are retryable, unrelated reports overlap, and a late completion cannot rewind a newer watermark', async () => {
  const started = Promise.withResolvers(),
    release = Promise.withResolvers(),
    weekly = Promise.withResolvers()
  let now = Date.parse('2026-01-01T04:00:00Z')
  const periods = []
  let fail = true
  const s = createReportScheduler({
    now: () => now,
    onTrigger: async (type, { periodKey }) => {
      if (type === 'weekly') {
        weekly.resolve()
        return { ok: true }
      }
      periods.push(periodKey)
      if (periods.length === 1) {
        started.resolve()
        await release.promise
      }
      if (type === 'monthly' && fail) {
        fail = false
        throw new Error('test delivery failed')
      }
      return { ok: true }
    },
  })
  const first = s.triggerReport('daily', { force: false })
  await started.promise
  now += DAY
  const second = s.triggerReport('daily', { force: false })
  const independent = s.triggerReport('weekly', { force: false })
  await weekly.promise
  release.resolve()
  await Promise.all([first, second, independent])
  assert.deepEqual(periods, ['2026-01-01', '2026-01-02'])
  assert.equal((await s.triggerReport('daily', { force: false })).skipped, true)
  await assert.rejects(s.triggerReport('monthly', { force: false }), /test delivery failed/)
  assert.equal((await s.triggerReport('monthly', { force: false })).ok, true)
})

test('a successful report remains covered locally when an older persisted watermark cannot be updated', async () => {
  let sent = 0
  const old = { meta: { period_key: '2025-12-31' } }
  const s = createReportScheduler({
    now: () => Date.UTC(2026, 0, 1, 4),
    repo: {
      getIncidentState: () => old,
      upsertIncidentState: () => {
        throw new Error('fixture write failed')
      },
    },
    onTrigger: () => ({ ok: true, delivery: ++sent }),
  })
  assert.equal((await s.triggerReport('daily', { force: false })).delivery, 1)
  assert.equal((await s.triggerReport('daily', { force: false })).skipped, true)
  assert.equal((await s.triggerReport('daily')).delivery, 2)
})

test('date-only expiry covers the last millisecond even when the last hour repeats or the entire date is skipped', async () => {
  const { parseExpiryTimestampMs } = await import('../../src/lib/admin/notify/snapshot.mjs')
  const pairs = [...cases, ['Pacific/Apia', '2011-12-30'], ['Pacific/Kwajalein', '1993-08-21']]
  fc.assert(
    fc.property(fc.constantFrom(...pairs), ([zone, day]) => {
      const bounds = dateBounds(zone, day)
      assert.equal(parseExpiryTimestampMs(day, zone), bounds?.[1] ?? null, zone + ' ' + day)
    }),
    { seed: 35125, numRuns: 22, examples: pairs.map((p) => [p]) },
  )
})

test('host expiry reports preserve the first row and first-seen slot order under overlapping seat lists', async () => {
  const { collectExpirySnapshot } = await import('../../src/lib/admin/notify/snapshot.mjs')
  const id = fc.constantFrom('slot-a', 'slot-b', ' slot-a ', 'slot-c', '', null)
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.tuple(id, fc.array(id, { maxLength: 7 })), { minLength: 1, maxLength: 25 }),
      async (rows) => {
        const licenses = rows.map(([vm_id, vm_ids], i) => ({
          scope: 'host',
          host_id: 'fixture-host',
          vm_id,
          vm_ids,
          term: 'term-' + i,
          status: 'valid',
          expires_at: '2026-07-07T04:05:06Z',
        }))
        const result = await collectExpirySnapshot({
          cragLicenses: licenses,
          events: { subscription_expiring: false, api_key_expiring: false, crag_license_expiring: true },
        })
        const expected = []
        for (const [vm, others] of rows) {
          const ids = [vm, ...others.map((v) => String(v || '').trim())]
          for (const value of ids) if (value && !expected.includes(value)) expected.push(value)
        }
        assert.equal(result.crag_licenses.length, 1)
        assert.deepEqual(result.crag_licenses[0].vm_ids, expected)
        assert.equal(result.crag_licenses[0].slot_count, expected.length)
        assert.equal(result.crag_licenses[0].term, 'term-0')
      },
    ),
    { seed: 35126, numRuns: 35 },
  )
})

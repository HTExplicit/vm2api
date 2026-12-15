import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import * as quota from '../../src/lib/protocol/codex-usage.mjs'

const stamp = '2030-01-01T00:00:00.000Z'
const later = '2030-01-01T00:01:00.000Z'
const duration = fc.constantFrom(1, 45, 120, 300, 1440, 2880, 10080, 20160)
const percent = fc.integer({ min: 0, max: 100 })
const resetAt = (minutes) => new Date(Date.parse(stamp) + minutes * 60_000).toISOString()
const observations = (view) => view.windows.map((w) => [w.window_minutes, w.used_percent])

function raw(periods, values) {
  const extra = {}
  for (const [i, role] of ['primary', 'secondary'].entries()) {
    extra['codex_' + role + '_window_minutes'] = periods[i] ?? 0
    extra['codex_' + role + '_used_percent'] = values[i] ?? null
    if (periods[i]) extra['codex_' + role + '_reset_at'] = resetAt(periods[i])
  }
  return extra
}

test('fork b73b3fbea resolves absent fields against the standard alias with the matching duration', () => {
  fc.assert(
    fc.property(fc.boolean(), fc.boolean(), percent, percent, (swapped, primaryOnly, short, long) => {
      const p = swapped ? 300 : 10080
      const s = swapped ? 10080 : 300
      const extra = {
        codex_5h_used_percent: short,
        codex_7d_used_percent: long,
        codex_5h_window_minutes: 300,
        codex_7d_window_minutes: 10080,
      }
      if (primaryOnly) extra.codex_primary_window_minutes = p
      else extra.codex_secondary_window_minutes = s
      const read = () => quota.extraToCodexSnapshot(extra)
      assert.deepEqual(
        [read().primary_used_percent, read().secondary_used_percent],
        swapped ? [short, long] : [long, short],
      )
      extra.codex_primary_used_percent = null
      assert.equal(read().primary_used_percent, null)
      extra.codex_primary_used_percent = 0
      assert.equal(read().primary_used_percent, 0)
    }),
    {
      seed: 1262601,
      numRuns: 120,
      examples: [
        [true, true, 0, 100],
        [true, false, 100, 0],
      ],
    },
  )
})

test('custom periods never borrow usage or reset data from a different duration', () => {
  fc.assert(
    fc.property(fc.constantFrom(45, 120, 1440, 2880), fc.boolean(), percent, (minutes, matches, used) => {
      const extra = {
        codex_primary_window_minutes: minutes,
        codex_secondary_window_minutes: 0,
        codex_7d_window_minutes: matches ? minutes : 10080,
        codex_7d_used_percent: used,
        codex_7d_reset_at: stamp,
      }
      const [window] = quota.buildCodexUsageView(extra).windows
      assert.equal(window.window_minutes, minutes)
      assert.equal(window.used_percent, matches ? used : null)
      assert.equal(window.reset_at, matches ? stamp : null)
    }),
    {
      seed: 1262602,
      examples: [
        [1440, false, 89],
        [1440, true, 0],
      ],
    },
  )
})

test('fork cb893f19e timing-only response headers do not create a new measurement', () => {
  fc.assert(
    fc.property(duration, fc.nat(3600), fc.boolean(), (minutes, seconds, primary) => {
      const role = primary ? 'primary' : 'secondary'
      const headers = {
        ['X-Codex-' + role + '-Window-Minutes']: String(minutes),
        ['X-Codex-' + role + '-Reset-After-Seconds']: String(seconds),
      }
      assert.equal(quota.extraFromCodexHeaders(headers, Date.parse(stamp)), null)
      headers['X-Codex-' + role + '-Used-Percent'] = '0'
      assert.equal(quota.extraFromCodexHeaders(headers, Date.parse(stamp))['codex_' + role + '_used_percent'], 0)
    }),
    { seed: 1262603 },
  )
})

test('saved readings survive role swaps, partial updates, empty responses and serialization', () => {
  const periods = fc.uniqueArray(duration, { minLength: 2, maxLength: 2 })
  fc.assert(
    fc.property(periods, percent, percent, percent, fc.boolean(), (p, a, b, next, swap) => {
      const order = swap ? [...p].reverse() : [...p]
      const before = quota.codexUsageWithSample(raw(p, [a, b]), {}, { sampledAt: stamp })
      const saved = structuredClone(before)
      const update = quota.codexUsageWithSample(raw(order, [next, null]), before, { sampledAt: later })
      const last = new Map([
        [p[0], a],
        [p[1], b],
        [order[0], next],
      ])
      const expected = [...last].sort(([x], [y]) => x - y)
      assert.deepEqual(observations(update.last_success), expected)
      assert.equal(update.windows.find((w) => w.window_minutes === order[1]).used_percent, null)
      assert.equal(update.pending_refresh, true)
      assert.equal(update.last_success_at, later)
      assert.deepEqual(before, saved)
      const pending = quota.codexUsageWithSample(raw(order, []), JSON.parse(JSON.stringify(update)), {
        sampledAt: '2031-01-01',
      })
      assert.deepEqual(observations(pending.last_success), expected)
      assert.deepEqual(quota.buildCodexUsageView(pending.last_success.snapshot).windows, pending.last_success.windows)
      assert.equal(pending.last_success_at, later)
      assert.equal(pending.pending_refresh, true)
      assert.ok(pending.windows.every((w) => w.used_percent == null))
      const recovered = quota.codexUsageWithSample(raw([1440], [0]), pending, { sampledAt: stamp })
      assert.deepEqual(observations(recovered.last_success), [[1440, 0]])
      assert.equal(recovered.pending_refresh, false)
    }),
    { seed: 1262604, numRuns: 180, examples: [[[120, 1440], 73, 99, 0, true]] },
  )
})

test('duplicate durations retain one whole reading, including its reset and a measured zero', () => {
  const optional = fc.option(percent, { nil: null })
  fc.assert(
    fc.property(duration, optional, optional, (minutes, first, second) => {
      const snapshot = {
        primary_window_minutes: minutes,
        primary_used_percent: first,
        primary_reset_at: stamp,
        primary_reset_after_seconds: 10,
        secondary_window_minutes: minutes,
        secondary_used_percent: second,
        secondary_reset_at: later,
        secondary_reset_after_seconds: 20,
      }
      const windows = quota.extractCodexWindows(snapshot)
      assert.equal(windows.length, 1)
      const useSecond = first == null && second != null
      assert.deepEqual(
        [windows[0].window_minutes, windows[0].used_percent, windows[0].reset_at, windows[0].reset_after_seconds],
        [minutes, useSecond ? second : first, useSecond ? later : stamp, useSecond ? 20 : 10],
      )
    }),
    {
      seed: 1262615,
      examples: [
        [300, 0, 100],
        [10080, null, 0],
        [45, null, null],
      ],
    },
  )
})

test('a saved legacy view can recover a custom reading even when its old last-success placeholder is empty', () => {
  fc.assert(
    fc.property(duration, percent, (minutes, used) => {
      const extra = { ...raw([minutes], [used]), codex_usage_updated_at: stamp }
      const previous = {
        ...quota.buildCodexUsageView(extra),
        last_success_at: stamp,
        last_success: quota.buildCodexUsageView({}),
      }
      const pending = quota.codexUsageWithSample(raw([minutes], []), previous, {
        pendingReason: 'quota_sample_missing',
      })
      assert.equal(pending.last_success.windows.find((w) => w.window_minutes === minutes)?.used_percent, used)
      assert.equal(pending.last_success_at, stamp)
      assert.ok(pending.windows.every((w) => w.used_percent == null))
    }),
    { seed: 1262605 },
  )
})

test('role rotation carries omitted fields from the matching period and preserves alias-only slot files', () => {
  fc.assert(
    fc.property(duration, duration, percent, percent, (from, to, short, long) => {
      const previous = raw([from, to], [short, long])
      const update = {
        codex_primary_window_minutes: to,
        codex_primary_used_percent: 0,
        codex_secondary_window_minutes: from,
        codex_secondary_used_percent: short,
      }
      const moved = quota.mergeCodexUsage(previous, update).extra
      assert.equal(moved.codex_primary_reset_at, resetAt(to))
      assert.equal(moved.codex_secondary_reset_at, resetAt(from))
      const resized = quota.mergeCodexUsage(moved, {
        codex_primary_window_minutes: 37,
        codex_primary_used_percent: 0,
      }).extra
      assert.equal(resized.codex_primary_reset_at, null)
      const legacy = {
        codex_5h_used_percent: short,
        codex_5h_window_minutes: 300,
        codex_7d_used_percent: long,
        codex_7d_window_minutes: 10080,
        codex_usage_updated_at: stamp,
      }
      const partial = quota.normalizeCodexExtra({ codex_primary_window_minutes: 300, codex_primary_used_percent: 0 })
      assert.deepEqual(observations(quota.buildCodexUsageView(quota.mergeCodexUsage(legacy, partial).extra)), [
        [300, 0],
        [10080, long],
      ])
      const empty = quota.mergeCodexUsage(legacy, { codex_usage_updated_at: later })
      assert.equal(empty.sampledAt, null)
      assert.equal(empty.extra.codex_usage_updated_at, stamp)
    }),
    { seed: 1262608, numRuns: 120 },
  )
})

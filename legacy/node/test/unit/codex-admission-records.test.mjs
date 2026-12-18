import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { observeSlotFiles } from '../../../../scripts/benchmark-helpers.mjs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { createSchedulerRuntime } from '../../src/lib/scheduler/scheduler-runtime.mjs'
import { getVm, listVms, persistCodexUsage, syncCodexQuotaSchedule } from '../../src/lib/vm/vm-registry.mjs'
import { captureOpenaiAuth } from '../../src/lib/oauth/openai-auth-state.mjs'
import { atomicWriteJson, invalidateReadCache, setVmWriteHook } from '../../src/lib/vm/vm-file.mjs'
import {
  codexCreditsFromHeaders, codexFailureParkFallbackMs, codexQuotaPark, codexUsageHeaders, extraFromCodexHeaders,
} from '../../src/lib/protocol/codex-usage.mjs'
import { resetOpenAIAccountRuntime } from '../../src/lib/pool/openai-account-runtime.mjs'

beforeEach((t) => {
  resetOpenAIAccountRuntime()
  // This fixture inspects Node's dynamic quota fields, which are omitted in embedded mode.
  const embedded = process.env.KIN_GATEWAY_EMBEDDED
  process.env.KIN_GATEWAY_EMBEDDED = '0'
  t.after(() => {
    if (embedded === undefined) delete process.env.KIN_GATEWAY_EMBEDDED
    else process.env.KIN_GATEWAY_EMBEDDED = embedded
  })
})

function fleet(t, records) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-admission-records-'))
  t.after(() => {
    setVmWriteHook(null)
    invalidateReadCache()
    fs.rmSync(root, { recursive: true, force: true })
  })
  for (const [id, patch] of Object.entries(records)) {
    fs.mkdirSync(path.join(root, 'vms', id), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'vms', `${id}.json`),
      JSON.stringify({ id, platform: 'openai', family: 'codex', status: 'running', schedulable: true, ...patch }),
    )
    fs.writeFileSync(
      path.join(root, 'vms', id, 'codex-credentials.json'),
      JSON.stringify({ accounts: [{ access_token: 'test-at', refresh_token: 'test-rt' }] }),
    )
  }
  return root
}

function limited(reset) {
  return { codex: { extra: { codex_5h_used_percent: 100, ...(reset ? { codex_5h_reset_at: reset } : {}) } } }
}

function codexTelemetry(root, routing = {}) {
  const runtime = createSchedulerRuntime({
    cfg: { paths: { project: root } },
    getRoutingConfig: () => routing,
    getVms: () => listVms(root, routing, { reconcileCodexQuota: true }),
    accountQuota: {},
    client: { isStandby: true, stopped: true },
  })
  return runtime.buildTelemetryBatch().filter((node) => node.node_key.startsWith('codex_vm:'))
}

function eligibleCodexIds(root, routing) {
  // A soft quota hold is reported separately from the operator's on/off switch.
  return codexTelemetry(root, routing)
    .filter((node) => node.schedulable && node.codex_quota_limited === false)
    .map((node) => node.node_key.slice('codex_vm:'.length))
}

test('11e53c219 stable candidate selection reads each slot once without rewriting records', (t) => {
  const reads = []
  const lists = t.mock.method(fs, 'readdirSync')
  fc.assert(fc.property(fc.integer({ min: 1, max: 14 }), fc.integer({ min: 1, max: 3 }), (count, rounds) => {
    const ids = Array.from({ length: count }, (_, i) => 'vm-' + String.fromCharCode(97 + i))
    const root = fleet(t, Object.fromEntries(ids.map(id => [id, {}])))
    const dir = path.join(root, 'vms')
    const files = ids.map(id => path.join(dir, id + '.json'))
    const before = files.map(file => fs.readFileSync(file, 'utf8'))
    let writes = 0
    setVmWriteHook(() => writes++)
    for (let round = 0; round < rounds; round++) {
      invalidateReadCache()
      reads.length = 0
      lists.mock.resetCalls()
      const restore = observeSlotFiles(dir, (op, file) => {
        if (op === 'readFileSync' && files.includes(file)) reads.push(file)
      })
      let picked
      try { picked = eligibleCodexIds(root) } finally { restore() }
      assert.deepEqual([...picked].sort(), ids)
      assert.equal(lists.mock.calls.filter(call => call.arguments[0] === dir).length, 1)
      assert.deepEqual(reads.sort(), files)
    }
    assert.equal(writes, 0)
    assert.deepEqual(files.map(file => fs.readFileSync(file, 'utf8')), before)
  }), { seed: 32811, numRuns: 28, examples: [[2, 2]] })
})

test('an unchanged quota restriction skips file and DB mirror writes, but a new reset is immediate', (t) => {
  const reset = new Date(Date.now() + 3_600_000).toISOString()
  const root = fleet(t, { 'vm-a': limited(reset) })
  let writes = 0
  setVmWriteHook(() => writes++)
  assert.equal(syncCodexQuotaSchedule(root, getVm(root, 'vm-a')).changed, true)
  assert.equal(writes, 1)
  const file = path.join(root, 'vms', 'vm-a.json')
  const before = fs.readFileSync(file, 'utf8')
  assert.equal(syncCodexQuotaSchedule(root, getVm(root, 'vm-a')).changed, false)
  assert.equal(writes, 1)
  assert.equal(fs.readFileSync(file, 'utf8'), before)

  const updated = getVm(root, 'vm-a')
  const nextReset = new Date(Date.now() + 7_200_000).toISOString()
  updated.codex.extra.codex_5h_reset_at = nextReset
  fs.writeFileSync(file, JSON.stringify(updated))
  assert.equal(syncCodexQuotaSchedule(root, getVm(root, 'vm-a')).changed, true)
  assert.equal(getVm(root, 'vm-a').temp_unschedulable_until, Date.parse(nextReset))
  assert.equal(writes, 2)
})

test('a missing restriction copy is repaired rather than mistaken for an unchanged state', (t) => {
  const reset = new Date(Date.now() + 3_600_000).toISOString()
  const root = fleet(t, {
    'vm-a': {
      ...limited(reset),
      temp_unschedulable_reason: 'quota_5h_header',
      temp_unschedulable_until: Date.parse(reset),
    },
  })
  assert.equal(syncCodexQuotaSchedule(root, getVm(root, 'vm-a')).changed, true)
  const stored = getVm(root, 'vm-a')
  assert.equal(stored.claude.temp_unschedulable_reason, stored.temp_unschedulable_reason)
  assert.equal(stored.claude.temp_unschedulable_until, stored.temp_unschedulable_until)
})

test('local quota without a reset removes the previous expiry and then stays unchanged', (t) => {
  const oldUntil = Date.now() + 3_600_000
  const root = fleet(t, {
    'vm-a': {
      codex: { extra: { codex_5h_used_percent: 80 } },
      temp_unschedulable_reason: 'quota_5h_local',
      temp_unschedulable_until: oldUntil,
      claude: { temp_unschedulable_reason: 'quota_5h_local', temp_unschedulable_until: oldUntil },
    },
  })
  const policy = { limit_5h: 0.7 }
  assert.equal(syncCodexQuotaSchedule(root, getVm(root, 'vm-a'), { policy }).changed, true)
  const stored = getVm(root, 'vm-a')
  assert.equal(stored.temp_unschedulable_until, undefined)
  assert.equal(stored.claude.temp_unschedulable_until, undefined)
  assert.equal(syncCodexQuotaSchedule(root, stored, { policy }).changed, false)
})

test('missing hard-quota reset retains the existing rolling five-minute hold', (t) => {
  const root = fleet(t, { 'vm-a': limited() })
  const firstNow = Date.now()
  const first = syncCodexQuotaSchedule(root, getVm(root, 'vm-a'), { now: firstNow })
  assert.equal(first.until, firstNow + 300_000)
  const second = syncCodexQuotaSchedule(root, getVm(root, 'vm-a'), { now: firstNow + 1000 })
  assert.equal(second.changed, true)
  assert.equal(second.until, firstNow + 301_000)
  assert.equal(getVm(root, 'vm-a').temp_unschedulable_until, second.until)
})

test('quota reset and policy changes affect the next admission without a refresh interval', (t) => {
  const reset = Date.now() + 3_600_000
  const root = fleet(t, { 'vm-a': limited(new Date(reset).toISOString()), 'vm-b': {} })
  assert.deepEqual(eligibleCodexIds(root), ['vm-b'])
  t.mock.method(Date, 'now', () => reset + 1)
  assert.deepEqual(new Set(eligibleCodexIds(root)), new Set(['vm-a', 'vm-b']))
  assert.equal(getVm(root, 'vm-a').temp_unschedulable_reason, undefined)
  t.mock.restoreAll()

  const file = path.join(root, 'vms', 'vm-a.json')
  const vm = getVm(root, 'vm-a')
  vm.codex.extra = { codex_5h_used_percent: 80, codex_5h_reset_at: new Date(reset).toISOString() }
  fs.writeFileSync(file, JSON.stringify(vm))
  assert.deepEqual(eligibleCodexIds(root, { codex: { quota: { limit_5h: 0.7 } } }), ['vm-b'])
  assert.deepEqual(
    new Set(eligibleCodexIds(root, { codex: { quota: { limit_5h: 0.9 } } })),
    new Set(['vm-a', 'vm-b']),
  )
})

test('legacy quota-off migration is visible in the same candidate load and manual off stays off', (t) => {
  const reset = new Date(Date.now() + 3_600_000).toISOString()
  const restriction = { temp_unschedulable_reason: 'quota_5h_header', temp_unschedulable_until: Date.parse(reset) }
  const root = fleet(t, {
    'vm-legacy': { schedulable: false, schedule_disabled_reason: 'quota_5h_header', schedule_manual: false },
    'vm-legacy-limited': {
      ...limited(reset),
      ...restriction,
      claude: restriction,
      schedulable: false,
      schedule_disabled_reason: 'quota_5h_header',
      schedule_manual: false,
    },
    'vm-manual': {
      ...limited(reset),
      schedulable: false,
      schedule_disabled_reason: 'disabled',
      schedule_manual: true,
      schedule_off: true,
    },
  })
  const picked = eligibleCodexIds(root)
  assert.deepEqual(picked, ['vm-legacy'])
  const restored = getVm(root, 'vm-legacy')
  assert.equal(restored.schedulable, true)
  assert.equal(restored.schedule_disabled_reason, null)
  assert.equal(getVm(root, 'vm-legacy-limited').schedulable, true)
  assert.equal(getVm(root, 'vm-legacy-limited').schedule_disabled_reason, null)
  assert.equal(getVm(root, 'vm-manual').schedule_off, true)
  assert.equal(getVm(root, 'vm-manual').schedulable, false)
  assert.equal(getVm(root, 'vm-manual').schedule_manual, true)
})

test('quota persistence errors still propagate rather than silently excluding the slot', (t) => {
  const root = fleet(t, { 'vm-a': limited(new Date(Date.now() + 3_600_000).toISOString()) })
  const file = path.join(root, 'vms', 'vm-a.json')
  const before = fs.readFileSync(file)
  const failure = new Error('test quota write failed')
  const publish = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw failure
    return publish(from, to)
  })
  assert.throws(() => eligibleCodexIds(root), (error) => error === failure)
  assert.deepEqual(fs.readFileSync(file), before)
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp')), [])
  t.mock.restoreAll()
  assert.deepEqual(eligibleCodexIds(root), [])
  assert.equal(getVm(root, 'vm-a').temp_unschedulable_reason, 'quota_5h_header')
})

test('a non-Codex visible inventory keeps its existing empty-Codex error', (t) => {
  const root = fleet(t, { 'vm-claude': { platform: 'anthropic', family: 'claude' } })
  assert.deepEqual(eligibleCodexIds(root), [])
})

test('a changing quota hold never toggles the operator switch or becomes a hard fault', (t) => {
  const root = fleet(t, { 'vm-a': {} })
  const file = path.join(root, 'vms', 'vm-a.json')
  const original = getVm(root, 'vm-a')
  const reset = new Date(Date.now() + 3_600_000).toISOString()
  fc.assert(fc.property(fc.integer({ min: 31, max: 98 }), fc.boolean(), (used, limitedFirst) => {
    const extra = { codex_5h_used_percent: used, codex_5h_reset_at: reset }
    fs.writeFileSync(file, JSON.stringify({ ...original, codex: { extra } }))
    invalidateReadCache(file)
    for (const limited of [limitedFirst, !limitedFirst]) {
      const quota = { limit_5h: (used + (limited ? -1 : 1)) / 100 }
      const [node] = codexTelemetry(root, { codex: { quota } })
      assert.equal(node.schedulable, true)
      assert.equal(node.unschedulable_reason, null)
      assert.equal(node.codex_quota_limited, limited)
      assert.equal(node.temp_unschedulable_reason, null)
      const record = getVm(root, 'vm-a')
      assert.equal(record.schedulable, true)
      assert.equal(record.temp_unschedulable_reason ?? null, limited ? 'quota_5h_local' : null)
    }
  }), { seed: 1250416, numRuns: 48 })
})

test('hop observations preserve explicit persistence and parse response headers only once', (t) => {
  const root = fleet(t, { 'vm-a': {} })
  const file = path.join(root, 'vms', 'vm-a.json')
  const baseline = fs.readFileSync(file, 'utf8')
  const now = Date.UTC(2026, 6, 1, 0)
  t.mock.timers.enable({ apis: ['Date'], now })
  const pct = fc.option(fc.integer({ min: 0, max: 110 }))
  const observation = fc.record({
    primary: pct,
    secondary: pct,
    reset: fc.option(fc.integer({ min: -900, max: 45000 })),
    credit: fc.option(fc.boolean()),
    exhausted: fc.boolean(),
  })
  fc.assert(
    fc.property(observation, ({ primary, secondary, reset, credit, exhausted }) => {
      fs.writeFileSync(file, baseline)
      invalidateReadCache(file)
      const headers = {
        'X-CODEX-primary-used-percent': primary,
        'x-codex-primary-window-minutes': 300,
        'x-codex-primary-reset-after-seconds': reset,
        'x-codex-secondary-used-percent': secondary == null ? null : [secondary],
        'x-codex-secondary-window-minutes': 10080,
        'X-Codex-Credits-Has-Credits': credit,
        'x-codex-credits-unlimited': credit == null ? null : false,
      }
      const extra = extraFromCodexHeaders(headers, now)
      const credits = codexCreditsFromHeaders(headers, now)
      assert.deepEqual(codexUsageHeaders(headers, now), { extra, credits })
      // The full-returning API and the original hop decision serve as the reference.
      if (extra || credits || exhausted) {
        const fallback = now + codexFailureParkFallbackMs({ usageLimitReached: true })
        const limitedUntil = exhausted ? (extra && codexQuotaPark(extra, now).until) || fallback : null
        const result = persistCodexUsage(root, 'vm-a', { headers, extra, limitedUntil, quotaExceeded: exhausted, now })
        assert.deepEqual(result, getVm(root, 'vm-a'))
      }
      const expected = fs.readFileSync(file, 'utf8')
      fs.writeFileSync(file, baseline)
      invalidateReadCache(file)
      let scans = 0
      const observed = new Proxy(headers, {
        ownKeys: (obj) => {
          scans++
          return Reflect.ownKeys(obj)
        },
      })
      persistCodexUsage(root, 'vm-a', { fromHop: true, headers: observed, quotaExceeded: exhausted, now })
      assert.equal(scans, 1)
      assert.equal(fs.readFileSync(file, 'utf8'), expected)
    }),
    {
      seed: 319487,
      numRuns: 72,
      examples: [false, true].flatMap((exhausted) =>
        [null, true].map((credit) => [{ primary: null, secondary: null, reset: null, credit, exhausted }]),
      ),
    },
  )
})

test('normal replies read the slot once and empty observations do not touch the slot', (t) => {
  const root = fleet(t, { 'vm-a': {} })
  const dir = path.join(root, 'vms')
  const file = path.join(dir, 'vm-a.json')
  const calls = []
  const restore = observeSlotFiles(dir, (op, target) => {
    if (target === file) calls.push(op)
  })
  try {
    persistCodexUsage(root, 'vm-a', { fromHop: true })
    assert.deepEqual(calls, [])
    persistCodexUsage(root, 'vm-a', { fromHop: true, headers: { 'x-codex-primary-used-percent': 12 } })
    assert.deepEqual(calls, ['readFileSync'])
  } finally {
    restore()
  }
  assert.equal(getVm(root, 'vm-a').codex.extra.codex_primary_used_percent, 12)
})

test('a credential change while parsing a response discards the previous account observation', (t) => {
  const root = fleet(t, { 'vm-a': {} })
  const file = path.join(root, 'vms', 'vm-a.json')
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 1e6 }), fc.boolean(), (revision, exhausted) => {
      const current = { id: 'vm-a', family: 'codex', platform: 'openai', codex: { credential_revision: revision } }
      atomicWriteJson(file, current)
      const auth = captureOpenaiAuth(root, 'vm-a')
      const replacement = { ...current, codex: { credential_revision: revision + 1, email: 'new@example.invalid' } }
      let changes = 0
      const headers = {
        get 'x-codex-primary-used-percent'() {
          changes++
          atomicWriteJson(file, replacement)
          return '92'
        },
      }
      const result = persistCodexUsage(root, 'vm-a', { fromHop: true, auth, headers, quotaExceeded: exhausted })
      assert.equal(changes, 1)
      assert.equal(result, null)
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), replacement)
    }),
    { seed: 832669, numRuns: 32 },
  )
})

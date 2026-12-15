import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { REBIND_EGRESS_STALE_TAG, reconcileRebindEgressStaleHolds } from '../../src/lib/vm/proxy-egress-guard.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'
import { CodexRuntimeStore, setActiveCodexRuntimeStore } from '../../src/lib/pool/codex-runtime-store.mjs'
import { CodexRuntimeRepo } from '../../src/lib/db/repos/codex-runtime-repo.mjs'
import {
  getVm,
  listVms,
  patchVmRecord,
  setScheduleHold,
  setScheduleOff,
  syncCodexQuotaSchedule,
} from '../../src/lib/vm/vm-registry.mjs'
import * as vmFiles from '../../src/lib/vm/vm-file.mjs'

test('bdf520a8f a verified rebind can lift only its own hold and never reopens an operator stop', async (t) => {
  const f = heldSlot(t)
  const scenario = fc.record({
    edits: fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
    outcome: fc.constantFrom('verified', 'unverified', 'stopped', 'inactive'),
    change: fc.constantFrom('none', 'time', 'tag', 'proxy'),
  })
  const check = fc.asyncProperty(scenario, async ({ edits, outcome, change }) => {
    const { root: project } = f
    const id = 'vm-01'
    f.reset()
    const read = () => getVm(project, id, { mergeRuntime: false })
    const original = read().schedule_hold
    assert.equal(original.detail.tag, REBIND_EGRESS_STALE_TAG)
    for (const off of edits) {
      setScheduleOff(project, id, off)
      assert.deepEqual(read().schedule_hold, original)
      assert.equal(read().schedulable, false)
    }
    let active = true,
      checks = 0
    const lifted = await reconcileRebindEgressStaleHolds(project, {
      isActive: () => active,
      check: async (slot, proxy) => {
        checks++
        assert.deepEqual([slot, proxy], [id, 'px-one'])
        if (change !== 'none')
          patchVmRecord(project, id, (record) => {
            if (change === 'time') record.schedule_hold.at = new Date(Date.parse(original.at) + 1000).toISOString()
            if (change === 'tag') record.schedule_hold.detail.tag = 'different-operation'
            if (change === 'proxy') record.proxy.id = 'px-two'
          })
        if (outcome === 'inactive') active = false
        return { ok: outcome !== 'unverified', checked: true, running: outcome !== 'stopped' }
      },
    })
    const shouldClear = change === 'none' && outcome === 'verified'
    const after = read()
    assert.equal(checks, 1)
    assert.deepEqual(lifted, shouldClear ? [id] : [])
    assert.equal(Boolean(after.schedule_hold), !shouldClear)
    assert.equal(Boolean(after.schedule_off), edits.at(-1))
    assert.equal(after.schedulable, shouldClear && !edits.at(-1))
    assert.equal(after.proxy.id, change === 'proxy' ? 'px-two' : 'px-one')
  })
  await fc.assert(check, {
    seed: 1930171,
    numRuns: 52,
    examples: [
      [{ edits: [true], outcome: 'verified', change: 'none' }],
      [{ edits: [true, false], outcome: 'verified', change: 'none' }],
      [{ edits: [false], outcome: 'verified', change: 'time' }],
      [{ edits: [true], outcome: 'verified', change: 'proxy' }],
      [{ edits: [false], outcome: 'verified', change: 'tag' }],
    ],
  })
})

test('queued cancellation and callback failure preserve FIFO and release the final power-change marker', async () => {
  const { vmLockBusy, vmPowerChangePending, withVmLock, withVmPowerChange } = vmFiles
  const step = fc.constantFrom('aborted', 'success', 'throws', 'power', 'power-error')
  const check = fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 18 }), async (ops) => {
    const key = Symbol('slot'),
      head = Promise.withResolvers(),
      entered = Promise.withResolvers()
    const first = withVmLock(key, async () => {
      entered.resolve()
      await head.promise
    })
    await entered.promise
    let active = 0
    const ran = []
    const results = ops.map((kind, index) => {
      const controller = new AbortController()
      const task = async () => {
        assert.equal(vmLockBusy(key), true)
        if (kind.startsWith('power')) assert.equal(vmPowerChangePending(key), true)
        assert.equal(active++, 0)
        ran.push(index)
        await Promise.resolve()
        active--
        if (kind === 'throws' || kind === 'power-error') throw new Error('test error')
        return index
      }
      const pending = kind.startsWith('power')
        ? withVmPowerChange(key, task)
        : withVmLock(key, task, { signal: controller.signal })
      const observed = pending.then(
        (v) => v,
        (error) => error.message,
      )
      if (kind === 'aborted') controller.abort(new Error('cancelled'))
      return observed
    })
    assert.equal(vmLockBusy(key), true)
    assert.equal(
      vmPowerChangePending(key),
      ops.some((x) => x.startsWith('power')),
    )
    await withVmLock(Symbol('different'), () => assert.deepEqual(ran, []))
    head.resolve()
    await first
    assert.deepEqual(
      await Promise.all(results),
      ops.map((kind, i) =>
        kind === 'aborted' ? 'cancelled' : kind === 'throws' || kind === 'power-error' ? 'test error' : i,
      ),
    )
    assert.deepEqual(
      ran,
      ops.flatMap((k, i) => (k === 'aborted' ? [] : [i])),
    )
    assert.equal(active, 0)
    assert.equal(vmLockBusy(key), false)
    assert.equal(vmPowerChangePending(key), false)
  })
  await fc.assert(check, {
    seed: 1930172,
    numRuns: 108,
    examples: [[['aborted', 'power-error', 'power', 'throws', 'success']], [['aborted']]],
  })
})

function heldSlot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rebind-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  const file = path.join(root, 'vms', 'vm-01.json')
  fs.mkdirSync(path.dirname(file))
  const vm = {
    id: 'vm-01',
    status: 'running',
    schedulable: true,
    proxy_cli_enabled: true,
    proxy: { id: 'px-one', host: '127.0.0.1', port: 1080, url: 'socks5h://127.0.0.1:1080' },
  }
  const install = () => setScheduleHold(root, vm.id, 'maintenance', { tag: REBIND_EGRESS_STALE_TAG })
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  const reset = () => {
    fs.writeFileSync(file, JSON.stringify(vm))
    install()
    return read()
  }
  return { root, file, install, read, reset }
}

test('replacing a rebind hold in the same clock tick cannot be cleared by an older verification', async (t) => {
  const f = heldSlot(t)
  const check = fc.asyncProperty(
    fc.integer({ min: 1, max: 4 }),
    fc.boolean(),
    fc.boolean(),
    async (count, clear, legacy) => {
      const original = f.reset()
      if (legacy) {
        delete original.schedule_hold.revision
        fs.writeFileSync(f.file, JSON.stringify(original))
      }
      let fresh
      const lifted = await reconcileRebindEgressStaleHolds(f.root, {
        check: () => {
          for (let i = 0; i < count; i++) {
            if (clear)
              patchVmRecord(f.root, 'vm-01', (record) => {
                delete record.schedule_hold
              })
            f.install()
            // Make the recorded time collide deterministically, even on a slow filesystem.
            patchVmRecord(f.root, 'vm-01', (record) => {
              record.schedule_hold.at = original.schedule_hold.at
            })
          }
          fresh = f.read()
          return { ok: true, checked: true, running: true }
        },
      })
      assert.ok(fresh)
      assert.deepEqual(lifted, [])
      assert.deepEqual(f.read(), fresh)
      assert.equal(f.read().schedulable, false)
      const next = await reconcileRebindEgressStaleHolds(f.root, {
        check: () => ({ ok: true, checked: true, running: true }),
      })
      assert.deepEqual(next, ['vm-01'])
    },
  )
  await fc.assert(check, {
    seed: 1930173,
    numRuns: 18,
    examples: [
      [1, false, false],
      [1, true, true],
      [2, false, true],
    ],
  })
})

test('a concurrent update while staging the cleared hold keeps the newer record untouched', async (t) => {
  const f = heldSlot(t)
  const write = fs.writeFileSync
  let pending
  t.mock.method(fs, 'writeFileSync', (to, body, ...args) => {
    const result = write(to, body, ...args)
    if (pending && typeof body === 'string' && body.includes('"vm-01"') && !body.includes('"schedule_hold"')) {
      const data = pending
      pending = null
      write(f.file, data)
    }
    return result
  })
  const check = fc.asyncProperty(fc.string({ maxLength: 64 }), fc.boolean(), async (note, off) => {
    const original = f.reset()
    const newer = JSON.stringify({ ...original, note, schedule_off: off })
    pending = newer
    const lifted = await reconcileRebindEgressStaleHolds(f.root, {
      check: () => ({ ok: true, running: true, checked: true }),
    })
    assert.equal(pending, null)
    assert.deepEqual(lifted, [])
    assert.equal(fs.readFileSync(f.file, 'utf8'), newer)
  })
  await fc.assert(check, {
    seed: 1930174,
    numRuns: 24,
    examples: [
      ['later', true],
      ['', false],
    ],
  })
})

test('unversioned holds created before upgrade still clear after a matching verification', async (t) => {
  const f = heldSlot(t)
  const record = f.reset()
  delete record.schedule_hold.revision
  fs.writeFileSync(f.file, JSON.stringify(record))
  assert.deepEqual(await reconcileRebindEgressStaleHolds(f.root, { check: () => ({ ok: true, running: true }) }), [
    'vm-01',
  ])
  assert.equal(f.read().schedule_hold, undefined)
})

test('a shadowed quota cannot create a PostgreSQL restriction for the canonical slot', async (t) => {
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'quota_alias' })
  const store = new CodexRuntimeStore({ db, pgPool })
  const repo = new CodexRuntimeRepo(db)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-alias-'))
  const dir = path.join(root, 'vms')
  fs.mkdirSync(dir)
  setActiveCodexRuntimeStore(store)
  t.after(async () => {
    await store.close()
    await close()
    fs.rmSync(root, { recursive: true })
  })
  await fc.assert(
    fc.asyncProperty(fc.constantFrom('5h', '7d'), fc.integer({ min: 1, max: 30 }), async (window, minutes) => {
      const id = 'home'
      const slot = { id, platform: 'openai', family: 'codex', schedulable: true }
      const extra = {
        ['codex_' + window + '_used_percent']: 100,
        ['codex_' + window + '_reset_at']: new Date(Date.now() + minutes * 60000).toISOString(),
      }
      fs.writeFileSync(path.join(dir, 'home.json'), JSON.stringify(slot))
      fs.writeFileSync(path.join(dir, 'z-copy.json'), JSON.stringify({ ...slot, codex: { extra } }))
      assert.equal(listVms(root, {}, { reconcileCodexQuota: true }).length, 2)
      await store.flush()
      assert.equal(store.get(id), null)
      assert.equal(repo.get(id), null)
      assert.equal(store.stats().flush_errors, 0)
    }),
    {
      seed: 1930217,
      numRuns: 10,
      examples: [
        ['5h', 30],
        ['7d', 30],
      ],
    },
  )
})

test('unchanged PostgreSQL quota restrictions need no mirror rewrite or second critical flush', async (t) => {
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'quota_park' })
  const store = new CodexRuntimeStore({ db, pgPool })
  setActiveCodexRuntimeStore(store)
  t.after(async () => {
    await store.close()
    await close()
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-park-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  fs.mkdirSync(path.join(root, 'vms'))
  const repo = new CodexRuntimeRepo(db)
  let serial = 0
  const check = fc.asyncProperty(
    fc.boolean(),
    fc.constantFrom('5h', '7d'),
    fc.integer({ min: 1, max: 8 }),
    fc.integer({ min: 1, max: 60000 }),
    async (mirror, window, repeats, delta) => {
      const now = Date.now()
      const reset = now + 3600000
      // Generated cases must not inherit a later database revision when the
      // wall clock moves backwards. Each case still updates the same slot.
      const id = 'vm-a-' + ++serial
      const slot = { id, platform: 'openai', family: 'codex', schedulable: true, ...(mirror && { claude: {} }) }
      const file = path.join(root, 'vms', id + '.json')
      const initial = JSON.stringify(slot)
      fs.writeFileSync(file, initial)
      const sample = (until) => ({
        ['codex_' + window + '_used_percent']: 100,
        ['codex_' + window + '_reset_at']: new Date(until).toISOString(),
        ['codex_' + window + '_window_minutes']: window === '5h' ? 300 : 10080,
        codex_usage_updated_at: new Date(now).toISOString(),
      })
      const sync = () => syncCodexQuotaSchedule(root, JSON.parse(initial), { now })
      store.put(
        id,
        { extra: sample(reset), temp_unschedulable_reason: null, temp_unschedulable_until_ms: null },
        { now },
      )
      await store.flush()
      const first = sync()
      assert.equal(first.changed, true)
      assert.equal(first.reason, 'quota_' + window + '_header')
      await store.flush()
      const settled = store.stats()
      for (let i = 0; i < repeats; i++) assert.equal(sync().changed, false)
      await store.flush()
      assert.equal(store.stats().flushed_rows, settled.flushed_rows)
      assert.equal(store.stats().hot_vm_json_writes_avoided, settled.hot_vm_json_writes_avoided)
      assert.equal(repo.get(id).temp_unschedulable_until_ms, reset)
      store.patch(id, slot, { extra: sample(reset + delta) }, { now })
      assert.equal(sync().changed, true)
      assert.equal(sync().changed, false)
      await store.flush()
      assert.equal(repo.get(id).temp_unschedulable_until_ms, reset + delta)
      const local = { ...sample(reset + delta), ['codex_' + window + '_used_percent']: 90 }
      const policy = { ['limit_' + window]: 0.8 }
      const reconcile = () => syncCodexQuotaSchedule(root, JSON.parse(initial), { now, policy })
      store.patch(id, slot, { extra: local }, { now })
      assert.equal(reconcile().changed, true)
      assert.equal(reconcile().changed, false)
      await store.flush()
      assert.equal(repo.get(id).temp_unschedulable_reason, 'quota_' + window + '_local')
      delete local['codex_' + window + '_reset_at']
      store.patch(id, slot, { extra: local }, { now })
      assert.equal(reconcile().changed, true)
      assert.equal(reconcile().changed, false)
      await store.flush()
      assert.equal(repo.get(id).temp_unschedulable_until_ms, null)
      assert.equal(store.stats().flush_errors, 0)
      assert.equal(fs.readFileSync(file, 'utf8'), initial)
    },
  )
  await fc.assert(check, {
    seed: 1930205,
    numRuns: 32,
    examples: [
      [false, '7d', 1, 1],
      [true, '5h', 4, 1000],
      [false, '5h', 1, 1],
    ],
  })
})

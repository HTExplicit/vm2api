import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { handleAfoPanelRoute } from '../../src/lib/afo/integration-ext.mjs'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { getVm, patchVmRecord, bindVmProxy, setScheduleOff } from '../../src/lib/vm/vm-registry.mjs'
import { setVmWriteHook, vmLockBusy, withVmLock } from '../../src/lib/vm/vm-file.mjs'
import { slotNetworkForVm } from '../../src/lib/vm/egress.mjs'
import { restoreCodexSlotReady } from '../../src/lib/vm/slot-runtime.mjs'
import { powerOnSlot } from '../../src/lib/vm/slot-recovery.mjs'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-intent-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  const id = 'slot-one'
  const file = path.join(root, 'vms', id + '.json')
  fs.mkdirSync(path.dirname(file))
  const proxy = { id: 'unit', host: '127.0.0.1', port: 1080, scheme: 'socks5' }
  const other = { ...proxy, port: 2080 }
  const vm = { id, platform: 'openai', family: 'codex', status: 'running', proxy, runtime: { type: 'docker' } }
  const reset = () => fs.writeFileSync(file, JSON.stringify(vm))
  reset()
  const read = () => getVm(root, id, { fresh: true, mergeRuntime: false })
  const patch = (data) => patchVmRecord(root, id, data)
  const container = { running: true, role: 'codex', networkMode: slotNetworkForVm(vm) }
  const calls = []
  const ops = {
    ensureProxyEgress: async () => ({ ok: true }),
    inspectContainer: () => container,
    reloadSlot: async () => {
      calls.push('reload')
      return { ok: true, runtime: { type: 'docker', pid: 77 } }
    },
    stopCodexKernelAndWait: async () => {
      calls.push('stop')
      return { ok: true }
    },
    writeCodexKernelConfig: () => calls.push('config'),
    ensureCodexKernel: async () => {
      calls.push('kernel')
      return { ok: true, reused: true }
    },
  }
  const restore = (override = {}) => restoreCodexSlotReady(vm, root, { routing: {}, ops: { ...ops, ...override } })
  const panelStop = async (stopSlot) => {
    const result = {}
    const handler = createPanelHandler({
      cfg: { paths: { project: root } },
      routingConfig: {},
      kernelPolicyOps: { stopSlot },
      requireAuth(req) {
        req.apiKeyKind = 'master'
        return true
      },
      readBody: async () => ({}),
      json(_res, status, body) {
        Object.assign(result, { status, body })
        return true
      },
    })
    await handler(
      { method: 'POST', headers: { host: 'localhost' } },
      {},
      new URL('http://localhost/api/panel/vms/' + id + '/stop'),
    )
    return result
  }
  return { root, id, vm, file, proxy, other, calls, read, reset, patch, restore, panelStop }
}

test('a completed stop/start, schedule toggle or proxy round trip invalidates an earlier restore', async (t) => {
  const f = fixture(t)
  const change = {
    power() {
      f.patch({ status: 'stopped' })
      f.patch((vm) => {
        vm.status = 'running'
      })
    },
    schedule() {
      setScheduleOff(f.root, f.id, true)
      setScheduleOff(f.root, f.id, false)
    },
    proxy() {
      bindVmProxy(f.root, f.id, f.other)
      bindVmProxy(f.root, f.id, f.proxy)
    },
    endpoint() {
      f.patch((vm) => {
        vm.proxy.port++
      })
      f.patch((vm) => {
        vm.proxy.port--
      })
    },
    reset() {
      f.patch({ slot_epoch: 1 })
    },
    network() {
      f.patch((vm) => {
        vm.runtime.egress_mode = 'shared'
      })
      f.patch((vm) => {
        delete vm.runtime.egress_mode
      })
    },
    enabled() {
      f.patch({ enabled: false })
      f.patch({ enabled: true })
    },
    node() {
      f.patch({ node_id: 'second' })
      f.patch({ node_id: null })
    },
    hypervisor() {
      f.patch((vm) => {
        vm.runtime.type = 'host'
      })
      f.patch((vm) => {
        vm.runtime.type = 'docker'
      })
    },
  }
  const mutations = Object.keys(change)
  const stages = ['egress', 'reload', 'stop', 'kernel']
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...mutations),
      fc.constantFrom(...stages),
      fc.string(),
      async (kind, stage, note) => {
        f.calls.length = 0
        f.reset()
        let bytes
        const visit = (name, value) => {
          f.calls.push(name)
          if (stage === name) {
            change[kind]()
            f.patch({ note })
            bytes = fs.readFileSync(f.file, 'utf8')
          }
          return value
        }
        const result = await f.restore({
          ensureProxyEgress: async () => visit('egress', { ok: true }),
          inspectContainer: () => null,
          reloadSlot: async () => visit('reload', { ok: true, runtime: { type: 'docker', pid: 101 } }),
          stopCodexKernelAndWait: async () => visit('stop', { ok: true }),
          ensureCodexKernel: async () => visit('kernel', { ok: true }),
        })
        assert.equal(result.code, 'slot_intent_changed')
        const trace = ['egress', 'reload', 'stop', 'config', 'kernel']
        assert.deepEqual(f.calls, trace.slice(0, trace.indexOf(stage) + 1))
        assert.equal(fs.readFileSync(f.file, 'utf8'), bytes)
        assert.equal(f.read().note, note)
      },
    ),
    { seed: 4318052, numRuns: 100, examples: mutations.flatMap((k) => stages.map((s) => [k, s, ''])) },
  )
})

test('unrelated edits, other slots, unchanged values and failed writes do not invalidate startup', async (t) => {
  const f = fixture(t)
  const other = path.join(f.root, 'vms', 'other.json')
  fs.writeFileSync(other, JSON.stringify({ ...f.vm, id: 'other' }))
  await fc.assert(
    fc.asyncProperty(fc.string(), fc.boolean(), fc.nat(10000), async (note, off, pid) => {
      f.reset()
      f.patch({ schedule_off: off })
      const before = f.read().startup_intent_id
      const result = await f.restore({
        ensureProxyEgress: async () => {
          f.patch({ note, status: 'running', runtime: { type: 'docker', pid } })
          bindVmProxy(f.root, f.id, f.proxy)
          f.patch((record) => {
            record.status = 'stopped'
            return false
          })
          assert.throws(
            () =>
              f.patch(() => {
                throw new Error('aborted patch')
              }),
            /aborted patch/,
          )
          patchVmRecord(f.root, 'other', { status: 'stopped' })
          patchVmRecord(f.root, 'other', { status: 'running' })
          return { ok: true }
        },
      })
      assert.equal(result.action, 'kernel-only')
      assert.equal(result.reused, true)
      const after = f.read()
      assert.equal(after.note, note)
      assert.equal(after.runtime.pid, pid)
      assert.equal(after.schedule_off, off)
      assert.equal(after.startup_intent_id, before)
    }),
    { seed: 4318053, numRuns: 40 },
  )
})

test('a second process completes a stop/start between probes even with a frozen wall clock', async (t) => {
  const f = fixture(t)
  const registry = new URL('../../src/lib/vm/vm-registry.mjs', import.meta.url)
  const script = `
    import { patchVmRecord } from ${JSON.stringify(registry.href)}
    const [root, id] = process.argv.slice(1)
    const D = Date
    globalThis.Date = class extends D { constructor(...args) { super(...(args.length ? args : [0])) } }
    patchVmRecord(root, id, { status: 'stopped' })
    patchVmRecord(root, id, { status: 'running', runtime: { type: 'docker', pid: 902 } })
  `
  const result = await f.restore({
    inspectContainer: () => null,
    reloadSlot: async () => {
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.root, f.id], { encoding: 'utf8' })
      assert.equal(run.status, 0, run.stderr)
      assert.equal(f.read().runtime.pid, 902)
      return { ok: true, runtime: { type: 'docker', pid: 111 } }
    },
  })
  assert.equal(f.read().runtime.pid, 902)
  assert.deepEqual(f.calls, [])
  assert.equal(result.code, 'slot_intent_changed')
})

test('a manual stop in progress wins before any recovery side effect, then releases its slot', async (t) => {
  const f = fixture(t)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const stop = f.panelStop(async () => {
    entered.resolve()
    await release.promise
    return { ok: true, runtime: { type: 'docker', pid: 99, ip: '127.0.0.1' } }
  })
  await Promise.race([entered.promise, stop.then(() => assert.fail('stop was not entered'))])
  try {
    assert.equal(vmLockBusy(f.file), true)
    const res = await f.restore({
      ensureProxyEgress: async () => {
        f.calls.push('egress')
        return { ok: true }
      },
    })
    assert.deepEqual(f.calls, [])
    assert.equal(res.skipped, true)
    f.patch({ note: 'concurrent update' })
  } finally {
    release.resolve()
    await stop
  }
  assert.equal((await stop).status, 200)
  assert.equal(vmLockBusy(f.file), false)
  const vm = f.read()
  assert.equal(vm.note, 'concurrent update')
  assert.equal(vm.status, 'stopped')
  assert.equal(vm.runtime.pid, null)
  assert.equal(vm.runtime.ip, null)
  assert.equal(vm.schedule_off, true)
  assert.equal(vm.schedule_off_reason, 'stopped')
  f.patch({ status: 'running' })
  assert.equal((await f.restore()).ok, true)
})

test('a failed manual stop releases its guard and does not change the slot', async (t) => {
  const f = fixture(t)
  const bytes = fs.readFileSync(f.file, 'utf8')
  assert.equal((await f.panelStop(async () => ({ ok: false, error: 'halt failed' }))).status, 500)
  assert.equal(fs.readFileSync(f.file, 'utf8'), bytes)
  assert.equal((await f.restore()).action, 'kernel-only')
  assert.equal(vmLockBusy(f.file), false)
})

test('a slot deleted while the panel waits for shutdown is not recreated from the old snapshot', async (t) => {
  const f = fixture(t)
  const result = await f.panelStop(async () => {
    fs.unlinkSync(f.file)
    return { ok: true }
  })
  assert.equal(fs.existsSync(f.file), false)
  assert.equal(result.status, 404)
  assert.equal(vmLockBusy(f.file), false)
})

test('power-on after a successful recovery supersedes an older attempt even when the slot stayed running', async (t) => {
  const f = fixture(t)
  const result = await f.restore({
    ensureProxyEgress: async () => {
      const started = await powerOnSlot({
        projectRoot: f.root,
        id: f.id,
        proxyPool: { ensureBoundToVm: () => f.proxy },
        afoBackendModeStore: { getConfig: () => ({}) },
        fillTimezone: async () => {},
        ops: { startSlotReady: async () => ({ ok: true, runtime: { type: 'docker', pid: 209 } }) },
      })
      assert.equal(started.ok, true)
      return { ok: true }
    },
  })
  assert.equal(f.read().runtime.pid, 209)
  assert.deepEqual(f.calls, [])
  assert.equal(result.code, 'slot_intent_changed')
})

test('a newer write during staging cannot be replaced or mirrored by the old restore', async (t) => {
  const f = fixture(t)
  const write = fs.writeFileSync
  let during
  const mirrored = []
  setVmWriteHook((file, vm) => {
    if (file === f.file) mirrored.push(vm)
  })
  t.after(() => setVmWriteHook(null))
  t.mock.method(fs, 'writeFileSync', (target, data, ...args) => {
    const result = write(target, data, ...args)
    if (during && typeof data === 'string' && data.includes('"pid": 77')) {
      const callback = during
      during = null
      callback()
    }
    return result
  })
  for (const mode of ['stop', 'deleted', 'other edit']) {
    f.reset()
    f.calls.length = 0
    mirrored.length = 0
    const bytes = JSON.stringify({ ...f.vm, status: mode === 'stop' ? 'stopped' : 'running', note: 'preserve' })
    during = () => (mode === 'deleted' ? fs.unlinkSync(f.file) : write(f.file, bytes))
    const result = await f.restore({ inspectContainer: () => null })
    assert.equal(during, null)
    assert.deepEqual(f.calls, ['reload'])
    assert.equal(mirrored.length, 0)
    if (mode === 'deleted') assert.equal(fs.existsSync(f.file), false)
    else assert.equal(fs.readFileSync(f.file, 'utf8'), bytes)
    assert.ok(result.skipped || result.code === 'slot_intent_changed')
    assert.equal(
      fs.readdirSync(path.dirname(f.file)).some((file) => file.endsWith('.tmp')),
      false,
    )
  }
})

test('a pending metadata edit does not veto an otherwise valid startup', async (t) => {
  const f = fixture(t)
  await withVmLock(f.file, async () => {
    f.patch({ note: 'valid' })
    assert.equal((await f.restore()).action, 'kernel-only')
  })
})

test('the last queued power operation retains ownership after a predecessor fails', async (t) => {
  const f = fixture(t)
  const arrived = Promise.withResolvers()
  const wake = Promise.withResolvers()
  const next = Promise.withResolvers()
  const done = Promise.withResolvers()
  const first = f.panelStop(async () => {
    arrived.resolve()
    await wake.promise
    return { ok: false, error: 'operator failure' }
  })
  await arrived.promise
  const second = f.panelStop(async () => {
    next.resolve()
    await done.promise
    return { ok: false, error: 'second failure' }
  })
  try {
    wake.resolve()
    await Promise.all([first, next.promise])
    assert.equal((await f.restore()).skipped, true)
    assert.deepEqual(f.calls, [])
  } finally {
    done.resolve()
    await second
  }
  assert.equal((await f.restore()).action, 'kernel-only')
  assert.equal(vmLockBusy(f.file), false)
})

test('restart cannot power on a slot deleted during shutdown', async (t) => {
  const f = fixture(t)
  let status
  let boots = 0
  const result = await handleAfoPanelRoute(
    { method: 'POST', apiKeyKind: 'master' },
    {},
    '/api/panel/vms/' + f.id + '/restart',
    {
      cfg: { paths: { project: f.root } },
      backendModeStore: { getConfig: () => ({}) },
      json(_res, code) {
        status = code
        return true
      },
      stopSlotImpl: async () => {
        fs.unlinkSync(f.file)
        return { ok: true }
      },
      powerOnSlotImpl: async () => {
        boots++
        return { ok: false, status: 500, error: 'unexpected boot' }
      },
    },
  )
  assert.equal(result, true)
  assert.equal(boots, 0)
  assert.equal(status, 404)
  assert.equal(fs.existsSync(f.file), false)
  assert.equal(vmLockBusy(f.file), false)
})

test('unchanged startup guards re-read disk but do not decode the full record at every checkpoint', async (t) => {
  const f = fixture(t)
  const read = fs.readFileSync
  const parse = JSON.parse
  const raw = JSON.stringify({ ...f.vm, test_payload: 'telemetry'.repeat(1024) })
  fs.writeFileSync(f.file, raw)
  let reads = 0,
    decodes = 0
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === f.file) reads++
    return read(target, ...args)
  })
  t.mock.method(JSON, 'parse', (text, ...args) => {
    if (text === raw) decodes++
    return parse(text, ...args)
  })
  const result = await f.restore({
    ensureProxyEgress: async (_root, proxy) => {
      proxy.port = 2080
      return { ok: true }
    },
    writeCodexKernelConfig: (_root, vm) => assert.equal(vm.proxy.port, f.vm.proxy.port),
    ensureCodexKernel: async (_exec, { startupRecoveryCheck }) => {
      for (let i = 0; i < 16; i++) assert.equal(startupRecoveryCheck(), null)
      return { ok: true, reused: true }
    },
  })
  assert.equal(result.ok, true)
  assert.ok(reads >= 20, 'each asynchronous boundary still checks the current file')
  assert.equal(decodes, 1, 'unchanged content is decoded once per restore')
})

test('repeated recovery checkpoints notice equal-size replacements, deletions and damaged records', async (t) => {
  const f = fixture(t)
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 10 }),
      fc.constantFrom('stop', 'revision', 'delete', 'broken', 'metadata'),
      async (checks, action) => {
        const current = { ...f.vm, startup_intent_id: 'a', note: 1 }
        const raw = JSON.stringify(current)
        fs.writeFileSync(f.file, raw)
        const result = await f.restore({
          ensureCodexKernel: async (_exec, { startupRecoveryCheck: check }) => {
            for (let i = 0; i < checks; i++) assert.equal(check(), null)
            if (action === 'delete') fs.unlinkSync(f.file)
            else if (action === 'broken') fs.writeFileSync(f.file, '{')
            else {
              if (action === 'stop') current.status = 'stopped'
              if (action === 'revision') current.startup_intent_id = 'b'
              if (action === 'metadata') current.note++
              const next = JSON.stringify(current)
              assert.equal(next.length, raw.length)
              fs.writeFileSync(f.file, next)
            }
            if (action === 'broken') {
              assert.throws(check, SyntaxError)
              fs.writeFileSync(f.file, raw)
            }
            const interrupted = check()
            if (action === 'stop' || action === 'delete') assert.equal(interrupted?.skipped, true)
            else if (action === 'revision') assert.equal(interrupted?.code, 'slot_intent_changed')
            else assert.equal(interrupted, null)
            return interrupted ?? { ok: true, reused: true }
          },
        })
        if (action === 'revision') assert.equal(result.ok, false)
        else if (action === 'delete' || action === 'stop') assert.equal(result.skipped, true)
        else assert.equal(result.reused, true)
      },
    ),
    { seed: 18314, numRuns: 38 },
  )
})

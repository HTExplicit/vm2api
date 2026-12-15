import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { SchedulerRuntime, resolveExitId } from '../../src/lib/scheduler/scheduler-runtime.mjs'
import { startVmWatch, stopVmWatch } from '../../src/lib/vm/vm-db-sync.mjs'
import { atomicWriteJson, invalidateReadCache } from '../../src/lib/vm/vm-file.mjs'
import * as registry from '../../src/lib/vm/vm-registry.mjs'

const params = { protocol: 'openai.responses', model: 'gpt-5.5', apiKeyKind: 'master' }
function selected(node, id) {
  return { lease_id: id, selected_node: { node_key: 'codex_vm:' + node, node_type: 'codex_vm', node_id: node } }
}

const exitFor = (root, id) => registry.schedulerVmReaders(root, () => ({})).getVmForExit(id)

// Cached reads check a path with stat and then read a descriptor on a miss.
// With caching disabled the path is passed directly to readFileSync.
function observeRecordReads(t, visit) {
  for (const method of ['statSync', 'readFileSync']) {
    const original = fs[method]
    t.mock.method(fs, method, (target, ...args) => {
      if (typeof target === 'string') visit(target)
      return original(target, ...args)
    })
  }
}

function fleet(t) {
  const parent = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(parent, 'lease-exit-'))
  const dir = path.join(root, 'vms')
  fs.mkdirSync(dir)
  t.after(() => {
    invalidateReadCache()
    assert.equal(fs.realpathSync(root), root)
    assert.equal(path.dirname(root), parent)
    fs.rmSync(root, { recursive: true })
  })
  const write = (id, patch, name = id) =>
    atomicWriteJson(path.join(dir, name + '.json'), {
      id,
      family: 'codex',
      platform: 'openai',
      status: 'running',
      schedulable: true,
      ...patch,
    })
  return { root, dir, write }
}

test('tracking a selected lease does not scan unrelated slot records', async (t) => {
  const { root, write } = fleet(t)
  let lookups = 0
  let scans = 0
  let result
  const runtime = new SchedulerRuntime({
    client: {
      async acquire() {
        return selected('home', 'lease')
      },
      async release(value) {
        result = value
      },
    },
    getVms: () => {
      scans++
      return registry.listVms(root)
    },
    getVmForExit: (id) => {
      lookups++
      return exitFor(root, id)
    },
  })
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 40 }), fc.uuid(), async (size, exit) => {
      for (let i = 0; i < size; i++) write('other-' + i, { proxy: { id: 'other' } })
      write('home', { proxy: { id: exit } })
      lookups = scans = 0
      const lease = await runtime.acquireNode(params)
      await runtime.releaseLease(lease.lease_id, { outcome: 'error' })
      assert.equal(result.exit_id, exit)
      assert.equal(scans, 0)
      assert.equal(lookups, 1)
    }),
    { seed: 346219, numRuns: 18 },
  )
})

test('the selected exit follows an atomic rewrite and is captured for the lifetime of one lease', async (t) => {
  const { root, write } = fleet(t)
  let out
  let next = 0
  let failure
  const runtime = new SchedulerRuntime({
    client: {
      async acquire() {
        return selected('a', 'ticket-' + next++)
      },
      async switchLease(p) {
        failure = p.failure
        return selected('b', 'ticket-' + next++)
      },
      async release(p) {
        out = p
      },
    },
    getVms: () => registry.listVms(root),
    getVmForExit: (id) => exitFor(root, id),
  })
  await fc.assert(
    fc.asyncProperty(
      fc.uuid(),
      fc.uuid(),
      fc.constantFrom('timeout', 'error', 'ok', 'aborted'),
      async (first, second, outcome) => {
        write('a', { proxy: { id: first } })
        write('b', { proxy: { id: second } })
        const a = await runtime.acquireNode(params)
        write('a', { proxy: { id: 'changed-' + first } })
        const b = await runtime.switchNode({
          releaseLeaseId: a.lease_id,
          failure: { http_status: 503 },
          nextAttempt: params,
        })
        assert.equal(failure.exit_id, first)
        write('b', { proxy: { id: 'changed-' + second } })
        await runtime.releaseLease(b.lease_id, { outcome })
        assert.equal(out.exit_id, ['error', 'timeout'].includes(outcome) ? second : undefined)
        await runtime.releaseLease(b.lease_id, { outcome: 'error' })
        assert.equal(out.exit_id, undefined)
        const later = await runtime.acquireNode(params)
        await runtime.releaseLease(later.lease_id, { outcome: 'timeout' })
        assert.equal(out.exit_id, 'changed-' + first)
      },
    ),
    { seed: 843625, numRuns: 32 },
  )
})

test('missing and noncanonical selected records keep the inventory fallback without borrowing another id', async (t) => {
  const { root, dir, write } = fleet(t)
  let wanted
  let out
  let scans
  const runtime = new SchedulerRuntime({
    client: {
      async acquire() {
        return selected(wanted, 'lease')
      },
      async release(value) {
        out = value
      },
    },
    getVms: () => {
      scans++
      return registry.listVms(root)
    },
    getVmForExit: (id) => exitFor(root, id),
  })
  await fc.assert(
    fc.asyncProperty(fc.uuid(), fc.boolean(), async (unique, missing) => {
      wanted = 'v-' + unique
      write('different-' + unique, { proxy: { id: 'wrong' } }, wanted)
      if (!missing) write(wanted, { proxy: { id: 'actual' } }, 'renamed-' + unique)
      scans = 0
      const rec = await runtime.acquireNode(params)
      await runtime.releaseLease(rec.lease_id, { outcome: 'error' })
      assert.equal(out.exit_id, missing ? undefined : 'actual')
      assert.equal(scans, 1)
    }),
    { seed: 152075, numRuns: 15 },
  )
  for (const id of ['../other', 'active', 'a/b', '.hidden', 'draft-chat', '']) {
    assert.equal(exitFor(root, id), null)
  }
  fs.writeFileSync(path.join(dir, 'corrupt.json'), '{')
  assert.equal(exitFor(root, 'corrupt'), null)
})

test('targeted exit lookup agrees with the current inventory for configured and unconfigured proxies', (t) => {
  const { root, write } = fleet(t)
  const p = fc.oneof(
    fc.constant(null),
    fc.record({
      id: fc.option(fc.uuid()),
      host: fc.constantFrom('Local.Example', '::1', ''),
      port: fc.integer({ min: 0, max: 65536 }),
      protocol: fc.constantFrom('http', 'socks5'),
      password: fc.constant('fixture'),
    }),
  )
  fc.assert(
    fc.property(p, fc.boolean(), (proxy, codex) => {
      write('target', {
        proxy,
        proxy_id: 'stale',
        family: codex ? 'codex' : 'claude',
        platform: codex ? 'openai' : 'anthropic',
      })
      const summary = exitFor(root, 'target')
      const listed = registry.listVms(root, {}, { reconcileCodexQuota: true }).find((v) => v.id === 'target')
      assert.ok(summary && listed)
      assert.equal(resolveExitId({ vm: summary }), resolveExitId({ vm: listed }))
      if (proxy) assert.equal(summary.proxy.password, '***')
    }),
    { seed: 455428, numRuns: 56 },
  )
})

test('an alternate reader cannot override the selected id or a live managed exit', async () => {
  await fc.assert(
    fc.asyncProperty(fc.uuid(), fc.boolean(), fc.boolean(), async (id, managed, explicit) => {
      let calls = 0
      let scans = 0
      let sent
      const client = {
        async acquire() {
          return selected('home', 'ticket')
        },
        async release(value) {
          sent = value
        },
      }
      const runtime = new SchedulerRuntime({
        client,
        getVms: () => {
          scans++
          return [{ id: 'home', proxy_id: id }]
        },
        getVmForExit: () => {
          calls++
          return { id: 'wrong', proxy_id: 'unrelated' }
        },
        proxyPool: managed ? { findByVmId: () => ({ id: 'managed' }) } : null,
      })
      await runtime.acquireNode(params)
      await runtime.releaseLease('ticket', { outcome: 'error', ...(explicit && { exit_id: 'override' }) })
      assert.equal(sent.exit_id, explicit ? 'override' : managed ? 'managed' : id)
      assert.equal(calls, managed ? 0 : 1)
      assert.equal(scans, managed ? 0 : 1)
    }),
    {
      seed: 414756,
      numRuns: 32,
      examples: [
        ['local', true, false],
        ['local', false, false],
      ],
    },
  )
})

test('the selected slot reconciles a quota hold immediately without touching unrelated slots', (t) => {
  const { root, dir, write } = fleet(t)
  const reset = new Date(Date.now() + 3600000).toISOString()
  const extra = { codex_5h_used_percent: 100, codex_5h_reset_at: reset }
  write('home', { codex: { extra } })
  write('other', { codex: { extra } })
  const other = fs.readFileSync(path.join(dir, 'other.json'), 'utf8')
  const result = exitFor(root, 'home')
  assert.equal(result.id, 'home')
  assert.equal(registry.getVm(root, 'home').temp_unschedulable_until, Date.parse(reset))
  assert.equal(fs.readFileSync(path.join(dir, 'other.json'), 'utf8'), other)
  const all = registry.listVms(root, {}, { reconcileCodexQuota: true })
  assert.equal(all.find((v) => v.id === 'other').temp_unschedulable_until, Date.parse(reset))
})

test('a quota observation from an alias cannot change the schedule of its namesake', (t) => {
  const { root, dir, write } = fleet(t)
  const readers = registry.schedulerVmReaders(root, () => ({}))
  const home = path.join(dir, 'home.json')
  const reset = new Date(Date.now() + 3600000).toISOString()
  fc.assert(
    fc.property(fc.uuid(), fc.boolean(), fc.boolean(), (exit, earlier, manual) => {
      const name = earlier ? 'alias' : 'z-alias'
      const alias = path.join(dir, name + '.json')
      write('home', { proxy: { id: 'canonical' }, schedulable: !manual, schedule_manual: manual })
      write(
        'home',
        {
          proxy: { id: exit },
          codex: { extra: { codex_5h_used_percent: 100, codex_5h_reset_at: reset } },
        },
        name,
      )
      const original = fs.readFileSync(home)
      const copy = fs.readFileSync(alias)
      try {
        const list = readers.getVms()
        assert.deepEqual(
          list.map((vm) => vm.proxy.id),
          earlier ? [exit, 'canonical'] : ['canonical', exit],
        )
        assert.deepEqual(fs.readFileSync(home), original, 'an alias changed the canonical slot')
        assert.deepEqual(fs.readFileSync(alias), copy, 'a listing rewrote its alias')
        const direct = readers.getVmForExit('home')
        if (direct) assert.equal(direct.proxy.id, list[0].proxy.id)
      } finally {
        fs.unlinkSync(alias)
      }
    }),
    { seed: 1930214, numRuns: 22, examples: [['copied', false, false]] },
  )
})

test('a known alias preserves first-match order until a later full refresh removes it', async (t) => {
  const { root, dir, write } = fleet(t)
  const readers = registry.schedulerVmReaders(root, () => ({}))
  let sent
  const runtime = new SchedulerRuntime({
    ...readers,
    client: {
      async acquire() {
        return selected('home', 'ticket')
      },
      async release(value) {
        sent = value
      },
    },
  })
  await fc.assert(
    fc.asyncProperty(fc.uuid(), fc.uuid(), async (canonical, other) => {
      write('home', { proxy: { id: canonical } })
      write('home', { proxy: { id: other } }, 'alias')
      const first = readers.getVms().find((vm) => vm.id === 'home')
      assert.equal(readers.getVmForExit('home'), null)
      await runtime.acquireNode(params)
      await runtime.releaseLease('ticket', { outcome: 'timeout' })
      assert.equal(sent.exit_id, first.proxy.id)
      fs.unlinkSync(path.join(dir, 'alias.json'))
      assert.equal(readers.getVms().length, 1)
      assert.equal(readers.getVmForExit('home').proxy.id, canonical)
    }),
    { seed: 492291, numRuns: 20 },
  )
})

test('the exit projection reads no credentials and tracks a same-size in-place change after mtime restoration', (t) => {
  const { root, dir, write } = fleet(t)
  const id = 'home'
  const file = path.join(dir, id + '.json')
  const readers = registry.schedulerVmReaders(root, () => ({}))
  const stat = fs.statSync
  const visited = []
  const read = fs.readFileSync
  observeRecordReads(t, (target) => {
    if (target.startsWith(dir + path.sep)) visited.push(target)
  })
  fc.assert(
    fc.property(fc.uuid(), fc.uuid(), (a, b) => {
      write(id, { proxy: { id: a, password: 'hidden' } })
      const date = new Date(1700000000000)
      fs.utimesSync(file, date, date)
      const first = stat(file, { bigint: true })
      assert.deepEqual(readers.getVmForExit(id), { id, proxy: { id: a, password: '***' } })
      const raw = read(file, 'utf8')
      fs.writeFileSync(file, raw.replace(a, b))
      fs.utimesSync(file, date, date)
      const last = stat(file, { bigint: true })
      assert.equal(first.size, last.size)
      assert.equal(first.mtimeNs, last.mtimeNs)
      // An unchanged tuple cannot distinguish writes on a coarse filesystem.
      // Wait for a distinct revision without evicting either cached representation.
      for (let retry = 0; stat(file, { bigint: true }).ctimeNs === first.ctimeNs && retry < 10; retry++) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
        fs.utimesSync(file, date, date)
      }
      assert.notEqual(stat(file, { bigint: true }).ctimeNs, first.ctimeNs)
      assert.equal(readers.getVmForExit(id).proxy.id, b)
    }),
    { seed: 894071, numRuns: 30 },
  )
  assert.ok(visited.length >= 60)
  assert.deepEqual([...new Set(visited)], [file])
})

test('selected quota writes propagate their first error without an inventory retry', async (t) => {
  const { root, dir, write } = fleet(t)
  const reset = new Date(Date.now() + 3600000).toISOString()
  const file = path.join(dir, 'home.json')
  write('home', { codex: { extra: { codex_5h_used_percent: 100, codex_5h_reset_at: reset } } })
  const before = fs.readFileSync(file)
  const error = new Error('test: could not publish quota')
  const rename = fs.renameSync
  let attempts = 0
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file && ++attempts === 1) throw error
    return rename(from, to)
  })
  const runtime = new SchedulerRuntime({
    ...registry.schedulerVmReaders(root, () => ({})),
    client: {
      async acquire() {
        return selected('home', 'ticket')
      },
      async release(value) {
        released = value
      },
    },
  })
  let released
  await assert.rejects(runtime.acquireNode(params), (e) => e === error)
  assert.deepEqual(released, { lease_id: 'ticket', outcome: 'aborted' })
  assert.equal(attempts, 1)
  assert.deepEqual(fs.readFileSync(file), before)
  assert.deepEqual(fs.readdirSync(dir), ['home.json'])
})

test('a failed handoff returns just the newly issued lease and preserves the original error', async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), fc.uuid(), async (switched, failRelease, id) => {
      const error = new Error('test: selected slot became unreadable')
      const releaseError = new Error('test: release unavailable')
      const returned = []
      const issues = []
      const runtime = new SchedulerRuntime({
        client: {
          async acquire() {
            return selected('home', id)
          },
          async switchLease(p) {
            assert.equal(p.release_lease_id, 'prior')
            return selected('next', id)
          },
          async release(payload) {
            returned.push(payload)
            if (failRelease) throw releaseError
          },
        },
        getVms: () => {
          throw error
        },
        onError: (cause, info) => {
          issues.push([cause, info.phase])
          throw new Error('ignored diagnostic failure')
        },
      })
      await assert.rejects(
        switched ? runtime.switchNode({ releaseLeaseId: 'prior', nextAttempt: params }) : runtime.acquireNode(params),
        (e) => e === error,
      )
      assert.deepEqual(returned, [{ lease_id: id, outcome: 'aborted' }])
      assert.deepEqual(issues, failRelease ? [[releaseError, 'abort_unclaimed_lease']] : [])
    }),
    {
      seed: 287424,
      numRuns: 32,
      examples: [
        [true, true, '1'],
        [true, false, '2'],
        [false, true, '3'],
        [false, false, '4'],
      ],
    },
  )
})

test('explicit empty exit fields suppress the implicit exit and still consume the stored one', async () => {
  const values = fc.constantFrom(undefined, null, '', '  ', ' explicit ', 4)
  await fc.assert(
    fc.asyncProperty(values, values, fc.boolean(), async (snake, camel, switched) => {
      let sent
      const runtime = new SchedulerRuntime({
        client: {
          async acquire() {
            return selected('home', 'ticket')
          },
          async switchLease(p) {
            sent = p.failure
            return {}
          },
          async release(p) {
            sent = p
          },
        },
        getVms: () => [{ id: 'home', proxy_id: 'implicit' }],
      })
      await runtime.acquireNode(params)
      const fields = { exit_id: snake, exitId: camel }
      if (switched) await runtime.switchNode({ releaseLeaseId: 'ticket', nextAttempt: params, failure: fields })
      else await runtime.releaseLease('ticket', { ...fields, outcome: 'error' })
      const supplied = [snake, camel].find((x) => x != null)
      const expected = supplied == null ? 'implicit' : supplied === ' explicit ' ? 'explicit' : undefined
      assert.equal(sent.exit_id, expected)
      await runtime.releaseLease('ticket', { outcome: 'error' })
      assert.equal(sent.exit_id, undefined)
    }),
    { seed: 8538582, numRuns: 80 },
  )
})

test('one directory revision uses at most one ordered prefix scan across different selected IDs', (t) => {
  const { root, dir, write } = fleet(t)
  const readdir = fs.readdirSync
  let scans = 0
  let records = 0
  t.mock.method(fs, 'readdirSync', (target, ...args) => {
    if (target === dir) scans++
    return readdir(target, ...args)
  })
  observeRecordReads(t, (target) => {
    if (path.dirname(target) === dir) records++
  })
  const ids = Array.from({ length: 32 }, (_, i) => 'slot-' + String(i).padStart(2, '0'))
  for (const id of ids) write(id, { proxy: { id } })
  const readers = registry.schedulerVmReaders(root, () => ({}))
  readers.getVms()
  fc.assert(
    fc.property(fc.shuffledSubarray(ids, { minLength: 2 }), fc.uuid(), (order, exit) => {
      const touched = order[0]
      write(touched, { proxy: { id: exit } })
      try {
        scans = records = 0
        for (const id of order) assert.equal(readers.getVmForExit(id).proxy.id, id === touched ? exit : id)
        assert.equal(scans, 1)
        assert.ok(records <= ids.length + order.length, 'an earlier prefix was scanned again')
        const firstPass = records
        for (const id of order) assert.equal(readers.getVmForExit(id).id, id)
        assert.equal(scans, 1)
        assert.equal(records - firstPass, order.length)
      } finally {
        write(touched, { proxy: { id: touched } })
      }
    }),
    { seed: 1930210, numRuns: 32, examples: [[ids, 'updated']] },
  )
})

test('a resumed directory scan preserves the first match after arbitrary aliases and reordered queries', (t) => {
  const { root, dir, write } = fleet(t)
  const readers = registry.schedulerVmReaders(root, () => ({}))
  const names = ['a', 'b', 'c', 'd', 'e']
  const ids = fc.constantFrom(...names)
  const record = fc.oneof(ids, fc.constant(null), fc.constant('broken'))
  fc.assert(
    fc.property(
      fc.array(record, { minLength: names.length, maxLength: names.length }),
      fc.shuffledSubarray(names, {
        minLength: names.length,
      }),
      (entries, order) => {
        for (const [i, id] of entries.entries()) {
          const name = names[i]
          const file = path.join(dir, name + '.json')
          if (id === null) {
            if (fs.existsSync(file)) fs.unlinkSync(file)
          } else if (id === 'broken') atomicWriteJson(file, '{')
          else write(id, { proxy: { id: name } }, name)
        }
        write('last', { proxy: { id: 'last' } })
        const listed = registry.listVms(root)
        for (const id of [...order, 'last', ...names]) {
          const expected = listed.find((vm) => vm.id === id)
          const direct = readers.getVmForExit(id)
          if (expected?.proxy.id === id) assert.equal(direct?.proxy.id, id)
          else assert.equal(direct, null)
        }
      },
    ),
    {
      seed: 1930213,
      numRuns: 42,
      examples: [
        [
          ['b', 'b', 'c', 'c', 'e'],
          ['e', 'b', 'c', 'd', 'a'],
        ],
        [['broken', 'a', 'b', null, 'e'], names],
      ],
    },
  )
})

test('a delivered file event invalidates earlier aliases before the database debounce, even on a timestamp tie', (t) => {
  const { root, dir, write } = fleet(t)
  const readers = registry.schedulerVmReaders(root, () => ({}))
  let notify
  t.mock.method(fs, 'watch', (target, cb) => {
    assert.equal(target, dir)
    notify = cb
    return { close() {} }
  })
  t.after(stopVmWatch)
  write('home', { proxy: { id: 'canonical' } })
  write('other', { proxy: { id: 'unrelated' } }, 'alias')
  const stat = fs.statSync
  const same = stat(dir, { bigint: true })
  t.mock.method(fs, 'statSync', (target, ...args) => (target === dir ? same : stat(target, ...args)))
  assert.equal(startVmWatch(root), true)
  const alias = path.join(dir, 'alias.json')
  const edit = (id, proxy) => fs.writeFileSync(alias, JSON.stringify({ id, proxy: { id: proxy } }))
  fc.assert(
    fc.property(fc.uuid(), fc.boolean(), fc.boolean(), (exit, unnamed, local) => {
      readers.getVms()
      assert.equal(readers.getVmForExit('home').proxy.id, 'canonical')
      if (local) write('home', { proxy: { id: exit } }, 'alias')
      else {
        edit('home', exit)
        notify('change', unnamed ? null : 'alias.json')
      }
      assert.equal(readers.getVmForExit('home'), null)
      assert.equal(registry.listVms(root).find((vm) => vm.id === 'home').proxy.id, exit)
      edit('other', 'unrelated')
      notify('change', unnamed ? 'alias.json' : null)
      assert.equal(readers.getVmForExit('home').proxy.id, 'canonical')
    }),
    {
      seed: 1930211,
      numRuns: 24,
      examples: [
        ['external', false, false],
        ['published', true, true],
      ],
    },
  )
})

test('repeated publications recheck earlier records but do not parse unchanged IDs twice', (t) => {
  const { root, dir, write } = fleet(t)
  const parse = JSON.parse
  let parses = 0
  let checked = 0
  const setting = process.env.KIN_VM_READ_CACHE_MS
  const disabled = Boolean(setting) && Number.isFinite(Number(setting)) && Number(setting) <= 0
  t.mock.method(JSON, 'parse', (text, ...args) => {
    if (typeof text === 'string' && text.includes('prefix-fixture')) parses++
    return parse(text, ...args)
  })
  observeRecordReads(t, (file) => {
    if (path.dirname(file) === dir && path.basename(file).startsWith('a-')) checked++
  })
  const ids = Array.from({ length: 12 }, (_, i) => 'a-' + i)
  for (const id of ids) write(id, { proxy: { id: 'prefix-fixture' } })
  fc.assert(
    fc.property(fc.constantFrom(...ids), fc.uuid(), (name, proxy) => {
      invalidateReadCache()
      const readers = registry.schedulerVmReaders(root, () => ({}))
      write('z', { proxy: { id: proxy } })
      assert.equal(readers.getVmForExit('z').proxy.id, proxy)
      parses = checked = 0
      write('z', { proxy: { id: 'next' } })
      assert.equal(readers.getVmForExit('z').proxy.id, 'next')
      assert.equal(checked, ids.length)
      assert.equal(parses, disabled ? ids.length : 0)
      try {
        write('z', { proxy: { id: 'prefix-fixture-alias' } }, name)
        assert.equal(readers.getVmForExit('z'), null)
      } finally {
        write(name, { proxy: { id: 'prefix-fixture' } })
      }
    }),
    { seed: 1930226, numRuns: 24 },
  )
})

test('an interrupted directory scan is retried even when no file changes', (t) => {
  const { root, dir, write } = fleet(t)
  write('home', { proxy: { id: 'online' } })
  const read = fs.readdirSync
  let failures = 0
  t.mock.method(fs, 'readdirSync', (target, ...args) => {
    if (target === dir && failures > 0) {
      failures--
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    }
    return read(target, ...args)
  })
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 4 }), fc.boolean(), (count, full) => {
      const readers = registry.schedulerVmReaders(root, () => ({}))
      failures = count
      if (full) assert.deepEqual(readers.getVms(), [])
      for (let i = Number(full); i < count; i++) assert.equal(readers.getVmForExit('home'), null)
      assert.equal(readers.getVmForExit('home')?.proxy.id, 'online')
      assert.equal(failures, 0)
    }),
    {
      seed: 1930222,
      numRuns: 16,
      examples: [
        [1, false],
        [1, true],
      ],
    },
  )
})

test('a temporary record read error does not hide an earlier alias for the rest of the revision', (t) => {
  const { root, dir, write } = fleet(t)
  write('home', { proxy: { id: 'canonical' } })
  write('home', { proxy: { id: 'earlier' } }, 'alias')
  const file = path.join(dir, 'alias.json')
  let failed
  observeRecordReads(t, (target) => {
    if (target === file && !failed) {
      failed = true
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    }
  })
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 5 }), fc.boolean(), (retries, full) => {
      failed = false
      const readers = registry.schedulerVmReaders(root, () => ({}))
      if (full)
        assert.deepEqual(
          readers.getVms().map((vm) => vm.proxy.id),
          ['canonical'],
        )
      else assert.equal(readers.getVmForExit('home').proxy.id, 'canonical')
      for (let i = 0; i < retries; i++) assert.equal(readers.getVmForExit('home'), null)
    }),
    {
      seed: 1930212,
      numRuns: 8,
      examples: [
        [1, true],
        [1, false],
      ],
    },
  )
})

test('a newly published earlier alias changes exit order before the next refresh', (t) => {
  const { root, dir, write } = fleet(t)
  const readers = registry.schedulerVmReaders(root, () => ({}))
  const alias = path.join(dir, 'alias.json')
  const directory = () => fs.statSync(dir, { bigint: true })
  const check = () => {
    const direct = readers.getVmForExit('home')
    const expected = registry.listVms(root).find((vm) => vm.id === 'home').proxy.id
    if (expected !== 'canonical') assert.equal(direct, null)
    else if (direct) assert.equal(direct.proxy.id, expected)
    return expected
  }
  fc.assert(
    fc.property(fc.uuid(), fc.boolean(), (other, replace) => {
      if (fs.existsSync(alias)) fs.unlinkSync(alias)
      write('home', { proxy: { id: 'canonical' } })
      if (replace) write('alias', { proxy: { id: 'unrelated' } })
      readers.getVms()
      assert.equal(readers.getVmForExit('home').proxy.id, 'canonical')
      const previous = directory()
      write('home', { proxy: { id: other } }, 'alias')
      // Some volumes coalesce multiple operations within a clock tick.
      // Wait for a distinguishable directory epoch, without a full refresh.
      for (let i = 0; i < 10 && directory().mtimeNs === previous.mtimeNs; i++) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
        fs.utimesSync(dir, new Date(), new Date())
      }
      assert.notEqual(directory().mtimeNs, previous.mtimeNs)
      const winner = check()
      assert.equal(check(), winner)
      fs.unlinkSync(alias)
      assert.equal(check(), 'canonical')
    }),
    {
      seed: 1930207,
      numRuns: 32,
      examples: [
        ['earlier', false],
        ['replaced', true],
      ],
    },
  )
})

test('known aliases and skipped records can change ownership before a file notification', (t) => {
  const { root, dir, write } = fleet(t)
  const names = ['a', 'b', 'c', 'd']
  const files = names.map((name) => path.join(dir, name + '.json'))
  write('home', { proxy: { id: 'real' } })
  let stamp = 10_000
  const edit = (index, kind) => {
    const file = files[index]
    fs.writeFileSync(file, kind === 'broken' ? '{' : JSON.stringify({ id: kind, proxy: { id: names[index] } }))
    fs.utimesSync(file, stamp, stamp)
    stamp++
  }
  const stat = fs.statSync
  const frozen = new Map()
  t.mock.method(fs, 'statSync', (file, options) => {
    if (options?.bigint && frozen.has(file)) return frozen.get(file)
    return stat(file, options)
  })
  fc.assert(
    fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom('away', 'broken', null),
      fc.array(fc.tuple(fc.integer({ min: 0, max: names.length - 1 }), fc.boolean()), { minLength: 1, maxLength: 16 }),
      (refresh, tie, kind, changes) => {
        frozen.clear()
        invalidateReadCache()
        for (const index of files.keys()) edit(index, kind)
        frozen.set(dir, stat(dir, { bigint: true }))
        if (tie) for (const file of files) frozen.set(file, stat(file, { bigint: true }))
        const readers = registry.schedulerVmReaders(root, () => ({}))
        if (refresh) readers.getVms()
        assert.equal(readers.getVmForExit('home')?.proxy.id, 'real')
        const owners = new Set()
        for (const [index, shadow] of changes) {
          edit(index, shadow ? 'home' : kind)
          if (shadow) owners.add(names[index])
          else owners.delete(names[index])
          const first = names.find((name) => owners.has(name))
          const selected = readers.getVmForExit('home')
          if (first) assert.equal(selected, null)
          else assert.equal(selected?.proxy.id, 'real')
          const resolved = selected ?? registry.listVms(root).find((vm) => vm.id === 'home')
          assert.equal(resolved.proxy.id, first ?? 'real')
        }
      },
    ),
    {
      seed: 1930220,
      numRuns: 72,
      examples: [
        [false, false, 'away', [[0, true]]],
        [
          false,
          true,
          'away',
          [
            [0, true],
            [1, true],
            [0, false],
          ],
        ],
        [
          false,
          true,
          'away',
          [
            [3, true],
            [1, true],
            [1, false],
            [3, false],
          ],
        ],
        [
          true,
          true,
          'broken',
          [
            [2, true],
            [2, false],
          ],
        ],
        [true, true, null, [[0, true]]],
      ],
    },
  )
})

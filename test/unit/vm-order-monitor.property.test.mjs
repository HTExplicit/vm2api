import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { SchedulerRuntime } from '../../src/lib/scheduler/scheduler-runtime.mjs'
import { atomicWriteJson, invalidateReadCache } from '../../src/lib/vm/vm-file.mjs'
import { listVms, schedulerVmReaders } from '../../src/lib/vm/vm-registry.mjs'

const parameters = { protocol: 'openai.responses', model: 'gpt-5.5', apiKeyKind: 'master' }
const record = (id, exit) => ({ id, proxy: { id: exit }, status: 'running', family: 'claude', schedulable: true })

function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(parent, 'order-monitor-'))
  const dir = path.join(root, 'vms')
  const file = (id) => path.join(dir, id + '.json')
  const write = (target, id, proxy) => {
    fs.writeFileSync(target, id === 'broken' ? '{' : JSON.stringify(record(id, proxy)))
    fs.utimesSync(target, 1700000000, 1700000000)
  }
  fs.mkdirSync(dir)
  write(file('home'), 'home', 'initial')
  t.after(() => {
    invalidateReadCache()
    assert.equal(fs.realpathSync(root), root)
    assert.equal(path.dirname(root), parent)
    fs.rmSync(root, { recursive: true })
  })
  return { root, dir, file, write }
}

function scheduler(readers) {
  let next = 0
  const exits = new Map()
  const runtime = new SchedulerRuntime({
    ...readers,
    client: {
      async acquire() {
        return {
          lease_id: 'ticket-' + ++next,
          selected_node: { node_id: 'home', node_key: 'codex_vm:home', node_type: 'codex_vm' },
        }
      },
      async release(value) {
        assert.ok(!exits.has(value.lease_id))
        exits.set(value.lease_id, value)
      },
    },
  })
  return {
    take: async () => (await runtime.acquireNode(parameters)).lease_id,
    async release(id) {
      await runtime.releaseLease(id, { outcome: 'error' })
      return exits.get(id)?.exit_id
    },
    exits,
  }
}

test('earlier canonical files can take an ID before the main watcher runs, including on a stat tie', async (t) => {
  const { root, dir, file, write } = fixture(t)
  const names = ['a', 'b']
  const frozen = new Map()
  const stat = fs.statSync
  t.mock.method(fs, 'statSync', (f, options) => {
    if (options?.bigint && frozen.has(f)) return frozen.get(f)
    return stat(f, options)
  })
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.boolean(),
      fc.array(fc.tuple(fc.integer({ min: 0, max: 1 }), fc.constantFrom('home', 'own', 'other', 'broken', null)), {
        minLength: 1,
        maxLength: 9,
      }),
      fc.integer({ min: 0, max: 9 }),
      async (refresh, tie, edits, rotate) => {
        frozen.clear()
        invalidateReadCache()
        for (const name of names) write(file(name), name, 'old')
        frozen.set(dir, stat(dir, { bigint: true }))
        if (tie) for (const name of names) frozen.set(file(name), stat(file(name), { bigint: true }))
        const readers = schedulerVmReaders(root, () => ({}))
        const leases = scheduler(readers)
        if (refresh) readers.getVms()
        const held = [[await leases.take(), 'initial']]
        const values = [null, null]
        for (const [step, [i, kind]] of edits.entries()) {
          const id = kind === 'own' ? names[i] : kind
          const exit = names[i] + '-' + step
          write(file(names[i]), id, exit)
          values[i] = id === 'home' ? exit : null
          const expected = values.find(Boolean) ?? 'initial'
          const tickets = await Promise.all([leases.take(), leases.take()])
          for (const ticket of tickets) held.push([ticket, expected])
          const live = readers.getVmForExit('home') ?? listVms(root).find((vm) => vm.id === 'home')
          assert.equal(live.proxy.id, expected)
        }
        const offset = rotate % held.length
        for (const [ticket, expected] of held.slice(offset).concat(held.slice(0, offset)).reverse()) {
          assert.equal(await leases.release(ticket), expected)
        }
        assert.equal(leases.exits.size, held.length)
      },
    ),
    {
      seed: 1930302,
      numRuns: 64,
      examples: [
        [true, false, [[0, 'home']], 0],
        [
          false,
          true,
          [
            [0, 'home'],
            [1, 'home'],
            [0, 'own'],
          ],
          1,
        ],
        [
          true,
          true,
          [
            [0, 'home'],
            [0, 'home'],
            [1, 'home'],
            [0, 'broken'],
          ],
          3,
        ],
      ],
    },
  )
})

test('links inside and outside the directory, and replacement of the directory, preserve first-match order', async (t) => {
  const { root, dir, file, write } = fixture(t)
  const external = path.join(root, 'outside')
  const earlier = file('away')
  const retired = path.join(root, 'retired')
  const kinds = ['hard', 'late-hard', 'renamed', 'symbolic']
  for (const kind of kinds) {
    invalidateReadCache()
    write(external, 'away', 'before')
    if (kind === 'symbolic') {
      try {
        fs.symlinkSync(external, earlier, 'file')
      } catch (error) {
        if (error.code !== 'EPERM' && error.code !== 'ENOTSUP') throw error
        t.diagnostic('Symbolic links unavailable on this volume')
        fs.unlinkSync(external)
        continue
      }
    } else if (kind === 'hard') fs.linkSync(external, earlier)
    else write(earlier, 'away', 'before')
    const readers = schedulerVmReaders(root, () => ({}))
    assert.equal(readers.getVmForExit('home').proxy.id, 'initial')
    if (kind === 'late-hard') {
      fs.unlinkSync(external)
      fs.linkSync(earlier, external)
    }
    if (kind === 'renamed') {
      fs.renameSync(dir, retired)
      fs.mkdirSync(dir)
      write(file('home'), 'home', 'initial')
      write(earlier, 'away', 'before')
      assert.equal(readers.getVmForExit('home').proxy.id, 'initial')
    }
    await fc.assert(
      fc.asyncProperty(fc.uuid(), fc.boolean(), async (exit, batch) => {
        const edit = kind === 'renamed' ? earlier : external
        write(edit, 'home', exit)
        assert.equal(await readers.getVmForExit('home', { batch }), null)
        assert.equal(readers.getVms().find((vm) => vm.id === 'home').proxy.id, exit)
        write(edit, 'away', 'before')
        assert.equal((await readers.getVmForExit('home', { batch: !batch })).proxy.id, 'initial')
      }),
      { seed: 1930303, numRuns: 12 },
    )
    fs.unlinkSync(earlier)
    fs.unlinkSync(external)
  }
})

test('a same-turn batch shares the poll, but a write during the first lookup invalidates its generation', async (t) => {
  const { root, dir, file, write } = fixture(t)
  const earlier = file('away')
  let reads = 0
  const stat = fs.statSync
  t.mock.method(fs, 'statSync', (name, ...args) => {
    if (name === dir) reads++
    return stat(name, ...args)
  })
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 2, max: 40 }), fc.boolean(), async (count, mutate) => {
      write(earlier, 'away', 'before')
      invalidateReadCache()
      let armed = false
      const readers = schedulerVmReaders(root, () => {
        if (armed) {
          armed = false
          atomicWriteJson(earlier, record('home', 'published'))
        }
        return {}
      })
      readers.getVms()
      reads = 0
      armed = mutate
      const calls = Array.from({ length: count }, () => readers.getVmForExit('home', { batch: true }))
      const selected = await Promise.all(calls)
      assert.equal(selected[0].proxy.id, 'initial')
      for (const slot of selected.slice(1)) assert.equal(slot?.proxy.id ?? null, mutate ? null : 'initial')
      if (!mutate) assert.equal(reads, 1)
      else assert.ok(reads >= 2)
    }),
    {
      seed: 1930307,
      numRuns: 24,
      examples: [
        [3, true],
        [40, false],
      ],
    },
  )
})

test('one failed lookup returns only its own lease and leaves the rest of the batch usable', async (t) => {
  const { root } = fixture(t)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 2, max: 14 }), fc.nat(42), async (size, pick) => {
      const bad = pick % size
      const error = new Error('injected lookup error')
      let step = 0
      const leases = scheduler(
        schedulerVmReaders(root, () => {
          if (step++ === bad) throw error
          return {}
        }),
      )
      const receipts = await Promise.allSettled(Array.from({ length: size }, leases.take))
      assert.equal(leases.exits.size, 1)
      assert.equal(leases.exits.get('ticket-' + (bad + 1)).outcome, 'aborted')
      for (const [i, result] of receipts.entries()) {
        if (i === bad) assert.equal(result.reason, error)
        else assert.equal(await leases.release(result.value), 'initial')
      }
      assert.equal(await leases.release(await leases.take()), 'initial')
      assert.equal(leases.exits.size, size + 1)
    }),
    { seed: 1930308, numRuns: 20 },
  )
})

test('a late poll forces fresh reads and cannot queue another message before its reply', async (t) => {
  const { root, file, write } = fixture(t)
  const earlier = file('away')
  const readers = schedulerVmReaders(root, () => ({}))
  const load = Atomics.load
  const wait = Atomics.wait
  let blocked = false
  let waits = 0
  t.mock.method(Atomics, 'load', (...args) => (blocked ? 0 : load(...args)))
  t.mock.method(Atomics, 'wait', (...args) => {
    if (!blocked) return wait(...args)
    waits++
    return 'timed-out'
  })
  write(earlier, 'away', 'before')
  assert.equal(readers.getVmForExit('home').proxy.id, 'initial')
  await fc.assert(
    fc.asyncProperty(fc.array(fc.boolean(), { minLength: 2, maxLength: 10 }), async (owners) => {
      blocked = true
      waits = 0
      try {
        for (const [i, owns] of owners.entries()) {
          write(earlier, owns ? 'home' : 'away', 'entry-' + i)
          const result = readers.getVmForExit('home') ?? readers.getVms().find((vm) => vm.id === 'home')
          assert.equal(result.proxy.id, owns ? 'entry-' + i : 'initial')
        }
        assert.ok(waits <= 1)
      } finally {
        blocked = false
      }
      write(earlier, 'away', 'final')
      assert.equal((await readers.getVmForExit('home', { batch: true })).proxy.id, 'initial')
    }),
    { seed: 1930309, numRuns: 16, examples: [[[true, false, true]]] },
  )
})

test('a worker that exits without replying must settle the last asynchronous lookup', () => {
  // The test runner itself keeps the loop alive. A child with no other
  // handles lets Node report an unresolved top-level await as exit code 13.
  const moduleUrl = new URL('../../src/lib/vm/vm-order-monitor.mjs', import.meta.url).href
  const child = `
    import assert from 'node:assert/strict'
    import { syncBuiltinESMExports } from 'node:module'
    import threads from 'node:worker_threads'
    const [, url, outcome, delay, count] = process.argv
    const { Worker } = threads
    let started = 0
    threads.Worker = class extends Worker {
      constructor(_, options) {
        started++
        const stop = outcome === 'error' ? 'throw Error("injected")' : 'process.exit(0)'
        super('setTimeout(() => { ' + stop + ' }, ' + delay + ')', { ...options, eval: true })
      }
    }
    syncBuiltinESMExports()
    const { changedVmRecordNames } = await import(url)
    const poll = () => changedVmRecordNames('fixture', {}, true)
    const batch = Array.from({ length: Number(count) }, poll)
    assert.ok(batch[0] instanceof Promise)
    assert.ok((await Promise.all(batch)).every(result => result === null))
    assert.equal(await poll(), null)
    assert.equal(started, 1)
    console.log('settled')
  `
  fc.assert(
    fc.property(
      fc.constantFrom('error', 'exit'),
      fc.nat(8),
      fc.integer({ min: 1, max: 16 }),
      (outcome, delay, count) => {
        const run = spawnSync(
          process.execPath,
          ['--input-type=module', '--eval', child, moduleUrl, outcome, String(delay), String(count)],
          {
            encoding: 'utf8',
            timeout: 15_000,
          },
        )
        assert.equal(run.status, 0, run.stderr || run.error?.message)
        assert.equal(run.stdout.trim(), 'settled')
      },
    ),
    {
      seed: 1930311,
      numRuns: 10,
      examples: [
        ['error', 0, 1],
        ['exit', 0, 1],
      ],
    },
  )
})

test('small canonical batches recheck the directory and bytes, including edits with identical file stamps', async (t) => {
  const { root, dir, file, write } = fixture(t)
  const before = file('away')
  const home = file('home')
  const frozen = new Map()
  const stat = fs.statSync
  const listing = fs.readdirSync
  const read = fs.readFileSync
  let scans = 0
  let bytes = 0
  t.mock.method(fs, 'statSync', (target, options) =>
    options?.bigint && frozen.has(target) ? frozen.get(target) : stat(target, options),
  )
  t.mock.method(fs, 'readdirSync', (target, ...args) => {
    if (target === dir) scans++
    return listing(target, ...args)
  })
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === home || target === before) bytes++
    return read(target, ...args)
  })
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.integer({ min: 1, max: 12 }),
      fc.uuid(),
      fc.boolean(),
      async (pair, n, id, alias) => {
        frozen.clear()
        invalidateReadCache()
        const changed = id.startsWith('a') ? 'b' + id.slice(1) : 'a' + id.slice(1)
        write(home, 'home', id)
        if (pair) write(before, 'away', id)
        else if (fs.existsSync(before)) fs.unlinkSync(before)
        const readers = schedulerVmReaders(root, () => ({}))
        readers.getVms()
        const batch = () => Promise.all(Array.from({ length: n }, () => readers.getVmForExit('home', { batch: true })))
        // Drain any events left by fixture creation. The next batch is stable.
        await batch()
        scans = bytes = 0
        for (const slot of await batch()) assert.equal(slot.proxy.id, id)
        assert.equal(scans, 1)
        assert.ok(bytes >= (pair ? 2 : 1))
        for (const target of [dir, home, ...(pair ? [before] : [])]) frozen.set(target, stat(target, { bigint: true }))
        write(alias ? before : home, 'home', changed)
        for (const slot of await batch()) assert.equal(slot?.proxy.id ?? null, alias ? null : changed)
        assert.equal(readers.getVms().find((vm) => vm.id === 'home').proxy.id, changed)
        if (alias) fs.unlinkSync(before)
        write(home, 'home', id)
        for (const slot of await batch())
          assert.equal(slot?.proxy.id ?? readers.getVms().find((vm) => vm.id === 'home').proxy.id, id)
      },
    ),
    {
      seed: 1930412,
      numRuns: 48,
      examples: [
        [true, 3, 'aa', true],
        [false, 1, 'bb', false],
      ],
    },
  )
})

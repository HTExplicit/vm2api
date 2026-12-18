import assert from 'node:assert/strict'
import os from 'node:os'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import fc from 'fast-check'
import { SlotBrowserManager } from '../../src/lib/browser/slot-browser-manager.mjs'

function fixture({ runtime, exportState = async () => [], close = async () => {} } = {}) {
  const rows = new Map()
  const owners = new Map()
  const launches = []
  const writes = []
  const removed = []
  const manager = new SlotBrowserManager({
    cfg: { paths: { project: os.tmpdir() } },
    runtime,
    getVm: (id) => ({
      id,
      codex: { chatgpt_account_id: owners.get(id) || id },
      proxy: { url: 'socks5h://127.0.0.1:1080' },
    }),
    profileRepo: {
      get: (id) => rows.get(id),
      upsert(id, patch) {
        writes.push([id, patch])
        rows.set(id, { ...rows.get(id), ...patch })
      },
    },
    Stream: class {
      constructor(options) {
        this.options = options
      }
      close() {
        this.closed = true
      }
    },
    async createSession() {
      launches.push(manager.active.vmId)
      return { context: {}, page: {}, storageState: exportState, exportCookies: exportState, close }
    },
  })
  manager.forgetProfile = (id) => {
    removed.push(id)
    rows.delete(id)
  }
  return { manager, launches, rows, owners, writes, removed }
}

test('fork 4cc7721fb: close makes pending persistence read-only before allowing any more input', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom('move', 'click', 'key', 'continue', 'close'), { minLength: 1, maxLength: 12 }),
      async (inputs) => {
        const gate = Promise.withResolvers()
        const { manager } = fixture({ exportState: () => gate.promise })
        const live = await manager.acquire('a', { interactive: true })
        const closing = manager.close('a')
        try {
          assert.equal(manager.state('a').status, 'closing')
          assert.equal(live.stream.closed, true)
          for (const type of inputs) assert.equal(live.stream.options.onInput({ type }), false)
        } finally {
          gate.resolve([])
          await closing
          await manager.stop()
        }
      },
    ),
    { seed: 1250501, numRuns: 26 },
  )
})

test('fork c53c44c81: a failing close retains its owner and the next slot waits through every retry', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.boolean(), async (failures, interactive) => {
      let remaining = failures
      const { manager, launches } = fixture({
        close: async () => {
          if (remaining-- > 0) throw new Error('still busy')
        },
      })
      const live = await manager.acquire('a')
      const next = manager.acquire('b', { interactive })
      next.catch(() => {})
      try {
        for (let i = 0; i < failures; i++) {
          await assert.rejects(manager.close('a'), { code: 'browser_close_failed' })
          assert.equal(manager.jobs.get('a'), live)
          assert.equal(manager.state('a').status, 'close_failed')
          assert.deepEqual(launches, ['a'])
        }
        await manager.close('a')
        assert.equal((await next).vmId, 'b')
        assert.deepEqual(launches, ['a', 'b'])
      } finally {
        remaining = 0
        await manager.stop()
      }
    }),
    { seed: 1250502, numRuns: 19 },
  )
})

test('overlapping close and forget preserve the stronger request even after a failed exit', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 6 }), fc.boolean(), async (followers, failOnce) => {
      const gate = Promise.withResolvers()
      let fail = failOnce
      const { manager, rows, removed } = fixture({
        exportState: () => gate.promise,
        close: async () => {
          if (fail) {
            fail = false
            throw Error('waiting for exit')
          }
        },
      })
      rows.set('a', { account_id: 'a', storage_state: { sentinel: true } })
      await manager.acquire('a')
      const closes = [manager.close('a')]
      for (let i = 0; i < followers; i++) closes.push(manager.close('a', { forget: i === 0 }))
      const settled = Promise.allSettled(closes)
      try {
        assert.deepEqual(removed, [])
        gate.resolve([])
        const results = await settled
        assert.ok(results.every((r) => r.status === (failOnce ? 'rejected' : 'fulfilled')))
        if (failOnce) {
          assert.equal(rows.has('a'), true)
          assert.deepEqual(removed, [])
          await manager.close('a')
        }
        assert.deepEqual(removed, ['a'])
        assert.equal(rows.has('a'), false)
      } finally {
        gate.resolve([])
        fail = false
        await manager.stop()
      }
    }),
    { seed: 1250503, numRuns: 18 },
  )
})

test('a late profile export cannot write after owner replacement or persistence revocation', async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom('owner', 'revoked'), fc.nat(4096), async (change, marker) => {
      const gate = Promise.withResolvers()
      const { manager, owners, writes, rows } = fixture({ exportState: () => gate.promise })
      rows.set('a', { account_id: 'a', storage_state: { marker: 'before' } })
      const live = await manager.acquire('a')
      const closing = manager.close('a')
      if (change === 'owner') {
        owners.set('a', 'new-' + marker)
        rows.set('a', { account_id: owners.get('a'), storage_state: { marker: 'replacement' } })
      } else live.persistable = false
      gate.resolve([{ marker }])
      try {
        await closing
        assert.equal(rows.get('a').storage_state.marker, change === 'owner' ? 'replacement' : 'before')
        assert.equal(writes.length, 0)
      } finally {
        await manager.stop()
      }
    }),
    { seed: 1250504, numRuns: 24 },
  )
})

test('a synchronous close observer can join the same cleanup and request forget', async () => {
  let exits = 0,
    exports = 0
  const { manager, removed } = fixture({
    exportState: async () => {
      exports++
      return []
    },
    close: async () => {
      exits++
    },
  })
  const live = await manager.acquire('a')
  let nested
  let joined = false
  live.stream.close = () => {
    if (joined) return
    joined = true
    nested = manager.close('a', { forget: true })
  }
  try {
    await manager.close('a')
    await nested
    assert.equal(exports, 0)
    assert.equal(exits, 1)
    assert.deepEqual(removed, ['a'])
  } finally {
    await manager.stop()
  }
})

test('a close joining failed initialization shares the physical exit and can still request forget', async () => {
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let exits = 0
  const { manager, removed } = fixture({
    close: async () => {
      exits++
      entered.resolve()
      await gate.promise
    },
  })
  manager.Stream = class {
    constructor() {
      throw Object.assign(Error('start'), { code: 'fixture_start' })
    }
  }
  const failed = assert.rejects(manager.acquire('a'), { code: 'fixture_start' })
  try {
    await entered.promise
    const follow = manager.close('a', { forget: true })
    await nextTurn()
    gate.resolve()
    await Promise.all([follow, failed])
    assert.equal(exits, 1)
    assert.deepEqual(removed, ['a'])
  } finally {
    gate.resolve()
    await manager.stop()
  }
})

test('a failed viewer cannot strand other status recipients or retain the session after close', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom('healthy', 'fail-send', 'fail-close'), { minLength: 1, maxLength: 12 }),
      async (behavior) => {
        let exits = 0
        const { manager } = fixture({
          close: async () => {
            exits++
          },
        })
        const live = await manager.acquire('a')
        const traces = behavior.map(() => [])
        for (const [i, mode] of behavior.entries()) {
          live.clients.add({
            readyState: 1,
            send(value) {
              if (mode === 'fail-send') throw new Error('viewer gone')
              traces[i].push(JSON.parse(value).status)
            },
            close() {
              traces[i].push('socket closed')
              if (mode === 'fail-close') throw new Error('viewer already closed')
            },
          })
        }
        try {
          const closed = await manager.close('a')
          assert.equal(closed.active, false)
          assert.equal(exits, 1)
          assert.equal(manager.jobs.size, 0)
          assert.equal(live.clients.size, 0)
          behavior.forEach((mode, i) =>
            assert.deepEqual(
              traces[i],
              mode === 'fail-send' ? ['socket closed'] : ['closing', 'closed', 'socket closed'],
            ),
          )
        } finally {
          live.clients.clear()
          await manager.stop()
        }
      },
    ),
    { seed: 591552, numRuns: 30, examples: [[['fail-send', 'healthy', 'fail-close', 'healthy']]] },
  )
})
test('a profile removal failure retains ownership and retries without closing the browser twice', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (failures) => {
      let exits = 0
      let remaining = failures
      const { manager, launches, removed } = fixture({
        close: async () => {
          exits++
        },
      })
      const remove = manager.forgetProfile
      manager.forgetProfile = (id) => {
        if (remaining-- > 0) throw Error('temporary file lock')
        remove(id)
      }
      try {
        const first = await manager.acquire('a')
        const next = manager.acquire('b')
        next.catch(() => {})
        for (let attempt = 0; attempt < failures; attempt++) {
          await assert.rejects(manager.close('a', { forget: true }), { code: 'browser_close_failed' })
          assert.equal(manager.jobs.get('a'), first)
          assert.deepEqual(launches, ['a'])
        }
        await manager.close('a')
        await next
        assert.deepEqual(removed, ['a'])
        assert.equal(exits, 1)
      } finally {
        remaining = 0
        await manager.stop()
      }
    }),
    { seed: 1250523, numRuns: 12 },
  )
})

test('a ready session is reused only after the current binding and cancellation have been checked', async () => {
  const { manager, owners, launches } = fixture()
  try {
    const live = await manager.acquire('a', { interactive: true })
    const signal = new AbortController().signal
    for (let i = 0; i < 3; i++) {
      assert.equal(await manager.acquire('a', { interactive: true, signal }), live)
    }
    owners.set('a', 'replacement')
    await assert.rejects(manager.acquire('a', { interactive: true, signal }), { code: 'api_account_changed' })
    owners.delete('a')
    const controller = new AbortController()
    const reason = Error('cancel during validation')
    const getVm = manager.getVm
    manager.getVm = (id) => {
      controller.abort(reason)
      return getVm(id)
    }
    await assert.rejects(
      manager.acquire('a', { interactive: true, signal: controller.signal }),
      (error) => error === reason,
    )
    assert.deepEqual(launches, ['a'])
  } finally {
    await manager.stop()
  }
})

test('interactive promotion preserves the remaining queue and never scans it for the active job', async () => {
  const operation = fc.record({ id: fc.integer({ min: 0, max: 9 }), remove: fc.boolean() })
  await fc.assert(
    fc.asyncProperty(fc.array(operation, { minLength: 1, maxLength: 25 }), async (steps) => {
      const { manager, launches } = fixture()
      const active = await manager.acquire('running', { interactive: true })
      const pending = new Map()
      const order = []
      function enqueue(id, interactive) {
        const job = manager.acquire(id, { interactive })
        job.catch(() => {})
        pending.set(id, job)
        if (interactive) order.unshift(id)
        else order.push(id)
      }
      try {
        for (let i = 0; i < 10; i++) enqueue('slot-' + i, false)
        for (const step of steps) {
          const id = 'slot-' + step.id
          const index = order.indexOf(id)
          if (index >= 0) order.splice(index, 1)
          if (step.remove) {
            await manager.close(id)
            pending.delete(id)
          } else enqueue(id, true)
        }
        const queue = manager.queue
        let indexedReads = 0
        manager.queue = new Proxy(queue, {
          get(target, key, receiver) {
            if (typeof key === 'string' && /^\d+$/.test(key)) indexedReads++
            return Reflect.get(target, key, receiver)
          },
        })
        assert.equal(await manager.acquire('running', { interactive: true }), active)
        manager.queue = queue
        assert.equal(indexedReads, 0)
        await manager.close('running')
        for (const id of order) {
          await nextTurn()
          assert.equal(manager.active?.vmId, id)
          assert.equal((await pending.get(id)).vmId, id)
          await manager.close(id)
        }
        assert.deepEqual(launches, ['running', ...order])
      } finally {
        await manager.stop()
      }
    }),
    { seed: 1250529, numRuns: 32 },
  )
})

test('shutdown retires shared queue entries once and waits for every close', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 2, max: 64 }), fc.boolean(), async (size, interactive) => {
      const { manager, launches } = fixture({ runtime: { isInstalling: true } })
      let grantsVisited = 0
      const entries = manager.tickets[Symbol.iterator].bind(manager.tickets)
      manager.tickets[Symbol.iterator] = function* () {
        for (const row of entries()) {
          grantsVisited++
          yield row
        }
      }
      const jobs = Array.from({ length: size }, (_, i) => {
        const id = 'slot-' + i
        const job = manager.acquire(id, { interactive })
        manager.tickets.set(i, { liveId: manager.jobs.get(id).id })
        return job
      })
      const closed = Promise.allSettled(jobs)
      await manager.stop()
      assert.equal(manager.tickets.size, 0)
      assert.equal(manager.queue.length, 0)
      assert.equal(manager.jobs.size, 0)
      assert.equal(grantsVisited, 0)
      assert.deepEqual(launches, [])
      for (const result of await closed) {
        assert.equal(result.status, 'rejected')
        assert.equal(result.reason.code, 'browser_closed')
      }
    }),
    { seed: 1250530, numRuns: 24 },
  )
})

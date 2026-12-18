import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createKernelWatchdog } from '../../src/lib/transport/kernel-watchdog.mjs'
import { clearRustHealthCache, peekRustHealth, rememberRustHealth } from '../../src/lib/transport/kernel-router.mjs'
import { withSlotMaintenance } from '../../src/lib/vm/slot-maintenance.mjs'
import { reviveDownSlots } from '../../src/lib/vm/slot-recovery.mjs'

const vm = { id: 'local-fixture', status: 'running', inference_engine: 'rust' }
const logger = { warn() {} }

function fixture() {
  const inspected = []
  const watchdog = createKernelWatchdog({
    listTargets: () => [vm],
    homeDirFor: () => '.',
    observeRuntime: async () => ({ state: 'running' }),
    health: async ({ vmId }) => {
      inspected.push(vmId)
      return { ok: true, healthy: true }
    },
    ensure: async () => {
      throw new Error('an already healthy fixture must not be restarted')
    },
  })
  return { watchdog, inspected }
}

test('fork 7d2079884 maintenance runs once and expires both health caches on success and failure', async () => {
  const exec = { vmId: vm.id, vm }
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.string(), async (fail, payload) => {
      const events = []
      const healthCache = new Map([
        [vm.id, true],
        ['other', true],
      ])
      const watchdog = {
        async hold(id) {
          events.push(['hold', id])
        },
        release(id) {
          events.push(['release', id])
        },
      }
      const error = new Error('injected operation error')
      rememberRustHealth(exec, { ok: true })
      try {
        const job = withSlotMaintenance({
          id: vm.id,
          watchdog,
          poolScheduler: { healthCache },
          async operation() {
            events.push(['work', vm.id])
            if (fail) throw error
            return payload
          },
        })
        if (fail) await assert.rejects(job, (e) => e === error)
        else assert.equal(await job, payload)
        assert.deepEqual(events, [
          ['hold', vm.id],
          ['work', vm.id],
          ['release', vm.id],
        ])
        assert.deepEqual([...healthCache.keys()], ['other'])
        assert.equal(peekRustHealth(exec, 60_000), null)
      } finally {
        clearRustHealthCache(vm.id)
      }
    }),
    {
      seed: 1263101,
      numRuns: 15,
      examples: [
        [false, 'done'],
        [true, 'error'],
      ],
      includeErrorInReport: true,
    },
  )
})

test('maintenance and legacy holds survive every other completion order', async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), fc.boolean(), async (legacy, fail, outerFirst) => {
      const { watchdog, inspected } = fixture()
      if (legacy) await watchdog.hold(vm.id)
      const jobs = Array.from({ length: 2 }, (_, index) => {
        const started = Promise.withResolvers()
        const gate = Promise.withResolvers()
        const done = withSlotMaintenance({
          id: vm.id,
          watchdog,
          async operation() {
            started.resolve()
            await gate.promise
            if (fail && index === 0) throw new Error('maintenance failed')
            return index
          },
        })
        return { started, gate, done }
      })
      try {
        await Promise.all(jobs.map((job) => job.started.promise))
        for (const [step, index] of (outerFirst ? [0, 1] : [1, 0]).entries()) {
          const job = jobs[index]
          job.gate.resolve()
          if (fail && index === 0) await assert.rejects(job.done, /maintenance failed/)
          else assert.equal(await job.done, index)
          await watchdog.tick()
          assert.deepEqual(inspected, step === 1 && !legacy ? [vm.id] : [])
        }
        if (legacy) {
          watchdog.release(vm.id)
          await watchdog.tick()
          assert.deepEqual(inspected, [vm.id])
        }
      } finally {
        for (const job of jobs) job.gate.resolve()
        await Promise.allSettled(jobs.map((job) => job.done))
        watchdog.stop()
      }
    }),
    {
      seed: 1263102,
      numRuns: 16,
      examples: [
        [false, false, true],
        [true, true, false],
      ],
      includeErrorInReport: true,
    },
  )
})

test('a failed cache eviction still releases its own maintenance hold', async () => {
  const { watchdog, inspected } = fixture()
  await assert.rejects(
    withSlotMaintenance({
      id: vm.id,
      watchdog,
      poolScheduler: {
        healthCache: {
          delete() {
            throw new Error('cache offline')
          },
        },
      },
      operation: async () => true,
    }),
    /cache offline/,
  )
  await watchdog.tick()
  assert.deepEqual(inspected, [vm.id])
})

test('boot recovery rechecks ownership after inspection and after waiting for a health check', async () => {
  const timings = ['before', 'inspection', 'drain', 'none']
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(...timings), fc.boolean(), async (timing, missing) => {
      const { watchdog, inspected } = fixture()
      const originalHold = watchdog.hold
      const owner = 'manual'
      const takeOver = () => originalHold(vm.id, owner)
      if (timing === 'before') await takeOver()
      const starts = []
      if (timing === 'drain') {
        watchdog.hold = async (...args) => {
          await originalHold(...args)
          await takeOver()
        }
      }
      const revived = await reviveDownSlots({
        vms: [vm],
        watchdog,
        logger,
        async inspect() {
          if (timing === 'inspection') await takeOver()
          return { running: false, exists: !missing, status: 'exited' }
        },
        async powerOn(id) {
          starts.push(id)
          return { ok: true }
        },
      })
      const free = timing === 'none'
      assert.deepEqual(starts, free ? [vm.id] : [])
      assert.deepEqual(
        revived.map((item) => item.id),
        starts,
      )
      await watchdog.tick()
      assert.deepEqual(inspected, free ? [vm.id] : [])
      watchdog.release(vm.id, owner)
      inspected.length = 0
      await watchdog.tick()
      assert.deepEqual(inspected, [vm.id])
    }),
    { seed: 1263103, numRuns: 12, examples: timings.map((timing) => [timing, true]), includeErrorInReport: true },
  )
})

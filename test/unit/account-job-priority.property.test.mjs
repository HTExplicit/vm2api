import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import fc from 'fast-check'
import { OpenaiApiManager } from '../../src/lib/openai-api/manager.mjs'

// Hold the work itself behind a controllable promise. The production manager
// owns admission, promotion, cancellation, settlement and the per-slot job map.
function fixture() {
  const gate = Promise.withResolvers()
  const contexts = new Map()
  const calls = []
  const context = (id) => {
    if (!contexts.has(id))
      contexts.set(id, { accountId: id, vm: { id, proxy: { url: 'socks5h://127.0.0.1:1080' } }, record: {} })
    return contexts.get(id)
  }
  const manager = new OpenaiApiManager({
    cfg: {},
    credits: { accountForVm: context },
    repo: { upsertAccount() {} },
    browserManager: { async close() {} },
  })
  manager.run = async (job) => {
    calls.push([job.vmId, job.kind])
    if (job.kind === 'balance') await gate.promise
  }
  return { manager, context, calls, gate }
}

test('fork 0e70cd14a: independent manual slots can start while background work is waiting', async () => {
  await fc.assert(
    fc.asyncProperty(fc.uniqueArray(fc.integer({ min: 1, max: 30 }), { minLength: 1, maxLength: 7 }), async (ids) => {
      const { manager, context, calls, gate } = fixture()
      const first = manager.enqueue(context('held'), 'balance', false)
      const manual = ids.map((id) => manager.enqueue(context('m-' + id), 'setup', true))
      try {
        await nextTurn()
        assert.deepEqual(calls, [['held', 'balance'], ...ids.map((id) => ['m-' + id, 'setup'])])
        assert.equal(manager.jobs.get('held'), first)
      } finally {
        gate.resolve()
        await Promise.all([first, ...manual].map((job) => job.finished))
      }
    }),
    { seed: 1250506, numRuns: 26 },
  )
})

test('fork d26be5dd1: repeated same-slot setup promotes a waiting job once, unless cancelled or rebound', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 7 }),
      fc.constantFrom('keep', 'cancel', 'rebind'),
      async (repeats, outcome) => {
        const { manager, context, calls, gate } = fixture()
        const original = manager.enqueue(context('a'), 'balance', false)
        try {
          for (let i = 0; i < repeats; i++) manager.enqueue(context('a'), 'setup', true)
          assert.equal(original.abort.signal.aborted, true)
          const cancel = outcome === 'cancel' ? manager.cancel('a', { closeBrowser: false }) : null
          if (outcome === 'rebind') context('a').accountId = 'new-owner'
          gate.resolve()
          await original.finished
          await cancel
          await nextTurn()
          assert.deepEqual(
            calls,
            outcome === 'keep'
              ? [
                  ['a', 'balance'],
                  ['a', 'setup'],
                ]
              : [['a', 'balance']],
          )
          assert.equal(manager.jobs.size, 0)
        } finally {
          gate.resolve()
          await original.finished
        }
      },
    ),
    {
      seed: 1250507,
      numRuns: 32,
      examples: [
        [3, 'keep'],
        [1, 'rebind'],
        [2, 'cancel'],
      ],
    },
  )
})

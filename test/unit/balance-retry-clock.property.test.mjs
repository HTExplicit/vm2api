import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { OpenaiApiManager } from '../../src/lib/openai-api/manager.mjs'

// c211788c7 stored the deadline. The current scheduler stores the failure
// instant so changes to the configured interval take effect immediately.
test('c211788c7 scheduled retries respect the exact cooldown and leave eligible peers available', async () => {
  const interval = 600_000
  const now = Date.UTC(2026, 0, 1)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: interval * 2 }), fc.boolean(), async (age, peer) => {
      const queued = []
      const accounts = (peer ? ['first', 'second'] : ['first']).map((id) => ({
        account_id: id,
        vm_id: id,
        organization_id: 'shared',
        enabled: true,
        key_id: 'present',
        setup_status: 'ready',
      }))
      const context = {
        now: () => now,
        getRouting: () => ({ openai_api: { balance_refresh_interval_minutes: 10 } }),
        repo: {
          listAccounts: () => [...accounts],
          getOrg: () => ({ balance_checked_at: new Date(now - interval).toISOString() }),
        },
        credits: { accountForVm: (id) => ({ accountId: id }) },
        balanceRetryAt: new Map([['first', now - age + interval]]),
        balanceFailedAt: new Map([['first', now - age]]),
        enqueue: ({ accountId }, kind, interactive) => queued.push([accountId, kind, interactive]),
      }
      await OpenaiApiManager.prototype.tick.call(context)
      const winner = age >= interval ? 'first' : peer ? 'second' : null
      assert.deepEqual(queued, winner ? [[winner, 'balance', false]] : [])
      assert.equal(context.ticking, false)
    }),
    {
      seed: 18334,
      numRuns: 120,
      examples: [
        [0, false],
        [interval - 1, true],
        [interval, true],
      ],
    },
  )
})

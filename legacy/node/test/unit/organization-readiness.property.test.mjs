import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import fc from 'fast-check'
import { PlatformAdapter } from '../../src/lib/openai-api/platform-adapter.mjs'

function observer() {
  const page = new EventEmitter()
  page.url = () => 'https://platform.openai.com/settings/organization/general'
  const adapter = new PlatformAdapter({ page, email: 'fixture@example.test' })
  const controller = new AbortController()
  const { signal } = controller
  return { page, adapter, signal, controller }
}

function checkCleanup(page, signal) {
  assert.equal(page.listenerCount('close'), 0)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
}

// d4f48e1596. The organization list and the selected ID need not be visible on
// the first inspection. No switch should run while the same selection settles.
test('a late organization confirmation is accepted before attempting a switch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 8 }), fc.nat(4095), async (delay, n) => {
      const { page, adapter, signal } = observer()
      const target = 'org-' + n
      let reads = 0
      adapter.inspect = async () => {
        if (++reads > delay) adapter.identity.organizationId = target
        return { authenticated: true, organizationId: adapter.identity.organizationId }
      }
      try {
        const selection = adapter.selectOrganization(target, { signal })
        selection.catch(() => {})
        await turn()
        for (let i = 1; i < delay; i++) {
          t.mock.timers.tick(100)
          await turn()
        }
        await selection
        assert.equal(reads, delay + 1)
        assert.equal(adapter.identity.organizationId, target)
        checkCleanup(page, signal)
      } finally {
        adapter.dispose()
      }
    }),
    { seed: 414815, numRuns: 64, examples: [[1, 0]] },
  )
})

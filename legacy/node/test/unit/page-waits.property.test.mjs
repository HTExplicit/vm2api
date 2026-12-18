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

test('the first terminal event retires a pending check and any future polls', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await fc.assert(
    fc.asyncProperty(
      fc.shuffledSubarray(['cancel', 'close', 'timeout'], { minLength: 3 }),
      fc.boolean(),
      async (events, lateFailure) => {
        const { page, adapter, controller, signal } = observer()
        const gate = Promise.withResolvers()
        let reads = 0
        adapter.inspect = () => {
          reads++
          return gate.promise
        }
        const reason = new Error('test cancellation')
        try {
          const result = adapter.waitForGeneralOrganization('org-test', { signal, timeout: 500 })
          const checked =
            events[0] === 'timeout'
              ? result.then((value) => assert.equal(value, false))
              : assert.rejects(
                  result,
                  events[0] === 'cancel' ? (error) => error === reason : { code: 'platform_browser_closed' },
                )
          for (const event of events) {
            if (event === 'timeout') t.mock.timers.tick(501)
            if (event === 'cancel') controller.abort(reason)
            if (event === 'close') page.emit('close')
            checkCleanup(page, signal)
          }
          await checked
          if (lateFailure) gate.reject(new Error('late inspection'))
          else gate.resolve({ authenticated: true, organizationId: 'org-other' })
          await turn()
          t.mock.timers.tick(2000)
          assert.equal(reads, 1)
          checkCleanup(page, signal)
        } finally {
          adapter.dispose()
        }
      },
    ),
    { seed: 414816, numRuns: 36 },
  )
})

test('an already closed page cannot start an observation or wait for another close event', async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 10 }), async (poll, timeout) => {
      const { page, adapter, signal } = observer()
      page.isClosed = () => true
      let reads = 0
      adapter.settled = async () => {
        reads++
      }
      try {
        const job = poll
          ? adapter.waitForGeneralOrganization('org-test', { signal, timeout })
          : adapter.inspect({ signal, timeout })
        await assert.rejects(job, { code: 'platform_browser_closed' })
        assert.equal(reads, 0)
        checkCleanup(page, signal)
      } finally {
        adapter.dispose()
      }
    }),
    { seed: 414817, numRuns: 16 },
  )
})

test('bursts of page events coalesce during observation without losing the last change', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom('response', 'framenavigated'), {
        minLength: 1,
        maxLength: 120,
      }),
      async (events) => {
        const { page, adapter, signal } = observer()
        const gate = Promise.withResolvers()
        let reads = 0
        adapter.inspect = async () => {
          if (++reads === 1) return gate.promise
          return { authenticated: true, marker: reads }
        }
        adapter.observe = async () => {}
        try {
          const pending = PlatformAdapter.prototype.inspect.call(adapter, { signal, timeout: 500 })
          for (const event of events) page.emit(event)
          assert.equal(reads, 1)
          gate.resolve({ authenticated: false })
          assert.deepEqual(await pending, { authenticated: true, marker: 2 })
          assert.equal(page.listenerCount('response'), 1)
          assert.equal(page.listenerCount('framenavigated'), 0)
          checkCleanup(page, signal)
        } finally {
          adapter.dispose()
        }
      },
    ),
    { seed: 414818, numRuns: 48 },
  )
})

test('cancellation reaches a nested read even if its first observation never resolves', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await fc.assert(
    fc.asyncProperty(fc.constantFrom('timeout', 'cancel', 'close'), fc.boolean(), async (event, fail) => {
      const { page, adapter, signal, controller } = observer()
      const gate = Promise.withResolvers()
      let nested
      adapter.requireLogin = (options) => {
        nested = options.signal
        return gate.promise
      }
      try {
        const reading = adapter.readBalance({ signal })
        const reason = new Error('test cancellation')
        const expected = event === 'cancel' ? reason : undefined
        const code = event === 'close' ? 'platform_browser_closed' : 'platform_balance_unavailable'
        const checked = assert.rejects(reading, (error) => {
          assert.equal(nested.reason, error)
          return expected ? error === expected : error.code === code
        })
        if (event === 'timeout') t.mock.timers.tick(30_000)
        if (event === 'cancel') controller.abort(reason)
        if (event === 'close') page.emit('close')
        await checked
        checkCleanup(page, signal)
        assert.equal(nested.aborted, true)
        if (fail) gate.reject(new Error('late rejection'))
        else gate.resolve({})
        await turn()
        assert.equal(page.listenerCount('response'), 1)
        checkCleanup(page, signal)
      } finally {
        adapter.dispose()
      }
    }),
    { seed: 414819, numRuns: 24 },
  )
})

test('observer rejection remains a rejection even if its reason is undefined', async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(undefined, null, false, 0, ''), async (reason) => {
      const { page, adapter, signal } = observer()
      try {
        adapter.inspect = () => Promise.reject(reason)
        await adapter.waitForGeneralOrganization('org-test', { signal }).then(
          () => assert.fail('failure reported as successful observation'),
          (error) => assert.equal(error, reason),
        )
        checkCleanup(page, signal)
      } finally {
        adapter.dispose()
      }
    }),
    { seed: 414820, numRuns: 16, examples: [[undefined]] },
  )
})

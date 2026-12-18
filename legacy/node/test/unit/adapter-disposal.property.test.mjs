import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import test from 'node:test'
import fc from 'fast-check'
import { PlatformAdapter } from '../../src/lib/openai-api/platform-adapter.mjs'

// Only resource ownership is simulated. The fixture never starts a browser or a remote operation.
function pending(page, rejected) {
  const controller = new AbortController()
  const closed = () => assert.fail('stale close handler')
  const aborted = () => assert.fail('stale abort handler')
  page.on('close', closed)
  controller.signal.addEventListener('abort', aborted)
  return {
    signal: controller.signal,
    closed,
    aborted,
    reject: (error) => rejected.push(error.code),
    poll: setInterval(closed, 60_000),
    timeout: setTimeout(aborted, 60_000),
  }
}

function release(page, job) {
  page.off('close', job.closed)
  job.signal.removeEventListener('abort', job.aborted)
  clearInterval(job.poll)
  clearTimeout(job.timeout)
}

test('fork d4eb4cd30f disposal drops pending references and cancels listeners exactly once', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 6 }), fc.boolean(), (repeats, hasResult) => {
      const page = new EventEmitter()
      const other = () => {}
      page.on('close', other)
      const instance = new PlatformAdapter({ page })
      const rejected = []
      const job = pending(page, rejected)
      try {
        // The callback, result and in-flight write fields predate the job wrapper.
        instance.keyCallback = () => assert.fail('disposal must not invoke a callback')
        instance.createdKey = hasResult ? Object.freeze({}) : null
        instance.keySave = hasResult ? Promise.resolve() : null
        if ('keySetup' in instance) instance.keySetup = job
        for (let i = 0; i < repeats; i++) instance.dispose()
        assert.equal(instance.keyCallback, null)
        assert.equal(instance.createdKey, null)
        assert.equal(instance.keySave, null)
        assert.equal(instance.keySetup, null)
        assert.deepEqual(rejected, ['platform_browser_closed'])
        assert.deepEqual(page.listeners('close'), [other])
        assert.deepEqual(page.eventNames(), ['close'])
        assert.deepEqual(getEventListeners(job.signal, 'abort'), [])
        t.mock.timers.tick(60_001)
      } finally {
        release(page, job)
      }
    }),
    { seed: 1250455, numRuns: 32, examples: [[1, false]] },
  )
})

test('retiring a stale job cannot detach a newer job on the same event source', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 8 }), (count) => {
      const page = new EventEmitter()
      const instance = new PlatformAdapter({ page })
      const rejected = []
      const stale = pending(page, rejected)
      const live = pending(page, rejected)
      try {
        instance.keySetup = live
        for (let i = 0; i < count; i++) instance.endKeySetup(stale)
        assert.equal(instance.keySetup, live)
        assert.deepEqual(page.listeners('close'), [live.closed])
        assert.deepEqual(getEventListeners(stale.signal, 'abort'), [])
        assert.deepEqual(getEventListeners(live.signal, 'abort'), [live.aborted])
        assert.deepEqual(rejected, [])
        instance.dispose()
        assert.deepEqual(rejected, ['platform_browser_closed'])
        assert.deepEqual(page.eventNames(), [])
      } finally {
        release(page, stale)
        release(page, live)
      }
    }),
    { seed: 1250456, numRuns: 24 },
  )
})

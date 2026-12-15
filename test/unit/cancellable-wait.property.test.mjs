import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { setImmediate as turn } from 'node:timers/promises'
import test from 'node:test'
import fc from 'fast-check'
import { raceWithSignal, waitForSignal, waitWithTimeout } from '../../src/lib/core/abortable.mjs'
import { shareClose } from '../../src/lib/browser/close-operation.mjs'

const outcome = (promise) =>
  promise.then(
    (value) => ['value', value],
    (error) => ['error', error],
  )

test('independent callers of one operation observe the first settlement of their own wait', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 20 }),
      fc.boolean(),
      fc.boolean(),
      async (cancelled, fail, settleFirst) => {
        const task = Promise.withResolvers()
        const signals = cancelled.map(() => new AbortController())
        const hooks = cancelled.map(() => 0)
        const result = signals.map((controller, i) =>
          outcome(
            waitForSignal(task.promise, controller.signal, () => {
              hooks[i]++
            }),
          ),
        )
        const settle = () => (fail ? task.reject('job') : task.resolve('job'))
        if (settleFirst) settle()
        signals.forEach((controller, i) => {
          if (cancelled[i]) controller.abort(i + 1)
        })
        if (!settleFirst) settle()
        const expected = cancelled.map((cancel, i) =>
          cancel && !settleFirst ? ['error', i + 1] : [fail ? 'error' : 'value', 'job'],
        )
        assert.deepEqual(await Promise.all(result), expected)
        assert.deepEqual(hooks, cancelled.map(Number))
        assert.ok(signals.every((c) => getEventListeners(c.signal, 'abort').length === 0))
      },
    ),
    { seed: 591550, numRuns: 70 },
  )
})

test('an aborted wait still observes the later failure of work already started', async () => {
  for (const reason of [false, 0, '', { cause: 'fixture' }]) {
    const task = Promise.withResolvers()
    const controller = new AbortController()
    controller.abort(reason)
    let hooks = 0
    const seen = await outcome(
      waitForSignal(
        task.promise,
        controller.signal,
        () => {
          hooks++
        },
        () => 'fallback',
      ),
    )
    assert.deepEqual(seen, ['error', reason])
    task.reject(new Error('late fixture error'))
    await turn()
    assert.equal(hooks, 1)
  }
})

test('aborting is observable when another signal listener stops propagation', async () => {
  const task = Promise.withResolvers()
  const controller = new AbortController()
  controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation(), { once: true })
  const result = outcome(waitForSignal(task.promise, controller.signal))
  controller.abort('cancelled')
  task.resolve('too late')
  assert.deepEqual(await result, ['error', 'cancelled'])
})

test('a synchronous abort hook can settle the job and a throwing hook rejects only its own wait', async () => {
  const task = Promise.withResolvers()
  const a = new AbortController(),
    b = new AbortController()
  const localFailure = Error('local cleanup')
  const failed = outcome(
    waitForSignal(task.promise, a.signal, () => {
      throw localFailure
    }),
  )
  const completed = outcome(waitForSignal(task.promise, b.signal, () => task.resolve('from hook')))
  a.abort('first')
  b.abort('second')
  assert.deepEqual(await failed, ['error', localFailure])
  assert.deepEqual(await completed, ['value', 'from hook'])
  assert.equal(getEventListeners(a.signal, 'abort').length, 0)
  assert.equal(getEventListeners(b.signal, 'abort').length, 0)
})

test('cancelling repeated waits on one pending job installs only one operation reaction', async () => {
  const task = Promise.withResolvers()
  const original = task.promise.then.bind(task.promise)
  let observed = 0
  task.promise.then = (...args) => {
    observed++
    return original(...args)
  }
  for (let i = 0; i < 64; i++) {
    const c = new AbortController()
    const p = outcome(waitForSignal(task.promise, c.signal))
    c.abort(i + 1)
    assert.deepEqual(await p, ['error', i + 1])
  }
  const last = waitForSignal(task.promise, new AbortController().signal)
  task.resolve('still available')
  assert.equal(await last, 'still available')
  assert.equal(observed, 1)
})

test('thenables, bare values and the configured cancellation fallback retain their values', async () => {
  assert.equal(await waitForSignal(7, null), 7)
  assert.equal(
    await waitForSignal(
      {
        then(resolve) {
          resolve(9)
        },
      },
      new AbortController().signal,
    ),
    9,
  )
  const c = new AbortController()
  const task = Promise.withResolvers()
  const result = outcome(waitForSignal(task.promise, c.signal, undefined, () => 'fallback'))
  c.abort(false)
  task.resolve(1)
  assert.deepEqual(await result, ['error', 'fallback'])
})

test('a pre-aborted race preserves a settled result and drops every waiter on still-pending work', async () => {
  const controller = new AbortController()
  controller.abort('left')
  const task = Promise.withResolvers()
  const original = task.promise.then.bind(task.promise)
  let attached = 0
  task.promise.then = (...args) => {
    attached++
    return original(...args)
  }
  for (let i = 0; i < 32; i++) {
    assert.deepEqual(await outcome(raceWithSignal(task.promise, controller.signal)), ['error', 'left'])
  }
  assert.equal(attached, 1)
  const last = outcome(raceWithSignal(task.promise, controller.signal))
  task.reject('operation')
  assert.deepEqual(await last, ['error', 'left'])
  assert.deepEqual(await outcome(raceWithSignal(task.promise, controller.signal)), ['error', 'operation'])
  assert.equal(await raceWithSignal(Promise.resolve('ready'), controller.signal), 'ready')
})

test('independent deadlines preserve late failures, timeout values and a surviving waiter', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const task = Promise.withResolvers()
  const timeouts = []
  const early = waitWithTimeout(task.promise, 10, () => {
    timeouts.push('early')
    return Promise.resolve('fallback')
  })
  const error = Error('deadline')
  const throwing = outcome(
    waitWithTimeout(task.promise, 10, () => {
      throw error
    }),
  )
  const late = outcome(waitWithTimeout(task.promise, 30, () => timeouts.push('late')))
  t.mock.timers.tick(10)
  assert.equal(await early, 'fallback')
  assert.deepEqual(await throwing, ['error', error])
  task.reject('late failure')
  assert.deepEqual(await late, ['error', 'late failure'])
  t.mock.timers.tick(100)
  assert.deepEqual(timeouts, ['early'])

  const abandoned = Promise.withResolvers()
  const expired = waitWithTimeout(abandoned.promise, 1, () => false)
  t.mock.timers.tick(1)
  assert.equal(await expired, false)
  abandoned.reject('no callers remain')
  await turn()
})

test('synchronous joiners share an attempt through a throw, delayed rejection and retry', async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(fc.boolean(), { maxLength: 7 }), async (failures) => {
      const owner = {}
      let runs = 0
      for (const [i, sync] of failures.entries()) {
        const error = Error('attempt ' + i)
        let joined
        const result = shareClose(owner, () => {
          runs++
          joined = shareClose(owner, () => assert.fail('nested close ran'))
          if (sync) throw error
          return Promise.reject(error)
        })
        assert.equal(joined, result)
        assert.equal(
          shareClose(owner, () => assert.fail('duplicate close ran')),
          result,
        )
        assert.deepEqual(await outcome(result), ['error', error])
        assert.equal(owner.closing, null)
      }
      assert.equal(await shareClose(owner, () => ++runs), failures.length + 1)
      assert.equal(owner.closing, null)
    }),
    { seed: 1250522, numRuns: 32 },
  )
})

function* orders(events) {
  if (!events.length) yield []
  for (const event of events) {
    for (const rest of orders(events.filter((next) => next !== event))) yield [event, ...rest]
  }
}

test('an abort hook still observes cancellation from an already-queued completion observer', async () => {
  const job = Promise.withResolvers()
  const controller = new AbortController()
  let hooks = 0
  const first = waitForSignal(job.promise, controller.signal, () => {
    hooks++
  })
  job.promise.then(() => controller.abort('observer'))
  job.resolve('finished')
  assert.equal(await first, 'finished')
  assert.equal(hooks, 1)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('two observers agree with independent native races across all event orders and a microtask checkpoint', async () => {
  const events = ['join A', 'join B', 'abort A', 'abort B', 'settle', 'tick']
  let compared = 0
  for (const order of orders(events)) {
    for (const fail of [false, true]) {
      for (const wait of [waitForSignal, raceWithSignal]) {
        const job = Promise.withResolvers()
        job.promise.catch(() => {})
        const signals = { A: new AbortController(), B: new AbortController() }
        const actual = [],
          expected = []
        for (const event of order) {
          const [action, id] = event.split(' ')
          if (action === 'tick') await Promise.resolve()
          if (action === 'settle') fail ? job.reject('work error') : job.resolve('work value')
          if (action === 'abort') signals[id].abort(id)
          if (action === 'join') {
            const signal = signals[id].signal
            actual.push(outcome(wait(job.promise, signal)))
            const cancelled = new Promise((_, reject) => {
              if (signal.aborted) reject(signal.reason)
              else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            })
            const first = signal.aborted && wait === waitForSignal ? cancelled : Promise.race([job.promise, cancelled])
            expected.push(outcome(first))
          }
        }
        assert.deepEqual(await Promise.all(actual), await Promise.all(expected), order.join(', '))
        compared++
      }
    }
  }
  assert.equal(compared, 2880)
})

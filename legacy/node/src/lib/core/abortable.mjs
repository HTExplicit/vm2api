import { addAbortListener } from 'node:events'

// A caller can stop waiting without cancelling the underlying shared task.
// Attach to it once. Removing a cancelled waiter also releases its rejection
// reason, even if the operation remains pending for the rest of the process.
const pending = new WeakMap()
const timedOut = Symbol('timed out')

function waitersFor(operation) {
  const task = Promise.resolve(operation)
  let waiters = pending.get(task)
  if (!waiters) {
    waiters = new Set()
    pending.set(task, waiters)
    const finish = (ok, value) => {
      pending.delete(task)
      for (const waiter of waiters) waiter(ok, value)
      waiters.clear()
    }
    task.then(
      (value) => finish(true, value),
      (error) => finish(false, error),
    )
  }
  return waiters
}

export async function waitForSignal(operation, signal, onAbort, fallbackReason) {
  if (!signal) return operation
  if (signal.aborted) {
    waitersFor(operation) // The operation may still reject after its caller leaves.
    onAbort?.()
    throw signal.reason
  }
  return raceWithSignal(operation, signal, onAbort, fallbackReason)
}

// Match Promise.race([operation, cancellation]) even when both are ready on entry.
export function raceWithSignal(operation, signal, onAbort, fallbackReason) {
  return new Promise((resolve, reject) => {
    const waiters = waitersFor(operation)
    let listener
    const complete = (ok, value) => {
      if (listener) {
        // A hook still sees aborts from other already-queued work reactions.
        if (onAbort || fallbackReason) queueMicrotask(() => listener[Symbol.dispose]())
        else listener[Symbol.dispose]()
      }
      if (ok) resolve(value)
      else reject(value)
    }
    const abort = () => {
      let reason
      try {
        onAbort?.()
        reason = !signal.reason && fallbackReason ? fallbackReason() : signal.reason
      } catch (error) {
        reason = error
      }
      queueMicrotask(() => {
        if (waiters.delete(complete)) reject(reason)
      })
    }
    if (signal.aborted) abort()
    else listener = addAbortListener(signal, abort)
    waiters.add(complete)
  })
}

// Keep the timeout referenced until the operation completes: it may be the
// only remaining event-loop handle during shutdown.
export async function waitWithTimeout(operation, ms, onTimeout) {
  const waiters = waitersFor(operation)
  const waiter = Promise.withResolvers()
  const complete = (ok, value) => (ok ? waiter.resolve(value) : waiter.reject(value))
  waiters.add(complete)
  const timer = setTimeout(waiter.resolve, ms, timedOut)
  try {
    const result = await waiter.promise
    return result === timedOut ? onTimeout?.() : result
  } finally {
    clearTimeout(timer)
    waiters.delete(complete)
  }
}

// fs.watch callbacks on the main thread cannot run while a synchronous
// lookup is in progress. Poll a single independent event loop before reusing
// an ordered prefix. No slot data, credentials or exit IDs cross the port.
//
// A poll reports observed changes, not a filesystem transaction. A lost
// kernel event or a write during the lookup still requires a refresh.
import fs from 'node:fs'
import path from 'node:path'
import { MessageChannel, Worker, receiveMessageOnPort, workerData } from 'node:worker_threads'
import { isVmRecordFile, VM_READ_CACHE_MAX_ENTRIES } from './vm-file.mjs'

const WAITING = 0
const CLEAR = 1
const REPLY = 2
// On Windows a burst of file changes can occupy the watcher's poll phase
// for more than 15 ms. The caller still falls back immediately on a busy port.
const POLL_LIMIT_MS = process.platform === 'win32' ? 40 : 15
const ATTACH_LIMIT_MS = 350

function observe({ port, signal }) {
  const events = new Set()
  const linked = new Set()
  const files = new Map()
  let directory, active, requested
  let reset = true

  function stop() {
    const old = directory
    directory = active = undefined
    old?.close()
    for (const handle of files.values()) handle.close()
    files.clear()
    events.clear()
    linked.clear()
    reset = true
  }

  function track(dir, name) {
    if (!isVmRecordFile(name)) return
    const file = path.join(dir, name)
    // A replacement may reuse the inode (even across different file
    // types). Re-arm only the names reported by the OS, unconditionally.
    const old = files.get(name)
    if (old) {
      files.delete(name)
      old.close()
    }
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    linked.delete(name)
    if (!stat) return
    // A write through an alias outside this directory need not trigger its watch.
    if (!stat.isFile() || stat.nlink !== 1) return linked.add(name)
    if (process.platform !== 'linux') return
    // On Linux even creation of a new hard link in another directory can
    // be invisible to the directory watch. Watch the original inode too.
    if (files.size >= VM_READ_CACHE_MAX_ENTRIES) return linked.add(name)
    try {
      const handle = fs.watch(file, () => {
        if (files.get(name) === handle) events.add(name)
      })
      const detach = () => {
        if (files.get(name) !== handle) return
        files.delete(name)
        linked.add(name)
        handle.close()
      }
      files.set(name, handle)
      handle.on('error', detach)
      handle.on('close', detach)
    } catch {
      linked.add(name)
    }
  }

  function attach({ dir, revision }) {
    stop()
    try {
      const handle = fs.watch(dir, (_, name) => {
        if (handle !== directory) return
        if (!name || path.basename(name) !== name || events.size >= VM_READ_CACHE_MAX_ENTRIES) return stop()
        if (isVmRecordFile(name)) events.add(name)
      })
      directory = handle
      const detach = () => {
        if (handle === directory) stop()
      }
      handle.on('error', detach)
      handle.on('close', detach)
      active = revision
      for (const name of fs.readdirSync(dir)) track(dir, name)
    } catch {
      stop()
    }
  }

  function reply() {
    try {
      for (const name of events) track(requested.dir, name)
      for (const name of linked) events.add(name)
    } catch {
      stop()
    }
    const changed = reset || events.size > 0
    if (changed) port.postMessage(reset || events.size > VM_READ_CACHE_MAX_ENTRIES ? null : [...events])
    reset = !directory
    events.clear()
    Atomics.store(signal, 0, changed ? REPLY : CLEAR)
    Atomics.notify(signal, 0)
    // An unsolicited Windows directory event can contend with the
    // application's next rename. Only drain notifications on demand.
    // Drop the idle watch instead of retaining a long queue indefinitely.
    if (process.platform === 'win32' && Atomics.wait(signal, 1, 0, 30_000) === 'timed-out') stop()
  }

  port.on('message', (message) => {
    if (process.platform === 'win32') Atomics.store(signal, 1, 0)
    if (message) requested = message
    if (requested.revision !== active) attach(requested)
    // Let one full I/O poll complete between request and reply.
    setImmediate(() => setImmediate(reply))
  })
}

if (workerData?.task === 'vm-order-monitor') observe(workerData)

let session
function start() {
  const { port1: port, port2 } = new MessageChannel()
  const signal = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT))
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { task: 'vm-order-monitor', port: port2, signal },
    transferList: [port2],
    execArgv: [],
  })
  const discard = () => {
    if (session?.worker === worker) session = null
    // A waitAsync deadline alone cannot keep Node alive after a worker exits.
    Atomics.notify(signal, 0)
    port.close()
  }
  worker.once('error', discard)
  worker.once('exit', discard)
  worker.unref()
  port.unref()
  return { worker, port, signal }
}

// null means that order and file-cache entries must be checked from disk.
// Only one message may be outstanding, even after a timeout.
export function changedVmRecordNames(dir, stat, defer = false) {
  if (session === null || session?.pending) return null
  try {
    const owner = (session ??= start())
    const { port, signal, worker } = owner
    const gap = owner.expired
    if (gap) {
      const prior = Atomics.load(signal, 0)
      if (prior === WAITING) return null
      if (prior === REPLY) receiveMessageOnPort(port)
    }
    const revision = [dir, stat.dev, stat.ino, stat.birthtimeNs].join('\0')
    const same = owner.revision === revision
    owner.revision = revision
    Atomics.store(signal, 0, WAITING)
    if (process.platform === 'win32') {
      Atomics.store(signal, 1, 1)
      Atomics.notify(signal, 1)
    }
    port.postMessage(same ? null : { dir, revision })
    // A late wakeup or a worker error cannot certify a cached prefix.
    const finish = () => {
      if (owner.pending) {
        owner.pending = false
        worker.unref()
      }
      const code = Atomics.load(signal, 0)
      owner.expired = code === WAITING
      if (session !== owner || owner.expired) return null
      const names = code === CLEAR ? [] : receiveMessageOnPort(port)?.message
      return gap ? null : names
    }
    const timeout = same ? POLL_LIMIT_MS : ATTACH_LIMIT_MS
    if (defer) {
      const wait = Atomics.waitAsync(signal, 0, WAITING, timeout)
      if (wait.async) {
        owner.pending = true
        worker.ref()
        return wait.value.then(finish)
      }
    } else Atomics.wait(signal, 0, WAITING, timeout)
    return finish()
  } catch {
    session?.port.close()
    session?.worker.terminate()
    session = null
    return null
  }
}

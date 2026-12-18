import assert from 'node:assert/strict'
import EventEmitter from 'node:events'
import fs from 'node:fs'
import test from 'node:test'
import fc from 'fast-check'
import { installJevUsageRecorder, recordJevUsage } from '../../src/lib/protocol/jev-usage.mjs'
import {
  createGracefulShutdown,
  resolveDrainTimeoutMs,
  resolveEmbeddedControlPlanePolicy,
  runBoundedShutdownPhase,
} from '../../src/lib/http/graceful-shutdown.mjs'

class FakeResponse extends EventEmitter {
  constructor() {
    super()
    this.destroyed = false
  }
  destroy() {
    this.destroyed = true
    this.emit('close')
  }
  end() {
    this.emit('finish')
  }
}

class FakeServer extends EventEmitter {
  constructor() {
    super()
    this.closed = false
    this.allConnectionsClosed = false
  }
  close(cb) {
    this.closed = true
    cb?.()
  }
  closeAllConnections() {
    this.allConnectionsClosed = true
  }
}

test('createGracefulShutdown: tracks in-flight requests and decrements on finish or close', () => {
  const gs = createGracefulShutdown({ exit: () => {} })
  assert.equal(gs.isShuttingDown(), false)
  assert.equal(gs.getActiveCount(), 0)

  const res1 = new FakeResponse()
  const res2 = new FakeResponse()

  assert.equal(gs.trackRequest({}, res1), true)
  assert.equal(gs.trackRequest({}, res2), true)
  assert.equal(gs.getActiveCount(), 2)

  res1.end()
  assert.equal(gs.getActiveCount(), 1)

  res2.destroy()
  assert.equal(gs.getActiveCount(), 0)
})

test('createGracefulShutdown: waits for in-flight requests to drain before calling afterDrain and exit', async () => {
  const server = new FakeServer()
  const events = []
  let exitCode = null

  const gs = createGracefulShutdown({
    server,
    drainTimeoutMs: 1000,
    beforeDrain: async () => {
      events.push('beforeDrain')
    },
    afterDrain: async () => {
      events.push('afterDrain')
    },
    exit: (code) => {
      exitCode = code
      events.push('exit')
    },
    logger: { log() {}, warn() {} },
  })

  const res = new FakeResponse()
  gs.trackRequest({}, res)
  assert.equal(gs.getActiveCount(), 1)

  const shutdownPromise = gs.shutdown('SIGTERM')
  assert.equal(gs.isShuttingDown(), true)
  assert.equal(server.closed, true)
  assert.deepEqual(events, ['beforeDrain'])

  // Requests after shutdown started are rejected
  const resLate = new FakeResponse()
  assert.equal(gs.trackRequest({}, resLate), false)

  // In-flight request finishes
  res.end()

  await shutdownPromise
  assert.equal(exitCode, 0)
  assert.deepEqual(events, ['beforeDrain', 'afterDrain', 'exit'])
})

test('createGracefulShutdown: times out and force-closes remaining requests if drain takes too long', async () => {
  const server = new FakeServer()
  const events = []
  let exitCode = null

  const gs = createGracefulShutdown({
    server,
    drainTimeoutMs: 50,
    beforeDrain: async () => {
      events.push('beforeDrain')
    },
    afterDrain: async () => {
      events.push('afterDrain')
    },
    exit: (code) => {
      exitCode = code
      events.push('exit')
    },
    logger: { log() {}, warn() {} },
  })

  const res = new FakeResponse()
  gs.trackRequest({}, res)
  assert.equal(gs.getActiveCount(), 1)

  // Start shutdown without finishing res
  await gs.shutdown('SIGINT')

  assert.equal(res.destroyed, true)
  assert.equal(server.allConnectionsClosed, true)
  assert.equal(exitCode, 0)
  assert.deepEqual(events, ['beforeDrain', 'afterDrain', 'exit'])
})

test('createGracefulShutdown: shutdown is idempotent', async () => {
  let beforeDrainCount = 0
  let afterDrainCount = 0

  const gs = createGracefulShutdown({
    drainTimeoutMs: 50,
    beforeDrain: async () => {
      beforeDrainCount++
    },
    afterDrain: async () => {
      afterDrainCount++
    },
    exit: () => {},
    logger: { log() {}, warn() {} },
  })

  const p1 = gs.shutdown('SIGTERM')
  const p2 = gs.shutdown('SIGINT')
  assert.equal(p1, p2)
  await p1

  assert.equal(beforeDrainCount, 1)
  assert.equal(afterDrainCount, 1)
})

test('resolveDrainTimeoutMs: aligns embedded default to 5s while preserving standalone 25s and explicit env', () => {
  assert.equal(resolveDrainTimeoutMs({}), 25_000)
  assert.equal(resolveDrainTimeoutMs({ KIN_GATEWAY_EMBEDDED: '0' }), 25_000)
  assert.equal(resolveDrainTimeoutMs({ KIN_GATEWAY_EMBEDDED: '1' }), 5_000)
  assert.equal(resolveDrainTimeoutMs({ KIN_GATEWAY_EMBEDDED: '1', KIN_SHUTDOWN_DRAIN_TIMEOUT_MS: '8000' }), 8_000)
  assert.equal(resolveDrainTimeoutMs({ KIN_SHUTDOWN_DRAIN_TIMEOUT_MS: '12000' }), 12_000)
  assert.equal(resolveDrainTimeoutMs({ KIN_GATEWAY_EMBEDDED: '1', KIN_SHUTDOWN_DRAIN_TIMEOUT_MS: '0' }), 5_000)
  assert.equal(resolveDrainTimeoutMs({ KIN_SHUTDOWN_DRAIN_TIMEOUT_MS: 'not-a-number' }), 25_000)
})

test('runBoundedShutdownPhase: runs tasks concurrently and bounds hung/failing tasks without stalling siblings', async () => {
  const warnings = []
  const order = []
  const logger = { warn: (...args) => warnings.push(args.join(' ')) }
  let hungTimer = null

  const t0 = Date.now()
  const results = await runBoundedShutdownPhase(
    [
      {
        name: 'fast-a',
        fn: async () => {
          await new Promise((r) => setTimeout(r, 35))
          order.push('fast-a')
        },
      },
      {
        name: 'fast-b',
        fn: async () => {
          await new Promise((r) => setTimeout(r, 35))
          order.push('fast-b')
        },
      },
      {
        name: 'hung',
        timeoutMs: 40,
        fn: () =>
          new Promise((r) => {
            hungTimer = setTimeout(r, 5_000)
            hungTimer.unref?.()
          }),
      },
      {
        name: 'boom',
        fn: async () => {
          throw new Error('flush_failed')
        },
      },
    ],
    { timeoutMs: 200, logger, phase: 'shutdown' },
  )
  clearTimeout(hungTimer)
  const elapsed = Date.now() - t0

  assert.ok(elapsed < 180, `concurrent phase took too long: ${elapsed}ms`)
  assert.deepEqual(new Set(order), new Set(['fast-a', 'fast-b']))
  const byName = Object.fromEntries(results.map((r) => [r.name, r]))
  assert.equal(byName['fast-a'].status, 'ok')
  assert.equal(byName['fast-b'].status, 'ok')
  assert.equal(byName.hung.status, 'timeout')
  assert.equal(byName.boom.status, 'error')
  assert.ok(warnings.some((w) => w.includes('hung') && w.includes('timed out')))
  assert.ok(warnings.some((w) => w.includes('boom') && w.includes('flush_failed')))
})

test('resolveEmbeddedControlPlanePolicy: skips api-kernel on api ownership and redaction prewarm only on full-platform ownership', () => {
  assert.equal(resolveEmbeddedControlPlanePolicy({ KIN_RUST_DATAPLANE_MODE: 'all' }).skipApiKernelBoot, false)
  assert.equal(resolveEmbeddedControlPlanePolicy({ KIN_GATEWAY_EMBEDDED: '1' }).skipApiKernelBoot, false)
  assert.equal(
    resolveEmbeddedControlPlanePolicy({ KIN_GATEWAY_EMBEDDED: '1', KIN_RUST_DATAPLANE_MODE: 'shadow' })
      .skipApiKernelBoot,
    false,
  )
  assert.equal(
    resolveEmbeddedControlPlanePolicy({
      KIN_GATEWAY_EMBEDDED: '1',
      KIN_RUST_DATAPLANE_MODE: 'all',
      KIN_RUST_DATAPLANE_PLATFORMS: 'codex,gemini',
    }).skipApiKernelBoot,
    false,
  )

  const modeAll = resolveEmbeddedControlPlanePolicy({ KIN_GATEWAY_EMBEDDED: '1', KIN_RUST_DATAPLANE_MODE: 'all' })
  assert.equal(modeAll.skipApiKernelBoot, true)
  assert.equal(modeAll.skipRedactionPrewarm, true)

  const modeStar = resolveEmbeddedControlPlanePolicy({ KIN_GATEWAY_EMBEDDED: '1', KIN_RUST_DATAPLANE_MODE: '*' })
  assert.equal(modeStar.skipApiKernelBoot, true)
  assert.equal(modeStar.skipRedactionPrewarm, true)

  // Partial ownership (mode=anthropic or platforms=api) skips api-kernel only, keeping redaction prewarm for Node platforms.
  const modeAnthropic = resolveEmbeddedControlPlanePolicy({
    KIN_GATEWAY_EMBEDDED: '1',
    KIN_RUST_DATAPLANE_MODE: 'anthropic',
  })
  assert.equal(modeAnthropic.skipApiKernelBoot, true)
  assert.equal(modeAnthropic.skipRedactionPrewarm, false)

  const platformApi = resolveEmbeddedControlPlanePolicy({
    KIN_GATEWAY_EMBEDDED: '1',
    KIN_RUST_DATAPLANE_PLATFORMS: 'api',
  })
  assert.equal(platformApi.skipApiKernelBoot, true)
  assert.equal(platformApi.skipRedactionPrewarm, false)

  const forced = resolveEmbeddedControlPlanePolicy({
    KIN_GATEWAY_EMBEDDED: '1',
    KIN_RUST_DATAPLANE_MODE: 'all',
    KIN_FORCE_API_KERNEL: '1',
    KIN_FORCE_REDACTION_PREWARM: '1',
  })
  assert.equal(forced.skipApiKernelBoot, false)
  assert.equal(forced.skipRedactionPrewarm, false)
})

test('server.mjs wires P0-4 two-phase shutdown and P1-1 embedded leader lifecycle symmetry', () => {
  const src = fs.readFileSync(new URL('../../src/server.mjs', import.meta.url), 'utf8')
  assert.ok(src.includes('drainTimeoutMs: resolveDrainTimeoutMs(process.env)'))
  assert.ok(src.includes('await runBoundedShutdownPhase(phase1Tasks,'))
  const stop = src.indexOf('stopVmWatch()')
  const drain = src.indexOf("name: 'vm-db-sync', fn: flushVmDbSyncAsync", stop)
  const close = src.indexOf("name: 'database', fn: () => closeDatabaseAsync()", drain)
  const detach = src.indexOf('installJevUsageRecorder(null)')
  const usageClose = src.indexOf('jevUsageRepo.close()')
  assert.ok(detach > 0 && usageClose > detach && usageClose < close)
  assert.ok(stop > 0 && drain > stop && close > drain, 'the bounded VM drain precedes database shutdown')
  assert.ok(src.includes("runAtActivation('quota-flusher'"))
  assert.ok(src.includes("runAtActivation('api-key-usage-flusher'"))
  assert.ok(src.includes("runAtActivation('evidence-store'"))
  assert.ok(src.includes('if (embeddedControlPlanePolicy.skipApiKernelBoot)'))

  const stopStart = src.indexOf('function stopLeaderJobs()')
  const stopEnd = src.indexOf('\n}\n', stopStart)
  assert.ok(stopStart > 0 && stopEnd > stopStart)
  const stopBody = src.slice(stopStart, stopEnd)
  assert.ok(stopBody.includes('accountQuota?.stopQuotaFlusher?.()'))
  assert.ok(stopBody.includes('apiKeyStore?.stopUsageFlusher?.()'))
  assert.ok(stopBody.includes('evidenceStore?.stop?.()'))
})

test('shutdown publishes its result before any callback can request a second shutdown', async () => {
  for (const phase of ['log', 'close', 'before', 'after', 'exit']) {
    const events = []
    let nested
    const visit = (name) => {
      events.push(name)
      if (phase === name && events.indexOf(name) === events.length - 1) nested = gs.shutdown('SIGINT')
    }
    const gs = createGracefulShutdown({
      server: { close: () => visit('close') },
      logger: { log: () => visit('log'), warn: () => visit('warn') },
      ...(phase === 'after' || phase === 'exit' ? {} : { beforeDrain: () => visit('before') }),
      afterDrain: () => visit('after'),
      exit: () => visit('exit'),
    })
    const shutdown = gs.shutdown('SIGTERM')
    await shutdown
    assert.equal(nested, shutdown, phase)
    assert.equal(gs.shutdown(), shutdown)
    assert.deepEqual(
      events.filter((name) => name !== 'log' && name !== 'before'),
      ['close', 'after', 'exit'],
    )
  }
})

test('a shutdown hook may return the same shutdown promise without waiting on itself', { timeout: 2000 }, async () => {
  const events = []
  const gs = createGracefulShutdown({
    logger: { log() {}, warn() {} },
    beforeDrain() {
      events.push('before')
      return events.length === 1 ? gs.shutdown() : undefined
    },
    afterDrain() {
      events.push('after')
      return gs.shutdown()
    },
    exit: () => events.push('exit'),
  })
  const completed = gs.shutdown()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(events, ['before', 'after', 'exit'])
  await completed
})

test('the last response may finish while drain starts reporting the wait', async () => {
  const res = new FakeResponse()
  let done = false
  const gs = createGracefulShutdown({
    drainTimeoutMs: 1000,
    logger: {
      log(message) {
        if (message.includes('waiting up to')) res.end()
      },
      warn() {},
    },
    exit: () => {
      done = true
    },
  })
  gs.trackRequest({}, res)
  const completed = gs.shutdown()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(done, true)
  await completed
})

test('5b67808539 in-flight usage is recorded through the last response and drained exactly once', async (t) => {
  // Tie the fixture below to the server's actual recorder lifetime.
  const source = fs.readFileSync(new URL('../../src/server.mjs', import.meta.url), 'utf8')
  const after = source.indexOf('afterDrain:', source.indexOf('createGracefulShutdown({'))
  const detach = source.indexOf('installJevUsageRecorder(null)')
  assert.ok(after > 0 && after < detach, 'the recorder must remain installed throughout HTTP drain')
  t.after(() => installJevUsageRecorder(null))

  const event = fc.record({
    order: fc.nat(8),
    terminal: fc.constantFrom('finish', 'close'),
    tokens: fc.nat(1_000_000),
    early: fc.boolean(),
  })
  await fc.assert(
    fc.asyncProperty(fc.array(event, { minLength: 1, maxLength: 12 }), async (schedule) => {
      const recorded = []
      const stages = []
      installJevUsageRecorder((e) => recorded.push([e.request_id, e.input_tokens]))
      const gs = createGracefulShutdown({
        logger: { log() {}, warn() {} },
        beforeDrain() {
          stages.push('before')
        },
        afterDrain() {
          stages.push('after')
          installJevUsageRecorder(null)
        },
        exit: (code) => stages.push(code),
      })
      const requests = schedule
        .map((e, i) => {
          const res = new FakeResponse()
          assert.equal(gs.trackRequest({}, res), true)
          return { ...e, id: 'r' + i, res }
        })
        .sort((a, b) => a.order - b.order)
      const expected = []
      const finish = ({ res, id, terminal, tokens }) => {
        recordJevUsage({ request_id: id, usage: { input_tokens: tokens } })
        expected.push([id, tokens])
        res.emit(terminal)
        res.emit('finish')
        res.emit('close')
        assert.equal(gs.getActiveCount(), requests.length - expected.length)
      }
      for (const e of requests) if (e.early) finish(e)
      const done = gs.shutdown()
      assert.equal(gs.trackRequest({}, new FakeResponse()), false)
      for (const e of requests)
        if (!e.early) {
          await new Promise((resolve) => setImmediate(resolve))
          assert.deepEqual(stages, ['before'])
          assert.equal(gs.shutdown('SIGINT'), done)
          finish(e)
        }
      await done
      recordJevUsage({ request_id: 'late' })
      assert.deepEqual(recorded, expected)
      assert.deepEqual(stages, ['before', 'after', 0])
    }),
    { seed: 1251701, numRuns: 80 },
  )
})

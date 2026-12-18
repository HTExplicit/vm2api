import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import fc from 'fast-check'
import { BrowserStream } from '../../src/lib/browser/browser-stream.mjs'

function fixture() {
  const page = Object.assign(new EventEmitter(), {
    url: () => 'about:blank',
    evaluate: async () => ({ width: 900, height: 600 }),
    screenshot: async () => Buffer.from('native'),
  })
  const stream = new BrowserStream({
    page,
    setTimer: () => 1,
    clearTimer() {},
    measure: async () => ({ width: 1800, height: 1200 }),
    resize: async () => Object.freeze({ image: Buffer.from('smooth'), width: 1280, height: 853 }),
  })
  const attach = (mode = 'smooth', ws = new EventEmitter()) => {
    Object.assign(ws, {
      readyState: 1,
      bufferedAmount: 0,
      sent: [],
      send(data) {
        this.sent.push(data)
      },
      close() {
        this.readyState = 3
        this.emit('close')
      },
      input(value) {
        this.emit('message', JSON.stringify(value))
      },
    })
    stream.attach(ws)
    ws.input({ type: 'quality', mode })
    ws.sent.length = 0
    return ws
  }
  return { page, stream, attach }
}

const quality = fc.constantFrom('smooth', 'native')

test('a failed header or binary send does not drop the same frame for other viewers', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(quality, { minLength: 2, maxLength: 16 }),
      fc.nat(),
      fc.boolean(),
      async (modes, index, failBinary) => {
        const { stream, attach } = fixture()
        const sockets = modes.map((mode) => attach(mode))
        const bad = sockets[index % (sockets.length - 1)]
        bad.send = (data) => {
          if (!failBinary || Buffer.isBuffer(data)) throw Error('send failed')
          bad.sent.push(data)
        }
        try {
          await stream.capture()
          for (const [i, ws] of sockets.entries()) {
            if (ws === bad) continue
            assert.equal(ws.sent.length, 2)
            const header = JSON.parse(ws.sent[0])
            assert.equal(header.seq, 1)
            assert.equal(header.quality, modes[i])
            assert.equal(header.imageWidth, modes[i] === 'smooth' ? 1280 : 1800)
            assert.equal(ws.sent[1].toString(), modes[i])
          }
          assert.equal(bad.readyState, 3)
          assert.equal(bad.listenerCount('message'), 0)
        } finally {
          stream.close()
        }
      },
    ),
    { seed: 183411, numRuns: 72 },
  )
})

test('queued and in-flight frames never cross a detach and reattach of the same socket', async () => {
  await fc.assert(
    fc.asyncProperty(quality, quality, async (first, next) => {
      const { page, stream, attach } = fixture()
      const ws = attach(first)
      const started = Promise.withResolvers()
      const image = Promise.withResolvers()
      page.screenshot = () => {
        started.resolve()
        return image.promise
      }
      try {
        const pending = stream.capture()
        await started.promise
        stream.detach(ws)
        attach(next, ws)
        image.resolve(Buffer.from('native'))
        await pending
        await stream.inputTail
        assert.deepEqual(ws.sent, [])
        await stream.capture()
        assert.equal(JSON.parse(ws.sent[0]).quality, next)
      } finally {
        stream.close()
      }
    }),
    { seed: 183412, numRuns: 12 },
  )
})

test('each quality serializes at most one frame header regardless of viewer count', async (t) => {
  const stringify = JSON.stringify
  let count = 0
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (value?.type === 'frame') count++
    return stringify(value, ...args)
  })
  await fc.assert(
    fc.asyncProperty(fc.array(fc.tuple(quality, fc.boolean()), { minLength: 1, maxLength: 40 }), async (viewers) => {
      const { stream, attach } = fixture()
      try {
        const ready = new Set()
        const sockets = viewers.map(([mode, blocked]) => {
          const ws = attach(mode)
          if (blocked) ws.bufferedAmount = 1
          else ready.add(mode)
          return ws
        })
        count = 0
        await stream.capture()
        assert.equal(count, ready.size)
        sockets.forEach((ws) => assert.equal(ws.sent.length, ws.bufferedAmount ? 0 : 2))
      } finally {
        stream.close()
      }
    }),
    { seed: 183413, numRuns: 72 },
  )
})

test('invalidation during measurement forces a fresh viewport on the next frame', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 4096 }), async (width) => {
      const { page, stream, attach } = fixture()
      let reads = 0
      page.evaluate = async () => {
        if (++reads === 1) page.emit('domcontentloaded')
        return { width: width + reads, height: 900 }
      }
      const ws = attach()
      try {
        await stream.capture()
        await stream.capture()
        await stream.capture()
        assert.equal(reads, 2)
        assert.deepEqual(
          [0, 2, 4].map((i) => JSON.parse(ws.sent[i]).width),
          [width + 1, width + 2, width + 2],
        )
      } finally {
        stream.close()
      }
    }),
    { seed: 183414, numRuns: 24 },
  )
})

test('closing a stream does not append empty cleanup jobs for its viewers', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 128 }), async (size) => {
      const { stream, attach } = fixture()
      const sockets = Array.from({ length: size }, () => attach())
      const before = stream.inputTail
      stream.close()
      await stream.inputTail
      assert.equal(stream.inputTail, before)
      assert.equal(stream.clients.size, 0)
      for (const ws of sockets) assert.equal(ws.listenerCount('message'), 0)
    }),
    { seed: 183415, numRuns: 32 },
  )
})

test('duplicate attachment and malformed input cannot duplicate an action or escape the listener', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 8 }), fc.nat(), async (repeats, seq) => {
      const { page, stream, attach } = fixture()
      const ws = attach()
      const seen = []
      page.keyboard = { sendCharacter: (text) => seen.push(text) }
      try {
        for (let i = 0; i < repeats; i++) stream.attach(ws)
        for (const raw of ['null', '', '{}', 'true', '[]']) ws.emit('message', raw)
        ws.input({ type: 'text', text: 'once', seq })
        await stream.inputTail
        assert.deepEqual(seen, ['once'])
        assert.deepEqual(
          ws.sent.map((value) => JSON.parse(value)),
          [{ type: 'input_ack', seq }],
        )
        stream.close()
        assert.equal(ws.listenerCount('message'), 0)
      } finally {
        stream.close()
      }
    }),
    { seed: 183416, numRuns: 24 },
  )
})

test('detaching during an admission check retires queued inputs even after reattachment', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 10 }), async (count) => {
      const { page, stream, attach } = fixture()
      const ws = attach()
      const seen = []
      const gate = Promise.withResolvers()
      const started = Promise.withResolvers()
      stream.onInput = () => {
        started.resolve()
        return gate.promise
      }
      page.keyboard = { sendCharacter: (text) => seen.push(text) }
      try {
        for (let i = 0; i < count; i++) ws.input({ type: 'text', text: 'stale' })
        await started.promise
        stream.detach(ws)
        attach('native', ws)
        ws.input({ type: 'text', text: 'current' })
        gate.resolve(true)
        await stream.inputTail
        assert.deepEqual(seen, ['current'])
      } finally {
        stream.close()
      }
    }),
    { seed: 183417, numRuns: 24 },
  )
})

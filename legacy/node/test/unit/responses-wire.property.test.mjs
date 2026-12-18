import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import {
  imageGenUsageFromSseLine,
  serviceTierFromSseLine,
  usageFromSseLine,
} from '../../src/lib/protocol/handle-codex.mjs'
import { createConnectionReplay, createSseJsonBridge } from '../../src/lib/protocol/responses-ws.mjs'

const text = fc.array(fc.constantFrom('A', '猫', '🌱', '\ufeff', 'é', '\n'), { maxLength: 16 }).map((s) => s.join(''))
const widths = fc.array(fc.integer({ min: 1, max: 29 }), { minLength: 1, maxLength: 12 })
const endings = fc.constantFrom('\r', '\r\n', '\n')

function read(parts) {
  const bridge = createSseJsonBridge()
  const frames = []
  function drain() {
    frames.push(...bridge.frames.splice(0))
  }
  for (const part of parts) {
    bridge.push(part)
    drain()
  }
  bridge.finish()
  drain()
  bridge.finish()
  assert.equal(bridge.frames.length, 0)
  return { frames, terminal: bridge.terminal, snapshot: bridge.snapshot() }
}

function* byteParts(wire, sizes, kind) {
  const bytes = Buffer.from(wire)
  for (let offset = 0, i = 0; offset < bytes.length; i++) {
    const part = bytes.subarray(offset, offset + sizes[i % sizes.length])
    offset += part.length
    if (kind === 'buffer') yield part
    else if (kind === 'view') yield new DataView(part.buffer, part.byteOffset, part.byteLength)
    else yield Uint8Array.from(part).buffer
    yield ''
  }
}

test('Responses wire frames preserve a split UTF-8 scalar, leading BOM and all three SSE line endings', () => {
  fc.assert(
    fc.property(text, widths, endings, fc.constantFrom('buffer', 'view', 'arraybuffer'), (s, sizes, end, kind) => {
      const item = { type: 'message', id: 'm', content: [{ type: 'output_text', text: s }] }
      const first = { type: 'response.output_item.done', output_index: 0, item }
      const last = { type: 'response.completed', response: { id: 'r', output: [] } }
      const wire =
        '\ufeffdata: ' +
        JSON.stringify(first) +
        end +
        end +
        ': heartbeat' +
        end +
        'data: {"type":"response.completed",' +
        end +
        'data: "response":{"id":"r","output":[]}}' +
        end +
        end
      const want = {
        frames: [first, last],
        terminal: 'completed',
        snapshot: { id: 'r', output: [item], incompleteReason: null },
      }
      assert.deepEqual(read(byteParts(wire, sizes, kind)), want)
      assert.deepEqual(read(wire.split('')), want)
    }),
    {
      seed: 121101,
      numRuns: 120,
      examples: [
        ['猫🌱', [1], '\r', 'buffer'],
        ['\ufeff', [2], '\n', 'view'],
      ],
    },
  )
})

test('only the first decoded BOM is framing and an empty write between CR and LF preserves the boundary', () => {
  fc.assert(
    fc.property(text, fc.boolean(), (s, asBytes) => {
      const event = { type: 'response.completed', response: { id: 'r', output: [{ text: '\ufeff' + s }] } }
      const parts = [
        '\ufeff:hello\r',
        '',
        '\n\ufeffdata: {"type":"error"}\r',
        '\n\r',
        '\n',
        'data: ' + JSON.stringify(event) + '\r',
        '\n\r',
        '',
        '\n',
      ]
      const result = read(asBytes ? parts.map((part) => Buffer.from(part)) : parts)
      assert.deepEqual(result.frames, [event])
      assert.deepEqual(result.snapshot.output, event.response.output)
    }),
    { seed: 121102, numRuns: 40 },
  )
})

test('SSE usage, image counts and service tier follow decoded JSON keys across equivalent wire spellings', () => {
  fc.assert(
    fc.property(fc.nat(3000), fc.constantFrom('fast', 'priority'), fc.boolean(), (tokens, tier, escaped) => {
      const usage = { output_tokens: tokens }
      const image = { input_tokens: tokens }
      const event = {
        type: 'response.completed',
        response: { usage, service_tier: tier, tool_usage: { image_gen: image } },
      }
      let raw = JSON.stringify(event)
      if (escaped)
        raw = raw
          .replace('"usage"', '"\\u0075sage"')
          .replace('"service_tier"', '"\\u0073ervice_tier"')
          .replace('"tool_usage"', '"tool_\\u0075sage"')
      const line = 'data: ' + raw
      assert.deepEqual(usageFromSseLine(line), usage)
      assert.deepEqual(imageGenUsageFromSseLine(line), image)
      assert.equal(serviceTierFromSseLine(line), tier)
    }),
    { seed: 121103, numRuns: 40, examples: [[1, 'fast', true]] },
  )
})

test('57282c0f6 only native turns can retain interrupted responses, SIWC requires completion', () => {
  const events = fc.array(fc.constantFrom('created', 'completed', 'interrupted', 'incomplete', 'failed', 'error'), {
    minLength: 1,
    maxLength: 20,
  })
  fc.assert(
    fc.property(events, (types) => {
      const bridge = createSseJsonBridge()
      let eligible = false,
        completed = false
      for (const kind of types) {
        const type = kind === 'interrupted' ? 'incomplete' : kind
        const response = { id: 'r', incomplete_details: { reason: kind === 'interrupted' ? kind : 'other' } }
        bridge.push(
          'data: ' + JSON.stringify({ type: type === 'error' ? type : 'response.' + type, response }) + '\n\n',
        )
        if (kind !== 'created') eligible = kind === 'completed' || kind === 'interrupted'
        if (kind !== 'created') completed = kind === 'completed'
        assert.equal(bridge.canReplay(false), eligible)
        assert.equal(bridge.canReplay(true), completed)
        assert.equal(bridge.snapshot().id, 'r')
      }
    }),
    { seed: 121104, numRuns: 80 },
  )
})

test('replay eviction charges actual UTF-8 bytes for ASCII, dense Unicode and mixed snapshots', () => {
  const unit = fc.constantFrom('x', '猫🌱', 'long-ascii-prefix猫', 'é', '\ud800')
  fc.assert(
    fc.property(unit, unit, fc.integer({ min: 50, max: 320 }), (a, b, count) => {
      const left = { input: a.repeat(count), output: [] }
      const right = { input: b.repeat(count), output: [] }
      const size = (id, value) => Buffer.byteLength(JSON.stringify({ id, ...value }))
      const both = size('a', left) + size('b', right)
      for (const spare of [0, -1]) {
        const cache = createConnectionReplay({ maxItems: 2, maxBytes: both + spare })
        assert.equal(cache.remember('a', left), true)
        assert.equal(cache.remember('b', right), true)
        assert.equal(cache.resolve('a').ok, spare === 0)
        const read = cache.resolve('b').snapshot
        assert.deepEqual(read, right)
        read.input = 'edited'
        assert.deepEqual(cache.resolve('b').snapshot, right)
      }
    }),
    { seed: 121105, numRuns: 80, examples: [['猫🌱', 'long-ascii-prefix猫', 100]] },
  )
})

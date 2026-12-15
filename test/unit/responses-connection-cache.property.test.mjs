import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import * as ws from '../../src/lib/protocol/responses-ws.mjs'
import * as convert from '../../src/lib/protocol/codex-convert.mjs'

const text = fc.oneof(fc.string({ maxLength: 24 }), fc.constantFrom('猫🌱', '\ud800', '\0\n"\\', '  a  '))
const message = (s) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text: s }] })

test('only a decoded interrupt bypasses the queue and both public decoders retain wire errors', () => {
  const raw = fc.oneof(
    fc.jsonValue({ maxDepth: 3 }).map((value) => JSON.stringify(value)),
    fc
      .record({
        type: fc.constantFrom('response.create', 'response.interrupt'),
        input: text,
        stream: fc.oneof(fc.boolean(), fc.constant(undefined)),
      })
      .map((value) => JSON.stringify(value)),
    fc.constantFrom(
      '',
      '{"',
      '{"type":"response.create","type":"response.interrupt"}',
      '{"type":"response.interrupt","type":"response.create"}',
      '{"t\\u0079pe":"response.interrupt"}',
    ),
  )
  fc.assert(
    fc.property(raw, (frame) => {
      let value
      try {
        value = JSON.parse(frame)
      } catch {}
      const object = value !== null && typeof value === 'object' && !Array.isArray(value)
      const interrupt = object && value.type === 'response.interrupt'
      assert.deepEqual(
        ws.parseResponsesWsClientMessage(frame),
        interrupt ? { kind: 'interrupt', value } : { kind: 'queue' },
      )
      for (const [type, decode] of [
        ['response.create', ws.decodeResponseCreate],
        ['response.interrupt', ws.decodeResponseInterrupt],
      ]) {
        const decoded = decode(frame)
        if (value === undefined) assert.equal(decoded.error.error.code, 'invalid_json')
        else if (!object || value.type !== type) {
          assert.equal(decoded.error.error.code, 'invalid_value')
          assert.equal(decoded.error.error.param, 'type')
        } else if (type === 'response.interrupt') assert.deepEqual(decoded, { ok: true, value })
        else if (Object.hasOwn(value, 'stream') && value.stream !== true)
          assert.equal(decoded.error.error.param, 'stream')
        else {
          const { type: _type, ...body } = value
          assert.deepEqual(decoded, { ok: true, body: { ...body, stream: true } })
        }
      }
    }),
    { seed: 11611, numRuns: 120 },
  )
})

test('fork 861108ca8: scalar continuation inputs preserve their text in ordered Responses input blocks', () => {
  fc.assert(
    fc.property(text, text, (before, after) => {
      const done = { type: 'function_call', call_id: 'call', arguments: '{}' }
      const result = ws.expandPreviousResponse(
        { previous_response_id: 'r', input: after },
        { input: before, output: [done] },
      )
      assert.deepEqual(
        result.input,
        [...(before ? [message(before)] : []), done, ...(after ? [message(after)] : [])],
        'scalar input must be an input_text block at its original position',
      )
      assert.ok(!Object.hasOwn(result, 'previous_response_id'))
    }),
    { seed: 11601, numRuns: 55, examples: [['猫🌱', ' next ']], includeErrorInReport: true },
  )
})

test('fork 6cdab22c6: an oversized replacement leaves both accepted responses and their eviction order intact', () => {
  fc.assert(
    fc.property(text, text, fc.boolean(), (a, b, replaceOldest) => {
      const cache = ws.createConnectionReplay({ maxItems: 2, maxBytes: 512 })
      cache.remember('a', { input: a, output: [] })
      cache.remember('b', { input: b, output: [] })
      cache.remember(replaceOldest ? 'a' : 'b', { input: '大'.repeat(512), output: [] })
      assert.equal(cache.resolve('a').snapshot?.input, a, 'oversized replacement must preserve the older response')
      assert.equal(cache.resolve('b').snapshot?.input, b, 'oversized replacement must preserve the newer response')
      cache.remember('c', { input: 'c', output: [] })
      assert.equal(cache.resolve('a').error?.error?.code, 'previous_response_not_found')
      assert.equal(cache.resolve('b').snapshot?.input, b)
    }),
    { seed: 11602, numRuns: 42, examples: [['old', 'new', true]], includeErrorInReport: true },
  )
})

test('fork 115440b65: continuation carries saved session identity and inherits only absent request defaults', () => {
  fc.assert(
    fc.property(text, text, fc.boolean(), fc.boolean(), (session, instructions, hasTools, hasParallel) => {
      const cache = ws.createConnectionReplay()
      const saved = [{ type: 'function', name: 'saved' }]
      cache.remember('old', {
        input: [],
        output: [],
        sessionFields: { session_id: 'thread-' + session },
        requestDefaults: { instructions, tools: saved, parallel_tool_calls: true },
        wsChainSessionId: 'ws',
      })
      const next = {
        previous_response_id: 'old',
        input: [],
        ...(hasTools && { tools: [] }),
        ...(hasParallel && { parallel_tool_calls: false }),
      }
      const expanded = ws.expandPreviousResponse(next, cache.resolve('old').snapshot)
      assert.equal(expanded.session_id, 'thread-' + session, 'a continuation must carry its saved session identity')
      assert.equal(expanded.instructions, instructions)
      assert.deepEqual(expanded.tools, hasTools ? [] : saved)
      assert.equal(expanded.parallel_tool_calls, !hasParallel)
      assert.equal(cache.resolve('old').snapshot.wsChainSessionId, 'ws')
    }),
    { seed: 11603, numRuns: 48, examples: [['A', 'before', false, true]], includeErrorInReport: true },
  )
})

test('every successful replay read owns its input, output, defaults and prewarm metadata', () => {
  fc.assert(
    fc.property(text, (s) => {
      const original = {
        input: [message(s)],
        output: [{ id: 'tool', content: [s] }],
        sessionFields: { client_metadata: { thread_id: s } },
        requestDefaults: { tools: [{ name: s }] },
        wsChainSessionId: 'connection',
        prewarm: { instructions: { text: s } },
      }
      const expected = structuredClone(original)
      const mutate = (snapshot) => {
        snapshot.input[0].content[0].text += '!'
        snapshot.output[0].content.length = 0
        snapshot.sessionFields.client_metadata.thread_id += '!'
        snapshot.requestDefaults.tools.length = 0
        snapshot.prewarm.instructions.text += '!'
      }
      const cache = ws.createConnectionReplay()
      assert.equal(cache.remember('r', original), true)
      mutate(original)
      const first = cache.resolve('r').snapshot
      assert.deepEqual(first, expected)
      mutate(first)
      assert.deepEqual(
        cache.resolve('r').snapshot,
        expected,
        'a caller must not change the stored replay by editing its result',
      )
    }),
    { seed: 11604, numRuns: 40, includeErrorInReport: true },
  )
})

function publicSnapshot(snapshot) {
  return {
    input: snapshot.input,
    output: Array.isArray(snapshot.output) ? snapshot.output : [],
    ...(snapshot.sessionFields && { sessionFields: snapshot.sessionFields }),
    ...(snapshot.requestDefaults && { requestDefaults: snapshot.requestDefaults }),
    ...(snapshot.wsChainSessionId && { wsChainSessionId: snapshot.wsChainSessionId }),
    ...(snapshot.prewarm && { prewarm: snapshot.prewarm }),
  }
}

test('editing expanded history and inherited configuration preserves the parent snapshot and incoming input', () => {
  fc.assert(
    fc.property(text, text, fc.boolean(), (before, after, localPrewarm) => {
      const instructions = [message(before)]
      const snapshot = {
        input: [message(before)],
        output: [{ id: 'tool', content: [before] }],
        sessionFields: { client_metadata: { thread_id: 'thread', extra: [before] } },
        requestDefaults: { instructions, tools: [{ name: before }] },
        ...(localPrewarm && { prewarm: { instructions, model: 'fixture' } }),
      }
      const body = { previous_response_id: 'parent', input: [message(after)] }
      const expectedBody = structuredClone(body)
      const expectedSnapshot = structuredClone(snapshot)
      const first = ws.expandPreviousResponse(body, snapshot)
      const expected = structuredClone(first)
      first.input[0].content.length = 0
      first.input[1].content.push('edit')
      first.input[2].content.length = 0
      first.instructions[0].content.length = 0
      first.client_metadata.extra.length = 0
      first.tools[0].name += '!'
      assert.deepEqual(snapshot, expectedSnapshot)
      assert.deepEqual(body, expectedBody)
      assert.deepEqual(ws.expandPreviousResponse(body, snapshot), expected)
    }),
    { seed: 11607, numRuns: 48, examples: [['', '', true]] },
  )
})

test('a scalar input already over budget is rejected before serializing output or replacing history', () => {
  fc.assert(
    fc.property(text, fc.integer({ min: 40, max: 256 }), (suffix, budget) => {
      const cache = ws.createConnectionReplay({ maxItems: 1, maxBytes: budget })
      assert.ok(cache.remember('r', { input: '', output: [] }))
      const input = '🌱'.repeat(Math.ceil(budget / 2)) + suffix
      let encodes = 0
      const output = [
        {
          toJSON() {
            encodes++
            return 'output'
          },
        },
      ]
      assert.equal(cache.remember('r', { input, output }), false)
      assert.equal(encodes, 0)
      assert.deepEqual(cache.resolve('r').snapshot, { input: '', output: [] })
    }),
    { seed: 11609, numRuns: 35 },
  )
})

test('connection replay follows the encoded byte budget, count and last successful write order', () => {
  const ids = ['a', '🌱', '__proto__', 'x"\n', '\ud800']
  const snapshot = fc.record({
    input: fc.oneof(fc.constant(undefined), fc.constant(null), text, fc.array(text, { maxLength: 4 })),
    output: fc.oneof(fc.constant(null), fc.array(text, { maxLength: 4 })),
    wsChainSessionId: fc.option(text),
    prewarm: fc.option(fc.record({ model: text })),
    sessionFields: fc.option(fc.record({ session_id: text })),
    requestDefaults: fc.option(fc.record({ parallel_tool_calls: fc.boolean() })),
  })
  const op = fc.record({ id: fc.constantFrom(...ids), write: fc.boolean(), snapshot })
  fc.assert(
    fc.property(
      fc.array(op, { minLength: 1, maxLength: 40 }),
      fc.integer({ min: 0, max: 4 }),
      fc.integer({ min: 0, max: 550 }),
      (ops, maxItems, maxBytes) => {
        const cache = ws.createConnectionReplay({ maxItems, maxBytes })
        let ledger = []
        for (const { id, write, snapshot } of ops) {
          if (write) {
            const value = publicSnapshot(snapshot)
            const size = Buffer.byteLength(JSON.stringify({ id, ...value }))
            const accepted = maxItems > 0 && size <= maxBytes
            assert.equal(cache.remember(id, snapshot), accepted)
            if (accepted) {
              const restored = { input: undefined, ...JSON.parse(JSON.stringify(value)) }
              ledger = [...ledger.filter((r) => r.id !== id), { id, size, value: restored }]
              while (ledger.length > maxItems || ledger.reduce((sum, r) => sum + r.size, 0) > maxBytes) ledger.shift()
            }
          } else cache.resolve(id)
          for (const key of ids) {
            const expected = ledger.find((r) => r.id === key)
            const got = cache.resolve(key)
            if (expected) assert.deepEqual(got, { ok: true, known: true, snapshot: expected.value })
            else assert.equal(got.error.error.code, 'previous_response_not_found')
          }
        }
      },
    ),
    { seed: 11605, numRuns: 160, includeErrorInReport: true },
  )
  for (const id of ids) {
    const raw = { output: ['鹈鹕\n\ud800'] }
    const bytes = Buffer.byteLength(JSON.stringify({ id, ...raw }))
    const fits = ws.createConnectionReplay({ maxItems: 1, maxBytes: bytes })
    assert.equal(fits.remember(id, raw), true)
    assert.deepEqual(fits.resolve(id).snapshot, { input: undefined, output: raw.output })
    assert.equal(ws.createConnectionReplay({ maxItems: 1, maxBytes: bytes - 1 }).remember(id, raw), false)
    assert.deepEqual(fits.resolve(''), { ok: true, known: false })
  }
})

test('terminal output without completed-item events requires no identity or call-ID lookups', () => {
  fc.assert(
    fc.property(fc.array(text, { minLength: 1, maxLength: 40 }), (ids) => {
      let inspected = 0
      const terminal = ids.map((id) => ({
        get id() {
          inspected++
          return id
        },
        get call_id() {
          inspected++
          return id
        },
      }))
      const result = convert.mergeCompletedResponseItems(terminal, new Map())
      assert.notStrictEqual(result, terminal)
      assert.ok(result.every((item, i) => item === terminal[i]))
      assert.equal(inspected, 0, 'empty completed-item streams must not inspect terminal identities')
    }),
    { seed: 11606, numRuns: 36, includeErrorInReport: true },
  )
})

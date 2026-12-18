import assert from 'node:assert/strict'
import test from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import * as convert from '../../src/lib/protocol/codex-convert.mjs'
import { createSseJsonBridge } from '../../src/lib/protocol/responses-ws.mjs'

const kind = fc.constantFrom('message', 'reasoning', 'function_call', 'custom_tool_call')
const description = fc.record({ kind, text: fc.string({ maxLength: 24 }), included: fc.boolean(), rank: fc.nat(128) })
function outputItem(spec, index) {
  const id = 'item-' + index
  if (spec.kind === 'message')
    return {
      type: 'message',
      id,
      role: 'assistant',
      content: [{ type: 'output_text', text: spec.text, annotations: [{ type: 'note', text: 'kept' }] }],
    }
  if (spec.kind === 'reasoning') return { type: 'reasoning', id, summary: [{ type: 'summary_text', text: spec.text }] }
  return {
    type: spec.kind,
    id,
    namespace: 'fixture',
    name: 'echo',
    call_id: 'call-' + index,
    [spec.kind === 'custom_tool_call' ? 'input' : 'arguments']: spec.text,
    status: 'completed',
    extra: index,
  }
}
function transcript(specs) {
  const rows = specs.map((spec, index) => {
    const item = outputItem(spec, index)
    return { index, ...spec, item, terminal: { ...item, revision: 'final' } }
  })
  const events = rows
    .toSorted((a, b) => a.rank - b.rank)
    .map((row) => ({ type: 'response.output_item.done', output_index: row.index, item: row.item }))
  events.unshift({
    type: 'response.output_item.added',
    output_index: rows.length,
    item: { type: 'message', id: 'unfinished', content: [] },
  })
  events.push({
    type: 'response.completed',
    response: {
      id: 'resp-1',
      status: 'completed',
      output: rows.filter((row) => row.included).map((row) => row.terminal),
      usage: { output_tokens: 12 },
    },
  })
  return { events, expected: rows.map((row) => (row.included ? row.terminal : row.item)) }
}
function bridgeOutput(events, sizes) {
  const bridge = createSseJsonBridge()
  const lines = events.map((event) => 'event: ' + event.type + '\r\ndata: ' + JSON.stringify(event) + '\r\n\r\n')
  const wire = ':keepalive\n\ndata: not-json\n\n' + lines.join('') + 'data: [DONE]'
  let offset = 0
  for (let i = 0; offset < wire.length; i++) {
    const size = sizes[i % sizes.length]
    bridge.push(wire.slice(offset, offset + size))
    offset += size
  }
  bridge.finish()
  assert.equal(bridge.terminal, 'completed')
  assert.deepEqual(bridge.frames, events)
  return bridge.snapshot().output
}

test('fork e3ef2c531 replays completed output in its declared order across SSE chunk boundaries', () => {
  fc.assert(
    fc.property(
      fc.array(description, { minLength: 1, maxLength: 20 }),
      fc.array(fc.integer({ min: 1, max: 80 }), { minLength: 1, maxLength: 10 }),
      (specs, sizes) => {
        const { events, expected } = transcript(specs)
        assert.deepEqual(bridgeOutput(events, sizes), expected)
      },
    ),
    { seed: 93001, numRuns: 200 },
  )
})

test('non-streaming JSON preserves every completed item, annotations and terminal overrides', () => {
  fc.assert(
    fc.property(fc.array(description, { minLength: 1, maxLength: 24 }), (specs) => {
      const { events, expected } = transcript(specs)
      const response = convert.assembleCodexBodyFromSse(events.map((event) => 'data: ' + JSON.stringify(event)))
      assert.deepEqual(response.output, expected)
      assert.deepEqual(response.usage, { output_tokens: 12 })
    }),
    { seed: 93002, numRuns: 300 },
  )
})

test('fork dc9082594 merges terminal and streamed copies by either item ID or typed call ID and by anonymous position', () => {
  fc.assert(
    fc.property(kind, fc.string({ maxLength: 24 }), fc.boolean(), (type, text, terminalFirst) => {
      const item = {
        type: type === 'custom_tool_call' ? type : 'function_call',
        call_id: 'call',
        name: 'echo',
        arguments: text,
      }
      const note = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }
      const final = { ...item, id: 'final-id', status: 'completed' }
      const order = terminalFirst ? [final, note] : [note, final]
      const events = [item, note].map((entry, i) => ({
        type: 'response.output_item.done',
        output_index: terminalFirst ? i : 1 - i,
        item: entry,
      }))
      events.push({ type: 'response.completed', response: { id: 'resp-id', output: order, status: 'completed' } })
      assert.deepEqual(bridgeOutput(events, [41, 3]), order)
    }),
    { seed: 93003, numRuns: 120 },
  )
})

test('replay merge agrees with positional insertion for sparse, repeated, negative and legacy indices', () => {
  const item = fc.oneof(
    fc.constant(null),
    fc.record({
      type: kind,
      id: fc.constantFrom(null, '', 'a', 'b'),
      call_id: fc.constantFrom('', 'x', 'y'),
      text: fc.integer({ min: 0, max: 2 }),
    }),
  )
  const index = fc.oneof(fc.integer({ min: -6, max: 30 }), fc.constantFrom(2000000000, '1', 1.5, null))
  fc.assert(
    fc.property(
      fc.array(item, { maxLength: 30 }),
      fc.array(fc.tuple(index, item), { maxLength: 60 }),
      (base, entries) => {
        const expect = base.slice()
        const keyed = (value) => value?.call_id && value.type + ':' + value.call_id
        for (const [i, value] of entries.toSorted(([a], [b]) => a - b)) {
          if (value?.id && expect.some((row) => row?.id === value.id)) continue
          if (keyed(value) && expect.some((row) => keyed(row) === keyed(value))) continue
          if (!value?.id && !keyed(value) && isDeepStrictEqual(expect[i], value)) continue
          expect.splice(Math.min(i, expect.length), 0, value)
        }
        for (const value of base) if (value) Object.freeze(value)
        for (const pair of entries) {
          if (pair[1]) Object.freeze(pair[1])
          Object.freeze(pair)
        }
        Object.freeze(base)
        Object.freeze(entries)
        const got = convert.mergeCompletedResponseItems(base, entries)
        assert.deepEqual(got, expect)
        assert.notEqual(got, base)
      },
    ),
    { seed: 93004, numRuns: 550 },
  )
})

test('SSE bridge accepts multiline data, CRLF and an unterminated last line at every split', () => {
  const frame = { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } }
  const packet =
    ':skip\r\nevent: response.completed\r\ndata: {"type":"response.completed",\r\ndata: "response":{"id":"r","status":"completed","output":[]}}'
  for (let split = 0; split <= packet.length; split++) {
    const bridge = createSseJsonBridge()
    for (const chunk of [packet.slice(0, split), null, '', packet.slice(split)]) bridge.push(chunk)
    bridge.finish()
    bridge.finish()
    assert.deepEqual(bridge.frames, [frame])
  }
})

test('the live response ID tracks complete frames before building or draining replay output', () => {
  fc.assert(
    fc.property(fc.array(fc.constantFrom(null, '', 'first', 'second', 7), { minLength: 1, maxLength: 32 }), (ids) => {
      const bridge = createSseJsonBridge()
      let latest = null
      for (const id of ids) {
        const event = { type: 'response.created', response: { id } }
        bridge.push('data: ' + JSON.stringify(event))
        assert.equal(bridge.responseId, latest)
        bridge.push('\n\n')
        if (typeof id === 'string' && id) latest = id
        bridge.frames.length = 0
        assert.equal(bridge.responseId, latest)
        assert.equal(bridge.snapshot()?.id ?? null, latest)
      }
    }),
    { seed: 93007, numRuns: 150 },
  )
})

test('an ID-only terminal tool can identify its same-type incremental call without losing a different tool kind', () => {
  for (const type of ['function_call', 'custom_tool_call']) {
    const arg = type === 'function_call' ? 'arguments' : 'input'
    const supplied = { type, id: 'legacy', name: 'echo', [arg]: '{}', status: 'completed' }
    const streamed = { type, call_id: 'legacy', name: 'echo', [arg]: '{}' }
    for (const phase of ['added', 'done']) {
      const raw = [
        { type: 'response.output_item.' + phase, output_index: 0, item: streamed },
        { type: 'response.completed', response: { output: [supplied] } },
      ]
      const body = convert.assembleCodexBodyFromSse(raw.map((event) => 'data: ' + JSON.stringify(event)))
      assert.deepEqual(body.output, [supplied])
    }
    const otherType = type === 'function_call' ? 'custom_tool_call' : 'function_call'
    const other = { type: otherType, call_id: 'legacy', name: 'other', [arg === 'input' ? 'arguments' : 'input']: 'x' }
    const events = [
      { type: 'response.output_item.done', output_index: 0, item: other },
      { type: 'response.completed', response: { output: [supplied] } },
    ]
    assert.deepEqual(convert.assembleCodexBodyFromSse(events.map((e) => 'data: ' + JSON.stringify(e))).output, [
      other,
      supplied,
    ])
  }
})

test('finalized messages with missing parts retain indexed deltas, annotations and neighboring messages', () => {
  fc.assert(
    fc.property(
      fc.array(fc.string({ minLength: 1, maxLength: 7 }), { minLength: 1, maxLength: 10 }),
      fc.boolean(),
      (pieces, finalNeighbor) => {
        const message = {
          type: 'message',
          role: 'assistant',
          id: 'first',
          content: [
            { type: 'output_text', text: 'authoritative', annotations: ['original'] },
            { type: 'output_text', text: '', annotations: ['preserve'] },
          ],
        }
        const neighbor = {
          type: 'message',
          role: 'assistant',
          id: 'second',
          content: [{ type: 'output_text', text: 'terminal' }],
        }
        const events = [
          { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'first', delta: 'earlier' },
        ]
        for (const piece of pieces) {
          events.push({
            type: 'response.output_text.delta',
            output_index: 0,
            content_index: 1,
            item_id: 'first',
            delta: piece,
          })
          events.push({
            type: 'response.output_text.delta',
            output_index: 1,
            content_index: 0,
            item_id: 'second',
            delta: piece,
          })
        }
        events.push({ type: 'response.output_item.done', output_index: 0, item: message })
        events.push({ type: 'response.completed', response: { output: finalNeighbor ? [neighbor] : [] } })
        const saved = convert.assembleCodexBodyFromSse(events.map((e) => 'data: ' + JSON.stringify(e)))
        const text = pieces.join('')
        assert.deepEqual(saved.output, [
          { ...message, content: [message.content[0], { ...message.content[1], text }] },
          finalNeighbor ? neighbor : { ...neighbor, content: [{ type: 'output_text', text }] },
        ])
        assert.equal(message.content[1].text, '')
      },
    ),
    { seed: 93008, numRuns: 140 },
  )
})

test('legacy unindexed text already present across finalized messages is returned once', () => {
  const items = ['a', 'b'].map((text, i) => ({
    type: 'message',
    role: 'assistant',
    id: 'm' + i,
    content: [{ type: 'output_text', text }],
  }))
  const events = [
    { type: 'response.output_text.delta', delta: 'ab' },
    ...items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    { type: 'response.completed', response: { output: [] } },
  ]
  assert.deepEqual(convert.assembleCodexBodyFromSse(events.map((e) => 'data: ' + JSON.stringify(e))).output, items)
})

test('tool-only zero-based streams retain a terminal-only prefix and keep authoritative tools in place', () => {
  fc.assert(
    fc.property(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 12 }),
      fc.integer({ min: 1, max: 4 }),
      (present, prefixLength) => {
        const prefix = Array.from({ length: prefixLength }, (_, i) =>
          outputItem({ kind: i % 2 ? 'message' : 'reasoning', text: 'prefix' }, 'prefix-' + i),
        )
        const tools = present.map((_, i) =>
          outputItem({ kind: i % 2 ? 'custom_tool_call' : 'function_call', text: 'x' }, i),
        )
        const final = tools.map((tool) => ({ ...tool, revision: 'final' }))
        const events = tools
          .map((item, output_index) => ({ type: 'response.output_item.done', item, output_index }))
          .reverse()
        events.push({
          type: 'response.completed',
          response: { output: [...prefix, ...final.filter((_, i) => present[i])] },
        })
        const body = convert.assembleCodexBodyFromSse(events.map((event) => 'data: ' + JSON.stringify(event)))
        assert.deepEqual(body.output, [...prefix, ...tools.map((tool, i) => (present[i] ? final[i] : tool))])
      },
    ),
    { seed: 94008, numRuns: 160, examples: [[[false], 1]], includeErrorInReport: true },
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import * as convert from '../../src/lib/protocol/codex-convert.mjs'
const {
  assembleCodexBodyFromSse,
  createAnthropicSseState,
  createChatSseState,
  createCodexResponseAssembler,
  responsesSseToAnthropicEvents,
  responsesSseToChatChunk,
} = convert

const data = (event) => 'data: ' + JSON.stringify(event)
const valueOf = (item) => (item.type === 'custom_tool_call' ? item.input : item.arguments)
const fieldOf = (item) => (item.type === 'custom_tool_call' ? 'input' : 'arguments')
const calls = fc.array(fc.record({ custom: fc.boolean(), text: fc.string({ maxLength: 20 }) }), {
  minLength: 2,
  maxLength: 8,
})

function itemsFor(values, ids) {
  return values.map(({ custom, text }, i) => ({
    type: custom ? 'custom_tool_call' : 'function_call',
    id: ids === 'numeric' ? String(i + 1) : 'item-' + i,
    call_id: ids === 'overlap' ? 'item-' + ((i + 1) % values.length) : 'call-' + i,
    namespace: 'workspace-' + (i % 2),
    name: 'display',
    [custom ? 'input' : 'arguments']: custom ? text + '⚓' + i : JSON.stringify({ text, i }),
  }))
}

function eventsFor(items, cut, prefix, includeFinal) {
  const events = items.map((item, output_index) => ({
    type: 'response.output_item.added',
    output_index,
    item: { ...item, [fieldOf(item)]: '' },
  }))
  for (const [i, item] of [...items.entries()].reverse()) {
    const which = item.type === 'custom_tool_call' ? 'custom_tool_call_input' : 'function_call_arguments'
    const full = valueOf(item)
    const delta = full.slice(0, cut % (full.length + 1))
    events.push({ type: 'response.' + which + '.delta', item_id: item.id, delta })
    events.push({ type: 'response.' + which + '.done', item_id: item.id, [fieldOf(item)]: full })
    events.push({
      type: 'response.output_item.done',
      output_index: i,
      item_id: item.id,
      item: { type: item.type, call_id: item.call_id, name: item.name, [fieldOf(item)]: full },
    })
  }
  const response = { id: 'r', status: 'completed', usage: { output_tokens: 7 } }
  if (includeFinal) response.output = [...prefix, ...items]
  events.push({ type: 'response.completed', response })
  return events.map(data)
}

test('fork 4c24a5963: namespaced and custom call IDs persist when item completion only names the outer item ID', () => {
  fc.assert(
    fc.property(calls, fc.nat(40), (values, cut) => {
      const items = itemsFor(values, 'distinct')
      const result = assembleCodexBodyFromSse(eventsFor(items, cut, [], false))
      assert.deepEqual(result.output, items)
      assert.deepEqual(result.usage, { output_tokens: 7 })
    }),
    { seed: 1250405, numRuns: 90 },
  )
})

const wireData = (wire) =>
  wire
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(6)))

test('a late fallback supplies only fields, usage and output absent from the stream', () => {
  fc.assert(
    fc.property(
      fc.array(fc.record({ model: fc.string(), output: fc.boolean(), usage: fc.boolean() }), { maxLength: 8 }),
      fc.boolean(),
      (updates, wrapped) => {
        const message = (text) => [{ type: 'message', content: [{ type: 'output_text', text }] }]
        const base = { id: 'fallback', model: 'initial', output: message('base'), usage: { output_tokens: 91 } }
        const assembler = createCodexResponseAssembler()
        let expected = { ...base }
        for (const [i, update] of updates.entries()) {
          const response = { model: update.model, ...(update.output && { output: message(String(i)) }) }
          const usage = update.usage ? { output_tokens: i } : undefined
          assembler.push({ type: 'response.in_progress', response, usage })
          expected = { ...expected, ...response, ...(usage && { usage }) }
        }
        assert.deepEqual(assembler.finish(wrapped ? { response: base } : base), expected)
      },
    ),
    { seed: 1250407, numRuns: 100 },
  )
})

test('a terminal tool with one legacy ID finds its original call despite a different tool at that position', () => {
  fc.assert(
    fc.property(fc.boolean(), fc.boolean(), fc.nat(), (custom, onlyCall, n) => {
      const type = custom ? 'custom_tool_call' : 'function_call'
      const field = custom ? 'input' : 'arguments'
      const first = { type, name: 'first', [field]: '{}', [onlyCall ? 'call_id' : 'id']: 'one-' + n }
      const second = { type, name: 'second', [field]: '{"b":1}', id: 'item-b', call_id: 'call-b' }
      const terminal = { type, name: first.name, [field]: '{}', [onlyCall ? 'id' : 'call_id']: 'one-' + n }
      const output = [{ type: 'reasoning', id: 'extra' }, terminal, second]
      const lines = [
        ...[first, second].map((item, output_index) => ({ type: 'response.output_item.added', output_index, item })),
        { type: 'response.completed', response: { status: 'completed', output } },
      ].map(data)
      assert.deepEqual(assembleCodexBodyFromSse(lines).output, output)
      const chat = createChatSseState()
      const messages = createAnthropicSseState()
      const headers = wireData(lines.map((line) => responsesSseToChatChunk(line, 'r', chat) || '').join(''))
        .flatMap((e) => e.choices?.[0]?.delta?.tool_calls || [])
        .filter((c) => c.type)
      const starts = wireData(lines.map((line) => responsesSseToAnthropicEvents(line, messages) || '').join('')).filter(
        (e) => e.type === 'content_block_start',
      )
      const ids = [
        [0, 'one-' + n],
        [1, 'call-b'],
      ]
      assert.deepEqual(
        headers.map((c) => [c.index, c.id]),
        ids,
      )
      assert.deepEqual(
        starts.map((e) => [e.index, e.content_block.id]),
        ids,
      )
    }),
    { seed: 1250408, numRuns: 32 },
  )
})

test('positions, item IDs and call IDs keep parallel tools distinct in JSON, Chat and Messages', () => {
  fc.assert(
    fc.property(
      calls,
      fc.nat(64),
      fc.constantFrom('numeric', 'overlap', 'distinct'),
      fc.nat(3),
      fc.boolean(),
      (values, cut, ids, prefixSize, nativeCustom) => {
        const items = itemsFor(values, ids)
        const prefix = Array.from({ length: prefixSize }, (_, i) => ({
          id: 'reason-' + i,
          type: 'reasoning',
          summary: [],
        }))
        const lines = eventsFor(items, cut, prefix, true)
        const chat = createChatSseState()
        chat.nativeCustomTools = nativeCustom
        const anthropic = createAnthropicSseState()
        const native = assembleCodexBodyFromSse(lines).output
        assert.deepEqual(native, [...prefix, ...items])
        const chatWire = lines.map((line) => responsesSseToChatChunk(line, 'response', chat) || '').join('')
        const messageWire = lines.map((line) => responsesSseToAnthropicEvents(line, anthropic) || '').join('')
        const chatCalls = wireData(chatWire).flatMap((e) => e.choices?.[0]?.delta?.tool_calls || [])
        const blocks = wireData(messageWire)
        for (const [i, item] of items.entries()) {
          const parts = chatCalls.filter((c) => c.index === i)
          const kind = nativeCustom && item.type === 'custom_tool_call' ? 'custom' : 'function'
          assert.deepEqual(
            parts.filter((c) => c.type).map((c) => [c.id, c.type, c[kind]?.name]),
            [[item.call_id, kind, item.name]],
          )
          assert.equal(
            parts.map((c) => (kind === 'custom' ? c.custom?.input : c.function?.arguments)).join(''),
            valueOf(item),
          )
          const owned = blocks.filter((e) => e.index === i)
          assert.deepEqual(
            owned.filter((e) => e.type === 'content_block_start').map((e) => e.content_block.id),
            [item.call_id],
          )
          assert.equal(owned.filter((e) => e.type === 'content_block_stop').length, 1)
          const json = owned
            .filter((e) => e.delta?.type === 'input_json_delta')
            .map((e) => e.delta.partial_json)
            .join('')
          assert.deepEqual(
            JSON.parse(json),
            item.type === 'custom_tool_call' ? { input: item.input } : JSON.parse(item.arguments),
          )
        }
        assert.equal(chatWire.split('data: [DONE]').length - 1, 1)
        assert.equal(blocks.filter((e) => e.type === 'message_stop').length, 1)
      },
    ),
    { seed: 1250406, numRuns: 120 },
  )
})

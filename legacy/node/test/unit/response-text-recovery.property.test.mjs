import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createCodexResponseAssembler } from '../../src/lib/protocol/codex-convert.mjs'

const delta = (text, part = 0, index = 0) => ({
  type: 'response.output_text.delta',
  output_index: index,
  content_index: part,
  item_id: 'm' + index,
  delta: text,
})
const textPart = (text) => ({ type: 'output_text', text })
function complete(assembler, content, index = 0) {
  const item = Object.freeze({ type: 'message', id: 'm' + index, content: Object.freeze(content) })
  assembler.push({ type: 'response.output_item.done', output_index: index, item })
  return item
}
const piece = fc.oneof(fc.string({ minLength: 1, maxLength: 12 }), fc.constantFrom('⚓', '甲', '\n', '😀'))
const pieces = fc.array(piece, { minLength: 1, maxLength: 16 })

test('push snapshots text and attribution even when a decoder reuses the event object', () => {
  fc.assert(
    fc.property(pieces, fc.boolean(), (values, useId) => {
      const assembler = createCodexResponseAssembler()
      const event = {}
      const expected = [
        ['', ''],
        ['', ''],
      ]
      for (const [i, value] of values.entries()) {
        const index = Math.floor(i / 3) % 2
        const part = Math.floor(i / 2) % 2
        Object.assign(event, delta(value, part, index))
        if (useId) delete event.output_index
        assert.equal(assembler.push(event), true)
        expected[index][part] += value
      }
      Object.assign(event, delta('after-push', 7, 99))
      const output = expected.map((parts, index) => {
        const item = complete(assembler, [Object.freeze(textPart('')), Object.freeze(textPart(''))], index)
        return { ...item, content: parts.map(textPart) }
      })
      const usage = { output_tokens: values.length }
      for (const id of ['one', 'two']) {
        assert.deepEqual(assembler.finish({ response: { id, usage } }), { id, usage, output })
      }
      assert.deepEqual(assembler.finish({ output }).output, output)
    }),
    { seed: 1250410, numRuns: 160, examples: [[['A'], true]] },
  )
})

test('inserting a missing part cannot overwrite shifted completed text or its annotations', () => {
  fc.assert(
    fc.property(pieces, piece, pieces, fc.nat(8), (left, final, right, count) => {
      const assembler = createCodexResponseAssembler()
      const prefix = Array.from({ length: count }, (_, i) => Object.freeze(textPart(String(i))))
      const note = Object.freeze({ type: 'refusal', refusal: 'preserve' })
      const authoritative = Object.freeze({ ...textPart(final), annotations: [{ type: 'citation' }] })
      for (const value of right) assembler.push(Object.freeze(delta(value, count + 2)))
      assembler.push(delta('stale', count + 1))
      for (const value of left) assembler.push(Object.freeze(delta(value, count)))
      const item = complete(assembler, [...prefix, note, authoritative])
      const repaired = [...prefix, textPart(left.join('')), note, textPart(right.join('')), authoritative]
      assert.deepEqual(assembler.finish().output, [{ ...item, content: repaired }])
      assert.deepEqual(assembler.finish({ output: [item] }).output, [item])
      assert.deepEqual(item.content, [...prefix, note, authoritative])
    }),
    { seed: 1250411, numRuns: 140, examples: [[['A'], 'B', ['C'], 0]] },
  )
})

test('an empty annotated placeholder belongs to its original index after earlier insertions', () => {
  fc.assert(
    fc.property(pieces, piece, (values, text) => {
      const assembler = createCodexResponseAssembler()
      const prefix = values.map((value, i) => Object.freeze({ type: 'refusal', refusal: value, i }))
      const slot = Object.freeze({ ...textPart(''), annotations: ['keep'] })
      assembler.push(delta(text, values.length))
      for (const [i, value] of values.entries()) assembler.push(delta(value, i))
      const item = complete(assembler, [...prefix, slot])
      const content = [...values.map(textPart), ...prefix, { ...slot, text }]
      assert.deepEqual(assembler.finish().output, [{ ...item, content }])
      assert.equal(slot.text, '')
    }),
    { seed: 1250412, numRuns: 100, examples: [[['a'], 'b']] },
  )
})

test('sparse and interleaved positions preserve wire order without allocating through the largest index', () => {
  fc.assert(
    fc.property(pieces, fc.nat(20), (values, count) => {
      const assembler = createCodexResponseAssembler()
      const indices = [0, 1, 2000000000, Number.MAX_SAFE_INTEGER]
      const byIndex = new Map()
      for (const [i, value] of values.entries()) {
        const part = indices[(i * 3) % indices.length]
        assembler.push(Object.freeze(delta(value, part)))
        byIndex.set(part, (byIndex.get(part) || '') + value)
      }
      const original = Array.from({ length: count }, (_, i) => Object.freeze({ type: 'refusal', refusal: String(i) }))
      const item = complete(assembler, original)
      const expected = original.slice()
      for (const index of indices) if (byIndex.has(index)) expected.splice(index, 0, textPart(byIndex.get(index)))
      assert.deepEqual(assembler.finish().output, [{ ...item, content: expected }])
    }),
    { seed: 1250413, numRuns: 160 },
  )
})

test('a late authoritative message suppresses delta-only fallback without consuming it', () => {
  fc.assert(
    fc.property(pieces, fc.boolean(), (values, indexed) => {
      const assembler = createCodexResponseAssembler()
      const event = { type: 'response.output_text.delta' }
      for (const [i, value] of values.entries()) {
        if (indexed) Object.assign(event, delta(value, i % 2, i % 3))
        event.delta = value
        assembler.push(event)
      }
      event.delta = 'reused'
      const output = [{ type: 'message', role: 'assistant', content: [textPart('final')] }]
      assert.deepEqual(assembler.finish({ output }).output, output)
      const expected = [{ ...output[0], content: [textPart(values.join(''))] }]
      assert.deepEqual(assembler.finish().output, expected)
      assert.deepEqual(assembler.finish().output, expected)
    }),
    { seed: 1250414, numRuns: 100, examples: [[['a', 'b'], false]] },
  )
})

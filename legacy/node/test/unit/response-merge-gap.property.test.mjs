import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import test from 'node:test'
import fc from 'fast-check'
import { assembleCodexBodyFromEvents, mergeCompletedResponseItems } from '../../src/lib/protocol/codex-convert.mjs'
import { createSseJsonBridge } from '../../src/lib/protocol/responses-ws.mjs'

const named = (id) => ({ type: 'message', id })
const done = (output_index, item) => ({ type: 'response.output_item.done', output_index, item })
const finish = (output) => ({ type: 'response.completed', response: { id: 'terminal', status: 'completed', output } })

// Deliberately use the simple positional definition, including JavaScript's
// original property lookup before the numeric splice position is clamped.
function reference(base, entries) {
  const out = base.slice()
  for (const [pos, item] of entries.toSorted(([a], [b]) => a - b)) {
    if (item?.id && out.some((x) => x?.id === item.id)) continue
    if (item?.call_id && out.some((x) => x?.type === item.type && x.call_id === item.call_id)) continue
    if (!item?.id && !item?.call_id && isDeepStrictEqual(item, out[pos])) continue
    out.splice(pos, 0, item)
  }
  return out
}

test('replay keeps the type and call ID independent when either contains a colon', () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 12 }), fc.string({ maxLength: 12 }), fc.boolean(), (scope, key, swap) => {
      const first = { type: 'extension:' + scope, call_id: 'key:id' + key }
      const second = { type: first.type + ':key', call_id: 'id' + key }
      const [saved, appended] = swap ? [first, second] : [second, first]
      const events = [done(1, appended), done(2, { ...saved, revision: 'older' }), finish([saved])]
      const bridge = createSseJsonBridge()
      for (const event of events) bridge.push('data: ' + JSON.stringify(event) + '\n\n')
      bridge.finish()
      assert.deepEqual(bridge.snapshot().output, [saved, appended])
      assert.deepEqual(assembleCodexBodyFromEvents(events).output, [saved, appended])
    }),
    { seed: 1251301, numRuns: 60 },
  )
})

test('replay preserves holes and explicit undefined values across ordered insertions', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 40 }), fc.nat(42), (size, pos) => {
      const output = new Array(size + 2)
      output[0] = undefined
      output[size + 1] = named('last')
      const edits = [
        [pos, named('first')],
        [pos + 1, named('second')],
      ]
      const expected = reference(output, edits)
      const actual = mergeCompletedResponseItems(Object.freeze(output), new Map(edits))
      assert.deepEqual(Object.keys(actual), Object.keys(expected))
      assert.deepEqual(actual, expected)
    }),
    { seed: 1251302, numRuns: 60 },
  )
})

test('negative and coercible replay positions avoid repeated whole-array insertion', () => {
  class Observed extends Array {
    splice() {
      assert.fail('shifted the complete suffix')
    }
  }
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 120 }), fc.constantFrom('negative', 'string', 'fraction'), (n, kind) => {
      const base = Array.from({ length: n }, (_, i) => named('b' + i))
      const edits = base.map((_, i) => [kind === 'negative' ? i - n : kind === 'string' ? '0' : 0.5, named('x' + i)])
      const expected = reference(base, edits)
      const actual = mergeCompletedResponseItems(Object.freeze(Observed.from(base)), Object.freeze(edits))
      assert.deepEqual([...actual], expected)
    }),
    { seed: 1251303, numRuns: 50 },
  )
})

test('replay agrees with independent insertion on mixed sparse arrays and repeated indexes', () => {
  const position = fc.oneof(
    fc.integer({ min: -10, max: 25 }),
    fc.constantFrom(-0.5, '0', '01', '-1', 1.5, 2 ** 48, null),
  )
  const item = fc.oneof(
    fc.constant(null),
    fc.constant(undefined),
    fc.record({
      id: fc.constantFrom('', 'a', 'b'),
      type: fc.constantFrom('x', 'x:y', 'message'),
      call_id: fc.constantFrom('', 'y:z', 'z', '1', 1),
      value: fc.nat(4),
    }),
  )
  fc.assert(
    fc.property(
      fc.array(item, { maxLength: 18 }),
      fc.array(fc.tuple(position, item), { maxLength: 50 }),
      fc.nat(8),
      (base, entries, offset) => {
        const sparse = base.slice()
        for (let i = offset; i < sparse.length; i += 3) delete sparse[i]
        const rows = entries.map((pair) => Object.freeze(pair.slice()))
        const expected = reference(sparse, rows)
        const actual = mergeCompletedResponseItems(Object.freeze(sparse), Object.freeze(rows))
        assert.deepEqual(actual, expected)
        assert.notEqual(actual, sparse)
      },
    ),
    { seed: 1251304, numRuns: 450 },
  )
})

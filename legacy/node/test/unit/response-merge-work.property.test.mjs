import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { isDeepStrictEqual } from 'node:util'
import { mergeCompletedResponseItems } from '../../src/lib/protocol/codex-convert.mjs'

const named = (id) => Object.freeze({ type: 'message', id })
function checkWork(input, entries, budget) {
  let splices = 0
  class Observed extends Array {
    splice(...args) {
      splices++
      return super.splice(...args)
    }
  }
  const base = Object.freeze(Observed.from(input))
  const expected = input.slice()
  for (const [index, item] of entries.toSorted(([a], [b]) => a - b)) expected.splice(index, 0, item)
  const actual = mergeCompletedResponseItems(base, entries)
  assert.deepEqual([...actual], expected)
  assert.deepEqual([...base], input)
  assert.ok(splices <= budget, `${splices} suffix shifts, expected at most ${budget}`)
}

test('one legacy position does not turn a dense ordered replay into repeated suffix shifts', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 256 }),
      fc.integer({ min: 1, max: 40 }),
      fc.constantFrom(-1, -127, -0.5, '0', null),
      (n, width, legacy) => {
        const base = Array.from({ length: width }, (_, i) => named('b' + i))
        const entries = [[legacy, named('legacy')], ...Array.from({ length: n }, (_, i) => [i + 1, named('new' + i)])]
        checkWork(base, entries.toReversed(), 1)
      },
    ),
    { seed: 1250421, numRuns: 160, examples: [[3, 5, -1]] },
  )
})

test('repeated nonnegative positions require no whole-suffix splice and keep bounded insertion order', () => {
  fc.assert(
    fc.property(fc.array(fc.nat(8), { minLength: 2, maxLength: 96 }), fc.nat(18), (positions, width) => {
      const base = Array.from({ length: width }, (_, i) => named('b' + i))
      const entries = [...positions, positions[0], Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER].map((index, i) =>
        Object.freeze([index, named('new' + i)]),
      )
      checkWork(base, Object.freeze(entries), 0)
    }),
    { seed: 1250422, numRuns: 200, examples: [[[0, 0], 2]] },
  )
})

test('an anonymous repeat compares with the latest insertion while typed aliases retain the original winner', () => {
  const item = fc.oneof(
    fc.constant(null),
    fc.record({
      id: fc.constantFrom(null, '', 'a', 'b'),
      type: fc.constantFrom('message', 'function_call', 'custom_tool_call'),
      call_id: fc.constantFrom('', 'x', 'y'),
      value: fc.nat(3),
    }),
  )
  const pos = fc.oneof(fc.integer({ min: -8, max: 12 }), fc.constantFrom(null, '1', 1.5, 0, 0, 1, 1, 1000000000))
  fc.assert(
    fc.property(
      fc.array(item, { maxLength: 16 }),
      fc.array(fc.tuple(pos, item), { maxLength: 100 }),
      (base, entries) => {
        const expected = base.slice()
        for (const [index, item] of entries.toSorted(([a], [b]) => a - b)) {
          if (item?.id && expected.some((row) => row?.id === item.id)) continue
          if (item?.call_id && expected.some((row) => row?.type === item.type && row.call_id === item.call_id)) continue
          if (!item?.id && !item?.call_id && isDeepStrictEqual(item, expected[index])) continue
          expected.splice(index, 0, item)
        }
        assert.deepEqual(mergeCompletedResponseItems(base, entries), expected)
      },
    ),
    { seed: 1250423, numRuns: 650 },
  )
})

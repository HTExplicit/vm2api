import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { mergeCompletedResponseItems } from '../../src/lib/protocol/codex-convert.mjs'

const named = (id) => Object.freeze({ type: 'message', id })
const tool = (id, call_id, type = 'function_call') => Object.freeze({ type, id, call_id })

test('one-shot replay captures the current pair before the producer reuses it', () => {
  const pos = fc.oneof(fc.integer({ min: -8, max: 24 }), fc.constantFrom(0, '0', 0.5, 1e12))
  fc.assert(
    fc.property(fc.array(pos, { minLength: 2, maxLength: 60 }), (positions) => {
      const source = positions.map((key, i) => [key, named('event-' + i)])
      const terminal = Object.freeze([named('terminal')])
      const expected = terminal.slice()
      for (const [index, item] of source.toSorted(([a], [b]) => a - b)) expected.splice(index, 0, item)
      let pulls = 0
      function* replay() {
        const pair = []
        for (const [index, item] of source) {
          pair[0] = index
          pair[1] = item
          pulls++
          yield pair
        }
      }
      const result = mergeCompletedResponseItems(terminal, replay())
      assert.equal(pulls, source.length)
      assert.deepEqual(result, expected)
      assert.ok(result.every((item, index) => item === expected[index]))
    }),
    { seed: 1251401, numRuns: 240 },
  )
})

test('aligned terminal rows are checked as their map entries arrive', () => {
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 128 }), fc.boolean(), (n, byCall) => {
      let checked = 0
      let emitted = 0
      let backlog = 0
      class Observed extends Map {
        *[Symbol.iterator]() {
          for (const pair of super.entries()) {
            backlog = Math.max(backlog, ++emitted - checked)
            yield pair
          }
        }
      }
      const field = byCall ? 'call_id' : 'id'
      const entries = new Observed()
      const terminal = Array.from({ length: n }, (_, i) => {
        entries.set(i, { type: 'function_call', [field]: 'k' + i, old: true })
        return Object.freeze({
          type: 'function_call',
          get [field]() {
            checked++
            return 'k' + i
          },
        })
      })
      const result = mergeCompletedResponseItems(Object.freeze(terminal), entries)
      assert.notEqual(result, terminal)
      assert.ok(result.every((row, i) => row === terminal[i]))
      assert.deepEqual([checked, emitted, backlog], [n, n, 1])
    }),
    { seed: 1251402, numRuns: 80 },
  )
})

test('a contiguous prefix keeps its sparse terminal tail in input order without reversal', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 80 }), fc.integer({ min: 3, max: 70 }), (n, width) => {
      let reversed = 0
      class Observed extends Array {
        reverse() {
          reversed += this.length
          return super.reverse()
        }
      }
      const terminal = new Observed(width)
      terminal[0] = Object.freeze({ type: 'message', text: 'head' })
      terminal[width - 1] = undefined
      const prefix = Array.from({ length: n }, (_, i) => named('event-' + i))
      const entries = new Map(prefix.entries())
      entries.set(n, { ...terminal[0] })
      const actual = mergeCompletedResponseItems(Object.freeze(terminal), entries)
      assert.deepEqual(actual, prefix.concat(terminal))
      assert.equal(actual[n], terminal[0])
      assert.equal(reversed, 0)
    }),
    { seed: 1251403, numRuns: 100 },
  )
})

test('rejecting a duplicate reserves no other identity and terminal aliases all remain authoritative', () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 12 }), fc.boolean(), (token, byCall) => {
      const a = 'a:' + token
      const b = 'b:' + token
      const terminal = Object.freeze([tool(a, a), tool(a, b), tool(b, a)])
      const rejected = byCall ? tool('free', b) : tool(b, 'free')
      const accepted = tool('free', 'free')
      const otherKind = tool('other', 'free', 'custom_tool_call')
      const events = [rejected, accepted, otherKind, tool('extra', 'free'), tool('other', 'fresh')]
      const result = mergeCompletedResponseItems(terminal, new Map(events.map((v, i) => [i + 3, v])))
      assert.deepEqual(result, [...terminal, accepted, otherKind])
    }),
    { seed: 1251404, numRuns: 100 },
  )
})

test('relative tool numbering is recognized after sorting and the untouched prefix keeps its holes', () => {
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 40 }), fc.nat(10), fc.boolean(), (n, gaps, hasTool) => {
      const terminal = [named('message'), ...Array(gaps)]
      for (let k = 1; k < terminal.length; k += 2) delete terminal[k]
      if (hasTool) terminal.push(tool('tail', 'tail'))
      const items = Array.from({ length: n }, (_, i) => tool('item-' + i, 'call-' + i))
      const rows = new Map([...items.entries()].reverse())
      const expected = terminal.slice()
      expected.splice(1 + gaps, 0, ...items)
      assert.deepEqual(mergeCompletedResponseItems(Object.freeze(terminal), rows, true), expected)
      assert.deepEqual([...rows.values()], items.toReversed())
    }),
    { seed: 1251405, numRuns: 130 },
  )
})

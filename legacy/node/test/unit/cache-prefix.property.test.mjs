import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import fc from 'fast-check'
import {
  clearCachePrefixSessions,
  computeMessageIdentity,
  confirmCachePrefix,
  firstHistoryDiff,
  peekCachePrefix,
  prepareCachePrefix,
} from '../../src/lib/protocol/cache-prefix.mjs'
import { createRequestBodyContext } from '../../src/lib/protocol/request-body-context.mjs'

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
const message = (content) => ({ role: 'user', content })
const body = (...messages) => ({ messages })
const block = (text) => ({ type: 'text', text })
const text = fc
  .array(fc.constantFrom('a', '中', '"', '\\', '\0', 'Σ', '\ud800', '🐈', '\n'), { maxLength: 32 })
  .map((s) => s.join(''))
const runs = { seed: 259317, numRuns: 160 }

test('a replaced image breaks the retained prefix even when its stripped identity and image count match', () => {
  fc.assert(
    fc.property(text, text, fc.boolean(), fc.boolean(), fc.boolean(), (a, b, tool, url, preserve) => {
      function turn(data) {
        const image = url
          ? { type: 'image_url', image_url: { url: data } }
          : { type: 'image', source: { type: 'base64', data } }
        const content = tool
          ? [{ type: 'tool_result', tool_use_id: 't', content: [block('same'), image] }]
          : [block('same'), image]
        return body(message('prefix'), message(content))
      }
      const old = turn('old-' + a),
        next = turn('new-' + b)
      clearCachePrefixSessions()
      assert.equal(computeMessageIdentity(old.messages[1]), computeMessageIdentity(next.messages[1]))
      prepareCachePrefix('images', old, 0, { preserveMessageCache: preserve })
      confirmCachePrefix('images', 1)
      const diagnostic = firstHistoryDiff(old, next)
      assert.equal(diagnostic.section, 'messages')
      assert.equal(diagnostic.index, 1)
      const expected = diagnostic.sections[0]
      const options = { preserveMessageCache: preserve, ctx: createRequestBodyContext(next) }
      assert.deepEqual(peekCachePrefix('images', next, 2, options).break, expected)
      assert.deepEqual(prepareCachePrefix('images', next, 2, options).break, expected)
      assert.equal(peekCachePrefix('images', next, 3, options).break, null)
    }),
    runs,
  )
})

test('literal image captions remain visible in history until an actual image-removal transform changes the body', () => {
  const caption = 'Attached image(s) from the tool result(s) above:'
  fc.assert(
    fc.property(text, fc.boolean(), (suffix, toolLabel) => {
      function turn(changed) {
        const content = toolLabel
          ? [
              {
                type: 'tool_result',
                content: [block(changed ? '[image omitted: provider image limit]' : '(see attached image)')],
              },
            ]
          : [block('same-' + suffix), ...(changed ? [] : [block(caption)])]
        return body(message(content))
      }
      const old = turn(false),
        next = turn(true)
      clearCachePrefixSessions()
      assert.equal(computeMessageIdentity(old.messages[0]), computeMessageIdentity(next.messages[0]))
      prepareCachePrefix('literal', old, 0)
      const expected = firstHistoryDiff(old, next).sections[0]
      assert.equal(expected.index, 0)
      assert.deepEqual(peekCachePrefix('literal', next, 1).break, expected)
      assert.deepEqual(prepareCachePrefix('literal', next, 1).break, expected)
    }),
    runs,
  )
})

test('all JSON property names participate in a message identity except cache_control', () => {
  fc.assert(
    fc.property(text, text, fc.boolean(), (a, b, marked) => {
      function make(value, marker) {
        const data = Object.fromEntries([
          ['__proto__', value],
          ['text', a],
          ['\0', b],
        ])
        const part = { type: 'tool_result', content: data }
        if (marker) data.cache_control = { type: 'ephemeral' }
        return message([part])
      }
      const item = make(a, marked)
      assert.equal(computeMessageIdentity(item), hash(make(a, false)))
      assert.equal(firstHistoryDiff(body(item), body(make(a, !marked))).section, null)
      assert.equal(firstHistoryDiff(body(item), body(make(a + 'x', marked))).index, 0)
    }),
    runs,
  )
})

test('reordering distinct keys separated by NUL is visible in both message and block diagnostics', () => {
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 8 }), fc.boolean(), (n, nested) => {
      const a = '\0'.repeat(n),
        b = a + '\0'
      function raw(entries) {
        return nested
          ? message([{ type: 'tool_result', content: Object.fromEntries(entries) }])
          : Object.fromEntries([['role', 'user'], ['content', 'x'], ...entries])
      }
      const change = firstHistoryDiff(
        body(
          raw([
            [a, 1],
            [b, 2],
          ]),
        ),
        body(
          raw([
            [b, 2],
            [a, 1],
          ]),
        ),
      )
      assert.equal(change.index, 0)
      if (nested) assert.equal(change.diff.fields.changed.find((item) => item.key === 'content')?.key_order, true)
      else assert.equal(change.diff.reason, 'key_order')
    }),
    runs,
  )
})

test('4c1db3a69: sampled token-counter edits cannot mask an ordinary change beyond the sampled items', () => {
  fc.assert(
    fc.property(fc.nat(9999), fc.nat(9999), fc.integer({ min: 6, max: 30 }), text, (n, m, length, suffix) => {
      const make = (counter, last) =>
        body(
          message([
            {
              type: 'tool_result',
              content: [
                block('<total_tokens>' + counter + ' tokens left</total_tokens>'),
                ...Array.from({ length }, () => block('same')),
                block(last),
              ],
            },
          ]),
        )
      const original = make(n, suffix)
      assert.equal(firstHistoryDiff(original, make(n + 1 + m, suffix)).diff.fields.change, 'counter_only')
      const other = firstHistoryDiff(original, make(n + 1 + m, suffix + 'x')).diff.fields
      assert.ok(other.changed.some((field) => field.key === 'content' && field.capped))
    }),
    runs,
  )
})

test('c4a175cbb: header changes and the first changed message are all reported, while appended messages keep the prefix', () => {
  const history = fc.array(text, { minLength: 1, maxLength: 18 })
  fc.assert(
    fc.property(history, text, fc.nat(), fc.boolean(), fc.boolean(), (turns, suffix, at, tools, system) => {
      const messages = turns.map((value) => message([block(value)]))
      const input = { tools: [{ name: 'one' }], system: 'one', messages }
      const index = at % messages.length
      for (const change of ['append', 'edit', 'truncate']) {
        const after = structuredClone(input)
        if (tools) after.tools[0].name = 'two'
        if (system) after.system = 'two'
        if (change === 'append') after.messages.push(message([block(suffix)]))
        if (change === 'edit') after.messages[index].content[0].text += 'x'
        if (change === 'truncate') after.messages.length = index
        const expected = [
          ...(tools ? ['tools'] : []),
          ...(system ? ['system'] : []),
          ...(change === 'append' ? [] : ['messages']),
        ]
        const diff = firstHistoryDiff(input, after, { ctx: createRequestBodyContext(input) })
        assert.deepEqual(
          diff.sections.map((section) => section.section),
          expected,
        )
        assert.equal(diff.section, expected[0] ?? null)
        if (change !== 'append') {
          assert.equal(diff.sections.at(-1).index, index)
          assert.equal(diff.sections.at(-1).kind, change === 'edit' ? 'text' : 'structure')
        }
      }
    }),
    runs,
  )
})

test('shared history, tools and appended messages require no content reads for a same-request diagnostic', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 64 }), fc.nat(8), (length, appended) => {
      let reads = 0
      const item = {
        role: 'user',
        get content() {
          reads++
          return 'shared'
        },
      }
      const tool = {
        get name() {
          reads++
          return 'shared'
        },
      }
      const from = { tools: [tool], system: 'old', messages: Array(length).fill(item) }
      const to = { ...from, system: 'new', messages: [...from.messages, ...Array(appended).fill(item)] }
      assert.deepEqual(firstHistoryDiff(from, to).sections, [{ section: 'system', index: null, kind: 'text' }])
      assert.equal(reads, 0)
    }),
    runs,
  )
})

test('normalizing counters preserves literal key names and reports changes outside a sampled subtree', () => {
  fc.assert(
    fc.property(fc.nat(99999), fc.integer({ min: 0, max: 4 }), (n, depth) => {
      const tag = (v) => '<total_tokens>' + v + ' tokens left</total_tokens>'
      const build = (key, val) => {
        let value = { [key]: val }
        for (let i = 0; i < depth; i++) value = { nested: value }
        return body(message([{ type: 'tool_result', content: value }]))
      }
      const before = build(tag(n), tag(n))
      assert.equal(firstHistoryDiff(before, build(tag(n), tag(n + 7))).diff.fields.change, 'counter_only')
      assert.notEqual(firstHistoryDiff(before, build(tag(n + 7), tag(n + 7))).diff.fields.change, 'counter_only')
    }),
    runs,
  )
})

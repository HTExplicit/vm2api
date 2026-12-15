import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import fc from 'fast-check'
import { codexToolHistorySummary } from '../../src/lib/protocol/handle-codex.mjs'

const fingerprint = (id) =>
  createHash('sha256')
    .update(String(id || ''))
    .digest('hex')
    .slice(0, 12)
const outputs = ['function_call_output', 'custom_tool_call_output']

test('repeated unmatched tool outputs count individually without hashing the same sample again', (t) => {
  const prototype = Object.getPrototypeOf(createHash('sha256'))
  const update = prototype.update
  let hashes = 0
  t.mock.method(prototype, 'update', function (...args) {
    hashes++
    return update.apply(this, args)
  })
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 2, max: 20 }), (width, rounds) => {
      const input = Array.from({ length: width * rounds }, (_, i) => ({
        type: outputs[i % 2],
        call_id: 'sample-' + (i % width),
        output: 'private',
      }))
      const expected = input
        .slice(0, 8)
        .slice(0, width)
        .map((item) => fingerprint(item.call_id))
      hashes = 0
      const result = codexToolHistorySummary({ input })
      assert.equal(result.unmatchedOutputCount, input.length)
      assert.deepEqual(result.unmatchedCallIdHashes, expected)
      assert.equal(hashes, expected.length)
    }),
    {
      seed: 1250424,
      numRuns: 80,
      examples: [
        [1, 2],
        [4, 17],
        [9, 3],
      ],
    },
  )
})

test('tool history counts only preceding same-kind calls and never exposes raw IDs or arguments', () => {
  const row = fc.record({
    type: fc.constantFrom('function_call', 'custom_tool_call', ...outputs, 'message'),
    call_id: fc.constantFrom(
      undefined,
      null,
      '',
      '0',
      0,
      'same',
      'custom:x',
      'one',
      'two',
      '三',
      'four',
      'five',
      'six',
      'seven',
      'eight',
    ),
  })
  fc.assert(
    fc.property(fc.array(row, { maxLength: 100 }), fc.boolean(), fc.boolean(), (rows, socket, replay) => {
      const input = Object.freeze(rows.map((row) => Object.freeze({ ...row, arguments: 'private', output: 'private' })))
      const calls = rows.filter((r) => r.type === 'function_call' || r.type === 'custom_tool_call')
      const output = rows.filter((r) => outputs.includes(r.type))
      const missing = rows.filter(
        (item, index) =>
          outputs.includes(item.type) &&
          !rows
            .slice(0, index)
            .some((call) => call.type + '_output' === item.type && String(call.call_id) === String(item.call_id)),
      )
      const req = socket ? { _kinResponsesWs: { replayExpanded: replay } } : {}
      assert.deepEqual(codexToolHistorySummary({ input }, req), {
        transport: socket ? 'websocket' : 'http',
        replayExpanded: socket && replay,
        inputCount: input.length,
        toolCallCount: calls.length,
        toolOutputCount: output.length,
        unmatchedOutputCount: missing.length,
        unmatchedCallIdHashes: [...new Set(missing.map((item) => fingerprint(item.call_id)))].slice(0, 8),
      })
    }),
    { seed: 1250425, numRuns: 360 },
  )
})

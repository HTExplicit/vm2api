import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { readApiSseLines, runApiInference } from '../../src/lib/pool/api-protocol.mjs'
import { applyClaudeSSELineToMessage, createClaudeMessageAssembler } from '../../src/lib/protocol/convert.mjs'

function chunksOf(bytes, widths, views = false) {
  const chunks = []
  for (let offset = 0, i = 0; offset < bytes.length; i++) {
    const piece = bytes.subarray(offset, offset + widths[i % widths.length])
    chunks.push(views && i % 2 ? new Uint8Array(piece.buffer, piece.byteOffset, piece.length) : piece)
    offset += piece.length
  }
  return chunks
}

test('API stream lines match a whole UTF-8 decode at every partition, including CRLF and an unterminated tail', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom('a', '甲', '🥝', '\r', '\n', '\ufeff', 'β', '\0'), { maxLength: 80 }),
      fc.array(fc.integer({ min: 1, max: 12 }), { minLength: 1, maxLength: 6 }),
      fc.boolean(),
      async (letters, widths, views) => {
        const text = letters.join('')
        const expected = text.split('\n')
        if (!expected.at(-1)) expected.pop()
        const actual = []
        await readApiSseLines(chunksOf(Buffer.from(text), widths, views), async (line, at) => {
          assert.ok(Number.isFinite(at))
          actual.push(line)
        })
        assert.deepEqual(actual, expected)
      },
    ),
    {
      seed: 1250401,
      numRuns: 160,
      examples: [
        [['甲', '\r', '\n', '🥝'], [1], false],
        [['x'], [1], true],
      ],
    },
  )
})

test('stopping an SSE consumer in a restored prefix, line or tail prevents every later delivery', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 7 }), async (stop) => {
      const seen = []
      let restored = 0
      const restorer = {
        before: (line) => ['before ' + line],
        async line(line) {
          restored++
          return 'line ' + line
        },
        finish: () => ['tail 1', 'tail 2'],
      }
      await readApiSseLines(
        ['a\nb\n', 'c'],
        (value) => {
          seen.push(value)
          return seen.length !== stop + 1
        },
        restorer,
      )
      const all = ['before a', 'line a', 'before b', 'line b', 'before c', 'line c', 'tail 1', 'tail 2']
      assert.deepEqual(seen, all.slice(0, stop + 1))
      assert.equal(restored, Math.min(3, Math.floor((stop + 1) / 2)))
    }),
    { seed: 1250402, numRuns: 20, examples: [[0], [6], [7]] },
  )
})

function frame(event) {
  return 'data: ' + JSON.stringify(event) + '\n\n'
}

async function replay(chunks, { protocol, stream, signal, native = false, upstream = 'openai' } = {}) {
  const body = { model: 'fixture', input: 'hello' }
  const message = { model: 'fixture', messages: [{ role: 'user', content: 'hello' }] }
  const picked = {
    ok: true,
    upstream_model: 'fixture',
    key: { id: 'key', api_key: 'fixture' },
    endpoint: {
      id: 'ep',
      kind: upstream === 'anthropic' ? 'claude' : 'openai',
      protocol: upstream,
      base_url: 'http://127.0.0.1:1',
    },
  }
  let wire = ''
  const res = {
    headersSent: false,
    write(text) {
      wire += text
    },
  }
  const result = await runApiInference({
    cfg: {},
    req: { headers: {} },
    res,
    picked,
    scheduler: { pick: () => picked, matchEndpoints: () => picked },
    scope: { group_type: 'all' },
    protocol,
    inbound: protocol === 'openai.responses' ? body : message,
    convertedBody: message,
    nativeResponsesBody: native ? body : null,
    clientStream: stream,
    deliveryMode: 'verified',
    signal,
    converters: {
      createClaudeMessageAssembler,
      applyClaudeSSELineToMessage,
      writeSSEHeaders() {
        res.headersSent = true
      },
    },
    forwardImpl: () => ({
      statusCode: 200,
      headers: {},
      async *[Symbol.asyncIterator]() {
        yield* chunks
      },
    }),
  })
  return { result, wire }
}

test('empty data heartbeats leave Responses, Chat and Messages open for subsequent content', async () => {
  for (const protocol of ['openai.responses', 'openai.chat', 'anthropic.messages']) {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom('data:', 'data: ', 'data:\t'), fc.boolean(), async (empty, complete) => {
        const partial =
          frame({ type: 'response.output_text.delta', delta: 'before' }) +
          empty +
          '\r\n\r\n' +
          frame({ type: 'response.output_text.delta', delta: 'after' })
        const { result, wire } = await replay(
          [
            partial +
              (complete
                ? frame({
                    type: 'response.completed',
                    response: { status: 'completed', output: [] },
                  })
                : ''),
          ],
          { protocol, stream: true },
        )
        assert.equal(result.ok, complete)
        assert.equal(result.terminalState, complete ? 'verified' : 'incomplete')
        assert.match(wire, /after/)
      }),
      { seed: 1250409, numRuns: 10 },
    )
  }
})

test('an upstream failure after a tool mismatch retains its error code and final usage', async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 100 }), async (stream, tokens) => {
      const body = [
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: 'x' },
        { type: 'response.function_call_arguments.done', output_index: 0, arguments: 'y' },
        {
          type: 'response.failed',
          response: {
            status: 'failed',
            usage: { output_tokens: tokens },
            error: { code: 'fixture_failure', message: 'fixture rejected' },
          },
        },
      ]
        .map(frame)
        .join('')
      const { result, wire } = await replay([body], { protocol: 'openai.chat', stream })
      assert.equal(result.ok, false)
      assert.equal(result.body.error.upstream_code, 'fixture_failure')
      assert.equal(result.usage.output_tokens, tokens)
      if (stream) assert.equal(wire.split('data: [DONE]').length - 1, 1)
    }),
    {
      seed: 1250410,
      numRuns: 18,
      examples: [
        [true, 1],
        [false, 1],
      ],
    },
  )
})

test('Anthropic delivery uses the decoded message_stop type, including a terminal split over data fields', async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), fc.nat(16), async (stream, complete, width) => {
      const bytes = Buffer.from(
        frame({ type: 'message_start', message: { role: 'assistant', content: [] } }) +
          ': message_stop\n\n' +
          frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
          frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'message_stop' } }) +
          frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }) +
          (complete ? 'data: {"type":\r\ndata: "message_stop"}\r\n\r\n' : ''),
      )
      const { result } = await replay(chunksOf(bytes, [width + 1]), {
        protocol: 'anthropic.messages',
        upstream: 'anthropic',
        stream,
      })
      assert.equal(result.ok, complete)
      assert.equal(result.terminalState, complete ? 'verified' : 'incomplete')
    }),
    {
      seed: 1250411,
      numRuns: 28,
      examples: [
        [true, false, 1],
        [false, true, 1],
      ],
    },
  )
})

test('response text, comments and field values that mention completion cannot verify a truncated reply', async () => {
  for (const protocol of ['openai.responses', 'openai.chat', 'openai.completions', 'anthropic.messages']) {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('response.completed', 'response.done', 'data: [DONE]', '[DONE]'),
        fc.string({ maxLength: 16 }),
        fc.boolean(),
        async (marker, prefix, stream) => {
          const text = prefix + marker
          const bytes = Buffer.from(
            ': response.completed\n\n' + frame({ type: 'response.output_text.delta', delta: text }),
          )
          const { result } = await replay([bytes], { protocol, stream })
          assert.equal(result.terminalState, 'incomplete')
          assert.equal(result.ok, false)
          assert.equal(result.committed, true)
          if (stream) assert.equal(result.downstreamDone, false)
        },
      ),
      {
        seed: 1250403,
        numRuns: 15,
        examples: [
          ['data: [DONE]', '', true],
          ['response.completed', '', false],
        ],
      },
    )
  }
})

test('fork eae6dc015: after an explicitly aborted transport read, only a received terminal verifies the response', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom('ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE', 'ABORT_ERR'),
      async (terminal, stream, code) => {
        const controller = new AbortController()
        async function* upstream() {
          yield Buffer.from(frame({ type: 'response.output_text.delta', delta: 'fixture' }))
          if (terminal)
            yield Buffer.from(
              frame({
                type: 'response.completed',
                response: {
                  id: 'r',
                  status: 'completed',
                  output: [],
                  usage: { output_tokens: 1 },
                },
              }),
            )
          controller.abort()
          throw Object.assign(new Error('fixture reader closed'), { code })
        }
        const { result } = await replay(upstream(), {
          protocol: 'openai.responses',
          stream,
          native: true,
          signal: controller.signal,
        })
        assert.equal(result.terminalState, terminal ? 'verified' : 'incomplete')
        assert.equal(result.ok, terminal)
        assert.equal(result.committed, true)
      },
    ),
    {
      seed: 1250404,
      numRuns: 24,
      examples: [
        [true, false, 'ECONNRESET'],
        [true, true, 'ABORT_ERR'],
      ],
    },
  )
})

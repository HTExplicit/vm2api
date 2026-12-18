import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { streamGoWorker } from '../../src/lib/transport/go-worker-client.mjs'
import { localStreamServer } from '../helpers/local-stream-server.mjs'

async function worker(t) {
  const peer = await localStreamServer(t)
  return async (events, { width, eol, onEvent = () => {}, requestPath = '/internal/v1/codex/responses' }) => {
    peer.reply = {
      width,
      data: Buffer.from(events.map((event) => 'data: ' + JSON.stringify(event) + eol + eol).join('')),
    }
    const body = requestPath.endsWith('/messages')
      ? { model: 'requested-only', messages: [{ role: 'user', content: 'fixture' }], stream: true }
      : { input: 'fixture', model: 'requested-only' }
    const result = await streamGoWorker({ exec: peer.exec, requestPath, envelope: { body, stream: true }, onEvent })
    return { result, requestId: peer.requestId }
  }
}

const wire = fc.record({ width: fc.integer({ min: 1, max: 96 }), eol: fc.constantFrom('\n', '\r\n') })
const text = fc
  .array(fc.constantFrom('a', '文', '🦊', 'é'), { minLength: 1, maxLength: 9 })
  .map((parts) => parts.join(''))
const modelName = fc
  .array(fc.constantFrom('g', 'p', 't', '-', '6', '.'), { minLength: 1, maxLength: 12 })
  .map((chars) => chars.join(''))

function messageEvents(model, visible) {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_fixture',
        role: 'assistant',
        type: 'message',
        content: [],
        model,
        usage: { input_tokens: 2 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: visible } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]
}

test('fork 25216f59f keeps the declared response model separately from the sent model', async (t) => {
  const run = await worker(t)
  await fc.assert(
    fc.asyncProperty(
      wire,
      fc.oneof(modelName, fc.constantFrom(null, '', ' ')),
      text,
      async (options, model, visible) => {
        const { result } = await run(messageEvents(model, visible), {
          ...options,
          requestPath: '/internal/v1/messages',
        })
        assert.equal(result.ok, true)
        assert.equal(result.upstreamResponseModel, model?.trim() ? model : null, 'last declared response model')
      },
    ),
    { seed: 9601, numRuns: 25, includeErrorInReport: true },
  )
})

test('upstream 897bffa60 preserves Unicode content and model fields across byte writes', async (t) => {
  const run = await worker(t)
  await fc.assert(
    fc.asyncProperty(wire, text, text, async (options, model, visible) => {
      const events = []
      const { result } = await run(messageEvents(model, visible), {
        ...options,
        requestPath: '/internal/v1/messages',
        onEvent(line) {
          if (line.startsWith('data:')) events.push(JSON.parse(line.slice(5)))
        },
      })
      assert.equal(result.ok, true)
      assert.equal(
        events.find((e) => e.type === 'message_start')?.message.model,
        model,
        'UTF-8 model survives packet boundaries',
      )
      assert.equal(result.body.content[0].text, visible, 'UTF-8 output survives packet boundaries')
    }),
    { seed: 9617, numRuns: 24, includeErrorInReport: true, examples: [[{ width: 1, eol: '\n' }, '🦊', '片段']] },
  )
})

test('fork 318459ee4 decides response.done from its status independently of usage', async (t) => {
  const run = await worker(t)
  await fc.assert(
    fc.asyncProperty(
      wire,
      fc.constantFrom('completed', 'failed', 'incomplete', 'cancelled', null),
      fc.nat(32),
      fc.nat(32),
      async (options, status, input, output) => {
        const usage = { input_tokens: input, output_tokens: output }
        const response = { id: 'fixture', usage, output: [], ...(status && { status }) }
        const events = [
          { type: 'response.output_text.delta', delta: '片段' },
          { type: 'response.done', response },
        ]
        const { result } = await run(events, options)
        assert.equal(result.ok, status === 'completed', 'terminal status decides success')
        assert.deepEqual(result.usage, usage)
        assert.equal(result.terminalState, status === 'completed' ? 'verified' : 'incomplete')
      },
    ),
    {
      seed: 9602,
      numRuns: 25,
      includeErrorInReport: true,
      examples: [
        [{ width: 3, eol: '\r\n' }, 'failed', 1, 1],
        [{ width: 1, eol: '\n' }, 'completed', 0, 0],
      ],
    },
  )
})

test('fork 1ec7209e6 reports the observed phase, usage and request ID when downstream delivery fails', async (t) => {
  const run = await worker(t)
  await fc.assert(
    fc.asyncProperty(wire, text, fc.boolean(), fc.nat(32), async (options, delta, final, tokens) => {
      const target = final ? 'response.completed' : 'response.output_text.delta'
      const usage = { input_tokens: tokens, output_tokens: 1 }
      const events = [
        { type: 'response.created', response: { id: 'fixture', usage } },
        { type: 'response.output_text.delta', delta },
        { type: 'response.completed', response: { status: 'completed', usage, output: [] } },
      ]
      const { result, requestId } = await run(events, {
        ...options,
        onEvent(line) {
          if (line.startsWith('data:') && JSON.parse(line.slice(5)).type === target)
            throw Object.assign(new Error('fixture delivery failed'), { code: 'fixture_delivery_error' })
        },
      })
      assert.equal(result.ok, false)
      assert.equal(result.body.error.code, 'fixture_delivery_error')
      assert.equal(result.failureDiagnostics?.phase, final ? 'finalize' : 'stream', 'observed failure phase')
      assert.equal(result.failureDiagnostics.lastEventType, target)
      assert.equal(result.failureDiagnostics.usageState, final ? 'final' : 'partial')
      assert.equal(result.failureDiagnostics.responseCommitted, true)
      assert.ok(requestId)
      assert.equal(result.failureDiagnostics.kernelRequestId, requestId)
    }),
    { seed: 9603, numRuns: 24, includeErrorInReport: true },
  )
})

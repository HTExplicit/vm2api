import { test } from 'node:test'
import assert from 'node:assert/strict'
import { codexReasoning } from '../../src/lib/protocol/codex-persistent.mjs'
import { sdkCodexBody } from '../../src/lib/protocol/codex-sdk-persistent.mjs'
import { siwcFailureInfo } from '../../src/lib/transport/siwc-responses.mjs'
import {
  beginSiwcFeedback,
  finishSiwcFeedback,
  resetSiwcFeedback,
  openAIAccountHold,
  siwcModelCooldown,
} from '../../src/lib/pool/openai-account-runtime.mjs'

const start = Date.parse('2026-12-01T10:00:00Z')
const messages = {
  persistent_instructions: 'Use {{ async_message_tool }}.\n\nReport via update_up_next.',
  persistent_turn_budget: { deadline_template: 'Stop at {{deadline}}.', instructions: 'Consult clock.curr_time.' },
}
const user = { type: 'message', role: 'user', content: 'first' }
const body = {
  input: [user],
  reasoning: { effort: null, experimental: { persistent: { deadline: '24h' } } },
  tools: [{ type: 'clock' }],
  tool_choice: 'required',
}
function render(delta, input = body.input, key = 'key1', override = {}) {
  const request = { ...body, input, ...override }
  const config = codexReasoning(request)
  assert.equal(config.sdkError, undefined)
  return sdkCodexBody(request, config, messages, [key, 'session'], start + delta)
}

test('SDK turn budget is fixed across tool calls, replay and steering, isolated by caller and renewed after final answer', () => {
  const first = render(0)
  assert.match(JSON.stringify(first), /Stop at 2026-12-02 10:00:00 UTC/)
  assert.equal(first.tool_choice, undefined)
  assert.doesNotMatch(JSON.stringify(first), /update_up_next|clock.curr_time|{{/)
  const history = [
    user,
    { type: 'message', role: 'assistant', phase: 'commentary', content: 'working' },
    { type: 'function_call', name: 'work', call_id: 'fc1', arguments: '{}' },
    { type: 'function_call_output', call_id: 'fc1', output: 'hello' },
    { type: 'configuration_update', reasoning: body.reasoning },
    { ...user, content: 'more' },
  ]
  const next = JSON.stringify(render(120_000, history))
  assert.match(next, /Stop at 2026-12-02 10:00:00 UTC/)
  assert.match(next, /It is 2026-12-01 10:02:00 UTC/)
  assert.match(JSON.stringify(render(120_000, history, 'key2')), /Stop at 2026-12-02 10:02:00 UTC/)
  const final = { type: 'message', role: 'assistant', phase: 'final_answer', content: 'done' }
  const fresh = render(240_000, [...history, final, user])
  assert.match(JSON.stringify(fresh), /Stop at 2026-12-02 10:04:00 UTC/)
  assert.deepEqual(body.input, [user])
  assert.deepEqual(body.tools, [{ type: 'clock' }])
})

test('SDK prewarm, native requests and switches back to high do not receive generated instructions', () => {
  const prewarm = render(0, [user], 'warm', { generate: false })
  assert.deepEqual(prewarm.input, [user])
  const first = render(120_000, [user], 'warm')
  assert.match(JSON.stringify(first), /Stop at 2026-12-02 10:02:00 UTC/)
  const native = { ...body, reasoning: { effort: 'disabled' } }
  assert.equal(sdkCodexBody(native, codexReasoning(native), messages, ['native'], start), native)
  const update = { type: 'configuration_update', reasoning: { effort: 'high' } }
  const switched = render(120_000, [user, update])
  assert.deepEqual(switched.input, [user, update])
  assert.deepEqual(switched.tools, [])
  const developer = {
    type: 'message',
    role: 'developer',
    content: '<current_time_reminder>retain this</current_time_reminder>',
  }
  assert.ok(render(0, [developer, user]).input.includes(developer))
})

test('SIWC deadlines prefer Retry-After over reset fields and reject invalid timestamps', () => {
  const clock = (error, headers = {}) =>
    siwcFailureInfo({ type: 'error', error: { code: 'usage_limit_reached', ...error } }, headers, undefined, start)
  const fields = { resets_at: start / 1000 + 101, resets_in_seconds: 200 }
  assert.equal(clock(fields, { 'Retry-After': new Date(start + 35000).toUTCString() }).cooldown.seconds, 35)
  assert.equal(clock(fields, { 'retry-after': 'invalid' }).cooldown.seconds, 101)
  assert.equal(clock({ resets_at: 5, resets_in_seconds: 12.2 }).cooldown.seconds, 13)
  assert.equal(clock({ resets_at: -1, resets_in_seconds: Infinity }).cooldown.seconds, 60)
  assert.equal(siwcFailureInfo({ error: { code: 'usage_limit_reached' } }, {}, 401, start).status, 401)
  assert.equal(siwcFailureInfo({ error: { message: 'model_cooldown' } }, {}, 400, start).status, 400)
})

test('SIWC resets and cooldown expiry fence old feedback without masking a current authentication rejection', () => {
  const begin = (ms, model = 'm') => beginSiwcFeedback('slot', model, start + ms)
  const fail = (attempt, ms, scope = 'account') =>
    finishSiwcFeedback(attempt, { status: 429, cooldown: { scope, until: start + ms + 1000 } }, true, start + ms)
  const slow = begin(0)
  resetSiwcFeedback('slot')
  assert.equal(fail(slow, 1), false)
  const old = begin(2)
  const auth = begin(3)
  assert.equal(fail(begin(4), 5, 'model'), true)
  assert.equal(siwcModelCooldown('slot', 'm', start + 10), start + 1005)
  assert.equal(siwcModelCooldown('slot', 'other', start + 10), null)
  assert.equal(finishSiwcFeedback(auth, { status: 401 }, true, start + 12), true)
  assert.equal(fail(old, 1010, 'model'), false)
  assert.equal(siwcModelCooldown('slot', 'm', start + 1011), null)
  const pending = begin(1020)
  assert.equal(fail(begin(1030), 1040), true)
  assert.equal(fail(pending, 2200), false)
  assert.equal(openAIAccountHold('slot', start + 2200), null)
  resetSiwcFeedback('slot')
})

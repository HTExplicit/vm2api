import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'

// These tests also run individually against the historical module graphs.
// Import each entry point locally so unrelated additions are not prerequisites.
const token = fc.uuid()
const note = fc.string({ maxLength: 60 }).map((s) => 'Note ' + s)
const roles = fc.constantFrom('system', 'developer')

test('6961c4386 symbolic history controls keep the accompanying turn in place', async () => {
  const { extractThirdPartySystemMessages } = await import('../../src/lib/protocol/third-party-system.mjs')
  fc.assert(
    fc.property(roles, note, fc.boolean(), (role, text, multiple) => {
      const content = multiple ? [{ type: 'text', text }] : text
      const turn = { role, content, clear_at: 'tool_uses' }
      const before = { role: 'user', content: 'first' }
      const after = { role: 'user', content: 'last' }
      const input = [before, turn, after]
      const copy = structuredClone(input)
      const result = extractThirdPartySystemMessages(input, { wrapReminder: false })
      assert.deepEqual(result.messages, [before, { ...turn, role: 'system' }, after])
      assert.deepEqual(result.moved, [])
      assert.deepEqual(input, copy)
    }),
    { seed: 34661, numRuns: 48 },
  )
})

test('3927bbe16 numeric history controls preserve their position while text moves once', async () => {
  const { extractThirdPartySystemMessages } = await import('../../src/lib/protocol/third-party-system.mjs')
  fc.assert(
    fc.property(roles, token, fc.nat(999), fc.nat(8), (role, text, count, offset) => {
      const prefix = Array.from({ length: offset }, (_, i) => ({ role: 'user', content: String(i) }))
      const turn = { role, content: text, clear_at: count }
      const result = extractThirdPartySystemMessages([...prefix, turn], { wrapReminder: false })
      assert.deepEqual(result.messages, [...prefix, { ...turn, role: 'system', content: [] }])
      assert.deepEqual(result.movedAt, [offset])
      assert.deepEqual(result.moved, [{ type: 'text', text }])
      assert.equal(turn.content, text)
    }),
    { seed: 846120, numRuns: 64 },
  )
})

test('5bf2535da preserving system messages keeps every original turn during relocation', async () => {
  const { relocateThirdPartySystem } = await import('../../src/lib/protocol/third-party-system.mjs')
  fc.assert(
    fc.property(fc.array(token, { minLength: 1, maxLength: 9 }), (list) => {
      const messages = list.flatMap((text) => [
        { role: 'system', content: text },
        { role: 'user', content: 'ok' },
      ])
      const body = { messages }
      const expected = structuredClone(body)
      assert.deepEqual(relocateThirdPartySystem(body, { preserveSystemMessages: true }).body, expected)
      assert.deepEqual(body, expected)
    }),
    { seed: 451036, numRuns: 30 },
  )
})

test('96510b4e5 nonblank client cache keys are byte-preserving across retries and blank keys fall back', async () => {
  const { formatSiwcBody } = await import('../../src/lib/transport/siwc-responses.mjs')
  fc.assert(
    fc.property(token, token, fc.constantFrom(' ', '\n', '\t', '\u3000'), (key, session, padding) => {
      const supplied = padding + key + padding
      const body = { model: 'm', input: [], prompt_cache_key: supplied }
      const once = formatSiwcBody(body, session)
      assert.equal(once.prompt_cache_key, supplied)
      assert.equal(formatSiwcBody(once, session + '2').prompt_cache_key, supplied)
      assert.equal(formatSiwcBody({ ...body, prompt_cache_key: padding }, session).prompt_cache_key, session)
      assert.equal('prompt_cache_key' in formatSiwcBody({ ...body, prompt_cache_key: padding }), false)
      assert.equal(body.prompt_cache_key, supplied)
    }),
    { seed: 85541, numRuns: 40 },
  )
})

test('302158007 agent messages preserve every text fragment and reject missing text', async () => {
  const { formatSiwcBody, siwcRequestProblem } = await import('../../src/lib/transport/siwc-responses.mjs')
  fc.assert(
    fc.property(fc.array(note, { minLength: 1, maxLength: 10 }), (values) => {
      const content = values.map((text) => ({ type: 'input_text', text }))
      const body = { model: 'm', input: [{ type: 'agent_message', content }] }
      const copy = structuredClone(body)
      assert.ok(!siwcRequestProblem(body))
      assert.deepEqual(formatSiwcBody(body).input, [{ type: 'message', role: 'user', content }])
      assert.deepEqual(body, copy)
      assert.ok(siwcRequestProblem({ ...body, input: [{ type: 'agent_message', content: [] }] }))
    }),
    { seed: 450210, numRuns: 36 },
  )
})

test('a558b4983 replay keeps wrapped text verbatim between ordinary message fragments', async () => {
  const { formatSiwcBody, siwcRequestProblem } = await import('../../src/lib/transport/siwc-responses.mjs')
  fc.assert(
    fc.property(note, note, note, (first, middle, last) => {
      const content = [
        { type: 'input_text', text: first },
        { type: 'encrypted_content', encrypted_content: middle },
        { type: 'input_text', text: last },
      ]
      const body = { model: 'm', input: [{ type: 'agent_message', content }] }
      assert.ok(!siwcRequestProblem(body))
      const [item] = formatSiwcBody(body).input
      assert.deepEqual(
        item.content,
        [first, middle, last].map((text) => ({ type: 'input_text', text })),
      )
      assert.equal(content[1].encrypted_content, middle)
    }),
    { seed: 49791, numRuns: 56 },
  )
})

test('b7d95cd14 collaboration declarations and calls share a distinct namespace and retain their ids', async () => {
  const { formatSiwcBody } = await import('../../src/lib/transport/siwc-responses.mjs')
  fc.assert(
    fc.property(token, fc.constantFrom('spawn_agent', 'send_message', 'followup_task'), (id, name) => {
      const tool = { type: 'function', name, parameters: { properties: { message: { type: 'string' } } } }
      const tools = [{ type: 'namespace', name: 'collaboration', tools: [tool] }]
      const call = { type: 'function_call', namespace: 'collaboration', name, call_id: id, arguments: '{}' }
      const outgoing = formatSiwcBody({ model: 'm', tools, input: [call] })
      const alias = outgoing.tools[0].name
      assert.ok(alias && alias !== 'collaboration')
      assert.deepEqual(outgoing.input[0], { ...call, namespace: alias })
      assert.equal(call.namespace, 'collaboration')
      assert.equal(tools[0].name, 'collaboration')
    }),
    { seed: 673901, numRuns: 42 },
  )
})

test('da75c2bd7 committed failures keep response details, zero sequences and terminal status', async () => {
  const protocol = await import('../../src/lib/protocol/codex-convert.mjs')
  const failure =
    protocol.responsesFailedEvent ??
    (await import('../../src/lib/transport/siwc-responses.mjs')).siwcFailedResponseEvent
  assert.equal(typeof failure, 'function')
  fc.assert(
    fc.property(token, fc.option(fc.nat()), note, (id, seq, message) => {
      const error = { code: 'server_is_overloaded', message }
      const prior = { status: 'in_progress', output: [{ id }] }
      const event = failure(error, id, seq, prior)
      const expected = {
        type: 'response.failed',
        response: { object: 'response', ...prior, id, status: 'failed', error },
      }
      if (seq != null) expected.sequence_number = seq
      assert.deepEqual(event, expected)
      assert.equal(prior.status, 'in_progress')
    }),
    { seed: 339753, numRuns: 48, examples: [['response', 0, 'test']] },
  )
})

test('1aef30165 stored mismatches are rechecked when requested and upstream model names agree', async () => {
  const { toUsageLogRow } = await import('../../src/lib/db/repos/usage-logs-view.mjs')
  fc.assert(
    fc.property(token, fc.constantFrom(0, 1, null), (model, stored) => {
      const names = { users: new Map(), keys: new Map(), slots: new Map(), vms: new Map(), accounts: new Map() }
      const row = { model, requested_model: model, upstream_model: model, model_mismatch: stored }
      assert.equal(toUsageLogRow(row, names).modelMismatch, stored == null ? null : 0)
      assert.equal(toUsageLogRow({ ...row, upstream_model: 'other' }, names).modelMismatch, stored)
      assert.equal(row.model_mismatch, stored)
    }),
    { seed: 31256, numRuns: 40, examples: [['same', 1]] },
  )
})

test('6b1307ae2 direct source accounts and timely attempts share a single scoped option list', async (t) => {
  const { openTestDatabase } = await import('../lib/pg-test-db.mjs')
  const { UsageLogsView } = await import('../../src/lib/db/repos/usage-logs-view.mjs')
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'historical_options' })
  t.after(() => close())
  const view = new UsageLogsView(db, { pgPool })
  const at = (delta) => new Date(Date.UTC(2026, 5, 1) + delta).toISOString()
  await pgPool.query(
    `INSERT INTO usage_logs (id,request_id,created_at,status,duration_ms,source_account_id,user_id)
    VALUES ('one','one',$1,200,125,'direct','A'),('two','two',$1,200,125,'hidden','B')`,
    [at(0)],
  )
  await pgPool.query(
    `INSERT INTO request_attempts (request_id,attempt_no,started_at,source_account_id)
    VALUES ('one',1,$1,'retry')`,
    [at(0)],
  )
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: -1300, max: 1400 }), async (elapsed) => {
      await pgPool.query("UPDATE request_attempts SET started_at = $1 WHERE request_id = 'one'", [at(-elapsed)])
      const options = await view._filterOptionsPgAsync(pgPool, { owner_user_id: 'A' })
      const expected = elapsed >= -1000 && elapsed <= 1125 ? ['direct', 'retry'] : ['direct']
      assert.deepEqual(options.sourceAccounts?.map((r) => r.id).sort(), expected)
    }),
    { seed: 484018, numRuns: 16, examples: [[-1001], [-1000], [1125], [1126]] },
  )
})

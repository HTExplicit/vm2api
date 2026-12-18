import test, { beforeEach, afterEach } from 'node:test'
import fc from 'fast-check'
import assert from 'node:assert/strict'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

import fs from 'node:fs'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import os from 'node:os'
import path from 'node:path'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'
import { createFailoverMockSchedulerRuntime, createMockSchedulerRuntime } from '../helpers/mock-scheduler-runtime.mjs'

let databaseFixture
beforeEach(async () => {
  databaseFixture = await openTestDatabase({ global: true, prefix: 'entry_effort' })
})
afterEach(async () => {
  await databaseFixture?.close()
  databaseFixture = null
})

function makeMockApiScheduler(pickFn) {
  const runtime = createMockSchedulerRuntime()
  return {
    matchEndpoints: pickFn,
    async acquire(requestedModel, opts = {}) {
      const picked = pickFn(requestedModel, Date.now(), opts)
      if (!picked?.ok) return picked
      const epId = picked.endpoint?.id || 'ep-test'
      const acquired = await (opts.schedulerRuntime || runtime).acquireNode({
        ...opts,
        nodeTypes: ['api_endpoint'],
        allowedNodeKeys: [`api_endpoint:${epId}`],
        model: requestedModel,
      })
      return {
        ...picked,
        leaseId: acquired.lease_id,
        leaseTtlMs: acquired.lease_ttl_ms,
        nodeKey: acquired.selected_node.node_key,
        resolvedPoolId: acquired.resolved_pool_id,
      }
    },
    async commitLease(leaseId, opts = {}) {
      return (opts.schedulerRuntime || runtime).commitLease(leaseId)
    },
    async releaseLease(leaseId, payload = {}, opts = {}) {
      return (opts.schedulerRuntime || runtime).releaseLease(leaseId, payload)
    },
  }
}
import { StickyRouter } from '../../src/lib/pool/sticky-router.mjs'
import { FailoverRunner } from '../../src/lib/pool/failover-runner.mjs'
import { CRS_OFFICIAL_AGENT_PROMPT, CRS_OFFICIAL_CLI_SYSTEM } from '../../src/lib/identity/crs-persona.mjs'
import { OFFICIAL_303_HARNESS } from '../../src/lib/identity/official-profiles.mjs'
import { sessionIdFromOutboundBody } from '../../src/lib/identity/identity-rewrite.mjs'
import { DEFAULT_AGENT_STANDING } from '../../src/lib/identity/persona-template.mjs'
import {
  forwardAnthropicProtocolHeaders,
  isOpenAIResponsesCommitEvent,
  resolveInferenceBackend,
  messagesUrl,
  runApiInference as runSelectedApiInference,
} from '../../src/lib/pool/api-protocol.mjs'
import { OFFICIAL_CLAUDE_CLI_UA } from '../../src/lib/identity/vm-identity.mjs'
import { createClaudeMessageAssembler, applyClaudeSSELineToMessage } from '../../src/lib/protocol/convert.mjs'
import { ApiScheduler } from '../../src/lib/pool/api-scheduler.mjs'
import { classifierFixture } from '../../../../test/fixtures/auto-mode.mjs'
import { classifyClaudeRequestPurpose } from '../../src/lib/protocol/request-purpose.mjs'
import { normalizeRedaction } from '../../src/lib/redaction/policy.mjs'
import { publishRedactionForTests } from '../../src/lib/redaction/runtime.mjs'

function runApiInference(options) {
  const { scheduler } = options
  if (!options.picked && typeof scheduler?.pick === 'function') {
    const model = (options.nativeResponsesBody || options.convertedBody)?.model || options.inbound?.model || ''
    const picked = scheduler.pick(model, Date.now(), options.scope)
    const matchEndpoints = scheduler.matchEndpoints || scheduler.pick.bind(scheduler)
    return runSelectedApiInference({ ...options, picked, scheduler: { ...scheduler, matchEndpoints } })
  }
  return runSelectedApiInference(options)
}

const unixTest = process.platform === 'win32' ? test.skip : test

function fakeResponse() {
  return { headersSent: false, on() {}, once() {}, off() {}, write() {}, end() {} }
}

function messageStart() {
  return `data: ${JSON.stringify({
    type: 'message_start',
    message: { type: 'message', role: 'assistant', content: [], model: 'upstream-model' },
  })}\n\n`
}

function messageStop() {
  return `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`
}

function completeAnthropicSse(extraEvents = '') {
  return messageStart() + extraEvents + messageStop()
}

test('only a managed key explicitly marked api uses the Anthropic address path', () => {
  assert.equal(resolveInferenceBackend({ apiKeyKind: 'managed', apiKeyRecord: { category: 'api' } }), 'api')
  assert.equal(resolveInferenceBackend({ apiKeyKind: 'managed', apiKeyRecord: { category: ' API ' } }), 'api')
  assert.equal(resolveInferenceBackend({ apiKeyKind: 'managed', apiKeyRecord: { category: 'oauth' } }), 'oauth')
  assert.equal(resolveInferenceBackend({ apiKeyKind: 'managed', apiKeyRecord: {} }), 'oauth')
  assert.equal(resolveInferenceBackend({ apiKeyKind: 'master', headers: { 'x-kin-backend': 'api' } }), 'oauth')
  assert.equal(resolveInferenceBackend({ apiKeyKind: 'master', apiKeyRecord: { category: 'api' } }), 'oauth')
  assert.equal(resolveInferenceBackend({ headers: { 'x-kin-backend': 'api' } }), 'oauth')
})

test('API HTTP 200 with terminal SSE 429 switches endpoint and reports the terminal status', async (t) => {
  let upstreamHits = 0
  t.mock.method(http, 'request', (_options, onResponse) => {
    const req = new EventEmitter()
    req.write = () => {}
    req.end = () => {
      upstreamHits++
      const failure = upstreamHits % 2 === 1
      const frames = failure
        ? 'data: {"type":"response.created","response":{"id":"resp_first","output":[]}}\n\n' +
          `data: ${JSON.stringify({
            type: 'error',
            error: {
              type: 'rate_limit_error',
              code: 'rate_limit_exceeded',
              status: 429,
              message: 'quota exhausted',
            },
          })}\n\n`
        : 'data: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"recovered"}\n\n' +
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_second',
              status: 'completed',
              model: 'gpt-5.4',
              output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'recovered' }] }],
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          })}\n\n`
      const response = Readable.from([frames])
      response.statusCode = 200
      response.headers = { 'content-type': 'text/event-stream' }
      onResponse(response)
      req.emit('close')
    }
    return req
  })
  for (const stream of [false, true]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-terminal429-'))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const routingFile = path.join(root, 'routing.json')
    fs.writeFileSync(routingFile, '{}')
    const selection = (id) => ({
      ok: true,
      endpoint: { id, kind: 'openai', protocol: 'openai', base_url: 'https://fixture.invalid' },
      key: { id: `key-${id}`, api_key: 'fixture' },
      upstream_model: 'gpt-5.4',
      nodeKey: `api_endpoint:${id}`,
      leaseId: `lease-${id}`,
    })
    const switches = []
    const released = []
    const commits = []
    const cooldowns = []
    const res = fakeResponse()
    let wire = ''
    res.write = (chunk) => {
      wire += chunk
    }
    const handler = createHandleProtocol({
      json: (_res, status, body) => {
        res.status = status
        res.body = body
      },
      writeSSEHeaders: () => {
        res.headersSent = true
      },
      readBody: async () => ({
        model: 'claude-sonnet-4-6',
        max_tokens: 32,
        stream,
        messages: [{ role: 'user', content: 'hi' }],
      }),
      requireAuth: () => true,
      cfg: {
        rewrite: { enabled: false },
        intercept: { rules: [] },
        distill: { enabled: false },
        limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000 },
        paths: { data: root },
      },
      requestLog: { start: () => ({ request_id: `terminal429-${stream}` }), finish() {} },
      stickyRouter: {},
      accountQuota: {},
      apiKeyStore: { acquire: () => ({ ok: true }), release() {} },
      schedulerRuntime: createMockSchedulerRuntime(),
      apiScheduler: {
        matchEndpoints: () => selection('first'),
        async acquire() {
          return selection('first')
        },
        async switchEndpoint(args) {
          assert.equal(res.headersSent, false, 'metadata and error must stay uncommitted')
          switches.push(args)
          return selection('second')
        },
        async commitLease(id) {
          commits.push(id)
        },
        async releaseLease(id, payload) {
          released.push({ id, payload })
        },
      },
      apiEndpointStore: {
        setKeyCooldown(id) {
          cooldowns.push(id)
        },
      },
      stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
      routingConfigPath: routingFile,
      routingConfig: { compatibility: { persona_preset: 'zero' }, failover: {} },
      groupsRepo: { rateMultiplier: () => 1 },
    })
    await handler.handleProtocol(
      {
        method: 'POST',
        url: '/v1/messages',
        headers: { authorization: 'Bearer sk-fixture', 'user-agent': 'test-client', 'x-kin-delivery': 'verified' },
        apiKeyKind: 'managed',
        apiKeyRecord: { category: 'api' },
        once() {},
        off() {},
      },
      res,
      'anthropic.messages',
      '/v1/messages',
    )
    assert.equal(upstreamHits, stream ? 4 : 2)
    assert.equal(switches.length, 1)
    assert.equal(switches[0].failure.http_status, 429)
    assert.equal(switches[0].failure.error_class, 'rate_limit429')
    assert.equal(switches[0].failure.error_signature, 'rate_limit_exceeded')
    assert.equal(switches[0].releaseLeaseId, 'lease-first')
    assert.deepEqual(switches[0].nextAttempt.excludeNodes, ['api_endpoint:first'])
    assert.deepEqual(cooldowns, ['key-first'])
    assert.deepEqual(commits, ['lease-second'])
    assert.equal(released.length, 1)
    assert.equal(released[0].id, 'lease-second')
    assert.equal(released[0].payload.outcome, 'ok')
    assert.equal(released[0].payload.http_status, 200)
    if (stream) {
      assert.match(wire, /recovered/)
      assert.doesNotMatch(wire, /quota exhausted/)
    } else {
      assert.equal(res.status, 200)
      assert.equal(res.body.content[0].text, 'recovered')
    }
  }
})

test('Gemini API declared tool responses expose no rawName in JSON or SSE', async (t) => {
  let calls = 0
  t.mock.method(http, 'request', (options, onResponse) => {
    assert.equal(options.path, '/internal/forward')
    calls++
    const req = new EventEmitter()
    req.write = (payload) => {
      const body = JSON.parse(JSON.parse(payload).body)
      assert.equal(body.tools[0].functionDeclarations[0].name, 'known')
    }
    req.end = () => {
      const response = Readable.from([
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { id: 'call_known', name: 'mcp_crag_known', args: {} } }],
              },
              finishReason: 'STOP',
            },
          ],
        })}\n\n`,
      ])
      response.statusCode = 200
      response.headers = { 'content-type': 'text/event-stream' }
      onResponse(response)
      req.emit('close')
    }
    return req
  })
  for (const clientStream of [false, true]) {
    let wire = ''
    const result = await runApiInference({
      cfg: { paths: { data: os.tmpdir() } },
      res: { headersSent: false, write: (chunk) => (wire += chunk) },
      protocol: 'openai.responses',
      clientStream,
      deliveryMode: 'verified',
      inbound: {
        model: 'gemini-2.5-pro',
        input: 'check',
        tools: [{ type: 'function', name: 'known', parameters: { type: 'object', properties: {} } }],
      },
      converters: { writeSSEHeaders: () => {} },
      picked: {
        ok: true,
        endpoint: { id: 'ep', kind: 'gemini', protocol: 'gemini', base_url: 'https://fixture.invalid' },
        key: { id: 'key', api_key: 'fixture' },
        upstream_model: 'gemini-2.5-pro',
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.outboundBodySource, 'gemini_api', 'exercise the decoder path without restore')
    const outputs = clientStream
      ? wire
          .split('\n')
          .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
          .map((line) => JSON.parse(line.slice(6)))
      : [result.body]
    const items = clientStream
      ? outputs.filter((event) => event.type === 'response.output_item.done').map((event) => event.item)
      : result.body.output
    assert.equal(items.filter((item) => item.type === 'function_call' && item.name === 'known').length, 1)
    const checkKeys = (value) => {
      if (!value || typeof value !== 'object') return
      assert.equal(Object.hasOwn(value, 'rawName'), false)
      for (const child of Object.values(value)) checkKeys(child)
    }
    checkKeys(result)
    checkKeys(outputs)
  }
  assert.equal(calls, 2)
})

test('tenant api-category keys cannot reach platform API endpoints', async () => {
  const response = fakeResponse()
  let picked = 0
  const handler = createHandleProtocol({
    json: (_res, status, body) => {
      response.status = status
      response.body = body
      return body
    },
    writeSSEHeaders() {},
    readBody: async () => ({ model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hello' }] }),
    requireAuth: () => true,
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000 },
      paths: { data: os.tmpdir() },
    },
    requestLog: { start: () => ({ request_id: 'api-tenant-test' }), finish() {} },
    stickyRouter: {},
    accountQuota: {},
    apiKeyStore: { acquire: () => ({ ok: true }), release() {}, users: { getById: () => ({ role: 'user' }) } },
    apiScheduler: {
      matchEndpoints: () => {
        picked += 1
        return { ok: false }
      },
    },
    apiEndpointStore: {},
    stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
    routingConfig: { failover: {} },
    groupsRepo: { rateMultiplier: () => 1 },
  })
  const req = {
    method: 'POST',
    url: '/v1/messages',
    headers: { authorization: 'Bearer sk-vm-tenant', 'user-agent': 'test-client' },
    apiKeyKind: 'managed',
    apiKeyRecord: { category: 'api', user_id: 'u1' },
    once() {},
    off() {},
  }
  await handler.handleProtocol(req, response, 'anthropic.messages', '/v1/messages')
  assert.equal(response.status, 403)
  assert.equal(response.body.error.code, 'api_backend_forbidden')
  assert.equal(picked, 0)
})

test('messagesUrl appends /v1/messages?beta=true', () => {
  assert.equal(messagesUrl('https://api.example.com'), 'https://api.example.com/v1/messages?beta=true')
  assert.equal(messagesUrl('https://api.example.com/'), 'https://api.example.com/v1/messages?beta=true')
})

async function runOfficialFullApiFixture({ input = {}, extraEvents = '' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-persona-'))
  const routingFile = path.join(root, 'routing.json')
  const socketPath = path.join(root, 'run', 'api-kernel.sock')
  fs.mkdirSync(path.dirname(socketPath), { recursive: true })
  fs.writeFileSync(
    routingFile,
    JSON.stringify({
      compatibility: {
        persona_preset: 'official_full',
        overlay_preset: 'off',
        agent_standing_presets: { official_full: true },
      },
    }),
  )
  let received = null
  const kernel = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      received = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(completeAnthropicSse(extraEvents))
    })
  })
  await new Promise((resolve, reject) => {
    kernel.once('error', reject)
    kernel.listen(socketPath, resolve)
  })
  const response = fakeResponse()
  const stats = { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 }
  const handler = createHandleProtocol({
    json: (_res, status, body) => {
      response.status = status
      response.body = body
      return body
    },
    writeSSEHeaders() {},
    readBody: async () => ({ model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hello' }], ...input }),
    requireAuth: () => true,
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000 },
      paths: { data: root },
    },
    requestLog: { start: () => ({ request_id: 'api-persona-test' }), finish() {} },
    stickyRouter: {},
    accountQuota: {},
    apiKeyStore: { acquire: () => ({ ok: true }), release() {} },
    schedulerRuntime: createMockSchedulerRuntime(),
    apiScheduler: makeMockApiScheduler(() => ({
      ok: true,
      endpoint: { id: 'ep-test', kind: 'claude', protocol: 'anthropic', base_url: 'https://upstream.invalid' },
      upstream_model: 'claude-haiku-4-5',
      key: { id: 'key-test', api_key: 'secret' },
    })),
    apiEndpointStore: {},
    stats,
    routingConfigPath: routingFile,
    routingConfig: {
      compatibility: {
        persona_preset: 'official_full',
        overlay_preset: 'off',
        agent_standing_presets: { official_full: true },
      },
      failover: {},
    },
    groupsRepo: { rateMultiplier: () => 1 },
  })
  const req = {
    method: 'POST',
    url: '/v1/messages',
    headers: { authorization: 'Bearer sk-vm-api', 'user-agent': 'test-client' },
    apiKeyKind: 'managed',
    apiKeyRecord: { category: 'api' },
    once() {},
    off() {},
  }
  try {
    await handler.handleProtocol(req, response, 'anthropic.messages', '/v1/messages')
    assert.equal(response.status, 200)
    assert.ok(received)
    const outbound = JSON.parse(received.body)
    const texts = outbound.system.map((block) => String(block.text || ''))
    const shape = JSON.stringify({
      system: texts.map((t) => t.slice(0, 60)),
      roles: outbound.messages.map((m) => m.role),
    })
    assert.match(texts[0], /^x-anthropic-billing-header: /, shape)
    assert.equal(texts[1], CRS_OFFICIAL_CLI_SYSTEM, shape)
    assert.ok(texts[2].startsWith(`${DEFAULT_AGENT_STANDING}\n${OFFICIAL_303_HARNESS}`), shape)
    assert.equal(
      texts.some((text) => text.includes(CRS_OFFICIAL_AGENT_PROMPT.slice(0, 80))),
      false,
      shape,
    )
    // claude-haiku-4-5 rejects mid-conversation role=system: the Environment must not reach the wire as a message.
    assert.equal(
      outbound.messages.some((message) => message.role === 'system'),
      false,
      shape,
    )
    assert.ok(
      texts.some((text) => text.includes('# Environment')),
      shape,
    )
    return { outbound, response }
  } finally {
    await new Promise((resolve) => kernel.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('API backend applies the global official_full persona setting', async () => {
  const { outbound } = await runOfficialFullApiFixture({
    input: {
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral', ttl: '5m', scope: 'turn' } }],
        },
      ],
    },
  })
  const control = outbound.messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .find((block) => block.text === 'hello')?.cache_control
  assert.equal(control?.scope, undefined)
  assert.equal(control?.ttl, '5m')
})

test('Anthropic API direct restores a rewritten tool name in its assembled response', async () => {
  const events = [
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'tool-api', name: 'mcp__read_file', input: { path: 'example.txt' } },
    },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } },
  ]
  const run = await runOfficialFullApiFixture({
    input: { tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }] },
    extraEvents: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
  })
  assert.equal(run.outbound.tools[0].name, 'mcp__read_file')
  assert.equal(run.response.body.content[0].name, 'read_file')
  assert.equal(run.response.body.content[0].id, 'tool-api')
})

/**
 * One API-backend hop against a local fake kernel, returning what reached it.
 * `endpoint` is merged into what the scheduler picks, so a test can set
 * `body_policy` the way an operator would (#1321).
 */
async function apiBackendHop({
  endpoint = {},
  body,
  reqHeaders = {},
  pick,
  routing,
  protocol = 'anthropic.messages',
  upstreamSse,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-body-policy-'))
  const routingFile = path.join(root, 'routing.json')
  const socketPath = path.join(root, 'run', 'api-kernel.sock')
  fs.mkdirSync(path.dirname(socketPath), { recursive: true })
  const compatibility = routing || {
    persona_preset: 'official_full',
    overlay_preset: 'off',
    agent_standing_presets: { official_full: true },
  }
  fs.writeFileSync(routingFile, JSON.stringify({ compatibility }))
  let received = null
  const kernel = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      received = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(upstreamSse ?? completeAnthropicSse())
    })
  })
  await new Promise((resolve, reject) => {
    kernel.once('error', reject)
    kernel.listen(socketPath, resolve)
  })
  const response = Object.assign(new EventEmitter(), { headersSent: false, write() {}, end() {} })
  const picks = []
  const finished = []
  const handler = createHandleProtocol({
    json: (_res, status, payload) => {
      response.status = status
      response.statusCode = status
      response.body = payload
      return payload
    },
    writeSSEHeaders() {},
    readBody: async () => body || { model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hello' }] },
    requireAuth: () => true,
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000 },
      paths: { data: root },
    },
    requestLog: {
      start: () => ({ request_id: 'api-body-policy-test' }),
      finish: (_ctx, extra) => finished.push(extra),
    },
    stickyRouter: {},
    accountQuota: {},
    apiKeyStore: { acquire: () => ({ ok: true }), release() {} },
    schedulerRuntime: createMockSchedulerRuntime(),
    apiScheduler: makeMockApiScheduler((...args) => {
      picks.push(args)
      const chosen = pick ? pick(picks.length) : endpoint
      return {
        ok: true,
        endpoint: {
          id: 'ep-test',
          kind: 'claude',
          protocol: 'anthropic',
          base_url: 'https://upstream.invalid',
          ...chosen,
        },
        upstream_model: 'claude-haiku-4-5',
        key: { id: 'key-test', api_key: 'secret' },
      }
    }),
    apiEndpointStore: {},
    stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
    routingConfigPath: routingFile,
    routingConfig: { compatibility, failover: {} },
    groupsRepo: { rateMultiplier: () => 1 },
  })
  const req = {
    method: 'POST',
    url: '/v1/messages',
    headers: { authorization: 'Bearer sk-vm-api', 'user-agent': 'test-client', ...reqHeaders },
    apiKeyKind: 'managed',
    apiKeyRecord: { category: 'api' },
    once() {},
    off() {},
  }
  try {
    await handler.handleProtocol(req, response, protocol, '/v1/messages')
    response.emit('finish')
    return { received, response, outbound: received ? JSON.parse(received.body) : null, picks, finished }
  } finally {
    await new Promise((resolve) => kernel.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
}

const CALLER_SYSTEM = 'CALLER_OWN_SYSTEM_MARKER'
const callerBody = () => ({
  model: 'claude-haiku-4-5',
  messages: [{ role: 'user', content: 'hello' }],
  system: CALLER_SYSTEM,
})

test('an endpoint on body_policy=caller forwards the caller body instead of the persona (#1321)', async () => {
  const { response, outbound } = await apiBackendHop({
    endpoint: { body_policy: 'caller' },
    body: callerBody(),
  })
  assert.equal(response.status, 200)
  assert.ok(outbound)
  const wire = JSON.stringify(outbound)
  assert.ok(wire.includes(CALLER_SYSTEM), 'the caller system must survive untouched')
  assert.equal(wire.includes(CRS_OFFICIAL_CLI_SYSTEM), false, 'no injected CLI identity')
  assert.equal(wire.includes(DEFAULT_AGENT_STANDING), false, 'no injected agent standing')
  assert.equal(wire.includes(OFFICIAL_303_HARNESS), false, 'no injected harness')
  assert.equal(wire.includes('x-anthropic-billing-header'), false, 'no injected billing block')
})

test('an endpoint without body_policy still applies the configured persona (#1321)', async () => {
  // Explicit: an absent policy is the historical path, not an accidental opt-in.
  const { response, outbound } = await apiBackendHop({ endpoint: {}, body: callerBody() })
  assert.equal(response.status, 200)
  const wire = JSON.stringify(outbound)
  assert.ok(wire.includes(CRS_OFFICIAL_CLI_SYSTEM), 'the persona identity is still injected')
  assert.ok(wire.includes('x-anthropic-billing-header'), 'the billing block is still injected')
})

test('a caller cannot turn on body_policy through headers or body (#1321)', async () => {
  const { outbound } = await apiBackendHop({
    endpoint: {},
    body: { ...callerBody(), body_policy: 'caller' },
    reqHeaders: { 'x-kin-body-policy': 'caller', 'anthropic-beta': 'body-policy=caller' },
  })
  const wire = JSON.stringify(outbound)
  assert.ok(wire.includes(CRS_OFFICIAL_CLI_SYSTEM), 'caller input must not opt the endpoint in')
  assert.ok(wire.includes('x-anthropic-billing-header'))
})

test('official_full keeps a third-party CC 2.1.337 role=system turn except its # Environment section', async () => {
  // Real 2.1.337 shape: hook context, language, date and tool notes share one block with # Environment.
  const turn = [
    'SessionStart hook additional context: HOOKCTX-4242',
    '# Environment\nYou have been invoked in the following environment: \n - Primary working directory: /tmp/kcs-caller-cwd\n - Platform: linux\n - Shell: bash',
    'You are powered by the model named Haiku 5.5. The exact model ID is claude-haiku-5-5.',
    '# Language\nAlways respond in Chinese.',
    '<total_tokens>15000000 tokens left</total_tokens>',
    'UserPromptSubmit hook additional context: UPSCTX-5353',
    "Today's date is 2026-12-12.",
    '# Advisor Tool\n\nYou have access to an `advisor` tool.',
  ].join('\n\n')
  const { response, outbound } = await apiBackendHop({
    body: {
      model: 'claude-haiku-4-5',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'ok?' }] },
        { role: 'system', content: [{ type: 'text', text: turn }], output_config: { effort: 'medium' } },
      ],
    },
  })
  assert.equal(response.status, 200)
  const shape = JSON.stringify(outbound.messages)
  assert.equal(
    outbound.messages.some((m) => m.role === 'system'),
    false,
    shape,
  )
  const userText = JSON.stringify(outbound.messages.filter((m) => m.role === 'user'))
  for (const kept of ['HOOKCTX-4242', 'UPSCTX-5353', '# Language', "Today's date is 2026-12-12.", '# Advisor Tool']) {
    assert.ok(userText.includes(kept), `${kept} must reach the user turn: ${shape}`)
  }
  assert.equal(JSON.stringify(outbound).includes('/tmp/kcs-caller-cwd'), false, 'caller # Environment is dropped')
})

test('OAuth cli-hop applies the resolved Protocol custom persona template', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-slot-persona-'))
  const routingFile = path.join(root, 'routing.json')
  const compatibility = {
    persona_preset: 'custom',
    persona_inject: 'rewrite',
    // e358143c: {{timezone}} renders only when the per-preset timezone switch is on.
    persona_timezone_presets: { custom: true },
    persona_templates: {
      custom: [{ id: 'custom', type: 'text', text: 'CUSTOM_PERSONA {{timezone}}' }],
    },
  }
  fs.writeFileSync(routingFile, JSON.stringify({ compatibility }))
  const vm = { id: 'vm-01', claude: { mode: 'oauth' } }
  const selected = {
    vmId: vm.id,
    accountId: 'account-1',
    vm,
    exec: {
      vmId: vm.id,
      vm,
      homeDir: path.join(root, 'home'),
      oauth: { account_uuid: 'account-1' },
      timezone: 'UTC',
      locale: 'en_US.UTF-8',
    },
  }
  let prepared = null
  const response = fakeResponse()
  const stats = { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 }
  const handler = createHandleProtocol({
    json: (_res, status, body) => {
      response.status = status
      response.body = body
      return body
    },
    writeSSEHeaders() {},
    readBody: async () => ({ model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hello' }] }),
    requireAuth: () => true,
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000, stream_idle_timeout_ms: 2000 },
      paths: { data: root, project: root },
    },
    requestLog: { start: () => ({ request_id: 'slot-persona-test' }), finish() {} },
    stickyRouter: { extractPoolKey: () => null, collectPoolKeys: () => [] },
    accountQuota: {},
    apiKeyStore: {},
    apiScheduler: {},
    apiEndpointStore: {},
    stats,
    routingConfigPath: routingFile,
    routingConfig: { compatibility, failover: {} },
    failoverRunner: {
      async run(opts) {
        prepared = await opts.applyAttempt(opts.canonicalBody, selected)
        return {
          ok: false,
          status: 503,
          body: { error: { type: 'server_error', code: 'upstream_error', message: 'test stop' } },
          headers: {},
        }
      },
    },
    groupsRepo: { rateMultiplier: () => 1 },
  })
  const req = {
    method: 'POST',
    url: '/v1/messages',
    headers: { authorization: 'Bearer master', 'user-agent': 'Go-http-client/2.0' },
    apiKeyKind: 'master',
    once() {},
    off() {},
  }

  try {
    await handler.handleProtocol(req, response, 'anthropic.messages', '/v1/messages')
    assert.equal(response.status, 429)
    assert.equal(response.body.error.message, '负载过高稍后重试')
    assert.ok(prepared?.body)
    // The rendered custom prompt plus billing survives without a second
    // official-system rebuild inserting an extra identity block.
    assert.equal(prepared.body.system.length, 2)
    assert.ok(prepared.body.system.some((block) => String(block.text || '').includes('CUSTOM_PERSONA UTC')))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('logs the session id actually sent upstream, not the caller one', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-outbound-session-'))
  const routingFile = path.join(root, 'routing.json')
  fs.writeFileSync(routingFile, JSON.stringify({ compatibility: {} }))
  const vm = { id: 'vm-01', claude: { mode: 'oauth' } }
  const selected = {
    vmId: vm.id,
    accountId: 'account-1',
    vm,
    exec: { vmId: vm.id, vm, homeDir: path.join(root, 'home'), oauth: { account_uuid: 'account-1' } },
  }
  let prepared = null
  let logged = null
  const response = { ...fakeResponse(), on: (event, fn) => event === 'finish' && (response.finish = fn) }
  const handler = createHandleProtocol({
    json: (_res, status, body) => {
      response.status = status
      return body
    },
    writeSSEHeaders() {},
    readBody: async () => ({
      model: 'claude-haiku-4-5',
      messages: [{ role: 'user', content: 'hello' }],
      metadata: { user_id: JSON.stringify({ device_id: 'caller-dev', session_id: 'caller-sess' }) },
    }),
    requireAuth: () => true,
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000, stream_idle_timeout_ms: 2000 },
      paths: { data: root, project: root },
    },
    requestLog: {
      start: () => ({ request_id: 'outbound-session-test', mode: 'normal' }),
      finish: (_ctx, extra) => {
        logged = extra
      },
    },
    stickyRouter: { extractPoolKey: () => null, collectPoolKeys: () => [] },
    accountQuota: {},
    apiKeyStore: {},
    apiScheduler: {},
    apiEndpointStore: {},
    stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
    routingConfigPath: routingFile,
    routingConfig: { compatibility: {}, failover: {} },
    failoverRunner: {
      async run(opts) {
        prepared = await opts.applyAttempt(opts.canonicalBody, selected)
        return { ok: false, status: 503, body: { error: { type: 'server_error', code: 'x', message: 'stop' } } }
      },
    },
    groupsRepo: { rateMultiplier: () => 1 },
  })
  const req = {
    method: 'POST',
    url: '/v1/messages',
    headers: { authorization: 'Bearer master', 'user-agent': 'claude-cli/2.1.241 (external, cli)' },
    apiKeyKind: 'master',
    once() {},
    off() {},
  }
  try {
    await handler.handleProtocol(req, response, 'anthropic.messages', '/v1/messages')
    response.finish?.()
    const sent = sessionIdFromOutboundBody(prepared.body) || prepared.meta.sessionId
    assert.ok(sent)
    assert.equal(logged.session_id, 'caller-sess')
    assert.equal(logged.outbound_session_id, sent)
    assert.notEqual(logged.outbound_session_id, 'caller-sess')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

for (const previousVm of [null, 'vm-01']) {
  test(`queued OAuth turns reuse the outbound session ${previousVm ? 'after a VM move' : 'on first bind'}`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-queued-session-'))
    const routingFile = path.join(root, 'routing.json')
    fs.writeFileSync(routingFile, JSON.stringify({ compatibility: {} }))
    const pg = await openTestDatabase()
    t.after(() => pg.close())
    const sticky = new StickyRouter({ db: pg.db, config: { sticky: { enabled: true } } })
    const key = sticky.canonicalSessionKey('queued-caller')
    if (previousVm) {
      sticky.bind(key, { accountId: 'account-1', vmId: previousVm, sessionId: 'previous-outbound' })
    }
    const vm = { id: 'vm-02', claude: { mode: 'oauth' } }
    const selected = {
      ok: true,
      vmId: vm.id,
      accountId: 'account-1',
      vm,
      exec: { vmId: vm.id, vm, homeDir: path.join(root, 'home'), oauth: { account_uuid: 'account-1' } },
    }
    const scheduler = { selectAndReserve: async () => selected, markSuccess() {} }
    const runner = new FailoverRunner({
      scheduler,
      schedulerRuntime: createFailoverMockSchedulerRuntime({ scheduler }),
      stickyRouter: sticky,
    })
    let releaseFirst
    let enteredFirst
    let enteredSecond
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve
    })
    const firstReady = new Promise((resolve) => {
      enteredFirst = resolve
    })
    const secondReady = new Promise((resolve) => {
      enteredSecond = resolve
    })
    t.after(() => {
      releaseFirst()
      fs.rmSync(root, { recursive: true, force: true })
    })
    const sent = []
    const logged = []
    let runs = 0
    let requests = 0
    const handler = createHandleProtocol({
      json: (res, status, body) => {
        res.status = status
        return body
      },
      writeSSEHeaders() {},
      readBody: async () => ({
        model: 'claude-haiku-4-5',
        stream: false,
        max_tokens: 32,
        messages: [
          { role: 'user', content: 'Continue this diagnostic conversation with the same device and session.' },
        ],
        metadata: { user_id: JSON.stringify({ device_id: 'queued-device', session_id: 'queued-caller' }) },
      }),
      requireAuth: () => true,
      cfg: {
        rewrite: { enabled: false },
        intercept: { rules: [] },
        distill: { enabled: false },
        limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000, stream_idle_timeout_ms: 2000 },
        paths: { data: path.join(root, 'data'), project: root },
      },
      requestLog: {
        start: () => ({ request_id: `queued-${++requests}`, mode: 'normal', t0: Date.now() }),
        finish: (_ctx, extra) => logged.push(extra.outbound_session_id),
      },
      stickyRouter: sticky,
      accountQuota: {},
      apiKeyStore: {},
      apiScheduler: {},
      apiEndpointStore: {},
      stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
      routingConfigPath: routingFile,
      routingConfig: { compatibility: {}, failover: {} },
      groupsRepo: { rateMultiplier: () => 1 },
      failoverRunner: {
        async run(opts) {
          const index = ++runs
          if (index === 2) enteredSecond()
          return runner.run({
            ...opts,
            applyAttempt: async (body, candidate, extra) => {
              if (index === 1) {
                enteredFirst()
                await firstGate
              }
              return opts.applyAttempt(body, candidate, { ...extra, attemptStartedAt: index * 1000 })
            },
            callAttempt: async ({ body }) => {
              sent.push(sessionIdFromOutboundBody(body))
              return {
                ok: true,
                status: 200,
                terminalState: 'verified',
                body: {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'text', text: 'continued' }],
                  stop_reason: 'end_turn',
                },
              }
            },
          })
        },
      },
    })
    async function invoke() {
      const res = {
        ...fakeResponse(),
        on: (event, fn) => {
          if (event === 'finish') res.finish = fn
        },
      }
      const req = {
        method: 'POST',
        url: '/v1/messages',
        headers: { authorization: 'Bearer master', 'user-agent': 'claude-cli/2.1.293 (external, cli)' },
        apiKeyKind: 'master',
        once() {},
        off() {},
      }
      await handler.handleProtocol(req, res, 'anthropic.messages', '/v1/messages')
      res.finish?.()
      assert.equal(res.status, 200)
    }
    const first = invoke()
    await firstReady
    const second = invoke()
    await secondReady
    releaseFirst()
    await Promise.all([first, second])
    await invoke()
    assert.notEqual(sent[0], 'queued-caller')
    assert.notEqual(sent[0], 'previous-outbound')
    assert.deepEqual(sent, [sent[0], sent[0], sent[0]])
    assert.deepEqual(logged, [sent[0], sent[0], sent[0]])
    if (!previousVm) assert.equal(sticky.resolve(key), null)
  })
}

async function runManagedKeyHop(root, result) {
  const routingFile = path.join(root, 'routing.json')
  fs.writeFileSync(routingFile, JSON.stringify({ compatibility: {} }))
  const vm = { id: 'vm-01', claude: { mode: 'oauth' } }
  const selected = {
    vmId: vm.id,
    accountId: 'account-1',
    vm,
    exec: { vmId: vm.id, vm, homeDir: path.join(root, 'home'), oauth: { account_uuid: 'account-1' } },
  }
  const charges = []
  const logged = []
  const response = { ...fakeResponse(), on: (event, fn) => event === 'finish' && (response.finish = fn) }
  const handler = createHandleProtocol({
    json: (_res, status, body) => {
      response.status = status
      return body
    },
    writeSSEHeaders() {},
    readBody: async () => ({ model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hello' }] }),
    requireAuth: () => true,
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000, stream_idle_timeout_ms: 2000 },
      paths: { data: root, project: root },
    },
    requestLog: { start: () => ({ request_id: 'key-billing', mode: 'normal' }), finish: (_c, row) => logged.push(row) },
    stickyRouter: { extractPoolKey: () => null, collectPoolKeys: () => [] },
    accountQuota: { ingestHeaders() {} },
    apiKeyStore: {
      acquire: () => ({ ok: true }),
      release() {},
      recordUsage: (key, usage, opts) => charges.push({ key, usage, opts }),
    },
    apiScheduler: {},
    apiEndpointStore: {},
    stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
    routingConfigPath: routingFile,
    routingConfig: { compatibility: {}, failover: {} },
    failoverRunner: {
      async run(opts) {
        await opts.applyAttempt(opts.canonicalBody, selected)
        return result
      },
    },
    groupsRepo: { rateMultiplier: () => 2 },
  })
  const req = {
    method: 'POST',
    url: '/v1/messages',
    headers: { authorization: 'Bearer sk-vm-x', 'user-agent': 'claude-cli/2.1.241 (external, cli)' },
    apiKeyKind: 'managed',
    apiKeyRecord: { id: 'key-1', group_id: 1 },
    once() {},
    off() {},
  }
  await handler.handleProtocol(req, response, 'anthropic.messages', '/v1/messages')
  response.finish?.()
  return { charges, logged }
}

test('a managed key is charged exactly once for a hop billed inline', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-key-inline-'))
  try {
    const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000 }
    const { charges, logged } = await runManagedKeyHop(root, {
      ok: false,
      status: 503,
      accountId: 'account-1',
      usage,
      body: { error: { type: 'server_error', code: 'x', message: 'stop' } },
    })
    assert.equal(charges.length, 1)
    assert.equal(charges[0].opts.rateMultiplier, 2)
    assert.equal(charges[0].opts.officialCost, logged[0].total_cost)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('native mixed TTL usage is billed from upstream buckets rather than the panel default', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-key-mixed-cache-'))
  try {
    const usage = {
      input_tokens: 1000,
      output_tokens: 200,
      cache_creation_input_tokens: 400,
      cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 300 },
    }
    const { charges, logged } = await runManagedKeyHop(root, {
      ok: false,
      status: 503,
      accountId: 'account-1',
      usage,
      body: { error: { type: 'server_error', code: 'x', message: 'stop' } },
    })
    assert.deepEqual(logged[0].usage.cache_creation, usage.cache_creation)
    assert.deepEqual(charges[0].usage.cache_creation, usage.cache_creation)
    // Haiku 4.5 writes: 100 × $1.25/M + 300 × $2/M, not 400 × $2/M.
    assert.ok(Math.abs(logged[0].cache_creation_cost - 0.000725) < 1e-12)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('OpenAI chat carrying claude-opus-4-8 uses the Claude pool', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-opus-platform-'))
  const routingFile = path.join(root, 'routing.json')
  fs.writeFileSync(routingFile, JSON.stringify({ compatibility: { persona_preset: 'zero' } }))
  let poolCalls = 0
  let requestedModel = null
  const response = fakeResponse()
  const handler = createHandleProtocol({
    json: (_res, status, body) => {
      response.status = status
      response.body = body
      return body
    },
    writeSSEHeaders() {},
    readBody: async () => ({
      model: 'claude-opus-4-8',
      stream: false,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hello' }],
    }),
    requireAuth: () => true,
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000, stream_idle_timeout_ms: 2000 },
      paths: { data: root, project: root },
    },
    requestLog: { start: () => ({ request_id: 'opus-platform-test' }), finish() {} },
    stickyRouter: { extractPoolKey: () => 'opus-session', collectPoolKeys: () => ['opus-session'] },
    accountQuota: {},
    apiKeyStore: {},
    apiScheduler: {},
    apiEndpointStore: {},
    stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
    routingConfigPath: routingFile,
    routingConfig: { compatibility: { persona_preset: 'zero' }, failover: {} },
    failoverRunner: {
      async run(opts) {
        poolCalls += 1
        requestedModel = opts.model
        return {
          ok: false,
          status: 503,
          body: { error: { type: 'server_error', code: 'pool_probe', message: 'Claude pool selected' } },
          headers: {},
        }
      },
    },
    groupsRepo: { rateMultiplier: () => 1 },
  })
  const req = {
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: 'Bearer master', 'user-agent': 'OpenAI/Node' },
    apiKeyKind: 'master',
    once() {},
    off() {},
  }

  try {
    await handler.handleProtocol(req, response, 'openai.chat', '/v1/chat/completions')
    assert.equal(poolCalls, 1)
    assert.equal(requestedModel, 'claude-opus-4-8')
    assert.equal(response.status, 429)
    assert.equal(response.body.error.code, 'pool_probe')
    assert.equal(response.body.error.message, '负载过高稍后重试')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function companionHaikuBody(sessionId, deviceId = 'device-probe') {
  return {
    model: 'claude-haiku-4-5',
    stream: false,
    max_tokens: 64,
    tools: [],
    system: [
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.280.e2f; cch=test' },
      { type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." },
    ],
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'Compress into one routing hint of at most 12 words: WHEN to use; WHEN NOT' }],
      },
    ],
    metadata: { user_id: JSON.stringify({ device_id: deviceId, session_id: sessionId }) },
  }
}

function protocolHarness({ body, stickyRouter, failoverRunner, apiKeyRecord = null, headers = {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-protocol-seat-'))
  const routingFile = path.join(root, 'routing.json')
  fs.writeFileSync(routingFile, JSON.stringify({ compatibility: { persona_preset: 'zero' } }))
  const response = fakeResponse()
  const stats = { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 }
  const apiKeyCalls = { acquire: 0, release: 0 }
  const authCalls = { count: 0 }
  const handler = createHandleProtocol({
    json: (_res, status, payload) => {
      response.status = status
      response.body = payload
      return payload
    },
    writeSSEHeaders() {},
    readBody: async () => body,
    requireAuth: () => {
      authCalls.count += 1
      return true
    },
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000, stream_idle_timeout_ms: 2000 },
      paths: { data: root, project: root },
    },
    requestLog: { start: () => ({ request_id: 'seat-probe-test' }), finish() {} },
    stickyRouter,
    accountQuota: {},
    apiKeyStore: {
      acquire: () => {
        apiKeyCalls.acquire += 1
        return { ok: true }
      },
      release: () => {
        apiKeyCalls.release += 1
      },
    },
    apiScheduler: {},
    apiEndpointStore: {},
    stats,
    routingConfigPath: routingFile,
    routingConfig: { compatibility: { persona_preset: 'zero' }, failover: {} },
    failoverRunner,
    groupsRepo: { rateMultiplier: () => 1 },
  })
  const req = {
    method: 'POST',
    url: '/v1/messages',
    headers: { authorization: 'Bearer test', 'user-agent': 'Go-http-client/2.0', ...headers },
    apiKeyKind: apiKeyRecord ? 'managed' : 'master',
    apiKeyRecord,
    once() {},
    off() {},
  }
  return { root, handler, req, response, stats, apiKeyCalls, authCalls }
}

test('companion Haiku probe clears session sticky and skips session seat', async () => {
  let runOpts = null
  const stickyCalls = { extract: 0, collect: 0, device: 0 }
  const stickyRouter = {
    extractPoolKey: () => {
      stickyCalls.extract += 1
      return 'session-key'
    },
    collectPoolKeys: () => {
      stickyCalls.collect += 1
      return ['session-key']
    },
    canonicalDeviceKey: (deviceId) => {
      stickyCalls.device += 1
      return `dev2:${deviceId}`
    },
  }
  const harness = protocolHarness({
    body: companionHaikuBody('probe-session', 'probe-device'),
    stickyRouter,
    apiKeyRecord: { id: 'managed-key-1', group_id: 1 },
    failoverRunner: {
      async run(opts) {
        runOpts = opts
        return {
          ok: false,
          status: 503,
          body: { error: { type: 'server_error', code: 'probe_stop', message: 'stop' } },
          headers: {},
        }
      },
    },
  })
  try {
    await harness.handler.handleProtocol(harness.req, harness.response, 'anthropic.messages', '/v1/messages')
    assert.equal(harness.authCalls.count, 1)
    assert.equal(harness.apiKeyCalls.acquire, 1)
    assert.equal(harness.apiKeyCalls.release, 1)
    assert.equal(stickyCalls.extract, 1)
    assert.equal(stickyCalls.collect, 1)
    assert.equal(stickyCalls.device, 1)
    assert.equal(runOpts.stickyKey, null)
    assert.deepEqual(runOpts.stickyKeys, [])
    assert.equal(runOpts.skipSessionSeat, true)
    assert.equal(runOpts.stickyDeviceId, 'probe-device')
    assert.equal(runOpts.deviceKey, 'dev2:probe-device')
    assert.equal(harness.response.status, 429)
    assert.equal(harness.response.body.error.message, '负载过高稍后重试')
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true })
  }
})

test('ordinary Haiku with tools keeps session sticky and session seat', async () => {
  let runOpts = null
  const body = {
    ...companionHaikuBody('normal-session', 'normal-device'),
    tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
  }
  const harness = protocolHarness({
    body,
    stickyRouter: {
      extractPoolKey: () => 'normal-sticky',
      collectPoolKeys: () => ['normal-sticky'],
      canonicalDeviceKey: (deviceId) => `dev2:${deviceId}`,
    },
    failoverRunner: {
      async run(opts) {
        runOpts = opts
        return {
          ok: false,
          status: 503,
          body: { error: { type: 'server_error', code: 'normal_stop', message: 'stop' } },
          headers: {},
        }
      },
    },
  })
  try {
    await harness.handler.handleProtocol(harness.req, harness.response, 'anthropic.messages', '/v1/messages')
    assert.equal(runOpts.stickyKey, 'normal-sticky')
    assert.deepEqual(runOpts.stickyKeys, ['normal-sticky'])
    assert.equal(runOpts.skipSessionSeat, false)
    assert.equal(runOpts.deviceKey, 'dev2:normal-device')
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true })
  }
})

async function captureRunOpts({ body, stickyRouter, apiKeyRecord, headers }) {
  let runOpts = null
  const harness = protocolHarness({
    body,
    stickyRouter,
    apiKeyRecord,
    headers,
    failoverRunner: {
      async run(opts) {
        runOpts = opts
        return {
          ok: false,
          status: 503,
          body: { error: { type: 'server_error', code: 'identity_stop', message: 'stop' } },
          headers: {},
        }
      },
    },
  })
  try {
    await harness.handler.handleProtocol(harness.req, harness.response, 'anthropic.messages', '/v1/messages')
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true })
  }
  return runOpts
}

function sessionBody(userId, extra = {}) {
  return {
    model: 'claude-sonnet-4-5',
    stream: false,
    max_tokens: 64,
    messages: [{ role: 'user', content: 'hello' }],
    metadata: { user_id: typeof userId === 'string' ? userId : JSON.stringify(userId) },
    ...extra,
  }
}

async function realStickyRouter(t) {
  const pg = await openTestDatabase()
  t.after(() => pg.close())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-identity-sticky-'))
  return { dir, router: new StickyRouter({ db: pg.db, config: { sticky: { enabled: true, ttl_seconds: 600 } } }) }
}

test('inbound session and device keys match across API keys at the protocol entry', async (t) => {
  const { dir, router } = await realStickyRouter(t)
  try {
    const body = sessionBody({ device_id: 'dev-cross', account_uuid: 'acct-a', session_id: 'sess-cross' })
    const a = await captureRunOpts({ body, stickyRouter: router, apiKeyRecord: { id: 'key-a', group_id: 1 } })
    const b = await captureRunOpts({
      body: sessionBody({ device_id: 'dev-cross', account_uuid: 'acct-b', session_id: 'sess-cross' }),
      stickyRouter: router,
      apiKeyRecord: { id: 'key-b', group_id: 1 },
    })
    assert.equal(a.stickyKey, 'sess:sess-cross')
    assert.equal(b.stickyKey, a.stickyKey)
    assert.deepEqual(b.stickyKeys, [a.stickyKey])
    assert.equal(a.deviceKey, 'dev2:dev-cross')
    assert.equal(b.deviceKey, a.deviceKey)
    for (const opts of [a, b]) {
      for (const key of [opts.stickyKey, ...opts.stickyKeys, opts.deviceKey, opts.familyKey]) {
        assert.doesNotMatch(String(key), /key-a|key-b|^k|:k/)
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the protocol entry seats each client session, even on the same device', async (t) => {
  const { dir, router } = await realStickyRouter(t)
  try {
    const turn = {
      messages: [{ role: 'user', content: 'please refactor the scheduler module and explain every single change' }],
    }
    const a = await captureRunOpts({
      body: sessionBody({ device_id: 'dev-seat', session_id: 'sess-seat' }, turn),
      stickyRouter: router,
      apiKeyRecord: { id: 'key-a', group_id: 1 },
    })
    const b = await captureRunOpts({
      body: sessionBody({ device_id: 'dev-seat', session_id: 'sess-other' }, turn),
      stickyRouter: router,
      apiKeyRecord: { id: 'key-b', group_id: 1 },
    })
    assert.equal(a.skipSessionSeat, false)
    assert.equal(a.seatKey, 'seat:sess:sess-seat')
    assert.equal(b.seatKey, 'seat:sess:sess-other')
    assert.notEqual(b.seatKey, a.seatKey)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('shared API key keeps different devices apart at the protocol entry', async (t) => {
  const { dir, router } = await realStickyRouter(t)
  try {
    const apiKeyRecord = { id: 'shared-key', group_id: 1 }
    const a = await captureRunOpts({
      body: sessionBody({ device_id: 'dev-one', session_id: 'sess-one' }),
      stickyRouter: router,
      apiKeyRecord,
    })
    const b = await captureRunOpts({
      body: sessionBody({ device_id: 'dev-two', session_id: 'sess-two' }),
      stickyRouter: router,
      apiKeyRecord,
    })
    assert.notEqual(a.stickyKey, b.stickyKey)
    assert.notEqual(a.deviceKey, b.deviceKey)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('explicit body device_id is the fallback when metadata has no device', async (t) => {
  const { dir, router } = await realStickyRouter(t)
  try {
    const opts = await captureRunOpts({
      body: sessionBody({ session_id: 'sess-fallback' }, { device_id: 'dev-explicit' }),
      stickyRouter: router,
      apiKeyRecord: { id: 'key-fallback', group_id: 1 },
    })
    assert.equal(opts.stickyKey, 'sess:sess-fallback')
    assert.equal(opts.stickyDeviceId, 'dev-explicit')
    assert.equal(opts.deviceKey, 'dev2:dev-explicit')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('trusted session id derives canonical key across API keys without mutating legacy StickyRouter', async (t) => {
  const { dir, router } = await realStickyRouter(t)
  try {
    const apiKeyRecord = { id: 'key-old', group_id: 1 }
    const legacyKey = 'p:anthropic:kkey-old:sess-legacy'
    router.bind(legacyKey, { accountId: 'acc-legacy', vmId: 'vm-legacy', sessionId: 'out-legacy', slotIndex: 1 })
    const opts = await captureRunOpts({
      body: sessionBody({ device_id: 'dev-legacy', session_id: 'sess-legacy' }),
      stickyRouter: router,
      apiKeyRecord,
    })
    assert.equal(opts.stickyKey, 'sess:sess-legacy')
    assert.deepEqual(opts.stickyKeys, ['sess:sess-legacy'])
    assert.equal(router.resolve('sess:sess-legacy'), null)
    assert.equal(router.resolve(legacyKey).vmId, 'vm-legacy')

    // A different API key reaches the same canonical session key without JS sticky migration.
    const other = await captureRunOpts({
      body: sessionBody({ device_id: 'dev-legacy', session_id: 'sess-legacy' }),
      stickyRouter: router,
      apiKeyRecord: { id: 'key-new', group_id: 1 },
    })
    assert.equal(other.stickyKey, 'sess:sess-legacy')
    assert.deepEqual(other.stickyKeys, ['sess:sess-legacy'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('parent and child family key is shared canonically across API keys with Rust owning affinity', async (t) => {
  const { dir, router } = await realStickyRouter(t)
  try {
    const parent = await captureRunOpts({
      body: sessionBody({ device_id: 'dev-fam', session_id: 'parent-sess' }),
      stickyRouter: router,
      apiKeyRecord: { id: 'key-p', group_id: 1 },
    })
    const child = await captureRunOpts({
      body: sessionBody({ device_id: 'dev-fam', session_id: 'child-sess', parent_session_id: 'parent-sess' }),
      stickyRouter: router,
      apiKeyRecord: { id: 'key-c', group_id: 1 },
    })
    assert.equal(parent.familyKey, 'family2:parent-sess')
    assert.equal(child.familyKey, parent.familyKey)
    assert.equal(parent.familyVmId, null)
    assert.equal(child.familyVmId, null)
    assert.notEqual(child.stickyKey, parent.stickyKey)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Claude Code sub-agent hops run as child sessions of the main session', async (t) => {
  const { dir, router } = await realStickyRouter(t)
  try {
    const apiKeyRecord = { id: 'key-cc', group_id: 1 }
    const body = sessionBody({ device_id: 'dev-cc', session_id: 'main-sess' })
    const main = await captureRunOpts({ body, stickyRouter: router, apiKeyRecord })
    const agentHop = (agentId, parentAgentId) =>
      captureRunOpts({
        body,
        stickyRouter: router,
        apiKeyRecord,
        headers: {
          'x-claude-code-session-id': 'main-sess',
          'x-claude-code-agent-id': agentId,
          ...(parentAgentId ? { 'x-claude-code-parent-agent-id': parentAgentId } : {}),
        },
      })
    const a = await agentHop('agent-a')
    const aAgain = await agentHop('agent-a')
    const b = await agentHop('agent-b')
    const nested = await agentHop('agent-c', 'agent-a')

    assert.equal(main.stickyKey, 'sess:main-sess')
    // A one-shot short turn ('hello') holds no seat even with a device id.
    assert.equal(main.skipSessionSeat, true)
    assert.equal(main.seatKey, null)
    // Each agent queues on its own session, never behind the main one.
    const keys = [main.stickyKey, a.stickyKey, b.stickyKey, nested.stickyKey]
    assert.equal(new Set(keys).size, keys.length)
    assert.equal(aAgain.stickyKey, a.stickyKey)
    assert.deepEqual(a.stickyKeys, [a.stickyKey])
    for (const child of [a, b, nested]) {
      assert.match(child.stickyKey, /^sess:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      assert.equal(child.familyKey, 'family2:main-sess')
      assert.equal(child.familyVmId, null)
      assert.equal(child.deviceKey, main.deviceKey)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('request without trusted session id keeps the legacy scoped sticky key', async (t) => {
  const { dir, router } = await realStickyRouter(t)
  try {
    const body = {
      model: 'claude-sonnet-4-5',
      stream: false,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'no identity here' }],
    }
    const opts = await captureRunOpts({ body, stickyRouter: router, apiKeyRecord: { id: 'key-anon', group_id: 1 } })
    assert.match(String(opts.stickyKey), /^p:anthropic:kkey-anon:ch:/)
    assert.equal(opts.deviceKey, null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('one-shot test call skips the session seat but keeps its sticky key', async (t) => {
  const { dir, router } = await realStickyRouter(t)
  try {
    const probe = await captureRunOpts({
      body: sessionBody({ device_id: 'dev-probe', session_id: 'sess-probe' }, { max_tokens: 1024 }),
      stickyRouter: router,
    })
    assert.equal(probe.skipSessionSeat, true)
    assert.equal(probe.stickyKey, 'sess:sess-probe')
    const turn = await captureRunOpts({
      body: sessionBody(
        { device_id: 'dev-probe', session_id: 'sess-probe' },
        {
          messages: [
            { role: 'user', content: 'hello' },
            { role: 'assistant', content: 'hi' },
            { role: 'user', content: 'go on' },
          ],
        },
      ),
      stickyRouter: router,
    })
    assert.equal(turn.skipSessionSeat, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('session side-call skips the session seat only mid-conversation; first turns keep it', async (t) => {
  const { dir, router } = await realStickyRouter(t)
  const ccSystem = [
    { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.325.4eb; cc_entrypoint=cli' },
    { type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." },
  ]
  const sideBody = (session) =>
    sessionBody(
      { device_id: 'dev-side', session_id: session },
      {
        max_tokens: 64,
        system: ccSystem,
        // Text sits between the one-shot probe cap (64) and the side-call cap
        // (200) so ONLY the new isSessionSideCall branch matches it.
        messages: [{ role: 'user', content: 'Generate a concise but descriptive title for the current work session' }],
      },
    )
  try {
    // Accepted boundary (review finding): a CC first turn matches the side-call
    // shape and goes seatless too. The cost is bounded — turn 2 re-establishes
    // the pin on commit, so only the hop-1 cache continuation is lost. The cap
    // (120) keeps real opening prompts above the threshold.
    const first = await captureRunOpts({ body: sideBody('sess-fresh'), stickyRouter: router })
    assert.equal(first.skipSessionSeat, true)
    // A real follow-up turn carries the tool_result of the previous turn and
    // must never be misjudged as a side-call.
    const turn = await captureRunOpts({
      body: sessionBody(
        { device_id: 'dev-side', session_id: 'pinned' },
        {
          system: ccSystem,
          messages: [
            { role: 'user', content: 'run it' },
            {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
            },
          ],
        },
      ),
      stickyRouter: router,
    })
    assert.equal(turn.skipSessionSeat, false)
    // A plain single-turn user message without the CC preamble keeps the seat
    // (short enough to dodge isShortProbeRequest, too long for a side-call).
    const person = await captureRunOpts({
      body: sessionBody(
        { device_id: 'dev-side', session_id: 'pinned' },
        {
          max_tokens: 64,
          messages: [{ role: 'user', content: 'please refactor the scheduler module and explain every single change' }],
        },
      ),
      stickyRouter: router,
    })
    assert.equal(person.skipSessionSeat, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('side-call hops carry no familyKey so a spilled failure cannot evict the family', async (t) => {
  const { dir, router } = await realStickyRouter(t)
  const ccSystem = [
    { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.325.4eb; cc_entrypoint=cli' },
    { type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." },
  ]
  try {
    // Same trusted parent_session_id as a real CC side-call would carry: the
    // hop must still go seatless with familyKey nulled (review follow-up to
    // #2545/#2579: only isSessionSideCall decides, the family binding of the
    // main conversation must not follow a request that may spill anywhere).
    const side = await captureRunOpts({
      body: sessionBody(
        { device_id: 'dev-fam-side', session_id: 'sess-fam-side', parent_session_id: 'parent-fam' },
        {
          max_tokens: 64,
          system: ccSystem,
          messages: [
            { role: 'user', content: 'Generate a concise but descriptive title for the current work session' },
          ],
        },
      ),
      stickyRouter: router,
    })
    assert.equal(side.skipSessionSeat, true)
    assert.equal(side.familyKey, null)
    // The same conversation's real turns keep the family key.
    const turn = await captureRunOpts({
      body: sessionBody(
        { device_id: 'dev-fam-side', session_id: 'sess-fam-side', parent_session_id: 'parent-fam' },
        {
          system: ccSystem,
          messages: [
            { role: 'user', content: 'run it' },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
          ],
        },
      ),
      stickyRouter: router,
    })
    assert.equal(turn.skipSessionSeat, false)
    assert.equal(turn.familyKey, 'family2:parent-fam')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Responses API backend keeps parallel done-only tools in one stream state', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-tools-'))
  const socket = path.join(root, 'run', 'api-kernel.sock')
  fs.mkdirSync(path.dirname(socket), { recursive: true })
  const items = [0, 1].map((index) => ({
    type: 'function_call',
    id: `fc_${index}`,
    call_id: `call_${index}`,
    name: 'edit',
    arguments: JSON.stringify({ path: `${index}.txt` }),
  }))
  const events = [
    ...items.map((item, index) => ({
      type: 'response.output_item.added',
      output_index: index,
      item: { ...item, arguments: '' },
    })),
    ...items.map((item, index) => ({
      type: 'response.function_call_arguments.done',
      output_index: index,
      item_id: item.id,
      arguments: item.arguments,
    })),
    { type: 'response.completed', response: { output: items } },
  ]
  const kernel = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n')
    })
  })
  await new Promise((resolve) => kernel.listen(socket, resolve))
  let wire = ''
  const res = {
    headersSent: false,
    write: (chunk) => {
      wire += chunk
    },
  }
  try {
    const result = await runApiInference({
      cfg: { paths: { data: root } },
      res,
      protocol: 'openai.chat',
      clientStream: true,
      deliveryMode: 'verified',
      convertedBody: { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'edit' }] },
      inbound: {},
      converters: {
        writeSSEHeaders: () => {
          res.headersSent = true
        },
      },
      picked: {
          ok: true,
          endpoint: { id: 'ep', kind: 'openai', protocol: 'openai', base_url: 'https://fixture.invalid' },
          key: { id: 'key', api_key: 'fixture' },
          upstream_model: 'gpt-5.4',
      },
    })
    assert.equal(result.ok, true)
    const chunks = wire
      .split('\n\n')
      .filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice(6)))
    const calls = chunks.flatMap((chunk) => chunk.choices[0].delta.tool_calls || [])
    for (let index = 0; index < items.length; index++) {
      const tool = calls.filter((call) => call.index === index)
      assert.equal(tool.find((call) => call.id)?.id, items[index].call_id)
      assert.deepEqual(JSON.parse(tool.map((call) => call.function?.arguments || '').join('')), {
        path: `${index}.txt`,
      })
    }
    assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls')
    assert.equal(wire.split('data: [DONE]').length - 1, 1)
  } finally {
    kernel.closeAllConnections()
    await new Promise((resolve) => kernel.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('API Anthropic non-stream rejects message_start without message_stop', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-incomplete-'))
  const socket = path.join(root, 'run', 'api-kernel.sock')
  fs.mkdirSync(path.dirname(socket), { recursive: true })
  const kernel = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(messageStart())
    })
  })
  await new Promise((resolve) => kernel.listen(socket, resolve))
  try {
    const result = await runApiInference({
      cfg: { paths: { data: root } },
      res: { headersSent: false, write: () => {} },
      protocol: 'anthropic.messages',
      clientStream: false,
      deliveryMode: 'verified',
      convertedBody: { model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hi' }] },
      inbound: {},
      converters: { createClaudeMessageAssembler, applyClaudeSSELineToMessage },
      picked: {
          ok: true,
          endpoint: { id: 'ep', kind: 'claude', protocol: 'anthropic', base_url: 'https://fixture.invalid' },
          key: { id: 'key', api_key: 'fixture' },
          upstream_model: 'claude-haiku-4-5',
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.terminalState, 'incomplete')
    assert.equal(result.sawMessageStop, false)
    assert.equal(result.body?.type, 'message')
  } finally {
    kernel.closeAllConnections()
    await new Promise((resolve) => kernel.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('API Anthropic non-stream rejects stop_reason and text without message_stop', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-delta-no-stop-'))
  const socket = path.join(root, 'run', 'api-kernel.sock')
  fs.mkdirSync(path.dirname(socket), { recursive: true })
  const kernel = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const events = [
        {
          type: 'message_start',
          message: { type: 'message', role: 'assistant', content: [], model: 'claude-haiku-4-5' },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 1 },
        },
      ]
      res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
    })
  })
  await new Promise((resolve) => kernel.listen(socket, resolve))
  try {
    const result = await runApiInference({
      cfg: { paths: { data: root } },
      res: { headersSent: false, write: () => {} },
      protocol: 'anthropic.messages',
      clientStream: false,
      deliveryMode: 'verified',
      convertedBody: { model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hi' }] },
      inbound: {},
      converters: { createClaudeMessageAssembler, applyClaudeSSELineToMessage },
      picked: {
          ok: true,
          endpoint: { id: 'ep', kind: 'claude', protocol: 'anthropic', base_url: 'https://fixture.invalid' },
          key: { id: 'key', api_key: 'fixture' },
          upstream_model: 'claude-haiku-4-5',
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.terminalState, 'incomplete')
    assert.equal(result.sawMessageStop, false)
    assert.equal(result.body?.content?.[0]?.text, 'hello')
  } finally {
    kernel.closeAllConnections()
    await new Promise((resolve) => kernel.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('API Anthropic non-stream accepts message_stop as terminal', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-complete-'))
  const socket = path.join(root, 'run', 'api-kernel.sock')
  fs.mkdirSync(path.dirname(socket), { recursive: true })
  const kernel = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(completeAnthropicSse())
    })
  })
  await new Promise((resolve) => kernel.listen(socket, resolve))
  try {
    const result = await runApiInference({
      cfg: { paths: { data: root } },
      res: { headersSent: false, write: () => {} },
      protocol: 'anthropic.messages',
      clientStream: false,
      deliveryMode: 'verified',
      convertedBody: { model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hi' }] },
      inbound: {},
      converters: { createClaudeMessageAssembler, applyClaudeSSELineToMessage },
      picked: {
          ok: true,
          endpoint: { id: 'ep', kind: 'claude', protocol: 'anthropic', base_url: 'https://fixture.invalid' },
          key: { id: 'key', api_key: 'fixture' },
          upstream_model: 'claude-haiku-4-5',
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.terminalState, 'verified')
    assert.equal(result.sawMessageStop, true)
    assert.equal(result.body?.type, 'message')
  } finally {
    kernel.closeAllConnections()
    await new Promise((resolve) => kernel.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('API backend non-stream maps incomplete assistant hops to incomplete_response', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-incomplete-http-'))
  const routingFile = path.join(root, 'routing.json')
  const socketPath = path.join(root, 'run', 'api-kernel.sock')
  fs.mkdirSync(path.dirname(socketPath), { recursive: true })
  fs.writeFileSync(routingFile, JSON.stringify({ compatibility: { persona_preset: 'zero' } }))
  const kernel = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(messageStart())
    })
  })
  await new Promise((resolve) => kernel.listen(socketPath, resolve))
  const response = fakeResponse()
  const handler = createHandleProtocol({
    json: (_res, status, body) => {
      response.status = status
      response.body = body
      return body
    },
    writeSSEHeaders() {},
    readBody: async () => ({
      model: 'claude-haiku-4-5',
      stream: false,
      max_tokens: 32,
      messages: [{ role: 'user', content: 'hello' }],
    }),
    requireAuth: () => true,
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000 },
      paths: { data: root },
    },
    requestLog: { start: () => ({ request_id: 'api-incomplete-test' }), finish() {} },
    stickyRouter: {},
    accountQuota: {},
    apiKeyStore: { acquire: () => ({ ok: true }), release() {} },
    schedulerRuntime: createMockSchedulerRuntime(),
    apiScheduler: makeMockApiScheduler(() => ({
      ok: true,
      endpoint: { id: 'ep-test', kind: 'claude', protocol: 'anthropic', base_url: 'https://upstream.invalid' },
      upstream_model: 'claude-haiku-4-5',
      key: { id: 'key-test', api_key: 'secret' },
    })),
    apiEndpointStore: {},
    stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
    routingConfigPath: routingFile,
    routingConfig: { compatibility: { persona_preset: 'zero' }, failover: {} },
    groupsRepo: { rateMultiplier: () => 1 },
  })
  const req = {
    method: 'POST',
    url: '/v1/messages',
    headers: { authorization: 'Bearer sk-vm-api', 'user-agent': 'test-client' },
    apiKeyKind: 'managed',
    apiKeyRecord: { category: 'api' },
    once() {},
    off() {},
  }
  try {
    await handler.handleProtocol(req, response, 'anthropic.messages', '/v1/messages')
    assert.equal(response.status, 502)
    assert.equal(response.body.error.code, 'incomplete_response')
  } finally {
    await new Promise((resolve) => kernel.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Responses API backend returns 502 for conflicting tool arguments when the client is not streaming', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-tools-ns-'))
  const socket = path.join(root, 'run', 'api-kernel.sock')
  fs.mkdirSync(path.dirname(socket), { recursive: true })
  const events = [
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: 'fc_0', call_id: 'call_0', name: 'edit', arguments: '' },
    },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_0', delta: '{"path":"a' },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_0', arguments: '{"path":"b.txt"}' },
    { type: 'response.completed', response: { output: [] } },
  ]
  const kernel = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n')
    })
  })
  await new Promise((resolve) => kernel.listen(socket, resolve))
  try {
    const result = await runApiInference({
      cfg: { paths: { data: root } },
      res: { headersSent: false, write: () => {} },
      protocol: 'anthropic.messages',
      clientStream: false,
      deliveryMode: 'verified',
      convertedBody: { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'edit' }] },
      inbound: {},
      converters: { writeSSEHeaders: () => {} },
      picked: {
          ok: true,
          endpoint: { id: 'ep', kind: 'openai', protocol: 'openai', base_url: 'https://fixture.invalid' },
          key: { id: 'key', api_key: 'fixture' },
          upstream_model: 'gpt-5.4',
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 502)
    assert.equal(result.body.error.code, 'tool_arguments_mismatch')
  } finally {
    kernel.closeAllConnections()
    await new Promise((resolve) => kernel.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
})
test('OpenAI Responses lifecycle metadata does not commit downstream output', () => {
  for (const type of [
    'response.created',
    'response.queued',
    'response.in_progress',
    'response.metadata',
    'keepalive',
  ]) {
    assert.equal(isOpenAIResponsesCommitEvent({ type }), false, type)
  }
  assert.equal(isOpenAIResponsesCommitEvent({ type: 'error', error: { code: 'server_is_overloaded' } }), false)
  assert.equal(isOpenAIResponsesCommitEvent({ type: 'response.failed' }), false)
  assert.equal(
    isOpenAIResponsesCommitEvent({ type: 'response.output_item.added', item: { type: 'reasoning', summary: [] } }),
    false,
  )
  assert.equal(isOpenAIResponsesCommitEvent({ type: 'response.output_text.delta', delta: 'hello' }), true)
})

async function runOpenAIResponsesFixture(events) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-openai-metadata-'))
  const socket = path.join(root, 'run', 'api-kernel.sock')
  fs.mkdirSync(path.dirname(socket), { recursive: true })
  const kernel = http.createServer((req, response) => {
    req.resume()
    req.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n')
    })
  })
  await new Promise((resolve) => kernel.listen(socket, resolve))
  let wire = ''
  const res = {
    headersSent: false,
    write(chunk) {
      wire += chunk
    },
  }
  try {
    const result = await runApiInference({
      cfg: { paths: { data: root } },
      res,
      protocol: 'openai.responses',
      clientStream: true,
      deliveryMode: 'verified',
      convertedBody: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'hello' }] },
      inbound: {},
      converters: {
        writeSSEHeaders: () => {
          res.headersSent = true
        },
      },
      picked: {
          ok: true,
          endpoint: { id: 'ep', kind: 'openai', protocol: 'openai', base_url: 'https://fixture.invalid' },
          key: { id: 'key', api_key: 'fixture' },
          upstream_model: 'gpt-5.4',
      },
    })
    return { result, wire, headersSent: res.headersSent }
  } finally {
    kernel.closeAllConnections()
    await new Promise((resolve) => kernel.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
}

unixTest('API OpenAI metadata followed by overload remains uncommitted for failover', async () => {
  const run = await runOpenAIResponsesFixture([
    { type: 'response.created', response: { id: 'resp_meta' } },
    { type: 'response.queued', response: { id: 'resp_meta' } },
    { type: 'response.metadata', response: { id: 'resp_meta' } },
    { type: 'error', error: { type: 'server_error', code: 'server_is_overloaded', status: 503, message: 'busy' } },
    {
      type: 'response.failed',
      response: { error: { type: 'server_error', code: 'server_is_overloaded', status: 503, message: 'busy' } },
    },
  ])
  assert.equal(run.result.ok, false)
  assert.equal(run.result.status, 503)
  assert.equal(run.result.committed, false)
  assert.equal(run.headersSent, false)
  assert.equal(run.wire, '')
})

unixTest('API OpenAI flushes buffered metadata with the first real output', async () => {
  const run = await runOpenAIResponsesFixture([
    { type: 'response.created', response: { id: 'resp_ok' } },
    { type: 'response.queued', response: { id: 'resp_ok' } },
    { type: 'response.output_text.delta', delta: 'hello' },
    { type: 'response.completed', response: { id: 'resp_ok', output: [] } },
  ])
  assert.equal(run.result.ok, true)
  assert.equal(run.result.committed, true)
  assert.equal(run.result.terminalState, 'verified')
  assert.match(run.wire, /response\.created/)
  assert.match(run.wire, /response\.queued/)
  assert.match(run.wire, /response\.output_text\.delta/)
  assert.match(run.wire, /response\.completed/)
})

async function runAccountApiProtocol(inbound, protocol, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-account-api-protocol-'))
  const socket =
    process.platform === 'win32' ? '\\\\.\\pipe\\' + path.basename(root) : path.join(root, 'api-kernel.sock')
  const previousSocket = process.env.KIN_API_KERNEL_SOCK
  process.env.KIN_API_KERNEL_SOCK = socket
  const routingFile = path.join(root, 'routing.json')
  const routing = {
    compatibility: {
      persona_preset: 'custom',
      persona_inject: 'rewrite',
      min_max_tokens: 4096,
      persona_templates: { custom: [{ id: 'custom', type: 'text', text: 'MUST_NOT_BE_IN_ACCOUNT_API' }] },
    },
    codex: { model_mappings: { o3: 'gpt-5.4', 'gpt-4.1-nano': 'gpt-5.4' } },
    failover: {},
    ...(options.redaction ? { redaction: options.redaction } : {}),
  }
  fs.writeFileSync(routingFile, JSON.stringify(routing))
  const sent = [],
    billed = [],
    logs = []
  let acquired = 0
  const kernel = http.createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => {
      raw += chunk
    })
    request.on('end', () => {
      const envelope = JSON.parse(raw)
      const body = JSON.parse(envelope.body)
      sent.push({ ...envelope, body })
      const message = {
        type: 'message',
        id: 'msg_offline',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'OK' }],
      }
      const events = options.events
        ? options.events(body)
        : [
            {
              type: 'response.created',
              response: { id: 'resp_offline', model: body.model, status: 'in_progress', output: [] },
            },
            {
              type: 'response.output_item.added',
              output_index: 0,
              item: { ...message, status: 'in_progress', content: [] },
            },
            { type: 'response.output_text.delta', item_id: message.id, output_index: 0, content_index: 0, delta: 'OK' },
            {
              type: 'response.completed',
              response: {
                id: 'resp_offline',
                model: body.model,
                status: 'completed',
                output: [message],
                usage: { input_tokens: 7, output_tokens: 1, total_tokens: 8 },
              },
            },
          ]
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n')
    })
  })
  await new Promise((resolve, reject) => {
    kernel.once('error', reject)
    kernel.listen(socket, resolve)
  })
  const response = Object.assign(new EventEmitter(), {
    headersSent: false,
    wire: '',
    statusCode: 200,
    write(chunk) {
      this.wire += chunk
    },
    end() {
      this.emit('finish')
    },
    setHeader() {},
  })
  const scheduler = new ApiScheduler({
    getAccountModels: () => ['o3', 'gpt-4.1-nano'].map((id) => ({ name: id, alias: id })),
    resolveAccountKey: (key) => ({
      accountId: key.source_account_id,
      enabled: true,
      proxyUrl: 'socks5h://bound-current:1080',
    }),
  })
  scheduler.reload([
    {
      id: 'ep-b',
      kind: 'openai',
      protocol: 'openai',
      models: [{ name: 'o3', alias: 'o3' }],
      api_key_entries: [
        { id: 'api-key-b', api_key: 'fixture-b', source_vm_id: 'vm-b', source_account_id: 'account-b' },
      ],
    },
    {
      id: 'ep-global',
      kind: 'openai',
      protocol: 'openai',
      models: [{ name: 'o3', alias: 'o3' }],
      api_key_entries: [{ id: 'api-key-global', api_key: 'fixture-global' }],
    },
    {
      id: 'ep-a',
      kind: 'openai',
      protocol: 'openai',
      models: [
        { name: 'o3', alias: 'o3' },
        { name: 'gpt-4.1-nano', alias: 'gpt-4.1-nano' },
      ],
      api_key_entries: [
        { id: 'api-key-a', api_key: 'fixture-a', source_vm_id: 'vm-a', source_account_id: 'account-a' },
      ],
    },
  ])
  const handler = createHandleProtocol({
    json: (_response, status, body) => {
      response.statusCode = status
      response.body = body
      response.emit('finish')
      return body
    },
    writeSSEHeaders: () => {
      response.headersSent = true
    },
    readBody: async () => inbound,
    requireAuth: () => true,
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: options.intercept || [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000 },
      paths: { project: root, data: root },
    },
    requestLog: {
      start: () => ({ request_id: 'account-api-fixture', t0: Date.now() }),
      finish: (_context, row) => logs.push(row),
    },
    stickyRouter: new Proxy(
      {},
      {
        get() {
          throw new Error('account API must not touch OAuth sticky state')
        },
      },
    ),
    accountQuota: new Proxy(
      {},
      {
        get() {
          throw new Error('account API must not touch OAuth quota state')
        },
      },
    ),
    apiKeyStore: {
      acquire: () => {
        acquired++
        return options.keyGate || { ok: true }
      },
      release() {},
      recordUsage: (...args) => billed.push(args),
      users: { getById: () => ({ role: options.ownerRole || 'admin' }) },
    },
    apiScheduler: scheduler,
    apiEndpointStore: {},
    stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
    routingConfig: routing,
    routingConfigPath: routingFile,
    groupsRepo: { rateMultiplier: () => 1 },
  })
  const request = Object.assign(new EventEmitter(), {
    method: 'POST',
    url: options.path || '/v1/messages',
    headers: options.headers || { 'user-agent': 'offline-api-fixture' },
    apiKeyKind: 'managed',
    apiKeyRecord: {
      id: 'managed-a',
      category: options.category || 'api',
      group_type: options.groupType || 'openai_apikey',
      allowed_vms: ['vm-a'],
      ...(options.ownerRole ? { user_id: 'owner' } : {}),
    },
  })
  try {
    await handler.handleProtocol(request, response, protocol, request.url)
    return { response, sent, billed, logs, acquired }
  } finally {
    kernel.closeAllConnections()
    await new Promise((resolve) => kernel.close(resolve))
    if (previousSocket === undefined) delete process.env.KIN_API_KERNEL_SOCK
    else process.env.KIN_API_KERNEL_SOCK = previousSocket
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep))
    fs.rmSync(root, { recursive: true, force: true })
  }
}

for (const [protocol, route, input, budgetField, answer] of [
  [
    'openai.chat',
    '/v1/chat/completions',
    { messages: [{ role: 'user', content: 'hello' }] }, 'max_completion_tokens',
    (body) => body.choices?.[0]?.message?.content,
  ],
  [
    'openai.completions',
    '/v1/completions',
    { prompt: 'hello' }, 'max_tokens',
    (body) => body.choices?.[0]?.text,
  ],
  [
    'openai.responses',
    '/v1/responses',
    { input: 'hello' }, 'max_output_tokens',
    (body) =>
      body.output?.find((item) => item.type === 'message')?.content?.find((block) => block.type === 'output_text')
        ?.text,
  ],
  [
    'anthropic.messages',
    '/v1/messages',
    { messages: [{ role: 'user', content: 'hello' }] }, 'max_tokens',
    (body) => body.content?.find((block) => block.type === 'text')?.text,
  ],
]) {
  test(`fork df4c17e74: account API ${protocol} preserves the selected model and requested output budget`, async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom('o3', 'gpt-4.1-nano'), fc.integer({ min: 1, max: 8192 }), async (model, budget) => {
      const run = await runAccountApiProtocol({ ...input, model, [budgetField]: budget, stream: false }, protocol, { path: route })
      assert.equal(run.response.statusCode, 200, JSON.stringify(run.response.body))
      assert.equal(answer(run.response.body), 'OK')
      assert.equal(run.sent.length, 1)
      assert.equal(run.sent[0].url, 'https://api.openai.com/v1/responses')
      assert.equal(run.sent[0].headers.authorization, 'Bearer fixture-a')
      assert.equal(run.sent[0].proxy_url, 'socks5h://bound-current:1080')
      assert.equal(run.sent[0].body.model, model, 'OAuth model mappings must not rewrite account API models')
      assert.equal(run.sent[0].body.max_output_tokens, budget, 'OAuth/Claude minimum budgets must not inflate the API request')
      assert.equal(JSON.stringify(run.sent[0].body).includes('MUST_NOT_BE_IN_ACCOUNT_API'), false)
      assert.equal(run.sent[0].body.store, false)
      assert.equal(run.billed.length, 1)
      assert.equal(run.billed[0][0].id, 'managed-a')
      assert.equal(run.logs[0].via, 'api-kernel')
      assert.equal(run.logs[0].account_id, 'api-key-a')
      assert.equal(run.logs[0].final_account_id, 'api-key-a')
      assert.equal(run.logs[0].vm_id, null)
    }), { seed: 1250413, numRuns: 12, examples: [['o3', 16], ['gpt-4.1-nano', 16], ['o3', 4095], ['o3', 4096], ['o3', 4097]] })
  })
}

test('an API-only key cannot serve the SIWC-only Astra Ultrafast tier', async () => {
  for (const request of [
    { model: 'gpt-6.2-astra', service_tier: 'ultrafast' },
    { model: 'gpt-6.2-astra-ultrafast' },
  ]) {
    const run = await runAccountApiProtocol({ ...request, input: 'test', stream: false }, 'openai.responses', {
      path: '/v1/responses',
    })
    assert.equal(run.response.statusCode, 400)
    assert.equal(run.response.body.error.code, 'model_ultrafast_unavailable')
    assert.equal(run.sent.length, 0)
    assert.equal(run.billed.length, 0)
  }
})

test('account API does not turn a caller classifier contract into the Claude classifier workflow', async () => {
  const inbound = { ...classifierFixture({ model: 'o3' }), max_tokens: 16, stream: false }
  inbound.metadata = { user_id: { device_id: 'fixture-device', session_id: 'fixture-session' } }
  inbound.system.push({ type: 'text', text: '## Session Context\nCWD: /work' })
  const headers = { 'user-agent': 'claude-cli/2.1.303 (external, cli)', 'x-app': 'cli' }
  assert.ok(classifyClaudeRequestPurpose(inbound, { officialTraffic: true }))
  const run = await runAccountApiProtocol(inbound, 'anthropic.messages', { headers })
  assert.equal(run.response.statusCode, 200, JSON.stringify(run.response.body))
  assert.equal(run.sent.length, 1)
  assert.equal(run.sent[0].body.model, 'o3')
  assert.equal(run.sent[0].body.max_output_tokens, 16)
  assert.equal(run.logs[0].classifier, undefined)
})

test('account API forced tools with reasoning bypass Claude-only tool-choice restrictions', async () => {
  const run = await runAccountApiProtocol(
    {
      model: 'o3',
      messages: [{ role: 'user', content: 'Use the tool.' }],
      tools: [{ type: 'function', function: { name: 'chosen', parameters: { type: 'object', properties: {} } } }],
      tool_choice: { type: 'function', function: { name: 'chosen' } },
      reasoning_effort: 'high',
      stream: false,
    },
    'openai.chat',
  )
  assert.equal(run.response.statusCode, 200, JSON.stringify(run.response.body))
  assert.equal(run.sent.length, 1)
  assert.deepEqual(run.sent[0].body.tool_choice, { type: 'function', name: 'chosen' })
})

test('an unknown account API model is rejected by its scoped API catalog without an OAuth hop', async () => {
  const run = await runAccountApiProtocol(
    { model: 'not-in-selected-api-catalog', messages: [{ role: 'user', content: 'hello' }] },
    'openai.chat',
  )
  assert.equal(run.response.statusCode, 404)
  assert.equal(run.logs[0].error_code, 'model_not_found')
  assert.equal(run.sent.length, 0)
  assert.equal(run.billed.length, 0)
  assert.equal(run.logs[0].via, 'api-kernel')
})

for (const [protocol, route, content, model] of [
  'gpt-image-2.5-flare',
  'gpt-image-2.6-flare',
  'gpt-image-2.6-sunburst',
].flatMap((model) => [
  ['openai.chat', '/v1/chat/completions', { messages: [{ role: 'user', content: 'Draw a cat.' }] }, model],
  ['openai.responses', '/v1/responses', { input: 'Draw a cat.' }, model],
])) {
  test(`account API ${protocol} ${model} stays in its API catalog without an OAuth Images call`, async () => {
    const run = await runAccountApiProtocol(
      { model, ...content, size: '1024x1024', quality: 'high' },
      protocol,
      { path: route },
    )
    assert.equal(run.response.statusCode, 404)
    assert.equal(run.response.body.error.code, 'model_not_found')
    assert.equal(run.sent.length, 0)
    assert.equal(run.billed.length, 0)
    assert.equal(run.acquired, 0)
    assert.equal(run.logs[0].via, 'api-kernel')
    assert.equal(run.logs[0].protocol, protocol)
    assert.equal(run.logs[0].error_code, 'model_not_found')
  })
}

for (const [name, fields] of [
  ['stored response', { previous_response_id: 'resp_other_key' }],
  ['file reference', { input: [{ role: 'user', content: [{ type: 'input_file', file_id: 'file_other_key' }] }] }],
  ['namespace MCP', { tools: [{ type: 'namespace', name: 'remote', tools: [{ type: 'mcp' }] }] }],
  [
    'Lite MCP',
    {
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'namespace', name: 'remote', tools: [{ type: 'mcp' }] }],
        },
      ],
      client_metadata: { 'x-openai-internal-codex-responses-lite': 'true' },
    },
  ],
]) {
  test(`account API rejects ${name} before key admission or forwarding`, async () => {
    const run = await runAccountApiProtocol({ model: 'o3', input: 'hello', ...fields }, 'openai.responses')
    assert.equal(run.response.statusCode, 400)
    assert.equal(run.response.body.error.code, 'api_shared_resource_forbidden')
    assert.equal(run.acquired, 0)
    assert.equal(run.sent.length, 0)
    assert.equal(run.billed.length, 0)
  })
}

for (const [category, groupType, model] of [
  ['oauth', 'anthropic', 'gpt-4.1-nano'],
  ['oauth', 'openai', 'claude-haiku-4-5'],
  ['oauth', 'openai_apikey', 'gpt-4.1-nano'],
]) {
  test(`the account API exception does not widen ${category}/${groupType} model permissions`, async () => {
    const run = await runAccountApiProtocol({ model, messages: [{ role: 'user', content: 'hello' }] }, 'openai.chat', {
      category,
      groupType,
    })
    assert.equal(run.response.statusCode, 403)
    assert.equal(run.response.body.error.code, 'key_group_mismatch')
    assert.equal(run.sent.length, 0)
    assert.equal(run.billed.length, 0)
  })
}

test('tenant account API keys retain the existing platform API permission gate', async () => {
  const run = await runAccountApiProtocol(
    { model: 'o3', messages: [{ role: 'user', content: 'hello' }] },
    'openai.chat',
    { ownerRole: 'user' },
  )
  assert.equal(run.response.statusCode, 403)
  assert.equal(run.response.body.error.code, 'api_backend_forbidden')
  assert.equal(run.sent.length, 0)
  assert.equal(run.billed.length, 0)
})

test('5cdb8af5d account API retains the managed-key quota gate before any upstream request', async () => {
  const check = fc.asyncProperty(
    fc.constantFrom('o3', 'gpt-4.1-nano'),
    fc.boolean(),
    fc.string({ minLength: 1, maxLength: 32 }),
    async (model, stream, content) => {
      const run = await runAccountApiProtocol({ model, stream, messages: [{ role: 'user', content }] }, 'openai.chat', {
        keyGate: { ok: false, status: 429, code: 'api_key_quota_exhausted', message: 'quota exhausted' },
      })
      assert.equal(run.response.statusCode, 429)
      assert.equal(run.response.body.error.code, 'api_key_quota_exhausted')
      assert.equal(run.sent.length, 0)
      assert.equal(run.billed.length, 0)
      assert.equal(run.acquired, 1)
    },
  )
  await fc.assert(check, { seed: 8902153, numRuns: 18, examples: [['o3', false, 'hello']] })
})

test('5cdb8af5d account API Completions stream reaches the same key and ends exactly once', async () => {
  const part = fc.constantFrom('O', 'K', '你好', '🧪', '[DONE]', '\n', 'data: ', '"')
  const check = fc.asyncProperty(
    fc.array(part, { minLength: 1, maxLength: 10 }),
    fc.integer({ min: 1, max: 160 }),
    async (parts, max_tokens) => {
      const text = parts.join('')
      const events = (body) => [
        {
          type: 'response.created',
          response: { id: 'resp_offline', model: body.model, status: 'in_progress', output: [] },
        },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { type: 'message', id: 'msg_offline', role: 'assistant', status: 'in_progress', content: [] },
        },
        ...parts.map((delta) => ({
          type: 'response.output_text.delta',
          item_id: 'msg_offline',
          output_index: 0,
          content_index: 0,
          delta,
        })),
        {
          type: 'response.completed',
          response: {
            id: 'resp_offline',
            model: body.model,
            status: 'completed',
            output: [
              {
                type: 'message',
                id: 'msg_offline',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text }],
              },
            ],
            usage: { input_tokens: 7, output_tokens: 1, total_tokens: 8 },
          },
        },
      ]
      const run = await runAccountApiProtocol(
        { model: 'o3', prompt: 'hello', max_tokens, stream: true },
        'openai.completions',
        { path: '/v1/completions', events },
      )
      assert.equal(run.response.statusCode, 200)
      assert.equal(run.sent.length, 1)
      const data = run.response.wire
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6))
      assert.equal(data.filter((value) => value === '[DONE]').length, 1)
      const chunks = data.filter((value) => value !== '[DONE]').map((value) => JSON.parse(value))
      assert.ok(chunks.length)
      assert.ok(chunks.every((chunk) => chunk.object === 'text_completion'))
      assert.equal(
        chunks
          .flatMap((chunk) => chunk.choices || [])
          .map((choice) => choice.text || '')
          .join(''),
        text,
      )
      assert.equal(run.logs[0].account_id, 'api-key-a')
      assert.equal(run.logs[0].vm_id, null)
      assert.equal(run.billed.length, 1)
      assert.equal(data.at(-1), '[DONE]')
    },
  )
  await fc.assert(check, {
    seed: 8902154,
    numRuns: 25,
    examples: [
      [['OK'], 16],
      [['[DONE]', '\n', '🧪'], 8],
    ],
  })
})

function nativeToolsRequest() {
  return {
    model: 'o3',
    stream: false,
    instructions: 'Use the supplied client tools.',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Read and patch a.txt.' }] },
      { type: 'reasoning', id: 'rs_previous', summary: [], encrypted_content: 'opaque-reasoning' },
      {
        type: 'function_call',
        id: 'fc_previous',
        call_id: 'call_previous',
        namespace: 'functions',
        name: 'read_file',
        arguments: '{"path":"a.txt"}',
      },
      { type: 'function_call_output', call_id: 'call_previous', output: 'file contents' },
      {
        type: 'custom_tool_call',
        id: 'ct_previous',
        call_id: 'call_patch_previous',
        name: 'apply_patch',
        input: '*** Begin Patch\n*** End Patch',
      },
      { type: 'custom_tool_call_output', call_id: 'call_patch_previous', output: 'patch applied' },
    ],
    tools: [
      {
        type: 'namespace',
        name: 'functions',
        description: 'Workspace tools',
        tools: [
          {
            type: 'function',
            name: 'read_file',
            description: 'Read a file',
            strict: true,
            parameters: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
              additionalProperties: false,
            },
          },
        ],
      },
      {
        type: 'custom',
        name: 'apply_patch',
        format: { type: 'grammar', syntax: 'lark', definition: 'start: /[a-z]+/' },
      },
      { type: 'function', name: 'lookup', strict: false, parameters: { type: 'object', properties: {} } },
    ],
    tool_choice: { type: 'function', namespace: 'functions', name: 'read_file' },
    parallel_tool_calls: false,
    reasoning: { effort: 'high', summary: 'auto' },
    include: ['reasoning.encrypted_content'],
    text: { verbosity: 'low' },
    max_output_tokens: 17,
    temperature: 0.2,
    top_p: 0.9,
    store: false,
  }
}

function nativeToolResponse() {
  return {
    id: 'resp_native',
    object: 'response',
    model: 'o3',
    status: 'completed',
    output: [
      { type: 'reasoning', id: 'rs_native', summary: [], encrypted_content: 'opaque-result' },
      {
        type: 'function_call',
        id: 'fc_native',
        call_id: 'call_native',
        namespace: 'functions',
        name: 'read_file',
        arguments: '{"path":"a.txt"}',
        status: 'completed',
      },
      {
        type: 'custom_tool_call',
        id: 'ct_native',
        call_id: 'call_patch',
        name: 'apply_patch',
        input: '*** Begin Patch\n*** End Patch',
        status: 'completed',
      },
    ],
    usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    error: null,
    incomplete_details: null,
  }
}

for (const stream of [false, true]) {
  test(`account API restores redacted native Lite tools and reasoning for stream=${stream}`, async () => {
    const secret = 'private-fixture-text'
    const tag = '{{R_WORD_aaaaaaaaaaaaaaaaaaaaaaaaaa}}'
    const policy = normalizeRedaction({ enabled: true, secrets: false, personal: false, words: [secret], rules: [] })
    const scopes = []
    publishRedactionForTests({ enabled: true, ready: true, policy, client: {
      async mask({ body, principal, session }) {
        scopes.push([principal, session])
        return { body: body.replaceAll(secret, tag) }
      },
      async restore({ body, principal, session }) {
        scopes.push([principal, session])
        return { body: body.replaceAll(tag, secret) }
      },
    } })
    try {
      const standard = nativeToolsRequest()
      const { tools, instructions, ...inbound } = standard
      inbound.stream = stream
      inbound.input = [
        { type: 'additional_tools', role: 'developer', tools },
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: secret }] },
        ...standard.input,
      ]
      inbound.client_metadata = { 'x-openai-internal-codex-responses-lite': 'true' }
      const expected = nativeToolResponse()
      expected.output[1].arguments = JSON.stringify({ path: secret })
      const masked = structuredClone(expected)
      masked.output[1].arguments = JSON.stringify({ path: tag })
      const run = await runAccountApiProtocol(inbound, 'openai.responses', {
        redaction: policy,
        headers: { 'x-session-id': 'client-session', 'user-agent': 'offline-api-fixture' },
        events: () => [{ type: 'response.completed', response: masked }],
      })
      assert.equal(run.response.statusCode, 200, JSON.stringify(run.response.body))
      assert.equal(run.sent.length, 1)
      assert.equal(run.sent[0].body.input[1].content[0].text, tag)
      assert.deepEqual(run.sent[0].body.input[0].tools, tools)
      assert.equal(run.sent[0].body.client_metadata, undefined)
      if (stream) assert.ok(run.response.wire.includes(secret))
      else assert.deepEqual(run.response.body, expected)
      assert.equal(run.logs[0].sent_model, 'o3')
      assert.equal(run.logs[0].upstream_response_model, 'o3')
      assert.ok(scopes.length > 1)
      assert.ok(scopes.every(([principal, session]) => principal === 'managed-a' && session === 'client-session'))
    } finally {
      publishRedactionForTests(null)
    }
  })
}

test('account API keeps a local redaction 413 non-retryable through the client error mapping', async () => {
  const policy = normalizeRedaction({ enabled: true, secrets: true, personal: false })
  publishRedactionForTests({
    enabled: true,
    ready: true,
    policy,
    client: {
      async mask() {
        throw Object.assign(new Error('body exceeds the configured request body limit'), {
          code: 'redaction_body_too_large',
          status: 413,
          details: { retryable: false },
        })
      },
    },
  })
  try {
    const run = await runAccountApiProtocol(
      { model: 'o3', input: 'local fixture', stream: false },
      'openai.responses',
      { redaction: policy },
    )
    assert.equal(run.response.statusCode, 413)
    assert.equal(run.response.body.error.type, 'invalid_request_error')
    assert.equal(run.response.body.error.code, 'redaction_body_too_large')
    assert.deepEqual(run.response.body.error.details, { retryable: false })
    assert.equal(run.sent.length, 0)
    assert.equal(run.billed.length, 0)
  } finally {
    publishRedactionForTests(null)
  }
})

test('account API native Responses preserves Codex tools, history, parameters, and before-upstream changes', async () => {
  const inbound = nativeToolsRequest()
  inbound.store = true
  const officialResponse = nativeToolResponse()
  const run = await runAccountApiProtocol(inbound, 'openai.responses', {
    path: '/v1/responses',
    events: () => [{ type: 'response.completed', response: officialResponse }],
    intercept: [
      {
        phase: 'before_upstream',
        match: { protocol: 'openai.responses' },
        action: { set_body_field: { instructions: 'Changed by configured intercept', max_output_tokens: 19 } },
      },
    ],
  })
  assert.equal(run.response.statusCode, 200, JSON.stringify(run.response.body))
  assert.deepEqual(run.sent[0].body, {
    ...inbound,
    instructions: 'Changed by configured intercept',
    max_output_tokens: 19,
    stream: true,
    store: false,
  })
  assert.deepEqual(run.response.body, officialResponse)
  assert.equal(run.sent[0].proxy_url, 'socks5h://bound-current:1080')
  assert.equal(run.logs[0].account_id, 'api-key-a')
  assert.equal(run.logs[0].vm_id, null)
  assert.equal(run.billed.length, 1)
})

test('account API native Responses completes a two-round function and custom tool exchange', async () => {
  const firstRequest = nativeToolsRequest()
  const officialResponse = nativeToolResponse()
  const first = await runAccountApiProtocol(firstRequest, 'openai.responses', {
    events: () => [{ type: 'response.completed', response: officialResponse }],
  })
  assert.equal(first.response.statusCode, 200)
  const secondRequest = {
    ...firstRequest,
    tool_choice: 'auto',
    input: [
      ...firstRequest.input,
      ...first.response.body.output,
      { type: 'function_call_output', call_id: 'call_native', output: 'next file contents' },
      { type: 'custom_tool_call_output', call_id: 'call_patch', output: 'updated a.txt' },
    ],
  }
  const second = await runAccountApiProtocol(secondRequest, 'openai.responses')
  assert.equal(second.response.statusCode, 200)
  assert.deepEqual(second.sent[0].body.input, secondRequest.input)
  assert.deepEqual(second.sent[0].body.tools, firstRequest.tools)
  assert.equal(second.sent[0].body.tool_choice, 'auto')
  assert.equal(second.billed.length, 1)
})

for (const stream of [false, true]) {
  test(`fork 7a8af9eb9 preserves Responses Lite tool order for ${stream ? 'streaming' : 'JSON'} clients`, async () => {
    const standard = nativeToolsRequest()
    const { tools, instructions, ...request } = standard
    const internal = { content_item_metadata: [{ provenance: { type: 'harness', hook: false } }] }
    const positions = fc.array(fc.nat(8), { maxLength: 6 })
    const check = fc.asyncProperty(positions, fc.nat(255), fc.string({ maxLength: 24 }), async (indices, mask, note) => {
      const input = [
        { type: 'message', role: 'developer', id: 'msg_instructions', content: [{ type: 'input_text', text: instructions }] },
        ...request.input,
      ]
      for (const [i, index] of indices.entries()) {
        const id = ['at_functions', 'at_patch'][i] || 'at_' + i
        input.splice(Math.min(index, input.length), 0, {
          type: 'additional_tools', role: 'developer', id, tools: [tools[i % tools.length]],
        })
      }
      const expected = { ...request, input, stream: true, tool_choice: 'auto',
        reasoning: { ...standard.reasoning, context: 'all_turns' }, metadata: { integration: note } }
      const inbound = {
        ...expected, stream, client_metadata: { 'x-openai-internal-codex-responses-lite': 'true' },
        input: input.map((item, i) => (mask & (1 << (i % 8)))
          ? { ...item, internal_chat_message_metadata_passthrough: internal } : item),
      }
      const original = structuredClone(inbound)
      const run = await runAccountApiProtocol(inbound, 'openai.responses', {
        events: () => [{ type: 'response.completed', response: nativeToolResponse() }],
      })
      assert.equal(run.response.statusCode, 200, JSON.stringify(run.response.body))
      assert.deepEqual(run.sent[0].body, expected)
      assert.deepEqual(inbound, original)
      assert.equal(run.logs[0].has_tools, indices.length > 0)
      assert.equal(run.logs[0].account_id, 'api-key-a')
      assert.equal(run.logs[0].vm_id, null)
      assert.equal(run.sent[0].proxy_url, 'socks5h://bound-current:1080')
      assert.equal(run.billed.length, 1)
    })
    await fc.assert(check, { seed: 1250407, numRuns: 18, examples: [[[0, 6], 6, 'codex-lite'], [[], 0, '']] })
  })
}

test('account API native Responses streams original tool events and emits DONE once', async () => {
  const officialResponse = nativeToolResponse()
  const events = [
    { type: 'response.created', response: { id: officialResponse.id, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: officialResponse.output[1] },
    {
      type: 'response.custom_tool_call_input.delta',
      item_id: 'ct_native',
      output_index: 1,
      delta: '*** Begin Patch\n*** End Patch',
    },
    { type: 'response.output_item.done', output_index: 1, item: officialResponse.output[2] },
    { type: 'response.completed', response: officialResponse },
  ]
  const run = await runAccountApiProtocol({ ...nativeToolsRequest(), stream: true }, 'openai.responses', {
    events: () => events,
  })
  assert.equal(run.response.statusCode, 200)
  assert.equal(
    run.response.wire,
    events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n',
  )
  assert.equal(run.logs[0].final_state, 'verified')
  assert.equal(run.billed.length, 1)
})

async function runNativeResponsesFixture(events, { clientStream = false, streamError = false, native = true, onModels } = {}) {
  const nativeResponsesBody = nativeToolsRequest()
  const sent = []
  let wire = ''
  const res = {
    headersSent: false,
    write(chunk) {
      wire += chunk
    },
  }
  const result = await runApiInference({
    req: {
      apiKeyKind: 'managed',
      apiKeyRecord: { category: 'api', group_type: 'openai_apikey', allowed_vms: ['vm-a'] },
    },
    res,
    cfg: {},
    protocol: 'openai.responses',
    inbound: nativeResponsesBody,
    nativeResponsesBody: native ? nativeResponsesBody : null,
    convertedBody: native ? null : { model: nativeResponsesBody.model, messages: [{ role: 'user', content: 'hi' }] },
    clientStream,
    deliveryMode: 'realtime',
    onModels,
    converters: {
      writeSSEHeaders() {
        res.headersSent = true
      },
    },
    scheduler: {
      pick(model) {
        assert.equal(model, nativeResponsesBody.model)
        return {
          ok: true,
          endpoint: { id: 'ep-a', kind: 'openai', protocol: 'openai', base_url: 'https://fixture.invalid' },
          key: {
            id: 'api-key-a',
            api_key: 'fixture-a',
            source_vm_id: 'vm-a',
            source_account_id: 'account-a',
            proxy_url: 'socks5h://bound-current:1080',
          },
          upstream_model: 'official-upstream-model',
        }
      },
    },
    forwardImpl: async (request) => {
      sent.push(request)
      return {
        statusCode: 200,
        headers: {},
        async *[Symbol.asyncIterator]() {
          for (const event of events) yield Buffer.from('data: ' + JSON.stringify(event) + '\n\n')
          if (streamError) throw new Error('fixture stream disconnected')
          yield Buffer.from('data: [DONE]\n\n')
        },
      }
    },
  })
  return { result, sent, wire, headersSent: res.headersSent, nativeResponsesBody }
}

test('native Responses API replaces only endpoint model and transport stream mode', async () => {
  const response = nativeToolResponse()
  const run = await runNativeResponsesFixture([{ type: 'response.completed', response }])
  assert.equal(run.result.ok, true)
  assert.deepEqual(run.sent[0].body, { ...run.nativeResponsesBody, model: 'official-upstream-model', stream: true })
  assert.equal(run.nativeResponsesBody.stream, false)
  assert.equal(run.sent[0].proxyUrl, 'socks5h://bound-current:1080')
  assert.deepEqual(run.result.nativeResponse, response)
  assert.equal(run.result.accountId, 'api-key-a')
  assert.equal(run.result.model, 'official-upstream-model')
  assert.equal(run.result.sentModel, 'official-upstream-model')
  assert.equal(run.result.upstreamResponseModel, response.model)
})

for (const clientStream of [false, true]) {
  test(`API Responses records only declared response models for ${clientStream ? 'streaming' : 'JSON'} clients`, async () => {
    const response = nativeToolResponse()
    delete response.model
    const models = []
    const run = await runNativeResponsesFixture(
      [
        { type: 'response.created', response: { id: response.id, model: 'reported-at-start' } },
        { type: 'response.in_progress', response: { model: 'reported-later' } },
        { type: 'response.completed', response },
      ],
      { clientStream, onModels: (value) => models.push(value) },
    )
    assert.equal(run.result.ok, true)
    assert.equal(run.result.sentModel, 'official-upstream-model')
    assert.equal(run.result.model, 'official-upstream-model')
    assert.equal(run.result.upstreamResponseModel, 'reported-later')
    assert.deepEqual(models, [
      { sentModel: 'official-upstream-model', upstreamResponseModel: null },
      { sentModel: 'official-upstream-model', upstreamResponseModel: 'reported-at-start' },
      { sentModel: 'official-upstream-model', upstreamResponseModel: 'reported-later' },
    ])

    const missing = await runNativeResponsesFixture([{ type: 'response.completed', response }], { clientStream })
    assert.equal(missing.result.ok, true)
    assert.equal(missing.result.sentModel, 'official-upstream-model')
    assert.equal(missing.result.upstreamResponseModel, null)
  })

  test(`API Anthropic records sent and declared models separately for ${clientStream ? 'streaming' : 'JSON'} clients`, async () => {
    for (const responseModel of ['declared-claude-model', null]) {
      const events = [
        {
          type: 'message_start',
          message: {
            type: 'message',
            role: 'assistant',
            content: [],
            ...(responseModel ? { model: responseModel } : {}),
          },
        },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ]
      let sentModel
      const models = []
      const result = await runApiInference({
        cfg: {},
        res: { headersSent: false, write() {} },
        protocol: 'anthropic.messages',
        inbound: { model: 'caller-alias' },
        convertedBody: { model: 'caller-alias', messages: [{ role: 'user', content: 'hi' }] },
        clientStream,
        onModels: (value) => models.push(value),
        converters: { createClaudeMessageAssembler, applyClaudeSSELineToMessage, writeSSEHeaders() {} },
        scheduler: {
          pick: () => ({
            ok: true,
            endpoint: { id: 'ep', kind: 'claude', protocol: 'anthropic', base_url: 'https://fixture.invalid' },
            key: { id: 'key', api_key: 'fixture' },
            upstream_model: 'sent-claude-model',
          }),
        },
        forwardImpl: async ({ body }) => {
          sentModel = body.model
          return {
            statusCode: 200,
            headers: { 'x-model': 'header-model-must-not-be-used' },
            async *[Symbol.asyncIterator]() {
              for (const event of events) yield Buffer.from('data: ' + JSON.stringify(event) + '\n\n')
            },
          }
        },
      })
      assert.equal(result.ok, true)
      assert.equal(sentModel, 'sent-claude-model')
      assert.equal(result.sentModel, sentModel)
      assert.equal(result.model, 'sent-claude-model')
      assert.equal(result.upstreamResponseModel, responseModel)
      assert.deepEqual(models[0], { sentModel: 'sent-claude-model', upstreamResponseModel: null })
      assert.deepEqual(models.at(-1), { sentModel: 'sent-claude-model', upstreamResponseModel: responseModel })
    }
  })
}

test('account API compatible Responses keeps its stream error while reporting the declared model', async () => {
  const models = []
  const run = await runNativeResponsesFixture(
    [{ type: 'response.created', response: { model: 'reported-before-error' } }],
    { native: false, streamError: true, onModels: (value) => models.push(value) },
  )
  assert.equal(run.result.ok, false)
  assert.equal(run.result.status, 502)
  assert.equal(run.result.body.error.message, 'fixture stream disconnected')
  assert.equal(run.result.sentModel, 'official-upstream-model')
  assert.equal(run.result.upstreamResponseModel, 'reported-before-error')
  assert.deepEqual(models, [
    { sentModel: 'official-upstream-model', upstreamResponseModel: null },
    { sentModel: 'official-upstream-model', upstreamResponseModel: 'reported-before-error' },
  ])
})

test('API HTTP errors retain declared response models without changing error mapping', async () => {
  for (const declaration of [{ model: 'reported-error-model' }, { response: { model: 'reported-error-model' } }, {}]) {
    const payload = {
      ...declaration,
      error: { code: 'bad_request', type: 'invalid_request_error', message: 'original upstream message' },
    }
    const models = []
    const result = await runApiInference({
      cfg: {},
      protocol: 'openai.responses',
      nativeResponsesBody: { model: 'caller-model', input: [] },
      onModels: (value) => models.push(value),
      scheduler: {
        pick: () => ({
          ok: true,
          endpoint: { id: 'ep', kind: 'openai', protocol: 'openai', base_url: 'https://fixture.invalid' },
          key: { id: 'key', api_key: 'fixture' },
          upstream_model: 'sent-model',
        }),
      },
      forwardImpl: async () => ({
        statusCode: 400,
        headers: { 'x-model': 'header-model-must-not-be-used' },
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(JSON.stringify(payload))
        },
      }),
    })
    const expected = declaration.model || declaration.response?.model || null
    assert.equal(result.ok, false)
    assert.equal(result.status, 400)
    assert.equal(result.model, 'sent-model')
    assert.equal(result.sentModel, 'sent-model')
    assert.equal(result.upstreamResponseModel, expected)
    assert.deepEqual(models.at(-1), { sentModel: 'sent-model', upstreamResponseModel: expected })
    assert.deepEqual(result.body, {
      type: 'error',
      error: { upstream_code: 'bad_request', code: 'bad_request', type: 'api_error', message: payload.error.message },
    })
  }
})

test('native Responses API repairs a missing completed-output tool with its namespace and freeform input', async () => {
  const response = nativeToolResponse()
  const run = await runNativeResponsesFixture([
    { type: 'response.output_item.done', output_index: 0, item: response.output[1] },
    { type: 'response.output_item.done', output_index: 1, item: response.output[2] },
    { type: 'response.completed', response: { ...response, output: response.output.slice(0, 1) } },
  ])
  assert.equal(run.result.ok, true)
  assert.deepEqual(
    run.result.nativeResponse.output.map(({ status, ...item }) => item),
    response.output.map(({ status, ...item }) => item),
  )
})

for (const clientStream of [false, true]) {
  test(`native Responses API requires an official completed terminal for ${clientStream ? 'streaming' : 'JSON'} clients`, async () => {
    const response = nativeToolResponse()
    for (const terminal of [
      null,
      {
        type: 'response.incomplete',
        response: { ...response, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
      },
    ]) {
      const run = await runNativeResponsesFixture(
        [
          { type: 'response.output_item.done', output_index: 0, item: response.output[1] },
          ...(terminal ? [terminal] : []),
        ],
        { clientStream },
      )
      assert.equal(run.result.ok, false)
      assert.equal(run.result.terminalState, 'incomplete')
    }
    const failed = await runNativeResponsesFixture(
      [
        {
          type: 'response.failed',
          response: {
            id: response.id,
            status: 'failed',
            error: { code: 'server_is_overloaded', type: 'server_error', status: 503, message: 'busy' },
          },
        },
      ],
      { clientStream },
    )
    assert.equal(failed.result.ok, false)
    assert.equal(failed.result.status, 503)
    assert.equal(failed.result.body.error.upstream_code, 'server_is_overloaded')
    assert.equal(failed.headersSent, false)
    const lateFailure = await runNativeResponsesFixture(
      [
        { type: 'response.output_text.delta', delta: 'partial' },
        {
          type: 'response.failed',
          response: { status: 'failed', error: { code: 'server_is_overloaded', status: 503, message: 'busy' } },
        },
      ],
      { clientStream },
    )
    assert.equal(lateFailure.result.ok, false)
    assert.equal(lateFailure.result.status, 503)
    assert.equal(lateFailure.result.terminalState, 'incomplete')
  })

  test(`native Responses API reports interrupted ${clientStream ? 'streaming' : 'JSON'} output without success`, async () => {
    const run = await runNativeResponsesFixture(
      [
        { type: 'response.created', response: { model: 'reported-before-interruption' } },
        { type: 'response.output_text.delta', delta: 'partial' },
      ],
      { clientStream, streamError: true },
    )
    assert.equal(run.result.ok, false)
    assert.equal(run.result.status, 502)
    assert.equal(run.result.body.error.code, 'upstream_stream_interrupted')
    assert.equal(run.result.terminalState, 'incomplete')
    assert.equal(run.result.upstreamResponseModel, 'reported-before-interruption')
    assert.equal(run.result.sentModel, 'official-upstream-model')
    const beforeOutput = await runNativeResponsesFixture(
      [{ type: 'response.created', response: { id: 'resp_interrupted', status: 'in_progress', output: [] } }],
      { clientStream, streamError: true },
    )
    assert.equal(beforeOutput.result.ok, false)
    assert.equal(beforeOutput.result.status, 502)
    assert.equal(beforeOutput.result.committed, false)
    assert.equal(beforeOutput.headersSent, false)
    assert.equal(beforeOutput.result.upstreamResponseModel, null)
  })
}
test('V11: api-direct gates forwardAnthropicProtocolHeaders on verified officialTraffic || passthrough', async () => {
  const thirdPartyHeaders = {
    'user-agent': 'python-httpx/0.27.0',
    'anthropic-beta': 'evil-third-party-beta-2026',
    'x-stainless-lang': 'python',
    'x-stainless-runtime': 'CPython',
    'x-app': 'opencode',
    'x-claude-code-session-id': 'spoof-session',
    'x-claude-1p-request-class': 'main',
    'x-claude-1p-spoof': '1',
    'x-client-request-id': 'spoof-req',
  }

  // Unit check: non-official + passthrough=false drops ALL third-party protocol headers
  assert.deepEqual(
    forwardAnthropicProtocolHeaders(thirdPartyHeaders, 'anthropic.messages', 'anthropic', {
      passthrough: false,
      officialTraffic: false,
    }),
    {},
  )

  // Even when passthrough=true, non-official traffic MUST strip spoofed x-claude-1p-* headers
  const passthroughThirdPartyFwd = forwardAnthropicProtocolHeaders(
    thirdPartyHeaders,
    'anthropic.messages',
    'anthropic',
    {
      passthrough: true,
      officialTraffic: false,
    },
  )
  assert.equal(passthroughThirdPartyFwd['x-claude-1p-request-class'], undefined)
  assert.equal(passthroughThirdPartyFwd['x-claude-1p-spoof'], undefined)

  // Verified officialTraffic=true forwards protocol headers including x-claude-1p-* (but keeps UA gated on passthrough)
  const officialFwd = forwardAnthropicProtocolHeaders(thirdPartyHeaders, 'anthropic.messages', 'anthropic', {
    passthrough: false,
    officialTraffic: true,
  })
  assert.equal(officialFwd['user-agent'], undefined)
  assert.equal(officialFwd['anthropic-beta'], 'evil-third-party-beta-2026')
  assert.equal(officialFwd['x-app'], 'opencode')
  assert.equal(officialFwd['x-claude-1p-request-class'], 'main')
  assert.equal(officialFwd['x-claude-1p-spoof'], '1')

  // End-to-end API Direct hop: spoofed third-party headers never reach upstream
  const { received, response } = await apiBackendHop({
    endpoint: {},
    body: { model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hello' }] },
    reqHeaders: thirdPartyHeaders,
  })
  assert.equal(response.status, 200)
  assert.equal(received.headers['user-agent'], OFFICIAL_CLAUDE_CLI_UA)
  assert.equal(received.headers['anthropic-version'], '2023-06-01')
  assert.equal(received.headers['anthropic-beta'], undefined)
  assert.equal(received.headers['x-stainless-lang'], undefined)
  assert.equal(received.headers['x-stainless-runtime'], undefined)
  assert.equal(received.headers['x-app'], undefined)
  assert.equal(received.headers['x-claude-code-session-id'], undefined)
  assert.equal(received.headers['x-claude-1p-request-class'], undefined)
  assert.equal(received.headers['x-claude-1p-spoof'], undefined)
  assert.equal(received.headers['x-client-request-id'], undefined)
})

unixTest(
  'V6: openai.responses on API Direct rewrites non-CC tools to mcp__ and restores original names in JSON and SSE',
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-v6-resp-'))
    const routingFile = path.join(root, 'routing.json')
    const socketPath = path.join(root, 'run', 'api-kernel.sock')
    fs.mkdirSync(path.dirname(socketPath), { recursive: true })
    fs.writeFileSync(routingFile, JSON.stringify({ compatibility: { persona_preset: 'official_full' } }))
    const receivedBodies = []
    const kernel = http.createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const env = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        receivedBodies.push(JSON.parse(env.body))
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          [
            `data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_v6', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], usage: { input_tokens: 10, output_tokens: 0 } } })}`,
            `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'mcp__fs_read', input: {} } })}`,
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"/tmp/a"}' } })}`,
            `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
            `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } })}`,
            `data: ${JSON.stringify({ type: 'message_stop' })}`,
            '',
          ].join('\n\n'),
        )
      })
    })
    await new Promise((resolve) => kernel.listen(socketPath, resolve))
    try {
      const makeHandler = (body, response) =>
        createHandleProtocol({
          json: (_res, status, payload) => {
            response.status = status
            response.body = payload
            return payload
          },
          writeSSEHeaders: () => {
            response.headersSent = true
          },
          readBody: async () => structuredClone(body),
          requireAuth: () => true,
          cfg: {
            rewrite: { enabled: false },
            intercept: { rules: [] },
            distill: { enabled: false },
            limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000 },
            paths: { data: root },
          },
          requestLog: { start: () => ({ request_id: 'v6-api-test' }), finish() {} },
          stickyRouter: {},
          accountQuota: {},
          apiKeyStore: { acquire: () => ({ ok: true }), release() {} },
          schedulerRuntime: createMockSchedulerRuntime(),
          apiScheduler: makeMockApiScheduler(() => ({
            ok: true,
            endpoint: { id: 'ep-v6', kind: 'claude', protocol: 'anthropic', base_url: 'https://upstream.invalid' },
            upstream_model: 'claude-sonnet-4-6',
            key: { id: 'key-v6', api_key: 'secret' },
          })),
          apiEndpointStore: {},
          stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
          routingConfigPath: routingFile,
          routingConfig: { compatibility: { persona_preset: 'official_full' }, failover: {} },
          groupsRepo: { rateMultiplier: () => 1 },
        })

      const baseResponsesReq = {
        model: 'claude-sonnet-4-6',
        input: [{ role: 'user', content: 'read file' }],
        tools: [
          {
            type: 'function',
            name: 'fs_read',
            description: 'Read a file',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
      }

      // 1. Non-stream JSON response
      const jsonRes = fakeResponse()
      await makeHandler({ ...baseResponsesReq, stream: false }, jsonRes).handleProtocol(
        {
          method: 'POST',
          url: '/v1/responses',
          headers: { authorization: 'Bearer sk-vm-api', 'user-agent': 'OpenAI-SDK/1.0' },
          apiKeyKind: 'managed',
          apiKeyRecord: { category: 'api' },
          once() {},
          off() {},
        },
        jsonRes,
        'openai.responses',
        '/v1/responses',
      )
      assert.equal(jsonRes.status, 200)
      assert.equal(receivedBodies[0].tools[0].name, 'mcp__fs_read')
      const fnCall = jsonRes.body.output.find((item) => item.type === 'function_call')
      assert.equal(fnCall?.name, 'fs_read')

      // 2. Streaming SSE response
      let sseWire = ''
      const sseRes = {
        ...fakeResponse(),
        write(chunk) {
          sseWire += String(chunk)
        },
      }
      await makeHandler({ ...baseResponsesReq, stream: true }, sseRes).handleProtocol(
        {
          method: 'POST',
          url: '/v1/responses',
          headers: { authorization: 'Bearer sk-vm-api', 'user-agent': 'OpenAI-SDK/1.0' },
          apiKeyKind: 'managed',
          apiKeyRecord: { category: 'api' },
          once() {},
          off() {},
        },
        sseRes,
        'openai.responses',
        '/v1/responses',
      )
      assert.equal(receivedBodies[1].tools[0].name, 'mcp__fs_read')
      assert.match(sseWire, /"name":"fs_read"/)
      assert.doesNotMatch(sseWire, /"name":"mcp__fs_read"/)
    } finally {
      await new Promise((resolve) => kernel.close(resolve))
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
)

test('Requirement 4: mapProtocolClientError logs 503 sub-category/root_cause and returns 429 负载过高稍后重试 for clients while preserving 503 for pinned panelDiagnostics', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-req4-proto-'))
  try {
    const h = createHandleProtocol({
      cfg: { paths: { project: root }, pool: {} },
      requestLog: {
        start() {
          return {}
        },
        finish() {},
      },
      stats: { errors: 0, requests: 0, by_route: {} },
      routingConfig: { failover: {} },
      groupsRepo: { rateMultiplier: () => 1 },
    })
    const result = {
      ok: false,
      status: 503,
      body: {
        type: 'error',
        error: {
          type: 'overloaded_error',
          message: 'failed to append tool grant WAL: No space left on device',
        },
      },
    }
    const clientLogBag = {}
    const clientMapped = h.mapProtocolClientError(result, clientLogBag, 'upstream_error', { panelDiagnostics: false })
    assert.equal(clientMapped.status, 429)
    assert.equal(clientMapped.body.error.type, 'overloaded_error')
    assert.equal(clientMapped.body.error.message, '负载过高稍后重试')
    assert.equal(clientMapped.retryAfterSec, 1)
    assert.equal(clientLogBag.error_code, 'tool_grant_storage_error')
    assert.equal(clientLogBag.error_details.sub_category, 'tool_grant_storage_error')
    assert.match(clientLogBag.error_message, /Tool grant WAL/i)

    const diagLogBag = {}
    const diagMapped = h.mapProtocolClientError(result, diagLogBag, 'upstream_error', { panelDiagnostics: true })
    assert.equal(diagMapped.status, 503)
    assert.equal(diagMapped.body.error.code, 'tool_grant_storage_error')
    assert.equal(diagMapped.body.error.details.sub_category, 'tool_grant_storage_error')
    assert.match(diagMapped.body.error.message, /Tool grant WAL/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

unixTest(
  'API OpenAI Responses SSE 429 cools down key on both stream and non-stream unless disable_cooling=true',
  async () => {
    for (const clientStream of [true, false]) {
      for (const disableCooling of [false, true]) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-sse429-'))
        const socket = path.join(root, 'run', 'api-kernel.sock')
        fs.mkdirSync(path.dirname(socket), { recursive: true })
        const kernel = http.createServer((req, res) => {
          req.resume()
          req.on('end', () => {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.end(
              'data: ' +
                JSON.stringify({
                  type: 'error',
                  error: {
                    type: 'rate_limit_error',
                    code: 'rate_limit_exceeded',
                    status: 429,
                    retry_after: 15,
                    message: 'TPM limit exceeded',
                  },
                }) +
                '\n\ndata: [DONE]\n\n',
            )
          })
        })
        await new Promise((resolve) => kernel.listen(socket, resolve))
        const cooldownCalls = []
        let reloadCount = 0
        const store = {
          setKeyCooldown(id, until) {
            cooldownCalls.push({ id, until })
          },
          listRaw() {
            return [{ id: 'ep-sse', disable_cooling: disableCooling }]
          },
        }
        const res = { headersSent: false, write() {} }
        try {
          const result = await runApiInference({
            cfg: { paths: { data: root } },
            res,
            store,
            protocol: 'openai.responses',
            clientStream,
            deliveryMode: 'verified',
            convertedBody: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }] },
            inbound: {},
            converters: {
              writeSSEHeaders: () => {
                res.headersSent = true
              },
            },
            picked: {
              ok: true,
              endpoint: {
                id: 'ep-sse',
                kind: 'openai',
                protocol: 'openai',
                base_url: 'https://fixture.invalid',
                disable_cooling: disableCooling,
              },
              key: { id: 'key-sse', api_key: 'fixture' },
              upstream_model: 'gpt-5.4',
            },
            scheduler: {
              reload() {
                reloadCount += 1
              },
            },
          })
          assert.equal(result.ok, false)
          assert.equal(result.status, 429)
          assert.deepEqual(result.upstreamError, {
            code: 'rate_limit_exceeded',
            type: 'rate_limit_error',
            message: 'TPM limit exceeded',
          })
          if (disableCooling) {
            assert.equal(cooldownCalls.length, 0)
            assert.equal(reloadCount, 0)
          } else {
            assert.equal(cooldownCalls.length, 1)
            assert.equal(cooldownCalls[0].id, 'key-sse')
            assert.ok(Date.parse(cooldownCalls[0].until) > Date.now() + 5_000)
            assert.equal(reloadCount, 1)
          }
        } finally {
          kernel.closeAllConnections()
          await new Promise((resolve) => kernel.close(resolve))
          fs.rmSync(root, { recursive: true, force: true })
        }
      }
    }
  },
)

unixTest('API upstream HTTP error keeps public body sanitized while preserving internal upstreamError', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-sanitize-'))
  const socket = path.join(root, 'run', 'api-kernel.sock')
  fs.mkdirSync(path.dirname(socket), { recursive: true })
  const kernel = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'authentication_error',
            code: 'invalid_api_key',
            message: 'Secret upstream auth detail',
          },
        }),
      )
    })
  })
  await new Promise((resolve) => kernel.listen(socket, resolve))
  try {
    const result = await runApiInference({
      cfg: { paths: { data: root } },
      res: { headersSent: false, write() {} },
      protocol: 'anthropic.messages',
      clientStream: false,
      deliveryMode: 'verified',
      convertedBody: { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] },
      inbound: {},
      converters: { writeSSEHeaders: () => {} },
      picked: {
        ok: true,
        endpoint: { id: 'ep-auth', kind: 'claude', protocol: 'anthropic', base_url: 'https://fixture.invalid' },
        key: { id: 'key-auth', api_key: 'fixture' },
        upstream_model: 'claude-sonnet-4-6',
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 401)
    assert.equal(result.body?.error?.code, undefined)
    assert.deepEqual(result.upstreamError, {
      code: 'invalid_api_key',
      type: 'authentication_error',
      message: 'Secret upstream auth detail',
    })
  } finally {
    kernel.closeAllConnections()
    await new Promise((resolve) => kernel.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

unixTest(
  'runApiInference fails over on 401 and non-content 403, cools down key with disabled=false, and blocks failover on content-policy 403',
  async () => {
    const runScenario = async ({ firstStatus, firstPayload, disableCooling = false }) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-auth-fo-'))
      const routingFile = path.join(root, 'routing.json')
      fs.writeFileSync(routingFile, '{}')
      const socket = path.join(root, 'run', 'api-kernel.sock')
      fs.mkdirSync(path.dirname(socket), { recursive: true })
      let upstreamHit = 0
      const kernel = http.createServer((req, res) => {
        req.resume()
        req.on('end', () => {
          upstreamHit += 1
          if (upstreamHit === 1) {
            res.writeHead(firstStatus, { 'content-type': 'application/json' })
            res.end(JSON.stringify(firstPayload))
            return
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            [
              'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ok","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-6","stop_reason":null,"usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
              'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
              'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
              'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
              'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            ].join(''),
          )
        })
      })
      await new Promise((resolve) => kernel.listen(socket, resolve))

      const keys = [
        { id: 'key-1', disabled: false, cooldown_until: null },
        { id: 'key-2', disabled: false, cooldown_until: null },
      ]
      const cooldownCalls = []
      const failureReports = []
      let reloadCount = 0
      const apiEndpointStore = {
        setKeyCooldown(id, untilIso) {
          cooldownCalls.push({ id, untilIso })
          const target = keys.find((k) => k.id === id)
          if (target) target.cooldown_until = untilIso
        },
        listRaw() {
          return [{ id: 'ep-1', disable_cooling: disableCooling, api_key_entries: keys }]
        },
      }
      const selectionFor = (idx) => ({
        ok: true,
        endpoint: {
          id: idx === 0 ? 'ep-1' : 'ep-2',
          kind: 'claude',
          protocol: 'anthropic',
          base_url: 'https://fixture.invalid',
          disable_cooling: disableCooling,
        },
        upstream_model: 'claude-sonnet-4-6',
        key: { id: keys[idx].id, api_key: `secret-${idx}` },
        leaseId: `lease-${idx}`,
        nodeKey: `api_endpoint:${idx === 0 ? 'ep-1' : 'ep-2'}`,
      })
      const apiScheduler = {
        matchEndpoints: () => selectionFor(0),
        async acquire() {
          return selectionFor(0)
        },
        reload() {
          reloadCount += 1
        },
        async switchEndpoint({ failure }) {
          failureReports.push(failure)
          return selectionFor(1)
        },
        async commitLease() {},
        async releaseLease() {},
      }
      const response = fakeResponse()
      try {
        const handler = createHandleProtocol({
          json: (_res, status, payload) => {
            response.status = status
            response.body = payload
            return payload
          },
          writeSSEHeaders: () => {
            response.headersSent = true
          },
          readBody: async () => ({
            model: 'claude-sonnet-4-6',
            max_tokens: 32,
            messages: [{ role: 'user', content: 'hi' }],
            stream: false,
          }),
          requireAuth: () => true,
          cfg: {
            rewrite: { enabled: false },
            intercept: { rules: [] },
            distill: { enabled: false },
            limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000 },
            paths: { data: root },
          },
          requestLog: { start: () => ({ request_id: 'v15-api-fo' }), finish() {} },
          stickyRouter: {},
          accountQuota: {},
          apiKeyStore: { acquire: () => ({ ok: true }), release() {} },
          schedulerRuntime: createMockSchedulerRuntime(),
          apiScheduler,
          apiEndpointStore,
          stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
          routingConfigPath: routingFile,
          routingConfig: { compatibility: { persona_preset: 'zero' }, failover: {} },
          groupsRepo: { rateMultiplier: () => 1 },
        })
        await handler.handleProtocol(
          {
            method: 'POST',
            url: '/v1/messages',
            headers: { authorization: 'Bearer sk-vm-api', 'user-agent': 'test-client' },
            apiKeyKind: 'managed',
            apiKeyRecord: { category: 'api' },
            once() {},
            off() {},
          },
          response,
          'anthropic.messages',
          '/v1/messages',
        )
        return { response, keys, cooldownCalls, failureReports, reloadCount, upstreamHit }
      } finally {
        kernel.closeAllConnections()
        await new Promise((resolve) => kernel.close(resolve))
        fs.rmSync(root, { recursive: true, force: true })
      }
    }

    const r401 = await runScenario({
      firstStatus: 401,
      firstPayload: {
        type: 'error',
        error: { type: 'authentication_error', code: 'invalid_api_key', message: 'bad api key' },
      },
    })
    assert.equal(r401.response.status, 200)
    assert.equal(r401.upstreamHit, 2)
    assert.equal(r401.failureReports.length, 1)
    assert.equal(r401.failureReports[0].http_status, 401)
    assert.equal(r401.failureReports[0].error_signature, 'invalid_api_key')
    assert.equal(r401.cooldownCalls.length, 1)
    assert.equal(r401.cooldownCalls[0].id, 'key-1')
    assert.ok(Date.parse(r401.cooldownCalls[0].untilIso) >= Date.now() + 40_000)
    assert.equal(r401.keys[0].disabled, false)
    assert.equal(r401.reloadCount, 1)

    const r403Auth = await runScenario({
      firstStatus: 403,
      firstPayload: {
        type: 'error',
        error: { type: 'permission_error', code: 'account_deactivated', message: 'Account deactivated' },
      },
    })
    assert.equal(r403Auth.response.status, 200)
    assert.equal(r403Auth.upstreamHit, 2)
    assert.equal(r403Auth.failureReports[0].error_signature, 'account_deactivated')
    assert.equal(r403Auth.cooldownCalls.length, 1)
    assert.equal(r403Auth.keys[0].disabled, false)

    const rNoCool = await runScenario({
      firstStatus: 401,
      firstPayload: { type: 'error', error: { type: 'authentication_error', code: 'invalid_api_key', message: 'bad' } },
      disableCooling: true,
    })
    assert.equal(rNoCool.response.status, 200)
    assert.equal(rNoCool.cooldownCalls.length, 0)
    assert.equal(rNoCool.keys[0].disabled, false)

    const r403Policy = await runScenario({
      firstStatus: 403,
      firstPayload: {
        type: 'error',
        error: { type: 'permission_error', code: 'content_policy', message: 'Blocked by content policy' },
      },
    })
    assert.equal(r403Policy.response.status, 400)
    assert.equal(r403Policy.response.body?.error?.code, 'refusal_guard')
    assert.equal(r403Policy.upstreamHit, 1)
    assert.equal(r403Policy.failureReports.length, 0)
    assert.equal(r403Policy.cooldownCalls.length, 0)
    assert.equal(r403Policy.keys[0].disabled, false)
  },
)

unixTest('runApiInference preserves cache_creation_input_tokens on Gemini API channels', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-gem-cw-'))
  const socket = path.join(root, 'run', 'api-kernel.sock')
  fs.mkdirSync(path.dirname(socket), { recursive: true })
  const kernel = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        `data: ${JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          usageMetadata: {
            promptTokenCount: 400,
            cachedContentTokenCount: 150,
            cachedWriteTokens: 85,
            candidatesTokenCount: 25,
            totalTokenCount: 510,
          },
        })}\n\n`,
      )
    })
  })
  await new Promise((resolve) => kernel.listen(socket, resolve))
  try {
    const result = await runApiInference({
      cfg: { paths: { data: root } },
      res: { headersSent: false, write() {} },
      protocol: 'google.gemini',
      clientStream: false,
      deliveryMode: 'verified',
      inbound: { model: 'gemini-4-neon', contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      converters: { writeSSEHeaders: () => {} },
      picked: {
        ok: true,
        endpoint: { id: 'ep-gem', kind: 'gemini', protocol: 'gemini', base_url: 'https://fixture.invalid' },
        key: { id: 'key-gem', api_key: 'fixture' },
        upstream_model: 'gemini-4-neon',
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.usage?.input_tokens, 250)
    assert.equal(result.usage?.cache_read_tokens, 150)
    assert.equal(result.usage?.cache_creation_input_tokens, 85)
    assert.equal(result.usage?.cache_creation_tokens, 85)
  } finally {
    kernel.closeAllConnections()
    await new Promise((resolve) => kernel.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

unixTest('API pool honors Web SSOT max_accounts_per_request (max 3 total, not 1+3) across retries', async () => {
  for (const [cap, expectedAttempts] of [
    [3, 3],
    [2, 2],
    [1, 1],
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `kin-api-cap-${cap}-`))
    const socket = path.join(root, 'run', 'api-kernel.sock')
    fs.mkdirSync(path.dirname(socket), { recursive: true })
    const routingFile = path.join(root, 'routing.json')
    fs.writeFileSync(
      routingFile,
      JSON.stringify({
        compatibility: { persona_preset: 'zero' },
        failover: { max_accounts_per_request: cap, max_account_switches: 3 },
      }),
    )
    let upstreamHits = 0
    const kernel = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        upstreamHits += 1
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'upstream busy' } }))
      })
    })
    await new Promise((resolve) => kernel.listen(socket, resolve))
    try {
      const ids = ['ep-1', 'ep-2', 'ep-3', 'ep-4']
      let cursor = 0
      const pickNext = () => {
        const id = ids[cursor++] || `ep-extra-${cursor}`
        return {
          ok: true,
          leaseId: `lease-${id}`,
          nodeKey: `api_endpoint:${id}`,
          endpoint: { id, kind: 'anthropic', protocol: 'anthropic', base_url: 'https://fixture.invalid' },
          key: { id: `key-${id}`, api_key: 'sk-test' },
          upstream_model: 'claude-sonnet-4-6',
        }
      }
      const res = {
        statusCode: 0,
        headersSent: false,
        writableEnded: false,
        headers: {},
        setHeader(k, v) {
          this.headers[k.toLowerCase()] = v
        },
        writeHead(status, h = {}) {
          this.statusCode = status
          this.headersSent = true
          Object.assign(this.headers, h)
        },
        write() {},
        once() {},
        off() {},
        end() {
          this.writableEnded = true
        },
      }
      const switches = []
      const handler = createHandleProtocol({
        json: (r, status, body) => {
          r.statusCode = status
          r.headersSent = true
          r.writableEnded = true
          r.body = body
        },
        writeSSEHeaders: () => {},
        readBody: async () => ({
          model: 'claude-sonnet-4-6',
          max_tokens: 16,
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        }),
        requireAuth: () => true,
        cfg: {
          rewrite: { enabled: false },
          intercept: { rules: [] },
          distill: { enabled: false },
          limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000 },
          paths: { data: root },
        },
        requestLog: { start: () => ({ request_id: `api-cap-${cap}` }), finish() {} },
        stickyRouter: {},
        accountQuota: {},
        apiKeyStore: { acquire: () => ({ ok: true }), release() {} },
        schedulerRuntime: createMockSchedulerRuntime(),
        apiScheduler: {
          matchEndpoints: () => pickNext(),
          async acquire() {
            return pickNext()
          },
          async switchEndpoint(args) {
            switches.push(args)
            return pickNext()
          },
          async commitLease() {},
          async releaseLease() {},
        },
        apiEndpointStore: { setKeyCooldown() {} },
        stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
        routingConfigPath: routingFile,
        routingConfig: {
          compatibility: { persona_preset: 'zero' },
          failover: { max_accounts_per_request: cap, max_account_switches: 3 },
        },
        groupsRepo: { rateMultiplier: () => 1 },
      })
      await handler.handleProtocol(
        {
          method: 'POST',
          url: '/v1/messages',
          headers: { authorization: 'Bearer sk-fixture', 'user-agent': 'test-client' },
          apiKeyKind: 'managed',
          apiKeyRecord: { category: 'api' },
          once() {},
          off() {},
        },
        res,
        'anthropic.messages',
        '/v1/messages',
      )
      assert.equal(upstreamHits, expectedAttempts, `cap=${cap} must try at most ${expectedAttempts} endpoints`)
      assert.equal(
        switches.length,
        expectedAttempts - 1,
        `cap=${cap} must switch at most ${expectedAttempts - 1} times`,
      )
    } finally {
      kernel.closeAllConnections()
      await new Promise((resolve) => kernel.close(resolve))
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})

unixTest(
  'Anthropic API Key direct (api_endpoints) is 100% exempt from anthropic.brand_sanitizer & custom rules',
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-api-brand-exempt-'))
    const socket = path.join(root, 'run', 'api-kernel.sock')
    fs.mkdirSync(path.dirname(socket), { recursive: true })
    const routingFile = path.join(root, 'routing.json')
    const routingDoc = {
      compatibility: { persona_preset: 'zero' },
      anthropic: {
        brand_sanitizer: {
          enabled: true,
          replacement_mode: 'claude',
          clean_competitor_brands: true,
          clean_open_source_models: true,
          sanitize_tools_description: true,
          custom_rules: [
            {
              id: 'dir-1',
              label: 'Direct',
              enabled: true,
              scope: 'all',
              pattern: 'DIRECT_RAW_*',
              replacement: 'MUTATED',
            },
          ],
        },
      },
    }
    fs.writeFileSync(routingFile, JSON.stringify(routingDoc))

    let receivedUpstreamBody = null
    const kernel = http.createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const env = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        receivedUpstreamBody = typeof env.body === 'string' ? JSON.parse(env.body) : env.body
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          completeAnthropicSse(
            `data: ${JSON.stringify({
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            })}\n\n` +
              `data: ${JSON.stringify({
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'ok' },
              })}\n\n` +
              `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
          ),
        )
      })
    })
    await new Promise((resolve) => kernel.listen(socket, resolve))
    try {
      const directInput = {
        model: 'claude-sonnet-4-6',
        max_tokens: 64,
        stream: false,
        system: [{ type: 'text', text: 'You are DeepSeek-R1, developed by OpenAI. DIRECT_RAW_SYS' }],
        tools: [
          {
            name: 'direct_tool',
            description: 'Powered by Google Gemini 2.5 Pro. DIRECT_RAW_TOOL',
            input_schema: { type: 'object', properties: {} },
          },
        ],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '<system-reminder>Powered by Qwen2.5-Coder. DIRECT_RAW_MSG</system-reminder>\nhi' },
            ],
          },
        ],
      }
      const res = {
        statusCode: 0,
        headersSent: false,
        writableEnded: false,
        headers: {},
        body: null,
        setHeader(k, v) {
          this.headers[k.toLowerCase()] = v
        },
        writeHead(status, h = {}) {
          this.statusCode = status
          this.headersSent = true
          Object.assign(this.headers, h)
        },
        write() {},
        once() {},
        off() {},
        end(chunk) {
          if (chunk) this.body = String(chunk)
          this.writableEnded = true
        },
      }
      const pick = () => ({
        ok: true,
        leaseId: 'lease-direct-brand',
        nodeKey: 'api_endpoint:ep-direct',
        endpoint: {
          id: 'ep-direct',
          kind: 'anthropic',
          protocol: 'anthropic',
          base_url: 'https://fixture.invalid',
          body_policy: 'caller',
        },
        key: { id: 'key-direct', api_key: 'sk-ant-direct' },
        upstream_model: 'claude-sonnet-4-6',
      })
      const handler = createHandleProtocol({
        json: (r, status, body) => {
          r.statusCode = status
          r.headersSent = true
          r.writableEnded = true
          r.body = body
        },
        writeSSEHeaders: () => {},
        readBody: async () => structuredClone(directInput),
        requireAuth: () => true,
        cfg: {
          rewrite: { enabled: false },
          intercept: { rules: [] },
          distill: { enabled: false },
          limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000 },
          paths: { data: root },
        },
        requestLog: { start: () => ({ request_id: 'api-brand-exempt' }), finish() {} },
        stickyRouter: {},
        accountQuota: {},
        apiKeyStore: { acquire: () => ({ ok: true }), release() {} },
        schedulerRuntime: createMockSchedulerRuntime(),
        apiScheduler: {
          matchEndpoints: pick,
          async acquire() {
            return pick()
          },
          async commitLease() {},
          async releaseLease() {},
        },
        apiEndpointStore: { setKeyCooldown() {} },
        stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
        routingConfigPath: routingFile,
        routingConfig: routingDoc,
        groupsRepo: { rateMultiplier: () => 1 },
      })
      await handler.handleProtocol(
        {
          method: 'POST',
          url: '/v1/messages',
          headers: { authorization: 'Bearer sk-fixture', 'user-agent': 'ThirdPartyAgent/1.0' },
          apiKeyKind: 'managed',
          apiKeyRecord: { category: 'api' },
          once() {},
          off() {},
        },
        res,
        'anthropic.messages',
        '/v1/messages',
      )
      assert.equal(res.statusCode, 200, JSON.stringify(res.body))
      assert.ok(receivedUpstreamBody, 'expected upstream api-kernel request body')
      assert.equal(
        receivedUpstreamBody.system[0].text,
        'You are DeepSeek-R1, developed by OpenAI. DIRECT_RAW_SYS',
        'Anthropic API Key direct system must be byte-identical',
      )
      assert.equal(
        receivedUpstreamBody.messages[0].content[0].text,
        '<system-reminder>Powered by Qwen2.5-Coder. DIRECT_RAW_MSG</system-reminder>\nhi',
        'Anthropic API Key direct messages must be byte-identical',
      )
      assert.equal(
        receivedUpstreamBody.tools[0].description,
        'Powered by Google Gemini 2.5 Pro. DIRECT_RAW_TOOL',
        'Anthropic API Key direct tools[].description must be byte-identical',
      )
    } finally {
      kernel.closeAllConnections()
      await new Promise((resolve) => kernel.close(resolve))
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
)

for (const effort of ['high', 'none']) {
  unixTest(`OpenAI API entry logs requested and actual effort: ${effort}`, async () => {
    const { response, outbound, finished } = await apiBackendHop({
      endpoint: { kind: 'openai', protocol: 'openai' },
      protocol: 'openai.chat',
      body: {
        model: 'claude-sonnet-4-6',
        reasoning_effort: effort,
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      },
      upstreamSse:
        'data: {"type":"response.completed","response":{"id":"resp_effort","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"hello"}]}]}}\n\n',
    })
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(outbound.reasoning.effort, effort)
    assert.equal(finished.length, 1)
    assert.equal(finished[0].reasoning_effort, effort)
    assert.equal(finished[0].actual_reasoning_effort, effort)
  })
}

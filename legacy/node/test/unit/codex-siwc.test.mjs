import fc from 'fast-check'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { EventEmitter, on, once } from 'node:events'
import { SiwcResponsesSocket } from '../../src/lib/transport/siwc-websocket.mjs'
import { streamSiwcResponses } from '../../src/lib/transport/siwc-responses.mjs'
import { createSocksProxyAgent } from '../../src/lib/vm/proxy-agent.mjs'
import { spawn } from 'node:child_process'
import { ensureRedaction } from '../../src/lib/redaction/runtime.mjs'
import { WebSocket } from 'ws'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { beforeEach, test } from 'node:test'
import nodeFetch, { Response } from 'node-fetch'
import { CodexSiwcService, SIWC_REDIRECT_URI, SIWC_RESOURCE } from '../../src/lib/oauth/codex-siwc.mjs'
import { createNodeEgressSocks, startNodeEgressSocks, stopNodeEgressSocks } from '../../src/lib/cluster/node-egress-socks.mjs'
import { handleCodexImages, handleCodexProtocol, handleCodexSearch } from '../../src/lib/protocol/handle-codex.mjs'
import { CODEX_IMAGE_EDITS_URL, CODEX_IMAGE_GENERATIONS_URL, CODEX_SEARCH_URL } from '../../src/lib/protocol/codex-models.mjs'
import {
  resetGptModelPolicy,
  saveGptModelPolicy,
  syncGptIdsIntoPolicy,
} from '../../src/lib/protocol/gpt-model-policy.mjs'
import { holdOpenAIAccount, openAIAccountHold, resetOpenAIAccountRuntime } from '../../src/lib/pool/openai-account-runtime.mjs'
import { summarizeVm, getVm, listVms, persistCodexUsage } from '../../src/lib/vm/vm-registry.mjs'
import { createSchedulerRuntime } from '../../src/lib/scheduler/scheduler-runtime.mjs'
import { SchedulerApiError } from '../../src/lib/transport/scheduler-client.mjs'
import { codexCredentialPath, readCodexAccounts, writeCodexAccounts } from '../../src/lib/vm/codex-slot.mjs'
import { writeCodexSiwc } from '../../src/lib/vm/codex-siwc-store.mjs'
import { resolveTestModels, runVmTestChat } from '../../src/lib/admin/vm-test-chat.mjs'
import { buildVmDetail, buildVmList } from '../../src/lib/admin/panel-api.mjs'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { withVmLock } from '../../src/lib/vm/vm-file.mjs'
import { calculateCost } from '../../src/lib/admin/pricing.mjs'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'
import { createResponsesWsHandler } from '../../src/lib/protocol/responses-ws.mjs'

import { captureOpenaiAuth, readOpenaiAuthBlock, recordOpenaiAuthResult } from '../../src/lib/oauth/openai-auth-state.mjs'
import { codexClientCatalog } from '../../src/lib/protocol/codex-client-catalog.mjs'
import { nativePersistentModels, saveNativePersistentCatalog } from '../../src/lib/protocol/codex-persistent-catalog.mjs'
import { sanitizeCodexCatalogMetadata } from '../../src/lib/protocol/codex-models.mjs'
import { createMockSchedulerRuntime } from '../helpers/mock-scheduler-runtime.mjs'
import { listenSiwcWireProvider } from '../helpers/siwc-wire-provider.mjs'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const issuer = 'https://auth.openai.com'
const authClaim = 'https://api.openai.com/auth'
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
const model = 'gpt-5.4'

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
function jwt(claims) {
  const unsigned = b64({ alg: 'RS256', kid: 'mock-signing-key' }) + '.' + b64(claims)
  return unsigned + '.' + sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')
}

function slot(root, id, extra = {}) {
  const vm = {
    id,
    platform: 'openai',
    family: 'codex',
    status: 'running',
    schedulable: true,
    proxy: { id: 'px-bound', type: 'http', url: 'http://127.0.0.1:18200' },
    ...extra,
  }
  fs.mkdirSync(path.join(root, 'vms', id), { recursive: true })
  fs.writeFileSync(path.join(root, 'vms', id + '.json'), JSON.stringify(vm))
  writeCodexAccounts(root, id, [
    {
      id_token: jwt({
        sub: 'subject-' + id,
        email: id + '@example.com',
        email_verified: true,
        [authClaim]: { chatgpt_account_id: 'workspace-' + id },
      }),
      access_token: 'ordinary-access-' + id,
      refresh_token: 'ordinary-refresh-' + id,
      chatgpt_account_id: 'workspace-' + id,
    },
  ])
  return vm
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function renewalHits(f) {
  return f.hits.filter(({ init }) => String(init.body).startsWith('grant_type=refresh_token'))
}

function sse(events, headers = {}) {
  const body = events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('')
  const content = Buffer.from(body)
  // A split inside a UTF-8 character must not corrupt the streamed text.
  const split = content.indexOf(Buffer.from('你好')) + 1
  return new Response(Readable.from([content.subarray(0, split), content.subarray(split)]), {
    headers: { 'content-type': 'text/event-stream', 'x-request-id': 'mock-request-1', ...headers },
  })
}

function completion(id = 'resp_mock') {
  return {
    type: 'response.completed',
    response: {
      id,
      object: 'response',
      model,
      status: 'completed',
      output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '你好' }] }],
      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
    },
  }
}

function listedModel(slug, tiers = ['priority', 'ultrafast']) {
  return { slug, display_name: 'Mock GPT', visibility: 'list', supported_in_api: true, service_tiers: tiers.map((id) => ({ id })) }
}

function persistentModel(slug = model) {
  return {
    ...listedModel(slug),
    supported_reasoning_levels: [{ effort: 'high' }, { effort: 'persistent' }],
    experimental_supported_tools: ['clock'],
    model_messages: {
      persistent_instructions: 'Keep working.',
      persistent_turn_budget: { budget_seconds: 900, instructions: 'Watch the time.', deadline_template: '{{ deadline }}' },
    },
  }
}

function fixture(t, extra, { catalogModel = model } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-siwc-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  const vm = slot(root, 'a-siwc', extra)
  let now = Date.now()
  let authorize
  let issued = 0
  let catalog = () => jsonResponse({ models: [listedModel(catalogModel)] })
  let refresh = () =>
    jsonResponse({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      expires_in: 3600,
      scope,
    })
  let inference = () =>
    sse([
      { type: 'response.created', response: { id: 'resp_mock', model } },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: '你好' },
      completion(),
    ])
  const hits = []
  const options = {
    projectRoot: root,
    getVm: (id) => getVm(root, id),
    now: () => now,
    async fetchImpl(url, init, exit) {
      hits.push({ url, init, exit })
      if (url.endsWith('/jwks.json')) {
        return jsonResponse({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'mock-signing-key' }] })
      }
      if (url.endsWith('/oauth/token')) {
        const form = new URLSearchParams(init.body)
        if (form.get('grant_type') === 'refresh_token') return refresh(form)
        const code = form.get('code')
        assert.equal(form.get('client_id'), 'oaiapp_mock')
        assert.equal(form.get('resource'), SIWC_RESOURCE)
        assert.equal(form.get('redirect_uri'), SIWC_REDIRECT_URI)
        assert.equal(
          createHash('sha256').update(form.get('code_verifier')).digest('base64url'),
          authorize.searchParams.get('code_challenge'),
        )
        const subject = {
          'changed-subject': 'another-siwc-subject',
          'legacy-subject': 'subject-' + exit.vmId,
        }[code]
        return jsonResponse({
          access_token: 'mock-access',
          refresh_token: issued++ === 0 ? 'mock-refresh' : 'mock-refresh-' + issued,
          scope,
          expires_in: 3600,
          earliest_refresh_at: new Date(now + 58 * 60_000).toISOString(),
          id_token: jwt({
            iss: issuer,
            aud: 'oaiapp_mock',
            nonce: authorize.searchParams.get('nonce'),
            exp: Math.floor(now / 1000) + 3600,
            sub: subject || 'siwc-subject-' + exit.vmId,
            email: code === 'wrong-account' ? 'someone-else@example.com' : exit.vmId.toUpperCase() + '@example.com',
            email_verified: code !== 'unverified-email',
            ...(code === 'wrong-workspace' ? { [authClaim]: { chatgpt_account_id: 'another-workspace' } } : {}),
          }),
        })
      }
      if (url.endsWith('/models')) {
        assert.match(init.headers.authorization, /^Bearer (mock|new)-access$/)
        return catalog(exit.vmId)
      }
      assert.equal(url, SIWC_RESOURCE + '/responses')
      assert.match(init.headers.authorization, /^Bearer (mock|new)-access$/)
      return inference(JSON.parse(init.body), exit.vmId, init)
    },
  }
  const siwc = new CodexSiwcService(options)
  return {
    root,
    vm,
    hits,
    siwc,
    options,
    addTime: (ms) => {
      now += ms
    },
    setRefresh: (fn) => {
      refresh = fn
    },
    setInference: (fn) => {
      inference = fn
    },
    setCatalog: (fn) => { catalog = fn },
    async start(vmId = vm.id) {
      const session = await siwc.start(vmId)
      authorize = new URL(session.auth_url)
      return session
    },
    callback(session, code = 'auth-code', client = '&client_id=oaiapp_mock') {
      return SIWC_REDIRECT_URI + '?state=' + session.session_id + '&code=' + code + client
    },
    async bind(vmId = vm.id) {
      const session = await this.start(vmId)
      return siwc.finish(vmId, session.session_id, this.callback(session))
    },
  }
}

beforeEach(() => resetOpenAIAccountRuntime())

test('binding verifies the same account, preserves Codex, and supports rebind, stop and local unbind', async (t) => {
  const f = fixture(t)
  const original = fs.readFileSync(path.join(f.root, 'vms', f.vm.id, 'codex-credentials.json'))
  const session = await f.start()
  await assert.rejects(
    f.siwc.finish(f.vm.id, session.session_id, f.callback(session).replace('state=', 'state=wrong')),
    {
      code: 'siwc_state_mismatch',
    },
  )
  assert.equal(f.hits.length, 0)
  await assert.rejects(f.siwc.finish(f.vm.id, session.session_id, f.callback(session, 'wrong-account')), {
    code: 'siwc_account_mismatch',
  })
  const wrongWorkspace = await f.start()
  await assert.rejects(
    f.siwc.finish(f.vm.id, wrongWorkspace.session_id, f.callback(wrongWorkspace, 'wrong-workspace')),
    {
      code: 'siwc_account_mismatch',
    },
  )
  const unverified = await f.start()
  await assert.rejects(f.siwc.finish(f.vm.id, unverified.session_id, f.callback(unverified, 'unverified-email')), {
    code: 'siwc_account_unverified',
  })
  assert.equal(f.siwc.view(f.vm.id).enabled, false)
  const result = await f.bind()
  assert.equal(result.enabled, true)
  assert.equal(result.status, 'ready')
  assert.deepEqual(
    result.models.map((item) => item.id),
    [model],
  )
  assert.doesNotMatch(JSON.stringify(result), /mock-access|mock-refresh|oaiapp_mock/)
  assert.deepEqual(fs.readFileSync(path.join(f.root, 'vms', f.vm.id, 'codex-credentials.json')), original)
  const firstHost = f.siwc.read(f.vm.id).host_id
  assert.equal(f.siwc.read(f.vm.id).siwc_subject, 'siwc-subject-' + f.vm.id)

  const returning = await f.start()
  const authUrl = new URL(returning.auth_url)
  assert.equal(authUrl.searchParams.get('client_id'), 'oaiapp_mock')
  assert.equal(authUrl.searchParams.get('ext_agent_host_id'), firstHost)
  const previous = f.siwc.read(f.vm.id)
  await assert.rejects(f.siwc.finish(f.vm.id, returning.session_id, f.callback(returning, 'changed-subject', '')), {
    code: 'siwc_account_mismatch',
  })
  assert.deepEqual(f.siwc.read(f.vm.id), previous)
  assert.equal((await f.siwc.setEnabled(f.vm.id, false)).bound, true)
  assert.equal((await f.siwc.setEnabled(f.vm.id, true)).enabled, true)
  assert.equal((await f.siwc.unbind(f.vm.id)).bound, false)
  assert.doesNotMatch(JSON.stringify(f.siwc.read(f.vm.id)), /access_token|refresh_token|id_token/)
  const rebind = await f.start()
  assert.equal((await f.siwc.finish(f.vm.id, rebind.session_id, f.callback(rebind, 'renew', ''))).enabled, true)
  assert.equal(
    f.hits.some(({ url }) => url.includes('/revoke')),
    false,
  )
})

test('a saved registration created before SIWC subjects were stored still reauthorizes', async (t) => {
  const f = fixture(t)
  const session = await f.start()
  const { host_id } = f.siwc.read(f.vm.id)
  await f.siwc.finish(f.vm.id, session.session_id, f.callback(session, 'legacy-subject'))
  const { siwc_subject, ...legacy } = f.siwc.read(f.vm.id)
  assert.equal(siwc_subject, 'subject-' + f.vm.id)
  writeCodexSiwc(f.root, f.vm.id, legacy)
  const rebind = await f.start()
  assert.equal(new URL(rebind.auth_url).searchParams.get('client_id'), 'oaiapp_mock')
  assert.equal((await f.siwc.finish(f.vm.id, rebind.session_id, f.callback(rebind, 'legacy-subject', ''))).bound, true)
  assert.equal(f.siwc.read(f.vm.id).host_id, host_id)
})

test('cancelling or replacing the native identity invalidates an outstanding binding', async (t) => {
  const f = fixture(t)
  const first = await f.start()
  assert.equal(f.siwc.cancel(f.vm.id, first.session_id), true)
  await assert.rejects(f.siwc.finish(f.vm.id, first.session_id, f.callback(first)), { code: 'siwc_session_expired' })
  const next = await f.start()
  writeCodexAccounts(f.root, f.vm.id, [{ id_token: jwt({ sub: 'other-user' }), access_token: 'different' }])
  await assert.rejects(f.siwc.finish(f.vm.id, next.session_id, f.callback(next)), { code: 'siwc_account_changed' })
  assert.equal(f.hits.length, 0)
})

test('slot lifecycle can cancel an exchanging callback while holding its record lock', { timeout: 3000 }, async (t) => {
  const f = fixture(t)
  const session = await f.start()
  const entered = Promise.withResolvers()
  const proceed = Promise.withResolvers()
  const fetch = f.siwc.fetchImpl
  f.siwc.fetchImpl = async (...args) => {
    if (args[0].endsWith('/oauth/token')) {
      entered.resolve()
      await proceed.promise
    }
    return fetch(...args)
  }
  const finish = f.siwc.finish(f.vm.id, session.session_id, f.callback(session))
  const rejected = assert.rejects(finish, { code: 'siwc_session_expired' })
  await entered.promise
  await withVmLock(path.join(f.root, 'vms', f.vm.id + '.json'), async () => {
    f.siwc.cancel(f.vm.id)
    proceed.resolve()
    await rejected
  })
  assert.equal(f.siwc.view(f.vm.id).enabled, false)
})

test('renewal respects the server window, single-flights a grant, and survives restart with the rotated record', async (t) => {
  const f = fixture(t)
  const ordinaryFile = codexCredentialPath(f.root, f.vm.id)
  const ordinaryBefore = fs.readFileSync(ordinaryFile)
  await f.bind()
  f.addTime(56 * 60_000)
  await f.siwc.renew(f.vm.id)
  assert.equal(renewalHits(f).length, 0)
  f.addTime(2 * 60_000)
  const earliest = Math.floor((f.options.now() + 59 * 60_000) / 1000)
  f.setRefresh((form) => {
    assert.equal(form.get('client_id'), 'oaiapp_mock')
    assert.equal(form.get('refresh_token'), 'mock-refresh')
    return jsonResponse({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      expires_in: '3600',
      earliest_refresh_at: String(earliest),
    })
  })
  await Promise.all([f.siwc.renew(f.vm.id), f.siwc.renew(f.vm.id), f.siwc.renew(f.vm.id)])
  assert.equal(renewalHits(f).length, 1)
  const restarted = new CodexSiwcService(f.options)
  assert.equal((await restarted.access(f.vm.id)).access_token, 'new-access')
  assert.equal(restarted.read(f.vm.id).refresh_token, 'new-refresh')
  assert.equal(restarted.read(f.vm.id).scope, scope)
  assert.equal(restarted.view(f.vm.id).next_refresh_at, earliest * 1000)
  assert.equal(renewalHits(f).length, 1)

  f.addTime(59 * 60_000)
  f.setRefresh((form) => {
    assert.equal(form.get('refresh_token'), 'new-refresh')
    return jsonResponse({
      access_token: 'newer-access',
      refresh_token: 'newer-refresh',
      expires_in: 3600,
      earliest_refresh_at: 'invalid',
    })
  })
  await restarted.renew(f.vm.id)
  assert.equal(restarted.view(f.vm.id).next_refresh_at, f.options.now() + 55 * 60_000)
  assert.equal(renewalHits(f).length, 2)
  assert.deepEqual(fs.readFileSync(ordinaryFile), ordinaryBefore)
})

test('an expired caller joins an in-flight renewal and waits for the new access token', async (t) => {
  const f = fixture(t)
  await f.bind()
  const started = Promise.withResolvers()
  const reply = Promise.withResolvers()
  f.setRefresh(() => {
    started.resolve()
    return reply.promise
  })
  f.addTime(58 * 60_000)
  assert.equal((await f.siwc.access(f.vm.id)).access_token, 'mock-access')
  await started.promise
  assert.equal(f.siwc.view(f.vm.id).status, 'refresh_pending')
  f.addTime(3 * 60_000)
  const expired = f.siwc.access(f.vm.id)
  reply.resolve(jsonResponse({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }))
  assert.equal((await expired).access_token, 'new-access')
  assert.equal(renewalHits(f).length, 1)
})

const issuerTls = {
  cert: fs.readFileSync(new URL('../../../../test/fixtures/tls/localhost-cert.pem', import.meta.url)),
  key: fs.readFileSync(new URL('../../../../test/fixtures/tls/localhost-key.pem', import.meta.url)),
}

test('proxy preflight and CONNECT rejection persist bounded backoff without consuming a grant', async (t) => {
  const proxy = http.createServer()
  let attempts = 0
  let allow = false
  const issuer = https.createServer(issuerTls, (_req, res) => {
    res.end(JSON.stringify({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }))
  })
  proxy.on('connect', (_req, socket) => {
    attempts++
    if (allow) {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      return issuer.emit('connection', socket)
    }
    // Even an OAuth-shaped proxy response is not a rejection from the issuer.
    const body = JSON.stringify({ error: 'invalid_grant' })
    socket.end(`HTTP/1.1 401 Unauthorized\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => proxy.close())
  const f = fixture(t, { proxy: { id: 'px-bound', url: 'http://127.0.0.1:' + proxy.address().port } })
  await f.bind()
  f.addTime(58 * 60_000)
  f.siwc.proxyPool = { snapshot: () => ({ proxies: [{ id: 'px-bound', enabled: false }] }) }
  await f.siwc.renew(f.vm.id)
  assert.equal(renewalHits(f).length, 0)
  assert.equal(f.siwc.view(f.vm.id).status, 'refresh_backoff')
  assert.equal(f.siwc.view(f.vm.id).next_refresh_at, f.options.now() + 30_000)

  const restarted = new CodexSiwcService({
    ...f.options,
    fetchImpl: (_url, init) => {
      init.agent.options.ca = issuerTls.cert
      return nodeFetch('https://localhost/token', init)
    },
  })
  await restarted.renew(f.vm.id)
  assert.equal(attempts, 0)
  f.addTime(30_000)
  for (const delay of [60_000, 120_000, 240_000, 300_000, 300_000]) {
    const count = attempts
    await restarted.renew(f.vm.id)
    assert.equal(restarted.view(f.vm.id).status, 'refresh_backoff')
    assert.equal(restarted.view(f.vm.id).last_refresh_error.stage, 'proxy_connect')
    assert.equal(restarted.view(f.vm.id).last_refresh_error.http_status, 401)
    assert.equal(restarted.read(f.vm.id).refresh_token, 'mock-refresh')
    assert.equal(restarted.view(f.vm.id).next_refresh_at, f.options.now() + delay)
    f.addTime(delay - 1)
    await restarted.renew(f.vm.id)
    assert.equal(attempts, count + 1)
    f.addTime(1)
  }
  allow = true
  assert.equal((await restarted.access(f.vm.id)).access_token, 'new-access')
  assert.equal(restarted.read(f.vm.id).refresh_failures, 0)
  assert.equal(restarted.read(f.vm.id).retry_at, null)
})

test('SIWC direct renewal verifies TLS before handing off and accepts only issuer rejections', async (t) => {
  let received = 0
  const issuer = https.createServer(issuerTls, (_req, res) => {
    received++
    res.writeHead(401)
    res.end(JSON.stringify({ error: 'invalid_grant' }))
  })
  issuer.listen(0, '127.0.0.1')
  await once(issuer, 'listening')
  t.after(() => issuer.close())
  let trusted = false
  const f = fixture(t)
  await f.bind()
  f.addTime(58 * 60_000)
  const service = new CodexSiwcService({
    ...f.options,
    fetchImpl: (_url, init) => {
      if (trusted) init.agent.options.ca = issuerTls.cert
      return nodeFetch('https://127.0.0.1:' + issuer.address().port + '/token', init)
    },
  })
  service.slotExit = () => ({ proxyUrl: '' })
  await service.renew(f.vm.id)
  assert.equal(received, 0)
  assert.equal(service.view(f.vm.id).status, 'refresh_backoff')
  assert.equal(service.view(f.vm.id).last_refresh_error.stage, 'tls_handshake')
  trusted = true
  f.addTime(30_000)
  await service.renew(f.vm.id)
  assert.equal(received, 1)
  assert.equal(service.view(f.vm.id).status, 'reauth_required')
  assert.equal(service.view(f.vm.id).last_refresh_error.code, 'invalid_grant')
})

test('SIWC retries SOCKS and origin TLS failures and never replays a delivered refresh', { timeout: 10_000 }, async (t) => {
  let mode = 'refuse'
  let handshakes = 0
  const received = []
  const timeout = new AbortController()
  const tlsTimeout = new AbortController()
  const tlsClosed = Promise.withResolvers()
  let stalled
  const issuer = https.createServer(issuerTls, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    received.push(new URLSearchParams(body).get('refresh_token'))
    if (mode === 'lose-response') return req.socket.destroy()
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ access_token: 'next-at', refresh_token: 'next-rt', expires_in: 3600, scope }))
  })
  const sockets = new Set()
  const proxy = net.createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.once('data', () => {
      socket.write(Buffer.from([5, 0]))
      socket.once('data', () => {
        handshakes++
        if (mode === 'stall') {
          stalled = socket
          timeout.abort()
          return
        }
        if (mode === 'refuse') return socket.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]))
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
        if (mode === 'reset-tls') return socket.once('data', () => socket.destroy())
        if (mode === 'stall-tls') {
          socket.once('close', tlsClosed.resolve)
          return socket.once('data', () => tlsTimeout.abort())
        }
        issuer.emit('connection', socket)
      })
    })
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    return new Promise((resolve) => proxy.close(resolve))
  })
  const f = fixture(t, { proxy: { id: 'px-bound', url: 'socks5h://127.0.0.1:' + proxy.address().port } })
  await f.bind()
  f.addTime(58 * 60_000)
  const service = new CodexSiwcService({
    ...f.options,
    fetchImpl: (_url, init) => {
      init.agent.options.ca = issuerTls.cert
      const cancel = mode === 'stall' ? timeout : mode === 'stall-tls' ? tlsTimeout : null
      return nodeFetch('https://localhost/token', {
        ...init,
        signal: cancel ? AbortSignal.any([init.signal, cancel.signal]) : init.signal,
      })
    },
  })
  for (const [failure, delay, code] of [['refuse', 30_000, 'socks_connect_failed'], ['stall', 60_000, 'request_timeout']]) {
    mode = failure
    await service.renew(f.vm.id)
    const state = service.view(f.vm.id)
    assert.equal(state.status, 'refresh_backoff')
    assert.equal(state.last_refresh_error.stage, 'proxy_connect')
    assert.equal(state.last_refresh_error.code, code)
    assert.equal(state.last_refresh_error.at, f.options.now())
    assert.equal(state.last_refresh_error.duration_ms, 0)
    assert.equal(state.next_refresh_at, f.options.now() + delay)
    assert.equal(service.read(f.vm.id).refresh_token, 'mock-refresh')
    assert.deepEqual(received, [])
    f.addTime(delay - 1)
    await service.renew(f.vm.id)
    assert.equal(handshakes, failure === 'refuse' ? 1 : 2)
    f.addTime(1)
  }
  // The proxy can still answer the cancelled CONNECT; the old request must not reach the issuer.
  stalled.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
  issuer.emit('connection', stalled)
  mode = 'reset-tls'
  await service.renew(f.vm.id)
  const reset = service.view(f.vm.id)
  assert.equal(reset.status, 'refresh_backoff')
  assert.equal(reset.last_refresh_error.stage, 'tls_handshake')
  assert.equal(reset.last_refresh_error.code, 'ECONNRESET')
  assert.equal(reset.next_refresh_at, f.options.now() + 120_000)
  assert.deepEqual(received, [])
  f.addTime(120_000)
  mode = 'stall-tls'
  await service.renew(f.vm.id)
  await tlsClosed.promise
  const timedOut = service.view(f.vm.id)
  assert.equal(timedOut.status, 'refresh_backoff')
  assert.equal(timedOut.last_refresh_error.stage, 'tls_handshake')
  assert.equal(timedOut.last_refresh_error.code, 'request_timeout')
  assert.equal(timedOut.next_refresh_at, f.options.now() + 240_000)
  assert.deepEqual(received, [])
  f.addTime(240_000)
  mode = 'ok'
  await Promise.all([service.renew(f.vm.id), service.renew(f.vm.id)])
  assert.deepEqual(received, ['mock-refresh'])
  assert.equal(service.read(f.vm.id).refresh_token, 'next-rt')
  assert.equal(service.view(f.vm.id).last_refresh_error, undefined)

  mode = 'lose-response'
  f.addTime(58 * 60_000)
  await service.renew(f.vm.id)
  assert.equal(service.view(f.vm.id).status, 'refresh_outcome_unknown')
  assert.equal(service.view(f.vm.id).last_refresh_error.stage, 'token_exchange')
  assert.equal(service.view(f.vm.id).last_refresh_error.code, 'ECONNRESET')
  assert.equal((await service.access(f.vm.id)).access_token, 'next-at')
  f.addTime(3 * 60_000)
  const restarted = new CodexSiwcService(f.options)
  await assert.rejects(restarted.access(f.vm.id), { code: 'siwc_reauth_required' })
  assert.deepEqual(received, ['mock-refresh', 'next-rt'])
  assert.doesNotMatch(JSON.stringify(restarted.view(f.vm.id)), /next-at|next-rt|localhost|socks5h:/)
})

test('a pending renewal result cannot overwrite a newer binding', async (t) => {
  const f = fixture(t)
  await f.bind()
  for (const oldReply of [
    jsonResponse({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, scope }),
    jsonResponse({ error: 'invalid_grant' }, 400),
  ]) {
    const started = Promise.withResolvers()
    const reply = Promise.withResolvers()
    f.setRefresh(() => {
      started.resolve()
      return reply.promise
    })
    f.addTime(58 * 60_000)
    const renewal = f.siwc.renew(f.vm.id)
    await started.promise
    const revision = f.siwc.read(f.vm.id).revision
    await f.bind()
    const rebound = f.siwc.read(f.vm.id)
    assert.notEqual(rebound.revision, revision)
    reply.resolve(oldReply)
    await renewal
    assert.deepEqual(f.siwc.read(f.vm.id), rebound)
  }
})

test('a response read failure never permits replay, even with a connect error code', async (t) => {
  const f = fixture(t)
  await f.bind()
  f.addTime(58 * 60_000)
  f.setRefresh(() => ({
    status: 200,
    json: async () => {
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' })
    },
  }))
  await f.siwc.renew(f.vm.id)
  assert.equal(f.siwc.view(f.vm.id).status, 'refresh_outcome_unknown')
  assert.equal(f.siwc.view(f.vm.id).last_refresh_error.stage, 'token_response')
  assert.equal(f.siwc.view(f.vm.id).last_refresh_error.http_status, 200)
  assert.equal(f.siwc.view(f.vm.id).next_refresh_at, null)
  assert.equal((await f.siwc.access(f.vm.id)).access_token, 'mock-access')
  f.addTime(3 * 60_000)
  await assert.rejects(f.siwc.access(f.vm.id), { code: 'siwc_reauth_required' })
  assert.equal(renewalHits(f).length, 1)
})

test('SIWC records an HTTP failure without storing the response body or unknown error code', async (t) => {
  const f = fixture(t)
  await f.bind()
  f.addTime(58 * 60_000)
  f.setRefresh(() => {
    f.addTime(321)
    return jsonResponse({ error: 'private-body-example', error_description: 'socks5://example.invalid' }, 503)
  })
  await f.siwc.renew(f.vm.id)
  assert.deepEqual(f.siwc.read(f.vm.id).last_refresh_error, {
    at: f.options.now(), stage: 'token_response', code: 'siwc_token_exchange_failed', duration_ms: 321, http_status: 503,
  })
  assert.equal(f.siwc.view(f.vm.id).last_refresh_error.outcome_unknown, true)
  assert.doesNotMatch(JSON.stringify(f.siwc.view(f.vm.id)), /private-body-example|example\.invalid/)
  await f.bind()
  assert.equal(f.siwc.view(f.vm.id).last_refresh_error, undefined)
})

test('a renewed token without the ChatGPT plan scope requires rebinding', async (t) => {
  const f = fixture(t)
  await f.bind()
  f.addTime(58 * 60_000)
  f.setRefresh(() =>
    jsonResponse({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      expires_in: 3600,
      scope: 'openid profile offline_access',
    }),
  )
  await f.siwc.renew(f.vm.id)
  assert.equal(f.siwc.view(f.vm.id).status, 'reauth_required')
  assert.equal(f.siwc.view(f.vm.id).next_refresh_at, null)
  await assert.rejects(f.siwc.access(f.vm.id), { code: 'siwc_reauth_required' })
})

test('lost renewal and an interrupted process do not replay a possibly used grant', async (t) => {
  const f = fixture(t)
  await f.bind()
  f.setRefresh(() => {
    throw new Error('connection lost after submission')
  })
  f.addTime(58 * 60_000)
  await f.siwc.renew(f.vm.id)
  assert.equal(f.siwc.view(f.vm.id).status, 'refresh_outcome_unknown')
  assert.equal((await f.siwc.access(f.vm.id)).access_token, 'mock-access')
  // A legacy interrupted exchange has no saved result.
  writeCodexSiwc(f.root, f.vm.id, { ...f.siwc.read(f.vm.id), state: 'refresh_pending', refresh_token: 'legacy-pending' })
  const restarted = new CodexSiwcService(f.options)
  f.addTime(3 * 60_000)
  await assert.rejects(restarted.access(f.vm.id), { code: 'siwc_reauth_required' })
  assert.equal(restarted.view(f.vm.id).enabled, true)
  assert.equal(restarted.view(f.vm.id).last_refresh_error.code, 'refresh_interrupted')
  assert.equal(restarted.view(f.vm.id).last_refresh_error.outcome_unknown, true)
  assert.equal(f.hits.filter(({ init }) => String(init.body).startsWith('grant_type=refresh_token')).length, 1)
})

test('terminal refresh rejection keeps SIWC mode until the operator switches it off', async (t) => {
  const f = fixture(t)
  await f.bind()
  f.addTime(58 * 60_000)
  f.setRefresh(() => jsonResponse({ error: 'invalid_grant' }, 400))
  await f.siwc.renew(f.vm.id)
  assert.equal(f.siwc.view(f.vm.id).enabled, true)
  assert.equal(f.siwc.view(f.vm.id).status, 'reauth_required')
  assert.equal(f.siwc.view(f.vm.id).last_refresh_error.code, 'invalid_grant')
  assert.equal(f.siwc.view(f.vm.id).last_refresh_error.http_status, 400)
  const denied = await infer(f, 'openai.responses', { input: 'hello', stream: false })
  assert.equal(denied.status, 401)
  assert.equal(denied.payload.error.code, 'siwc_reauth_required')
  assert.equal(f.hits.filter(({ url }) => url.endsWith('/responses')).length, 0)
  await f.siwc.setEnabled(f.vm.id, false)
  const native = await infer(
    f,
    'openai.responses',
    { input: 'hello', stream: false },
    {
      native: async () => ({ ok: true, status: 200, body: completion().response }),
    },
  )
  assert.equal(native.status, 200)
  assert.equal(native.logBag.via, 'codex-kernel')
})

test('legacy unknown renewals expose only the known outcome and a rebind clears it', async (t) => {
  const f = fixture(t)
  await f.bind()
  const saved = f.siwc.read(f.vm.id)
  delete saved.last_refresh_error
  writeCodexSiwc(f.root, f.vm.id, { ...saved, state: 'refresh_outcome_unknown' })
  f.addTime(61 * 60_000)
  const view = f.siwc.view(f.vm.id)
  assert.equal(view.status, 'reauth_required')
  assert.deepEqual(JSON.parse(JSON.stringify(view.last_refresh_error)), { outcome_unknown: true })
  await f.bind()
  assert.equal(f.siwc.view(f.vm.id).last_refresh_error, undefined)
})

test('SIWC handover waits for the owner and adopts the completed rotation', async (t) => {
  const f = fixture(t)
  const { id } = f.vm
  await f.bind()
  const started = Promise.withResolvers()
  const answer = Promise.withResolvers()
  f.setRefresh(() => { started.resolve(); return answer.promise })
  f.addTime(58 * 60_000)
  const rotation = f.siwc.renew(id)
  await started.promise
  f.siwc.stopMaintenance()
  const successor = new CodexSiwcService(f.options)
  let drained = false
  const drain = f.siwc.drainRenewals().then(() => { drained = true })
  const waiting = successor.renew(id)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(drained, false)
  assert.equal(successor.view(id).status, 'refresh_pending')
  answer.resolve(jsonResponse({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }))
  await Promise.all([rotation, drain, waiting])
  assert.equal(renewalHits(f).length, 1)
  assert.equal(successor.view(id).renewal_verified, true)
  assert.equal(successor.view(id).last_refresh_success_at, f.options.now())
  assert.equal(successor.read(id).refresh_token, 'new-refresh')
})

test('SIWC journal retries only local writes and protects duplicate slots and old snapshots', async (t) => {
  const f = fixture(t)
  const { id } = f.vm
  await f.bind()
  const original = f.siwc.read(id)
  const clone = slot(f.root, 'clone')
  writeCodexAccounts(f.root, clone.id, readCodexAccounts(f.root, id))
  writeCodexSiwc(f.root, clone.id, { ...original, revision: 'copy' })
  f.addTime(58 * 60_000)
  const write = f.siwc.write.bind(f.siwc)
  let failures = 0
  f.siwc.write = (key, r) => {
    if (r.state === 'ready' && failures++ === 0) throw Object.assign(new Error('disk error'), { code: 'EIO' })
    return write(key, r)
  }
  await Promise.all([f.siwc.renew(id), f.siwc.renew(clone.id)])
  assert.equal(renewalHits(f).length, 1)
  assert.equal(f.siwc.read(id).refresh_token, 'new-refresh')
  assert.equal(f.siwc.read(clone.id).refresh_token, 'new-refresh')
  const dir = path.join(f.root, 'vms', '.siwc-renewals')
  const entries = fs.readdirSync(dir)
  assert.equal(entries.length, 1)
  assert.match(entries[0], /^[a-f0-9]{64}\.json$/)
  const file = path.join(dir, entries[0])
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /mock-|new-access|new-refresh|oaiapp_mock/)
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  f.addTime(58 * 60_000)
  f.setRefresh(() => jsonResponse({ access_token: 'third', refresh_token: 'third-rt', expires_in: 3600 }))
  await f.siwc.renew(id)
  writeCodexSiwc(f.root, clone.id, { ...original, state: 'refresh_pending', revision: 'copy' })
  const restarted = new CodexSiwcService(f.options)
  await restarted.renew(clone.id)
  assert.equal(restarted.read(clone.id).access_token, 'third')
  assert.equal(renewalHits(f).length, 2)
  writeCodexSiwc(f.root, id, { ...original, revision: 'new-binding' })
  await restarted.renew(id)
  assert.equal(restarted.view(id).status, 'reauth_required')
  assert.equal(renewalHits(f).length, 2)
})

test('SIWC receipt replay retains the newest valid access when a later rotation is uncertain', async (t) => {
  const f = fixture(t)
  const { id } = f.vm
  await f.bind()
  const original = f.siwc.read(id)
  const clone = slot(f.root, 'lagging')
  writeCodexAccounts(f.root, clone.id, readCodexAccounts(f.root, id))
  writeCodexSiwc(f.root, clone.id, { ...original, revision: 'copy' })
  f.addTime(58 * 60_000)
  await f.siwc.renew(id)
  const success = f.options.now()
  f.setRefresh(() => { throw new Error('connection lost after submission') })
  f.addTime(58 * 60_000)
  await f.siwc.renew(id)
  const restarted = new CodexSiwcService(f.options)
  assert.equal((await restarted.access(clone.id)).access_token, 'new-access')
  assert.equal(restarted.view(clone.id).last_refresh_success_at, success)
  assert.equal(restarted.view(clone.id).status, 'refresh_outcome_unknown')
  f.addTime(3 * 60_000)
  await assert.rejects(restarted.access(clone.id), { code: 'siwc_reauth_required' })
  assert.equal(renewalHits(f).length, 2)
})

test('SIWC journal recovers a successful exchange after persistent slot write failure and restart', async (t) => {
  const f = fixture(t)
  const { id } = f.vm
  await f.bind()
  f.addTime(58 * 60_000)
  const write = f.siwc.write.bind(f.siwc)
  f.siwc.write = (key, r) => {
    if (r.state === 'ready') throw new Error('injected write failure')
    return write(key, r)
  }
  await f.siwc.renew(id)
  assert.equal(f.siwc.view(id).status, 'save_pending')
  assert.equal(f.siwc.view(id).last_refresh_error.stage, 'persistence')
  f.addTime(180_000)
  const restarted = new CodexSiwcService(f.options)
  assert.equal((await restarted.access(id)).access_token, 'new-access')
  assert.equal(renewalHits(f).length, 1)
})

test('SIWC rejected access is held until the allowed refresh window and notifies the scheduler', async (t) => {
  const f = fixture(t)
  const { id } = f.vm
  await f.bind()
  const notifications = []
  f.siwc.onBindingChanged = (_, view) => notifications.push(view.dispatch_ready)
  await f.siwc.rejectAccess(id, f.siwc.read(id))
  const state = f.siwc.view(id)
  assert.equal(state.access_valid, false)
  assert.equal(state.renewable, true)
  assert.equal(state.status, 'waiting_refresh')
  assert.equal(state.dispatch_ready, false)
  const pinned = await infer(f, 'openai.responses', { input: 'test', stream: false })
  assert.equal(pinned.status, 503)
  assert.equal(pinned.payload.error.code, 'siwc_refresh_pending')
  assert.equal(renewalHits(f).length, 0)
  f.addTime(58 * 60_000)
  await f.siwc.renew(id)
  assert.deepEqual(notifications, [false, true])
})

test('SIWC catalog proxy 401 cannot reject an access token or start an early renewal', async (t) => {
  const proxy = http.createServer()
  proxy.on('connect', (_req, socket) => socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n'))
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => proxy.close())
  const f = fixture(t, { proxy: { id: 'px-bound', url: 'http://127.0.0.1:' + proxy.address().port } })
  await f.bind()
  const service = new CodexSiwcService({ ...f.options, fetchImpl: nodeFetch })
  await assert.rejects(service.refreshModels(f.vm.id), { code: 'proxy_connect_failed' })
  assert.equal(service.view(f.vm.id).access_valid, true)
  assert.equal((await service.access(f.vm.id)).access_token, 'mock-access')
})

test('SIWC maintenance skips stopped and disabled slots but renews a saved inactive binding', async (t) => {
  const f = fixture(t)
  const { id } = f.vm
  await f.bind()
  await f.siwc.setEnabled(id, false)
  f.addTime(58 * 60_000)
  const current = () => ({ id, codex_siwc: f.siwc.view(id) })
  for (const patch of [{ status: 'stopped' }, { runtime: { stopped: true } }, { status: 'disabled' }]) {
    const service = new CodexSiwcService(f.options)
    service.startMaintenance(() => [{ ...current(), ...patch }])
    await new Promise((resolve) => setImmediate(resolve))
    service.stopMaintenance()
    assert.equal(renewalHits(f).length, 0)
  }
  f.siwc.startMaintenance(() => [{ ...current(), status: 'running' }])
  await f.siwc.drainRenewals()
  f.siwc.stopMaintenance()
  assert.equal(renewalHits(f).length, 1)
  assert.equal(f.siwc.view(id).enabled, false)
})

test('SIWC two controller processes serialize one shared credential in PostgreSQL', {
  skip: !process.env.VM2API_TEST_PG_URL, timeout: 20_000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  const original = f.siwc.read(f.vm.id)
  const clone = slot(f.root, 'independent')
  writeCodexAccounts(f.root, clone.id, readCodexAccounts(f.root, f.vm.id))
  writeCodexSiwc(f.root, clone.id, { ...original, revision: 'standby' })
  f.addTime(58 * 60_000)
  const worker = async (id) => {
    const script = `
      import pg from 'pg'
      import { setTimeout as delay } from 'node:timers/promises'
      import { CodexSiwcService } from './src/lib/oauth/codex-siwc.mjs'
      const [projectRoot, id, now] = process.argv.slice(1)
      const pool = new pg.Pool({ connectionString: process.env.VM2API_TEST_PG_URL, max: 1 })
      const siwc = new CodexSiwcService({
        projectRoot, getPool: () => pool, now: () => Number(now),
        getVm: () => ({ id, family: 'codex', platform: 'openai', status: 'running', proxy: { id: 'px-local' } }),
        fetchImpl: async () => {
          console.log('exchange')
          await delay(350)
          return new Response(JSON.stringify({ access_token: 'rotated', refresh_token: 'fresh-rt', expires_in: 3600 }))
        },
      })
      try {
        await siwc.renew(id)
        if (!siwc.view(id).renewal_verified) throw new Error('missing receipt')
      } finally { await pool.end() }
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, f.root, id, String(f.options.now())],
      { cwd: new URL('../../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', (b) => { stdout += b })
    child.stderr.on('data', (b) => { stderr += b })
    const [code] = await once(child, 'close')
    assert.equal(code, 0, stderr)
    return stdout
  }
  const logs = await Promise.all([worker(f.vm.id), worker(clone.id)])
  assert.equal(logs.join('').match(/exchange/g)?.length, 1)
  assert.equal(f.siwc.read(f.vm.id).access_token, 'rotated')
  assert.equal(f.siwc.read(clone.id).access_token, 'rotated')
})

const routing = {
  codex: {
    protocols: { 'anthropic.messages': { mode: 'convert', enabled: true } },
    convert: { anthropic_to_codex: true },
  },
  failover: { max_same_account_retries: 0 },
}

async function infer(f, protocol, partial, { pin = f.vm.id, native, extraRouting = routing, schedulerRuntime, key, sessions } = {}) {
  const body = { model, ...partial }
  const req = { headers: pin ? { 'x-kin-vm': pin } : {}, apiKeyKind: key ? 'managed' : 'master', apiKeyRecord: key }
  const logBag = {}
  const res = {
    headersSent: false,
    setHeader(name, value) {
      ;(this.headers ||= {})[name] = value
    },
    write(chunk) {
      this.text = (this.text || '') + chunk
    },
    end() {},
  }
  await handleCodexProtocol({
    req,
    res,
    protocol,
    ctx: { body },
    inbound: body,
    logBag,
    stats: { errors: 0, requests: 0, by_route: {} },
    json: (_res, status, payload) => Object.assign(res, { status, payload }),
    writeSSEHeaders: () => {
      res.headersSent = true
    },
    projectRoot: f.root,
    routing: extraRouting,
    siwc: f.siwc,
    sessions,
    schedulerRuntime: schedulerRuntime || createMockSchedulerRuntime({ projectRoot: f.root }),
    ops: {
      writeCodexKernelConfig: () => (native ? null : assert.fail('native Codex configuration')),
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: native || (() => assert.fail('native Codex call')),
    },
  })
  return { ...res, logBag }
}

test('Codex detects tool continuations from the current input tail across protocols', async (t) => {
  const f = fixture(t)
  await f.bind()
  const output = { type: 'function_call_output', call_id: 'fc1', output: 'ok' }
  const tool = { role: 'tool', tool_call_id: 'fc1', content: 'ok' }
  const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'fc1', content: 'ok' }] }
  const assistant = { role: 'assistant', content: 'done' }
  const user = { role: 'user', content: 'next' }
  const seen = []
  const schedulerRuntime = createMockSchedulerRuntime({
    projectRoot: f.root, onAcquire: ({ params }) => seen.push(params.isToolContinuation),
  })
  for (const [protocol, body, expected] of [
    ['openai.responses', { input: 'first', tools: [{ type: 'function', name: 'run' }] }, false],
    ['openai.responses', { input: [output] }, true],
    ['openai.responses', { input: [{ ...output, type: 'custom_tool_call_output' }] }, true],
    ['openai.responses', { input: [output, assistant, user] }, false],
    ['openai.responses', { input: [output, { type: 'reasoning', summary: [] }, user] }, false],
    ['openai.responses', { input: [output, { type: 'function_call', name: 'another', call_id: 'fc2' }] }, false],
    ['openai.responses', { input: 'next', previous_response_id: 'resp_old' }, true],
    ['openai.responses', { input: 'next', previous_response_id: '   ' }, false],
    ['openai.chat', { messages: [assistant, tool] }, true],
    ['openai.chat', { messages: [tool, assistant, user] }, false],
    ['anthropic.messages', { messages: [assistant, result], max_tokens: 16 }, true],
    ['anthropic.messages', { messages: [result, assistant, user], max_tokens: 16 }, false],
  ]) {
    await infer(f, protocol, { ...body, stream: false }, { schedulerRuntime })
    assert.deepEqual(seen.splice(0), [expected], JSON.stringify(body))
  }
})

test('SIWC scheduler diagnostics retain only the previous slot quality and the switch reason', async (t) => {
  const f = fixture(t)
  await f.bind()
  const schedulerRuntime = createMockSchedulerRuntime({
    projectRoot: f.root,
    onAcquire({ response }) {
      response.explain = {
        affinity: { why: 'session_spill_busy', notes: [{ node: 'private-slot', detail: 'private detail' }] },
        sticky_escape: { node: 'private-slot', reason: 'error_rate', error_rate: 0.6, ttft_ms: 27_000 },
        quality: { error_rate_ewma: 0, ttft_ewma_ms: 400 },
      }
    },
  })
  const { logBag } = await infer(f, 'openai.responses', { input: 'hello', stream: false }, { pin: null, schedulerRuntime })
  assert.deepEqual(logBag.failure_diagnostics.scheduler, {
    toolContinuation: false,
    affinity: 'session_spill_busy',
    switchReason: 'error_rate',
    previousTtftMs: 27_000,
    previousErrorRate: 0.6,
  })
})

test('Responses, Chat and Messages use SIWC over the bound exit in streaming and JSON modes', async (t) => {
  const f = fixture(t)
  await f.bind()
  const inputs = [
    ['openai.responses', { input: 'hello' }, /response.completed/],
    ['openai.chat', { messages: [{ role: 'user', content: 'hello' }] }, /\[DONE\]/],
    ['anthropic.messages', { messages: [{ role: 'user', content: 'hello' }], max_tokens: 16 }, /message_stop/],
  ]
  const extraRouting = {
    ...routing,
    compatibility: { openai_system_prompt: { enabled: true, text: 'Gateway prompt' } },
  }
  for (const [protocol, body, terminal] of inputs) {
    const json = await infer(f, protocol, { ...body, stream: false }, { extraRouting })
    assert.equal(json.status, 200, JSON.stringify(json.payload))
    assert.match(JSON.stringify(json.payload), /你好/)
    assert.equal(json.logBag.via, 'codex-siwc')
    assert.equal(json.logBag.failure_diagnostics.upstreamRequestId, 'mock-request-1')
    const stream = await infer(f, protocol, { ...body, stream: true }, { extraRouting })
    assert.match(stream.text, terminal)
    assert.match(stream.text, /你好/)
  }
  const calls = f.hits.filter(({ url }) => url.endsWith('/responses'))
  assert.equal(calls.length, 6)
  for (const call of calls) {
    assert.equal(call.exit.proxyUrl, 'http://127.0.0.1:18200')
    assert.equal(call.init.redirect, 'manual')
    const body = JSON.parse(call.init.body)
    assert.equal(body.stream, true)
    assert.equal(body.store, false)
    assert.ok(Array.isArray(body.input))
    assert.equal(body.input[0].role, 'developer')
    assert.equal(body.input[0].content[0].text, 'Gateway prompt')
  }
})

test('the node local-exit forwarder is used for bind, catalog and inference', async (t) => {
  const f = fixture(t, { node_id: 'node-a', proxy: { id: 'px-local', type: 'local' } })
  await assert.rejects(f.start(), { code: 'proxy_unavailable' })
  const forwarder = await startNodeEgressSocks({ clientFor: () => assert.fail('mock used the real node link') })
  t.after(stopNodeEgressSocks)
  await f.bind()
  const result = await infer(f, 'openai.responses', { input: 'hello', stream: false })
  assert.equal(result.status, 200)
  assert.ok(f.hits.length >= 4)
  assert.ok(f.hits.every(({ exit }) => exit.proxyUrl === forwarder.url('node-a')))
})

test('embedded image_generation stays on SIWC and never falls back to OAuth', async (t) => {
  const f = fixture(t)
  await f.bind()
  const result = await infer(f, 'openai.responses', { input: 'hello', tools: [{ type: 'image_generation' }] })
  assert.equal(result.status, 400)
  assert.equal(result.payload.error.code, 'siwc_unsupported_capability')
  assert.equal(f.hits.filter(({ url }) => url.endsWith('/responses')).length, 0)
})

async function imagesOnSlot(f, { pin, kind = 'generations', schedulerRuntime, fetchImpl } = {}) {
  const logBag = {}
  const response = await handleCodexImages({
    schedulerRuntime: schedulerRuntime || createMockSchedulerRuntime({ projectRoot: f.root }),
    req: { headers: pin ? { 'x-kin-vm': pin } : {}, apiKeyKind: 'master' },
    res: {},
    json: (_res, status, payload) => ({ status, payload }),
    body: { model: 'gpt-image-2', prompt: 'a cat' },
    kind,
    projectRoot: f.root,
    stats: { requests: 0, errors: 0, by_route: {} },
    logBag,
    ops: { fetchImpl: fetchImpl || (() => assert.fail('unexpected image hop')) },
  })
  return { ...response, logBag }
}

test('standalone Images use the selected slot OAuth for automatic generations and pinned edits with SIWC enabled', async (t) => {
  const f = fixture(t, { codex: { plan_type: 'pro' } })
  await f.bind()
  const before = f.siwc.read(f.vm.id)
  const calls = []
  const fetchImpl = async (url, { headers }) => {
    calls.push([url, headers.authorization, headers['chatgpt-account-id']])
    return jsonResponse({ data: [] })
  }
  for (const options of [{}, { pin: f.vm.id, kind: 'edits' }]) {
    const result = await imagesOnSlot(f, { ...options, fetchImpl })
    assert.equal(result.status, 200, JSON.stringify(result.payload))
    assert.equal(result.logBag.vm_id, f.vm.id)
    assert.equal(result.logBag.via, 'codex-images')
  }
  assert.deepEqual(calls, [CODEX_IMAGE_GENERATIONS_URL, CODEX_IMAGE_EDITS_URL].map((url) =>
    [url, 'Bearer ordinary-access-' + f.vm.id, 'workspace-' + f.vm.id]))
  assert.deepEqual(f.siwc.read(f.vm.id), before)
})

test('standalone Images enforce the slot allowlist, Free exclusion and OAuth availability with SIWC enabled', async (t) => {
  const blocked = fixture(t, { policy: { allowed_models: [model] } })
  await blocked.bind()
  const free = fixture(t, { codex: { plan_type: 'free' } })
  await free.bind()
  assert.equal((await imagesOnSlot(blocked)).payload.error.code, 'model_not_allowed')
  assert.equal((await imagesOnSlot(blocked, { pin: blocked.vm.id })).payload.error.code, 'model_not_allowed')
  assert.equal((await imagesOnSlot(free)).payload.error.code, 'image_generation_unavailable')
  slot(free.root, 'other-paid', { codex: { plan_type: 'pro' } })
  assert.equal((await imagesOnSlot(free, { pin: free.vm.id })).payload.error.code, 'image_generation_unavailable')
  const f = fixture(t)
  await f.bind()
  const [account] = readCodexAccounts(f.root, f.vm.id)
  writeCodexAccounts(f.root, f.vm.id, [{ ...account, access_token: '', refresh_token: '' }])
  assert.equal((await imagesOnSlot(f, { pin: f.vm.id })).payload.error.code, 'credential_blocked')
  slot(f.root, 'other-free', { codex: { plan_type: 'free' } })
  assert.equal((await imagesOnSlot(f)).status, 503)
})

test('Rust can select a paid SIWC slot for standalone Images without an image model in the SIWC catalog', {
  skip: !process.env.KIN_SCHEDULER_BIN, timeout: 15000,
}, async (t) => {
  const f = fixture(t, { codex: { plan_type: 'pro' } })
  await f.bind()
  const rt = rustScheduler(f)
  try {
    await rt.start({ waitMs: 5000, startLoops: false })
    const result = await imagesOnSlot(f, { schedulerRuntime: rt, fetchImpl: async () => jsonResponse({ data: [] }) })
    assert.equal(result.status, 200, JSON.stringify(result.payload))
    assert.equal(result.logBag.vm_id, f.vm.id)
  } finally {
    await rt.shutdown({ drain: false, stopProcess: true })
  }
})

test('pool exhaustion records reason counts without exposing scheduler details', async (t) => {
  const f = fixture(t)
  const result = await infer(f, 'openai.responses', { input: 'hello' }, {
    pin: null,
    schedulerRuntime: {
      async acquireNode() {
        throw new SchedulerApiError({
          status: 503, code: 'pool_exhausted', retryAfterSec: 17,
          explain: { excluded: [
            { node: 'private-node', reason: 'quota_exhausted', detail: 'internal detail' },
            { node: 'another', reason: 'quota_exhausted' },
            { node: 'busy', reason: 'capacity_full' },
          ] },
        })
      },
    },
  })
  assert.equal(result.status, 503)
  assert.deepEqual(result.logBag.failure_diagnostics.schedulerExcluded, { quota_exhausted: 2, capacity_full: 1 })
  assert.equal(result.logBag.failure_diagnostics.schedulerRetryAfterSec, 17)
  assert.equal(result.headers['retry-after'], '17')
  assert.doesNotMatch(JSON.stringify([result.payload, result.logBag.failure_diagnostics]), /private-node|internal detail/)
  assert.equal(result.payload.error.code, 'pool_exhausted')
})

async function searchOnSlot(f, { pin, key, model = 'gpt-6.1-sol', fetchImpl = () => assert.fail('unexpected search hop'), refresh } = {}) {
  const logBag = {}
  const response = await handleCodexSearch({
    schedulerRuntime: createMockSchedulerRuntime({ projectRoot: f.root }),
    req: {
      headers: pin ? { 'x-kin-vm': pin } : {},
      apiKeyKind: key ? 'managed' : 'master',
      apiKeyRecord: key,
    },
    res: {},
    json: (_res, status, payload) => ({ status, payload }),
    body: { model, commands: { search_query: [{ q: 'search fixture' }] } },
    projectRoot: f.root,
    stats: { requests: 0, errors: 0, by_route: {} },
    logBag,
    ops: { fetchImpl, refresh },
  })
  return { ...response, logBag }
}

test('automatic and pinned Astra Ultrafast searches use the ordinary OAuth grant of the selected SIWC slot', async (t) => {
  const f = fixture(t)
  await f.bind()
  const before = f.siwc.read(f.vm.id)
  for (const pin of [null, f.vm.id]) {
    let calls = 0
    const search = await searchOnSlot(f, {
      pin,
      model: 'gpt-6.2-astra-ultrafast',
      fetchImpl: async (url, options) => {
        calls++
        assert.equal(url, CODEX_SEARCH_URL)
        assert.equal(options.headers.authorization, 'Bearer ordinary-access-' + f.vm.id)
        assert.equal(options.headers['chatgpt-account-id'], 'workspace-' + f.vm.id)
        assert.equal(JSON.parse(options.body).model, 'gpt-6.2-astra-ultrafast')
        return jsonResponse({ results: [{ type: 'text_result' }] })
      },
    })
    assert.equal(search.status, 200)
    assert.deepEqual(search.payload.results, [{ type: 'text_result' }])
    assert.equal(search.logBag.vm_id, f.vm.id)
    assert.equal(search.logBag.via, 'codex-search')
    assert.equal(search.logBag.attempt_count, 1)
    assert.equal(calls, 1)
  }
  const responses = await infer(f, 'openai.responses', { input: 'hello', stream: false }, { pin: null })
  assert.equal(responses.status, 200)
  assert.equal(responses.logBag.via, 'codex-siwc')
  assert.deepEqual(f.siwc.read(f.vm.id), before)
})

test('search refreshes only the ordinary grant of an SIWC slot on a 401', async (t) => {
  const f = fixture(t)
  await f.bind()
  const before = f.siwc.read(f.vm.id)
  const tokensUsed = []
  let refreshes = 0
  const search = await searchOnSlot(f, {
    fetchImpl: async (_url, options) => {
      const auth = options.headers.authorization
      tokensUsed.push(auth)
      return auth === 'Bearer rotated-access'
        ? jsonResponse({ results: [] })
        : jsonResponse({ error: { code: 'token_expired' } }, 401)
    },
    refresh: async ({ refreshToken }) => {
      refreshes++
      assert.equal(refreshToken, 'ordinary-refresh-' + f.vm.id)
      return { ok: true, access_token: 'rotated-access', refresh_token: 'rotated-refresh' }
    },
  })
  assert.equal(search.status, 200)
  assert.deepEqual(tokensUsed, ['Bearer ordinary-access-' + f.vm.id, 'Bearer rotated-access'])
  assert.equal(refreshes, 1)
  assert.equal(readCodexAccounts(f.root, f.vm.id)[0].refresh_token, 'rotated-refresh')
  assert.deepEqual(f.siwc.read(f.vm.id), before)
})

test('missing or rejected ordinary credentials block search while SIWC inference remains available', async (t) => {
  const f = fixture(t)
  await f.bind()
  const [ordinary] = readCodexAccounts(f.root, f.vm.id)
  writeCodexAccounts(f.root, f.vm.id, [{ ...ordinary, access_token: '', refresh_token: '' }])
  const missing = await searchOnSlot(f)
  assert.equal(missing.status, 503)
  assert.equal(missing.payload.error.code, 'no_codex_vm')
  assert.match(missing.logBag.error_message, /普通 Codex 凭据/)
  assert.equal((await searchOnSlot(f, { pin: f.vm.id })).payload.error.code, 'credential_blocked')

  const expiredAccess = jwt({ exp: Math.floor(Date.now() / 1000) - 60 })
  writeCodexAccounts(f.root, f.vm.id, [{ ...ordinary, access_token: expiredAccess, refresh_token: '' }])
  assert.equal((await searchOnSlot(f)).payload.error.code, 'no_codex_vm')
  assert.equal((await searchOnSlot(f, { pin: f.vm.id })).payload.error.code, 'credential_blocked')

  writeCodexAccounts(f.root, f.vm.id, [{ ...ordinary, refresh_token: '' }])
  const rejected = await searchOnSlot(f, {
    fetchImpl: async () => jsonResponse({ error: { code: 'token_revoked' } }, 401),
  })
  assert.equal(rejected.status, 401)
  assert.equal((await searchOnSlot(f, { pin: f.vm.id })).payload.error.code, 'credential_blocked')
  const responses = await infer(f, 'openai.responses', { input: 'hello', stream: false }, { pin: null })
  assert.equal(responses.status, 200)
  assert.equal(responses.logBag.via, 'codex-siwc')
})

test('SIWC search respects the scheduler, slot model allowlist, and key and owner scopes', async (t) => {
  const f = fixture(t)
  await f.bind()
  const recordFile = path.join(f.root, 'vms', f.vm.id + '.json')
  const confined = await searchOnSlot(f, { key: { group_type: 'openai', allowed_vms: ['another-slot'] } })
  assert.equal(confined.payload.error.code, 'no_codex_vm')

  fs.writeFileSync(recordFile, JSON.stringify({ ...f.vm, owner_user_id: 'tenant-slot-owner' }))
  const crossTenant = await searchOnSlot(f, { pin: f.vm.id })
  assert.equal(crossTenant.payload.error.code, 'key_group_mismatch')

  fs.writeFileSync(recordFile, JSON.stringify({ ...f.vm, policy: { allowed_models: [model] } }))
  assert.equal((await searchOnSlot(f)).payload.error.code, 'model_not_allowed')
  for (const pin of [null, f.vm.id]) {
    const denied = await searchOnSlot(f, { pin, model: 'gpt-6.2-astra-ultrafast' })
    assert.equal(denied.payload.error.code, 'model_not_allowed')
  }

  fs.writeFileSync(recordFile, JSON.stringify({ ...f.vm, schedulable: false, schedule_off: true }))
  assert.equal((await searchOnSlot(f)).payload.error.code, 'no_codex_vm')

  fs.writeFileSync(recordFile, JSON.stringify({ ...f.vm, status: 'stopped' }))
  assert.equal((await searchOnSlot(f)).payload.error.code, 'no_codex_vm')
  assert.equal((await searchOnSlot(f, { pin: f.vm.id })).payload.error.code, 'vm_stopped')
})

test('Codex overload ranking needs provider evidence and cannot override an unrelated failure', async () => {
  const { codexUpstreamOverload } = await import('../../src/lib/protocol/codex-overload-attempt.mjs')
  const { codexFailureHold } = await import('../../src/lib/protocol/handle-codex.mjs')
  const failure = (status, error) => ({ status, ok: false, body: { error }, headers: { 'retry-after': '90' } })
  const overload = failure(503, { code: 'server_is_overloaded' })
  for (const result of [
    failure(503, { message: 'server_is_overloaded' }),
    failure(503, { code: 'runtime_queue_full', type: 'overloaded_error' }),
    failure(429, { code: 'usage_limit_reached', type: 'overloaded_error' }),
    failure(429, { code: 'model_cooldown' }),
    failure(401, { code: 'overloaded' }),
    { ...overload, admissionBlocked: true },
    { ...overload, transportError: true },
    { ...overload, terminalState: 'cancelled' },
  ]) assert.equal(codexUpstreamOverload(result), null)
  assert.equal(codexFailureHold(overload), null)
  assert.equal(codexFailureHold(failure(529, {})), null)
  assert.equal(codexFailureHold(failure(503, { code: 'server_error' }), 1000).until, 31000)
  assert.equal(codexFailureHold(failure(429, { code: 'rate_limit_exceeded' }), 1000).until, 91000)
  const wrapped = { ...failure(502, { code: 'upstream_status' }), upstreamError: { upstream_code: 'provider_overloaded' } }
  assert.equal(codexUpstreamOverload(wrapped), 'provider_overloaded')
  assert.equal(codexFailureHold(wrapped), null)
})

test('SIWC quota errors normalize HTTP and stream shapes while preserving the original status', async (t) => {
  const f = fixture(t)
  await f.bind()
  for (const [event, raw, expected, scope, wait] of [
    [{ type: 'response.failed', response: { error: { type: 'usage_limit_reached', resets_in_seconds: 120 } } }, 200, 'usage_limit_reached', '*', 120],
    [{ type: 'error', status: 400, error: { code: 'subscription_sharing_usage_limit_exceeded' } }, 200, 'subscription_sharing_usage_limit_exceeded', '*', 60],
    [{ type: 'response.failed', code: 'model_cooldown' }, 200, 'model_cooldown', model, 60],
    [{ type: 'error', error_type: 'usage_limit_reached', resets_in_seconds: 75 }, 200, 'usage_limit_reached', '*', 75],
    [{ error: { type: 'model_cooldown', resets_in_seconds: 22 } }, 400, 'model_cooldown', model, 22],
    [{ error: { code: 'usage_limit_reached', resets_in_seconds: 120 } }, 429, 'usage_limit_reached', '*', 35],
  ]) {
    resetOpenAIAccountRuntime()
    const headers = raw === 429 ? { 'retry-after': '35' } : {}
    f.setInference(() => raw === 200 ? sse([event]) : new Response(JSON.stringify(event), { status: raw, headers }))
    let release
    const schedulerRuntime = createMockSchedulerRuntime({ projectRoot: f.root, onRelease: ({ payload }) => { release = payload } })
    const before = Date.now()
    const out = await infer(f, 'openai.responses', { input: 'test', stream: false }, { schedulerRuntime })
    assert.equal(out.status, 429)
    assert.equal(out.payload.error.code, expected)
    assert.equal(out.logBag.upstream_status, raw)
    assert.equal(out.headers['retry-after'], String(wait))
    assert.equal(release.cooldown_scope, scope)
    assert.equal(release.retry_after_sec, wait)
    const hold = openAIAccountHold(f.vm.id)
    if (scope === '*') assert.ok(hold.until >= before + wait * 1000 && hold.until <= Date.now() + wait * 1000)
    else assert.equal(hold, null)
  }
})

test('SIWC handles a late failure after recovery and a late success after quota exhaustion', async (t) => {
  const f = fixture(t, { max_concurrency: 4 })
  await f.bind()
  for (const lateFailure of [true, false]) {
    resetOpenAIAccountRuntime()
    const started = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const releases = []
    const schedulerRuntime = createMockSchedulerRuntime({ projectRoot: f.root, onRelease: ({ payload }) => releases.push(payload) })
    const fail = () => sse([{ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }])
    const ok = () => sse([completion()])
    let calls = 0
    f.setInference(async () => {
      if (++calls === 1) {
        started.resolve()
        await finish.promise
        return lateFailure ? fail() : ok()
      }
      return lateFailure ? ok() : fail()
    })
    const call = (input) => infer(f, 'openai.responses', { input, stream: false }, { schedulerRuntime })
    const slow = call('first')
    await started.promise
    const fast = await call('second')
    finish.resolve()
    const late = await slow
    assert.equal(fast.status, lateFailure ? 200 : 429)
    assert.equal(late.status, lateFailure ? 429 : 200)
    assert.equal(!!openAIAccountHold(f.vm.id), !lateFailure)
    assert.equal(releases.at(-1).outcome, 'aborted')
    assert.equal(late.logBag.failure_diagnostics.staleFeedback, true)
  }
})

test('SIWC ignores a late quota rejection across rebind and disable/enable without dropping an existing same-owner hold', async (t) => {
  const f = fixture(t)
  await f.bind()
  for (const rebind of [true, false]) {
    const started = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const releases = []
    const schedulerRuntime = createMockSchedulerRuntime({ projectRoot: f.root, onRelease: ({ payload }) => releases.push(payload) })
    f.setInference(async () => {
      started.resolve()
      await finish.promise
      return sse([{ type: 'error', status: 429, error: { code: 'usage_limit_reached', resets_in_seconds: 300 } }])
    })
    const pending = infer(f, 'openai.responses', { input: 'prior request', stream: false }, { schedulerRuntime })
    await started.promise
    try {
      if (rebind) await f.bind()
      else {
        await f.siwc.setEnabled(f.vm.id, false)
        await f.siwc.setEnabled(f.vm.id, true)
      }
    } finally { finish.resolve() }
    const result = await pending
    assert.equal(result.status, 429)
    assert.equal(result.logBag.failure_diagnostics.staleFeedback, true)
    assert.equal(releases.at(-1).outcome, 'aborted')
    assert.equal(openAIAccountHold(f.vm.id), null)
  }
  const until = Date.now() + 120000
  holdOpenAIAccount(f.vm.id, { reason: 'siwc_rate_limited', until })
  await f.bind()
  assert.equal(openAIAccountHold(f.vm.id).until, until)
})

test('SIWC SDK Persistent requires a verified catalog and passes the hosted clock through unchanged', async (t) => {
  const f = fixture(t)
  await f.bind()
  const reasoning = { experimental: { persistent: { deadline: '24h' } } }
  const body = { input: 'task', stream: false, reasoning, tools: [{ type: 'clock' }] }
  const blocked = await infer(f, 'openai.responses', body)
  assert.equal(blocked.payload.error.code, 'model_persistent_unavailable')
  f.setCatalog(() => jsonResponse({ models: [persistentModel()] }))
  await f.siwc.refreshModels(f.vm.id)
  const out = await infer(f, 'openai.responses', body)
  assert.equal(out.status, 200)
  const sent = JSON.parse(f.hits.filter((hit) => hit.url.endsWith('/responses')).at(-1).init.body)
  assert.deepEqual(sent.reasoning, reasoning)
  assert.deepEqual(sent.tools, body.tools)
  assert.equal(sent.input.some((item) => item.role === 'developer'), false)
  assert.equal(out.logBag.reasoning_effort, 'persistent')
  assert.notEqual(out.logBag.actual_reasoning_effort, 'disabled')
})

test('OAuth SDK Persistent translates only the hosted clock and preserves the exact replay deadline', async (t) => {
  const f = fixture(t)
  const account = readCodexAccounts(f.root, f.vm.id)[0]
  saveNativePersistentCatalog(f.root, f.vm.id, account.access_token,
    [{ id: model, catalog: sanitizeCodexCatalogMetadata(persistentModel()) }])
  const reasoning = { experimental: { persistent: { deadline: '24h' } }, summary: 'auto' }
  const clock = { type: 'function', name: 'clock', parameters: { type: 'object' } }
  const tools = [clock, { type: 'clock' }]
  const user = { type: 'message', role: 'user', content: 'task' }
  const deadline = { type: 'reasoning_deadline', deadline: '2027-01-01T10:11:12Z' }
  const seen = []
  const call = (partial) => infer(f, 'openai.responses', { input: [user], tools, stream: false, ...partial }, {
    native: async ({ envelope }) => {
      seen.push(envelope.body)
      return { ok: true, status: 200, body: completion().response }
    },
  })
  for (const body of [
    { reasoning, input: [user, deadline, { type: 'clock_call', call_id: 'a' }, { type: 'clock_call_output', call_id: 'a' }] },
    { input: [user, deadline, { type: 'configuration_update', reasoning }, { ...user, content: 'more' }] },
  ]) {
    const out = await call(body)
    assert.equal(out.status, 200)
    assert.equal(out.logBag.reasoning_effort, 'persistent')
    const sent = seen.at(-1)
    assert.deepEqual(sent.tools, [clock])
    assert.equal(sent.input.some((item) => ['reasoning_deadline', 'clock_call', 'clock_call_output'].includes(item.type)), false)
    const active = sent.input.find((item) => item.type === 'configuration_update')?.reasoning || sent.reasoning
    assert.deepEqual(active, { effort: 'disabled', summary: 'auto' })
    assert.match(JSON.stringify(sent.input), /2027-01-01 10:11:12 UTC/)
    assert.match(JSON.stringify(sent.input), /<current_time_reminder>/)
    assert.match(JSON.stringify(sent.input), /Keep working/)
  }
  for (const [args, param] of [
    [{ reasoning, tools: [clock] }, 'tools'],
    [{ reasoning: { ...reasoning, effort: 'high' } }, 'reasoning.effort'],
    [{ reasoning: { experimental: { persistent: { deadline: '48h' } } } }, 'reasoning.experimental.persistent.deadline'],
    [{ reasoning, input: [user, { ...deadline, deadline: 'not-utc' }] }, 'input[1].deadline'],
    [{ reasoning, previous_response_id: 'missing' }, 'previous_response_id'],
  ]) {
    const bad = await call(args)
    assert.equal(bad.status, 400)
    assert.equal(bad.payload.error.param, param)
  }
  assert.equal(seen.length, 2)
})

test('Rust SIWC cooldown leaves other models available on the same slot', {
  skip: !process.env.KIN_SCHEDULER_BIN, timeout: 15000,
}, async (t) => {
  const f = fixture(t, { policy: { weight: 20 } })
  const other = 'gpt-5.3-codex'
  f.setCatalog(() => jsonResponse({ models: [listedModel(model), listedModel(other)] }))
  await f.bind()
  const rt = rustScheduler(f)
  try {
    await rt.start({ waitMs: 5000, startLoops: false })
    f.setInference((body) => body.model === other ? sse([completion()]) :
      sse([{ type: 'response.failed', response: { error: { code: 'model_cooldown', resets_in_seconds: 90 } } }]))
    const call = (model) => infer(f, 'openai.responses', { input: 'test', stream: false, model }, { schedulerRuntime: rt })
    assert.equal((await call(model)).status, 429)
    assert.equal(openAIAccountHold(f.vm.id), null)
    assert.equal((await call(other)).status, 200)
    assert.equal((await call(model)).status, 429)
    assert.equal(f.hits.filter((hit) => hit.url.endsWith('/responses')).length, 2)
  } finally { await rt.shutdown({ drain: false, stopProcess: true }) }
})

test('SIWC cooldown on a persistent WebSocket turn skips a duplicate owner and replays the full history once', {
  timeout: 10000,
}, async (t) => {
  const f = fixture(t, { policy: { weight: 20 } })
  f.setCatalog(() => jsonResponse({ models: [persistentModel()] }))
  await f.bind()
  slot(f.root, 'b-clone')
  writeCodexAccounts(f.root, 'b-clone', readCodexAccounts(f.root, f.vm.id))
  writeCodexSiwc(f.root, 'b-clone', f.siwc.read(f.vm.id))
  slot(f.root, 'c-siwc')
  await f.bind('c-siwc')
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => i === 2 ?
    [{ type: 'response.failed', response: { error: { type: 'model_cooldown', resets_in_seconds: 120 } } }] :
    [completion('resp_' + i)])
  const backup = await upstream.bindProxy('c-siwc')
  const logs = []
  const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', logs }))
  try {
    await wsTurn(client, { model, input: 'first', reasoning: { effort: 'disabled' }, tools: [{ type: 'clock' }] })
    const frames = await wsTurn(client, { model, input: 'second', previous_response_id: 'resp_1' })
    assert.equal(frames.at(-1).response?.id, 'resp_3')
    assert.deepEqual(upstream.requests.map((req) => req.wire.previous_response_id), [undefined, 'resp_1', undefined])
    assert.equal(upstream.requests[2].wire.input.length, 3)
    assert.equal(backup.length, 1)
    assert.equal(logs.at(-1).vm_id, 'c-siwc')
    assert.equal(logs.at(-1).failure_diagnostics.cooldown.switched, true)
    assert.equal(logs.at(-1).failure_diagnostics.cooldown.source, 'resets_in_seconds')
  } finally { client.terminate() }
})

test('OAuth SDK Persistent WebSocket expands history and keeps one deadline across tool outputs', { timeout: 10000 }, async (t) => {
  const f = fixture(t)
  const account = readCodexAccounts(f.root, f.vm.id)[0]
  saveNativePersistentCatalog(f.root, f.vm.id, account.access_token,
    [{ id: model, catalog: sanitizeCodexCatalogMetadata(persistentModel()) }])
  const calls = []
  const host = await listenGateway(t, f, {
    upstreamTransport: 'prefer_websocket',
    codexOps: {
      writeCodexKernelConfig: () => null,
      ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async ({ envelope, onEvent }) => {
        calls.push(envelope)
        const terminal = completion('resp_sdk_' + calls.length)
        if (calls.length === 1) terminal.response.output = [{ type: 'function_call', name: 'work', call_id: 'call_a', arguments: '{}' }]
        await onEvent('data: ' + JSON.stringify(terminal))
        return { ok: true, status: 200, body: terminal.response, terminalState: 'verified' }
      },
    },
  })
  const client = await wireClient(host)
  try {
    const reasoning = { experimental: { persistent: { deadline: '24h' } } }
    const tools = [{ type: 'clock' }, { type: 'function', name: 'work', parameters: { type: 'object' } }]
    const start = await wsTurn(client, { model, input: [
      { role: 'user', content: 'first' }, { type: 'reasoning_deadline', deadline: '2027-01-02T03:04:05Z' }], reasoning, tools })
    assert.equal(start.at(-1).response?.id, 'resp_sdk_1')
    const result = { type: 'function_call_output', call_id: 'call_a', output: 'hello' }
    const end = await wsTurn(client, { model, previous_response_id: 'resp_sdk_1', input: [result] })
    assert.equal(end.at(-1).response?.id, 'resp_sdk_2')
    const replay = calls[1]
    assert.equal(replay.options.ws_replay, undefined)
    assert.ok(replay.body.input.some((item) => item.type === result.type && item.call_id === result.call_id))
    const json = JSON.stringify(replay.body.input)
    assert.equal(json.split('<current_time_reminder>').length, 2)
    assert.equal(json.split('<persistent_mode>').length, 2)
    assert.match(json, /2027-01-02 03:04:05 UTC/)
    await wsTurn(client, { model, previous_response_id: 'resp_sdk_2', input: 'new task' })
    assert.doesNotMatch(JSON.stringify(calls[2].body), /2027-01-02 03:04:05 UTC/)
  } finally { client.terminate() }
})

test('an uncommitted SIWC 429 switches only to another SIWC slot and holds the first slot', async (t) => {
  const f = fixture(t)
  await f.bind()
  slot(f.root, 'b-ordinary')
  slot(f.root, 'c-siwc')
  await f.bind('c-siwc')
  f.setInference((_body, vmId) =>
    vmId === 'c-siwc' ? sse([completion('resp_second')]) : sse(
      [
        { type: 'response.created', response: { id: 'limited', model } },
        {
          type: 'response.failed',
          response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limited' } },
        },
      ],
      { 'retry-after': '15' },
    ),
  )
  const result = await infer(
    f,
    'openai.responses',
    { input: 'hello', stream: false },
    {
      pin: null,
    },
  )
  assert.deepEqual(f.hits.filter(({ url }) => url.endsWith('/responses')).map(({ exit }) => exit.vmId), [f.vm.id, 'c-siwc'])
  assert.equal(result.payload.id, 'resp_second')
  assert.equal(result.logBag.attempt_count, 2)
  assert.equal(result.logBag.failure_diagnostics.scheduler.switchReason, 'subscription_sharing_usage_limit_exceeded')
  assert.equal(result.status, 200)
  assert.equal(openAIAccountHold(f.vm.id).reason, 'siwc_rate_limited')
  assert.equal(f.siwc.view(f.vm.id).enabled, true)
  await f.siwc.setEnabled(f.vm.id, false)
  assert.equal(openAIAccountHold(f.vm.id), null)
})

test('SIWC candidate exhaustion preserves the real upstream 429 and does not wait for a busy slot', async (t) => {
  const f = fixture(t)
  await f.bind()
  slot(f.root, 'b-ordinary')
  slot(f.root, 'c-siwc', { max_concurrency: 1 })
  await f.bind('c-siwc')
  f.setInference(() => new Response(JSON.stringify({ error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } }), {
    status: 429, headers: { 'retry-after': '37' },
  }))
  const switches = []
  const runtime = createMockSchedulerRuntime({ projectRoot: f.root, onSwitch: ({ body }) => switches.push(body.next_attempt) })
  const busy = await runtime.acquireNode({ nodeTypes: ['codex_vm'], pinNodeKey: 'codex_vm:c-siwc', model })
  const request = { input: 'hello', stream: false }
  const result = await infer(f, 'openai.responses', request, { pin: null, schedulerRuntime: runtime })
  assert.equal(result.status, 429)
  assert.equal(result.headers['retry-after'], '37')
  assert.equal(result.logBag.attempt_count, 1)
  assert.equal(switches[0].noQueue, true)
  await runtime.releaseLease(busy.lease_id, { outcome: 'ok' })
  resetOpenAIAccountRuntime()
  const confined = await infer(f, 'openai.responses', request, {
    pin: null, key: { group_type: 'openai', allowed_vms: [f.vm.id, 'b-ordinary'] },
  })
  assert.equal(confined.status, 429)
  assert.equal(confined.payload.error.code, result.payload.error.code)
  resetOpenAIAccountRuntime()
  const pinned = await infer(f, 'openai.responses', request)
  assert.equal(pinned.status, 429)
  assert.equal(pinned.headers['retry-after'], '37')
  assert.deepEqual(f.hits.filter(({ url }) => url.endsWith('/responses')).map(({ exit }) => exit.vmId), Array(3).fill(f.vm.id))
})

test('SIWC switches on an explicit pre-output overload without retrying the same account', async (t) => {
  const f = fixture(t)
  await f.bind()
  slot(f.root, 'b-ordinary')
  slot(f.root, 'b-same-account')
  writeCodexAccounts(f.root, 'b-same-account', readCodexAccounts(f.root, f.vm.id))
  writeCodexSiwc(f.root, 'b-same-account', f.siwc.read(f.vm.id))
  slot(f.root, 'c-siwc')
  await f.bind('c-siwc')
  const error = { code: 'server_is_overloaded', message: 'at capacity' }
  const body = { model, input: 'switch on overload', stream: false }
  const extraRouting = { ...routing, failover: { max_same_account_retries: 3, max_account_switches: 1 } }
  for (const fail of [
    () => jsonResponse({ error }, 503),
    () => sse([{ type: 'response.created', response: { id: 'discarded' } }, { type: 'error', ...error }]),
    () => sse([{ type: 'response.output_text.delta', delta: 'still buffered for JSON' }, { type: 'error', ...error }]),
  ]) {
    f.setInference((_body, id) => id === f.vm.id ? fail() : sse([completion('recovered')]))
    const switched = await infer(f, 'openai.responses', body, { pin: null, extraRouting })
    assert.equal(switched.payload.id, 'recovered')
    assert.equal(switched.logBag.attempt_count, 2)
    assert.deepEqual(f.hits.filter(({ url }) => url.endsWith('/responses')).slice(-2).map(({ exit }) => exit.vmId), [f.vm.id, 'c-siwc'])
    const confined = await infer(f, 'openai.responses', body, { pin: null, extraRouting,
      key: { group_type: 'openai', allowed_vms: [f.vm.id, 'b-ordinary'] } })
    assert.equal(confined.payload.error.code, error.code)
    assert.equal(confined.status, 503)
    assert.equal(confined.logBag.attempt_count, 1)
  }
})

test('a candidate switched to ordinary OAuth after reservation is skipped before dispatch', async (t) => {
  const f = fixture(t)
  await f.bind()
  for (const id of ['b-siwc', 'c-siwc']) {
    slot(f.root, id)
    await f.bind(id)
  }
  const runtime = createMockSchedulerRuntime({
    projectRoot: f.root,
    onAcquire({ rec }) {
      if (rec.nodeId === 'b-siwc') writeCodexSiwc(f.root, rec.nodeId, { ...f.siwc.read(rec.nodeId), enabled: false })
    },
  })
  f.setInference((_body, id) => id === f.vm.id
    ? jsonResponse({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }, 429)
    : sse([completion('resumed')]))
  const result = await infer(f, 'openai.responses', { input: 'retry', stream: false }, { pin: null, schedulerRuntime: runtime })
  assert.equal(result.payload.id, 'resumed')
  assert.deepEqual(f.hits.filter(({ url }) => url.endsWith('/responses')).map(({ exit }) => exit.vmId), [f.vm.id, 'c-siwc'])
  assert.equal(result.logBag.attempt_count, 2)
})

function rustScheduler(f) {
  return createSchedulerRuntime({
    cfg: { paths: { data: f.root, project: f.root } },
    getVms: () => listVms(f.root), getRoutingConfig: () => routing, telemetryIntervalMs: 0,
    clientOptions: { binPath: process.env.KIN_SCHEDULER_BIN, socketPath: path.join(f.root, 'run', 'scheduler.sock'),
      tokenPath: path.join(f.root, 'run', 'scheduler.token'), capFile: path.join(f.root, 'run', 'cap.json'), manageProcess: true },
  })
}

test('Rust keeps slow SIWC turns incremental and applies binding changes to the next selection', {
  skip: !process.env.KIN_SCHEDULER_BIN, timeout: 15000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  const rt = rustScheduler(f)
  f.siwc.onBindingChanged = (id, binding) => rt.updateSiwcBinding(id, binding)
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => [completion('slow_' + i)])
  // The client receives response.completed before the scheduler finishes releasing its lease.
  const rows = Array.from({ length: 3 }, () => Promise.withResolvers())
  let logged = 0
  const logs = { push: (row) => rows[logged++].resolve(row) }
  const release = rt.releaseLease.bind(rt)
  rt.releaseLease = (id, report) => release(id, { ...report, ttft_ms: 30_000 })
  let client
  try {
    await rt.start({ waitMs: 5000, startLoops: false })
    client = await wireClient(await listenGateway(t, f, { schedulerRuntime: rt, upstreamTransport: 'prefer_websocket', logs }))
    const user = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
    const first = (await wsTurn(client, { model, input: [user('first')] })).at(-1)
    await rows[0].promise
    slot(f.root, 'b-ordinary')
    await rt.syncConfigNow('add_peer')
    await rt.pushTelemetryNow()
    const second = (await wsTurn(client, { model, input: [user('first'), ...first.response.output, user('second')] })).at(-1)
    assert.equal(second.response?.id, 'slow_2', JSON.stringify(second))
    assert.equal(upstream.requests[1].wire.previous_response_id, 'slow_1')
    assert.equal((await rows[1].promise).failure_diagnostics.scheduler.toolContinuation, false)
    await wsTurn(client, { model, previous_response_id: 'slow_2', input: 'third' })
    const third = await rows[2].promise
    assert.equal(third.failure_diagnostics.scheduler.toolContinuation, true)
    assert.equal(upstream.requests[2].wire.previous_response_id, 'slow_2')
    assert.equal(upstream.upgrades.length, 1)

    const explain = (isToolContinuation = false) => rt.explainDispatch({
      model, protocol: 'openai.responses', nodeTypes: ['codex_vm'], apiKeyKind: 'master',
      sessionId: third.scheduler_session_id, isToolContinuation,
    })
    await f.siwc.setEnabled(f.vm.id, false)
    assert.equal((await explain()).explain.sticky_escape?.reason, 'ttft')
    assert.equal((await explain(true)).selected_node.node_id, f.vm.id)
    await f.siwc.setEnabled(f.vm.id, true)
    assert.equal((await explain()).selected_node.node_id, f.vm.id)
    await f.siwc.unbind(f.vm.id)
    assert.equal((await explain()).selected_node.node_id, 'b-ordinary')
    await f.bind()
    assert.equal((await explain()).selected_node.node_id, f.vm.id)
  } finally {
    client?.terminate()
    await rt.shutdown({ drain: false, stopProcess: true })
  }
})

test('Rust admits a key scoped to an automatic alias after its pinned legacy catalog refreshes', {
  skip: !process.env.KIN_SCHEDULER_BIN, timeout: 15000,
}, async (t) => {
  t.after(resetGptModelPolicy)
  const slug = 'gpt-6.1-sol', alias = slug + '-fast'
  saveGptModelPolicy({ models: { [slug]: { enabled: true, expose_fast: false } } })
  const f = fixture(t, {}, { catalogModel: slug })
  await f.bind()
  const old = { ...f.siwc.read(f.vm.id), models: [{ id: slug, visible: true }] }
  delete old.models_fetched_at
  writeCodexSiwc(f.root, f.vm.id, old)
  const rt = rustScheduler(f)
  f.siwc.onBindingChanged = (id, binding) => rt.updateSiwcBinding(id, binding)
  try {
    await rt.start({ waitMs: 5000, startLoops: false })
    const response = await infer(f, 'openai.responses', { model: alias, input: 'test', stream: false }, {
      schedulerRuntime: rt, key: { id: 'only-fast', group_type: 'openai', allowed_models: [alias], allowed_vms: [f.vm.id] },
    })
    assert.equal(response.status, 200, JSON.stringify(response.payload))
    assert.equal(response.logBag.vm_id, f.vm.id)
    assert.equal(f.hits.filter((hit) => hit.url.endsWith('/models')).length, 2)
    f.setCatalog(() => jsonResponse({ models: [listedModel(slug, [])] }))
    await f.siwc.refreshModels(f.vm.id)
    const denied = await infer(f, 'openai.responses', { model: alias, input: 'test' }, { schedulerRuntime: rt })
    assert.equal(denied.status, 400)
    assert.equal(denied.payload.error.code, 'model_fast_unavailable')
    assert.equal(f.hits.filter((hit) => hit.url.endsWith('/responses')).length, 1)
  } finally {
    await rt.shutdown({ drain: false, stopProcess: true })
  }
})

test('Rust switches a native model overload to an eligible SIWC slot on the same request', {
  skip: !process.env.KIN_SCHEDULER_BIN, timeout: 15000,
}, async (t) => {
  const astra = 'gpt-6.2-astra'
  const f = fixture(t, { codex: { plan_type: 'prolite' } }, { catalogModel: astra })
  const rt = rustScheduler(f)
  const calls = []
  f.setInference((wire, id) => {
    calls.push(id)
    assert.equal(wire.model, astra)
    assert.equal(wire.service_tier, 'priority')
    return sse([completion('recovered-on-siwc')])
  })
  try {
    await rt.start({ waitMs: 5000, startLoops: false })
    const result = await infer(f, 'openai.responses', { model: astra, service_tier: 'priority', input: 'test', stream: false }, {
      pin: null, schedulerRuntime: rt,
      native: async ({ exec }) => {
        calls.push(exec.vmId)
        slot(f.root, 'b-siwc', { codex: { plan_type: 'promax' } })
        await f.bind('b-siwc')
        await rt.syncConfigNow('standby_ready')
        await rt.pushTelemetryNow()
        return { ok: false, committed: false, status: 503, body: { error: { code: 'server_is_overloaded' } } }
      },
    })
    assert.deepEqual(calls, [f.vm.id, 'b-siwc'])
    assert.equal(result.status, 200)
    assert.equal(result.payload.id, 'recovered-on-siwc')
    assert.equal(result.logBag.via, 'codex-siwc')
  } finally {
    await rt.shutdown({ drain: false, stopProcess: true })
  }
})

for (const [speedModel, allowedPlan, deniedPlan, bindFirst] of [
  ['gpt-6.2-astra', 'promax', 'pro', true],
  ['gpt-6.2-astra', 'promax', 'prolite', false],
  ['gpt-6.2-sol', 'pro', 'prolite', true],
]) test(`Rust ignores ${bindFirst ? 'SIWC' : 'OAuth'} affinity on ${deniedPlan} and switches ${speedModel} Ultrafast only to eligible SIWC`, {
  skip: !process.env.KIN_SCHEDULER_BIN, timeout: 15000,
}, async (t) => {
  const entitled = { codex: { plan_type: allowedPlan } }
  const f = fixture(t, entitled, { catalogModel: speedModel })
  f.setCatalog((id) => jsonResponse({ models: [listedModel(speedModel, id === 'b-ineligible' ? ['priority'] : ['ultrafast'])] }))
  await f.bind()
  slot(f.root, 'b-ineligible', { codex: { plan_type: deniedPlan } })
  if (bindFirst) await f.bind('b-ineligible')
  const rt = rustScheduler(f)
  try {
    await rt.start({ waitMs: 5000, startLoops: false })
    const affinity = { model: speedModel, nodeTypes: ['codex_vm'], protocol: 'openai.responses',
      apiKeyKind: 'master', sessionId: '550e8400-e29b-41d4-a716-446655440012' }
    const ordinary = await rt.acquireNode({ ...affinity, allowedNodeKeys: ['codex_vm:b-ineligible'] })
    assert.equal(ordinary.selected_node.node_id, 'b-ineligible')
    await rt.releaseLease(ordinary.lease_id, 'ok')
    const upgraded = await rt.acquireNode({ ...affinity, serviceTier: 'ultrafast' })
    assert.equal(upgraded.selected_node.node_id, f.vm.id)
    await rt.releaseLease(upgraded.lease_id, 'ok')
    f.setInference(async (_body, id) => {
      if (id !== f.vm.id) return sse([completion('rust-siwc-retry')])
      slot(f.root, 'b-ordinary')
      slot(f.root, 'c-siwc', entitled)
      await f.bind('c-siwc')
      await rt.syncConfigNow('new_accounts')
      await rt.pushTelemetryNow()
      return jsonResponse({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }, 429)
    })
    const result = await infer(f, 'openai.responses', {
      model: speedModel, service_tier: 'ultrafast', input: 'hi', stream: false,
    }, { pin: null, schedulerRuntime: rt })
    assert.equal(result.status, 200, JSON.stringify(result.payload))
    assert.equal(result.payload.id, 'rust-siwc-retry')
    assert.deepEqual(f.hits.filter(({ url }) => url.endsWith('/responses')).map(({ exit }) => exit.vmId), [f.vm.id, 'c-siwc'])
    assert.equal(result.logBag.attempt_count, 2)
  } finally {
    await rt.shutdown({ drain: false, stopProcess: true })
  }
})

test('Astra Ultrafast selects only SIWC accounts listing the tier, independently of the plan label', async (t) => {
  const astra = 'gpt-6.2-astra'
  const body = { model: astra, service_tier: 'ultrafast', input: 'test', stream: false }
  const f = fixture(t, { codex: { plan_type: 'promax' } }, { catalogModel: astra })
  f.setCatalog((id) => jsonResponse({ models: [listedModel(astra, id === f.vm.id ? ['priority'] : ['ultrafast'])] }))
  await f.bind()
  slot(f.root, 'native-prolite', { codex: { plan_type: 'prolite' } })
  slot(f.root, 'native-pro500', { codex: { plan_type: 'promax' } })
  const noAcquire = { acquireNode: () => assert.fail('ineligible request acquired a lease') }
  for (const pin of [f.vm.id, 'native-prolite', 'native-pro500', null]) {
    const denied = await infer(f, 'openai.responses', body, { pin, schedulerRuntime: noAcquire })
    assert.equal(denied.status, 400)
    assert.equal(denied.payload.error.code, 'model_ultrafast_unavailable')
  }
  assert.equal(f.hits.filter(({ url }) => url.endsWith('/responses')).length, 0)
  slot(f.root, 'b-pro500', { codex: { plan_type: 'unknown' } })
  await f.bind('b-pro500')
  const success = await infer(f, 'openai.responses', body, { pin: null })
  assert.equal(success.status, 200)
  assert.equal(success.logBag.vm_id, 'b-pro500')
  f.setInference(() => new Response(JSON.stringify({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }), {
    status: 429, headers: { 'content-type': 'application/json', 'retry-after': '13' },
  }))
  const limited = await infer(f, 'openai.responses', body, { pin: null })
  assert.equal(limited.status, 429)
  assert.equal(limited.headers['retry-after'], '13')
  assert.deepEqual(f.hits.filter(({ url }) => url.endsWith('/responses')).map(({ exit }) => exit.vmId),
    ['b-pro500', 'b-pro500'])
})

test('Astra Ultrafast rechecks the SIWC binding after reservation', async (t) => {
  const astra = 'gpt-6.2-astra'
  const pro500 = { codex: { plan_type: 'promax' } }
  const f = fixture(t, pro500, { catalogModel: astra })
  await f.bind()
  slot(f.root, 'b-pro500', pro500)
  await f.bind('b-pro500')
  const rt = createMockSchedulerRuntime({
    projectRoot: f.root,
    onAcquire({ rec }) {
      if (rec.nodeId === f.vm.id) writeCodexSiwc(f.root, f.vm.id, { ...f.siwc.read(f.vm.id), enabled: false })
    },
  })
  const result = await infer(f, 'openai.responses', { model: astra, service_tier: 'ultrafast', input: 'test', stream: false }, {
    pin: null, schedulerRuntime: rt,
  })
  assert.equal(result.status, 200)
  assert.equal(result.logBag.vm_id, 'b-pro500')
  assert.equal(result.logBag.attempt_count, 1)
})

test('Astra Ultrafast reselects before sending if the reserved account loses the tier', async (t) => {
  const astra = 'gpt-6.2-astra'
  const pro500 = { codex: { plan_type: 'promax' } }
  const f = fixture(t, pro500, { catalogModel: astra })
  await f.bind()
  slot(f.root, 'b-pro500', pro500)
  await f.bind('b-pro500')
  const sessions = {
    canAccept(id) {
      if (id === f.vm.id) {
        const binding = f.siwc.read(id)
        writeCodexSiwc(f.root, id, { ...binding, models: binding.models.map((row) => ({
          ...row, catalog: { ...row.catalog, service_tiers: [{ id: 'priority' }] },
        })) })
      }
      return { ok: true }
    },
    touch() {}, release() {},
  }
  const result = await infer(f, 'openai.responses', { model: astra, service_tier: 'ultrafast', input: 'test', stream: false }, {
    pin: null, sessions,
  })
  assert.equal(result.status, 200)
  assert.deepEqual(f.hits.filter(({ url }) => url.endsWith('/responses')).map(({ exit }) => exit.vmId), ['b-pro500'])
})

test('Sol Ultrafast rejects a pin and pool with no eligible account and admits an explicitly entitled workspace', async (t) => {
  const sol = 'gpt-6.2-sol'
  const f = fixture(t, { codex: { plan_type: 'enterprise' } }, { catalogModel: sol })
  f.setCatalog(() => jsonResponse({ models: [listedModel(sol, ['priority'])] }))
  await f.bind()
  const body = { model: sol, service_tier: 'ultrafast', stream: false, input: 'test' }
  for (const pin of [f.vm.id, null]) {
    const denied = await infer(f, 'openai.responses', body, { pin })
    assert.equal(denied.status, 400)
    assert.equal(denied.payload.error.code, 'model_ultrafast_unavailable')
  }
  const record = f.siwc.read(f.vm.id)
  record.models[0].catalog.service_tiers = [{ id: 'ultrafast', name: 'Ultrafast' }]
  writeCodexSiwc(f.root, f.vm.id, record)
  f.setInference(() => {
    const end = completion()
    end.response.model = sol
    end.response.usage = { input_tokens: 12000, output_tokens: 1000, input_tokens_details: {
      cached_tokens: 4000, cache_write_tokens: 7000, cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 },
    } }
    return sse([end])
  })
  const admitted = await infer(f, 'openai.responses', body)
  assert.equal(admitted.status, 200)
  assert.equal(admitted.logBag.subscription_allowance_multiplier, 6)
  assert.equal(admitted.logBag.input_tokens, 1000)
  assert.equal(admitted.logBag.usage.cache_write_12h_tokens, 4000)
  assert.equal(f.hits.filter(({ url }) => url.endsWith('/responses')).length, 1)
})

test('a cold SIWC speed shares one official lookup, retains a good catalog on failure, and applies removals', async (t) => {
  const f = fixture(t)
  await f.bind()
  const legacy = { ...f.siwc.read(f.vm.id), models: [{ id: model, visible: true }] }
  delete legacy.models_fetched_at
  writeCodexSiwc(f.root, f.vm.id, legacy)
  const lookup = Promise.withResolvers(), started = Promise.withResolvers()
  const before = f.hits.filter((hit) => hit.url.endsWith('/models')).length
  f.setCatalog(() => { started.resolve(); return lookup.promise })
  const body = { service_tier: 'fast', input: 'test', stream: false }
  const requests = [infer(f, 'openai.responses', body), infer(f, 'openai.responses', body)]
  await started.promise
  lookup.resolve(jsonResponse({ models: [listedModel(model, ['priority'])] }))
  for (const r of await Promise.all(requests)) assert.equal(r.status, 200, JSON.stringify(r.payload))
  assert.equal(f.hits.filter((hit) => hit.url.endsWith('/models')).length, before + 1)
  assert.ok(f.hits.filter((hit) => hit.url.endsWith('/responses')).every((hit) => JSON.parse(hit.init.body).service_tier === 'priority'))
  const accepted = f.siwc.view(f.vm.id)
  assert.deepEqual(accepted.models[0].catalog.service_tiers, [{ id: 'priority', name: 'Fast' }])
  f.setCatalog(() => jsonResponse({ models: [] }))
  await assert.rejects(f.siwc.refreshModels(f.vm.id), { code: 'siwc_catalog_unavailable' })
  assert.equal(f.siwc.view(f.vm.id).models_fetched_at, accepted.models_fetched_at)
  assert.equal((await infer(f, 'openai.responses', body)).status, 200)
  f.setCatalog(() => jsonResponse({ models: [listedModel(model, [])] }))
  await f.siwc.refreshModels(f.vm.id)
  assert.equal((await infer(f, 'openai.responses', body)).payload.error.code, 'model_fast_unavailable')
  writeCodexSiwc(f.root, f.vm.id, legacy)
  f.setCatalog(() => jsonResponse({}, 502))
  const unknown = await infer(f, 'openai.responses', body)
  assert.equal(unknown.status, 503)
  assert.equal(unknown.payload.error.code, 'siwc_catalog_unavailable')
})

test('maintenance warms legacy catalogs and refreshes enabled bindings every ten minutes', { timeout: 5000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  slot(f.root, 'disabled-siwc')
  await f.bind('disabled-siwc')
  await f.siwc.setEnabled('disabled-siwc', false)
  const legacy = { ...f.siwc.read(f.vm.id) }
  delete legacy.models_fetched_at
  writeCodexSiwc(f.root, f.vm.id, legacy)
  t.mock.timers.enable({ apis: ['setInterval'] })
  t.after(() => f.siwc.stopMaintenance())
  const changes = []
  let done = Promise.withResolvers()
  f.siwc.onBindingChanged = (id, view) => { changes.push([id, view]); done.resolve() }
  f.siwc.startMaintenance(() => listVms(f.root))
  await done.promise
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(changes.length, 1)
  done = Promise.withResolvers()
  f.setCatalog(() => jsonResponse({ models: [listedModel(model, ['priority'])] }))
  f.addTime(600_000)
  t.mock.timers.tick(600_000)
  await done.promise
  assert.deepEqual(changes.map(([id]) => id), [f.vm.id, f.vm.id])
  assert.equal(changes[1][1].models_fetched_at - changes[0][1].models_fetched_at, 600_000)
  assert.deepEqual(changes[1][1].models[0].catalog.service_tiers.map((tier) => tier.id), ['priority'])
  const hits = f.hits.length
  const reenabled = await f.siwc.setEnabled('disabled-siwc', true)
  assert.equal(f.hits.length, hits + 1)
  assert.deepEqual(reenabled.models[0].catalog.service_tiers.map((tier) => tier.id), ['priority'])
})

test('a new binding refreshes independently and rejects the old in-flight directory', async (t) => {
  const f = fixture(t)
  await f.bind()
  const pending = Promise.withResolvers(), started = Promise.withResolvers()
  f.setCatalog(() => { started.resolve(); return pending.promise })
  const old = f.siwc.refreshModels(f.vm.id)
  const rejected = assert.rejects(old)
  await started.promise
  await f.siwc.unbind(f.vm.id)
  f.setCatalog(() => jsonResponse({ models: [listedModel(model, ['priority'])] }))
  const fresh = await f.bind()
  pending.resolve(jsonResponse({ models: [listedModel(model, ['ultrafast'])] }))
  await rejected
  assert.deepEqual(f.siwc.view(f.vm.id).models, fresh.models)
  assert.deepEqual(fresh.models[0].catalog.service_tiers.map((s) => s.id), ['priority'])
})

test('automatic Fast alias and explicit priority use account scope; a known capable slot needs no lookup', async (t) => {
  t.after(resetGptModelPolicy)
  const id = 'gpt-6.1-sol'
  saveGptModelPolicy({ models: { [id]: { enabled: true, expose_fast: false } } })
  const f = fixture(t, {}, { catalogModel: id })
  f.setCatalog((vm) => jsonResponse({ models: [listedModel(id, vm === f.vm.id ? [] : ['priority'])] }))
  await f.bind()
  slot(f.root, 'b-fast')
  await f.bind('b-fast')
  slot(f.root, 'c-native')
  slot(f.root, 'd-legacy')
  await f.bind('d-legacy')
  const legacy = { ...f.siwc.read('d-legacy'), models: [{ id, visible: true }] }
  delete legacy.models_fetched_at
  writeCodexSiwc(f.root, 'd-legacy', legacy)
  f.setCatalog(() => assert.fail('no request may refresh a catalog with a known capable slot'))
  for (const body of [{ model: id + '-fast' }, { model: id, service_tier: 'priority' }]) {
    const confined = await infer(f, 'openai.responses', { ...body, input: 'test', stream: false },
      { pin: null, key: { group_type: 'openai', allowed_vms: [f.vm.id, 'b-fast', 'd-legacy'] } })
    assert.equal(confined.status, 200, JSON.stringify(confined.payload))
    assert.equal(confined.logBag.vm_id, 'b-fast')
    assert.equal((await infer(f, 'openai.responses', { ...body, input: 'test' })).payload.error.code, 'model_fast_unavailable')
  }
  assert.equal((await infer(f, 'openai.responses', { model: id + '-fast', input: 'test' }, { pin: 'c-native' })).status, 400)
})

test('an alias-only managed key reaches the HTTP entry and retains its restriction after the Rust model rewrite', async (t) => {
  t.after(resetGptModelPolicy)
  const slug = 'gpt-6.1-sol'
  const id = slug + '-fast'
  saveGptModelPolicy({ models: { [slug]: { enabled: true, expose_fast: false } } })
  const f = fixture(t, {}, { catalogModel: slug })
  await f.bind()
  slot(f.root, 'ordinary')
  const rt = createMockSchedulerRuntime({ projectRoot: f.root })
  const acquire = rt.acquireNode.bind(rt)
  rt.acquireNode = (params, options) => {
    assert.equal(params.siwcOnly, true)
    assert.deepEqual(params.allowedModels, [slug])
    return acquire(params, options)
  }
  const managedKey = { id: 'tier-test', group_type: 'openai', allowed_models: [id], allowed_vms: [f.vm.id, 'ordinary'] }
  const host = await listenGateway(t, f, { managedKey, schedulerRuntime: rt,
    apiKeyStore: { acquire: () => ({ ok: true }), release() {}, recordUsage() {} } })
  const post = (model) => fetch('http://' + host + '/v1/responses', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, input: 'test', stream: false }) })
  const ok = await post(id)
  assert.equal(ok.status, 200, await ok.text())
  const denied = await post(slug)
  assert.equal(denied.status, 400)
  assert.equal(f.hits.filter((hit) => hit.url.endsWith('/responses')).length, 1)
})

test('older SIWC Ultrafast models snapshot 8x for the requested tier', async (t) => {
  for (const slug of ['gpt-6-astra', 'gpt-6.1-sol']) {
    const f = fixture(t, {}, { catalogModel: slug })
    await f.bind()
    for (const returned of ['ultrafast', 'default', undefined]) {
      f.setInference(() => {
        const end = completion()
        end.response.model = slug
        if (returned) end.response.service_tier = returned
        return sse([end])
      })
      const { status, logBag } = await infer(f, 'openai.responses', { model: slug, service_tier: 'ultrafast', input: 'test', stream: false })
      assert.equal(status, 200)
      assert.equal(logBag.completed_billing_tier, returned ?? null)
      assert.equal(logBag.subscription_billing_tier, 'ultrafast')
      assert.equal(logBag.subscription_allowance_multiplier, 8)
    }
  }
})

test('SIWC keeps the requested billing tier independent of created and completed echoes', async (t) => {
  const f = fixture(t)
  await f.bind()
  for (const [requested, terminalTier, type, completed] of [
    ['ultrafast', 'default', 'response.completed', 'default'],
    ['ultrafast', 'ultrafast', 'response.completed', 'ultrafast'],
    ['priority', 'auto', 'response.completed', null],
    ['priority', undefined, 'response.completed', null],
    ['flex', 'unknown', 'response.completed', null],
    [undefined, 'priority', 'response.completed', 'priority'],
    ['priority', 'default', 'response.incomplete', null],
  ]) {
    const end = completion()
    end.type = type
    if (type === 'response.incomplete') end.response.status = 'incomplete'
    if (terminalTier) end.response.service_tier = terminalTier
    f.setInference(() => sse([{ type: 'response.created', response: { id: 'test', service_tier: 'auto' } }, end]))
    const result = await infer(f, 'openai.responses', { input: 'test', stream: false, service_tier: requested })
    assert.equal(result.logBag.upstream_service_tier, terminalTier ?? 'auto')
    assert.equal(result.logBag.usage.service_tier, requested ?? null)
    assert.equal(result.logBag.completed_billing_tier, completed)
    assert.equal(result.logBag.subscription_billing_tier, requested === 'priority' ? 'fast' : requested ?? 'standard')
  }
})

test('partial SIWC streams never hop to native Codex or synthesize a completed response', async (t) => {
  const f = fixture(t)
  await f.bind()
  slot(f.root, 'z-ordinary')
  f.setInference(() =>
    sse([
      { type: 'response.created', response: { id: 'partial', model } },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: '你好' },
    ]),
  )
  const result = await infer(f, 'openai.responses', { input: 'hello', stream: true }, { pin: null })
  assert.match(result.text, /你好/)
  assert.match(result.text, /siwc_upstream_stream_incomplete/)
  const failed = result.text.split('\n').filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6))).at(-1)
  assert.equal(failed.type, 'response.failed')
  assert.equal(failed.response.id, 'partial')
  assert.equal(failed.response.error.code, 'siwc_upstream_stream_incomplete')
  assert.doesNotMatch(result.text, /response.completed/)
  assert.equal(result.logBag.final_state, 'incomplete')
})

test('SIWC exposes a committed provider overload as one failed Responses turn on HTTP and WebSocket', { timeout: 10000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const error = { code: 'server_is_overloaded', message: 'Our servers are currently overloaded.' }
  const logs = []
  const host = await listenGateway(t, f, { logs })
  const body = { model, input: 'test', stream: true }
  const ws = new WebSocket('ws://' + host + '/v1/responses')
  try {
    await once(ws, 'open')
    for (const upstream of [
      { type: 'error', ...error },
      { type: 'response.error', error, headers: { 'Retry-After': '4' } },
      { type: 'response.failed', response: { id: 'existing', status: 'failed', error, usage: null } },
    ]) {
      f.setInference(() => sse([
        { type: 'response.created', sequence_number: 0, response: { id: 'partial', status: 'in_progress' } },
        { type: 'response.output_text.delta', sequence_number: 1, delta: 'already delivered' },
        { ...upstream, sequence_number: 2 },
      ]))
      const response = await fetch('http://' + host + '/v1/responses', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      assert.equal(response.status, 200)
      const raw = await response.text()
      const httpFrames = raw.trimEnd().split('\n\n').map((record) => {
        const [name, data] = record.split('\n')
        const frame = JSON.parse(data.slice('data: '.length))
        assert.equal(name, 'event: ' + frame.type)
        return frame
      })
      for (const frames of [httpFrames, await wsTurn(ws, { ...body, prompt_cache_key: upstream.type })]) {
        assert.deepEqual(frames.map((frame) => frame.type), ['response.created', 'response.output_text.delta', 'response.failed'], JSON.stringify(frames))
        const end = frames.at(-1)
        assert.equal(end.sequence_number, 2)
        assert.equal(end.response.id, upstream.response?.id || 'partial')
        assert.equal(end.response.status, 'failed')
        assert.equal(end.response.error.code, error.code)
        assert.equal(end.response.error.message, error.message)
        if (upstream.headers) assert.equal(end.response.error.headers['retry-after'], '4')
        if (upstream.type === 'response.failed') assert.deepEqual(end.response, upstream.response)
      }
      assert.equal(logs.at(-1).attempt_count, 1)
      assert.equal(logs.at(-1).failure_diagnostics.upstreamErrorEventType, upstream.type)
    }
    f.setInference(() => sse([completion('next-turn')]))
    assert.equal((await wsTurn(ws, { ...body, prompt_cache_key: 'next-turn' })).at(-1).response.id, 'next-turn')
    assert.equal(f.hits.filter(({ url }) => url.endsWith('/responses')).length, 7)
  } finally {
    ws.terminate()
  }
})

test('a SIWC rate limit after a text delta ends the stream on the original slot', async (t) => {
  const f = fixture(t)
  await f.bind()
  slot(f.root, 'b-siwc')
  await f.bind('b-siwc')
  f.setInference(() => sse([
    { type: 'response.output_text.delta', delta: 'already sent' },
    { type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } },
  ]))
  const before = Date.now()
  const result = await infer(f, 'openai.responses', { input: 'hi', stream: true }, { pin: null })
  assert.match(result.text, /already sent/)
  assert.match(result.text, /response.failed/)
  assert.doesNotMatch(result.text, /response.completed/)
  assert.equal(result.logBag.attempt_count, 1)
  assert.equal(result.logBag.failure_diagnostics.responseErrorStatus, 429)
  const until = openAIAccountHold(f.vm.id).until
  assert.ok(until >= before + 60_000 && until <= Date.now() + 60_000)
})

test('a committed overload directs an HTTP retry to a different SIWC account only when it can take the same model', async (t) => {
  const f = fixture(t, { policy: { weight: 20 } })
  await f.bind()
  slot(f.root, 'b-ordinary')
  slot(f.root, 'b-clone')
  writeCodexAccounts(f.root, 'b-clone', readCodexAccounts(f.root, f.vm.id))
  writeCodexSiwc(f.root, 'b-clone', f.siwc.read(f.vm.id))
  slot(f.root, 'c-siwc', { max_concurrency: 1 })
  await f.bind('c-siwc')
  const logs = []
  const runtime = createMockSchedulerRuntime({ projectRoot: f.root })
  const host = await listenGateway(t, f, { logs, schedulerRuntime: runtime })
  const body = { model, input: 'retry this turn', stream: true }
  const post = async (session, extraHeaders) => {
    const res = await fetch('http://' + host + '/v1/responses', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': session, ...extraHeaders }, body: JSON.stringify(body) })
    const raw = await res.text()
    if (res.status !== 200) return JSON.parse(raw)
    return raw.trimEnd().split('\n\n').map((record) => JSON.parse(record.split('\n')[1].slice(6)))
  }
  let upstreamHint
  const seen = []
  f.setInference((_wire, id) => {
    seen.push(id)
    if (id !== f.vm.id) return sse([completion('recovered')])
    return sse([{ type: 'response.output_text.delta', delta: 'partial' },
      { type: 'error', code: 'server_is_overloaded', message: 'at capacity' }], upstreamHint ? { 'retry-after': upstreamHint } : {})
  })
  const busy = await runtime.acquireNode({ nodeTypes: ['codex_vm'], pinNodeKey: 'codex_vm:c-siwc', model })
  const single = (await post('no-backup')).at(-1)
  assert.equal(single.response.error.code, 'server_is_overloaded')
  assert.equal(single.response.error.headers, undefined)
  await runtime.releaseLease(busy.lease_id, { outcome: 'ok' })
  const pinned = (await post('fixed', { 'x-kin-vm': f.vm.id })).at(-1)
  assert.equal(pinned.response.error.headers, undefined)

  const first = await post('resume-me')
  assert.deepEqual(first.map((e) => e.type), ['response.output_text.delta', 'response.failed'])
  assert.equal(first.at(-1).response.error.headers['retry-after'], '1')
  assert.equal(logs.at(-1).failure_diagnostics.clientRetryAfterSource, 'gateway')
  assert.deepEqual(seen, [f.vm.id, f.vm.id, f.vm.id])
  upstreamHint = '8'
  assert.equal((await post('another-session')).at(-1).response.error.headers['retry-after'], '8')
  assert.equal(logs.at(-1).failure_diagnostics.clientRetryAfterSource, 'upstream')
  assert.equal((await post('resume-me')).at(-1).response.id, 'recovered')
  assert.deepEqual(seen.slice(-2), [f.vm.id, 'c-siwc'])

  const busyAgain = await runtime.acquireNode({ nodeTypes: ['codex_vm'], pinNodeKey: 'codex_vm:c-siwc', model })
  assert.equal((await post('another-session')).error.code, 'server_is_overloaded')
  assert.equal(seen.length, 5)
  // The backup is busy, but an independent turn can still reach the original slot.
  body.input = 'different turn'
  f.setInference((_wire, id) => {
    seen.push(id)
    return sse([completion('original-slot')])
  })
  assert.equal((await post('another-session')).at(-1).response.id, 'original-slot')
  assert.equal(seen.at(-1), f.vm.id)
  await runtime.releaseLease(busyAgain.lease_id, { outcome: 'ok' })
})

test('translated SIWC streams emit a committed overload once', async (t) => {
  const f = fixture(t)
  await f.bind()
  f.setInference(() => sse([
    { type: 'response.output_text.delta', delta: 'partial' },
    { type: 'error', code: 'server_is_overloaded', message: 'provider at capacity' },
  ]))
  for (const protocol of ['openai.chat', 'anthropic.messages']) {
    const result = await infer(f, protocol, { stream: true, messages: [{ role: 'user', content: 'test' }], max_tokens: 32 })
    assert.equal(result.text.split('provider at capacity').length - 1, 1)
    assert.equal(result.logBag.attempt_count, 1)
    assert.equal(result.logBag.final_state, 'incomplete')
  }
})

test('successive client retries share the switch budget and exclude every overloaded SIWC account', async (t) => {
  const f = fixture(t)
  await f.bind()
  for (const id of ['b', 'c', 'd', 'e']) {
    slot(f.root, id)
    await f.bind(id)
  }
  const host = await listenGateway(t, f)
  f.setInference(() => sse([{ type: 'response.output_text.delta', delta: 'partial' },
    { type: 'error', code: 'server_is_overloaded', message: 'overloaded' }]))
  const socket = new WebSocket('ws://' + host + '/v1/responses', { headers: { 'x-session-id': 'bounded-retry' } })
  try {
    await once(socket, 'open')
    for (const hint of ['1', '1', '1', undefined]) {
      const frames = await wsTurn(socket, { model, input: 'same turn', stream: true })
      assert.equal(frames.at(-1).type, 'response.failed')
      assert.equal(frames.at(-1).response.error.headers?.['retry-after'], hint)
    }
    const calls = f.hits.filter(({ url }) => url.endsWith('/responses'))
    assert.equal(calls.length, 4)
    assert.equal(new Set(calls.map(({ exit }) => exit.vmId)).size, 4)
  } finally { socket.terminate() }
})

test('Rust keeps a lone GPT slot selectable through 20 overloads on either credential', {
  skip: !process.env.KIN_SCHEDULER_BIN, timeout: 30000,
}, async (t) => {
  for (const siwc of [true, false]) {
    const f = fixture(t)
    if (siwc) await f.bind()
    const rt = rustScheduler(f)
    try {
      await rt.start({ waitMs: 5000, startLoops: false })
      const headers = { 'retry-after': '120' }
      let calls = 0
      for (let i = 0; i < 20; i++) {
        const [status, error] = [
          [503, { code: 'server_is_overloaded' }],
          [503, { type: 'overloaded_error' }],
          [529, { message: 'busy' }],
          [429, { code: 'provider_overloaded' }],
          [503, { code: 'overloaded' }],
        ][i % 5]
        f.setInference(() => {
          calls++
          return new Response(JSON.stringify({ error }), { status, headers })
        })
        const out = await infer(f, 'openai.responses', { input: 'turn-' + i, stream: false }, {
          pin: null, schedulerRuntime: rt,
          native: async () => {
            assert.equal(siwc, false)
            calls++
            return { ok: false, status, body: { error }, headers, upstreamSent: '1' }
          },
        })
        assert.equal(calls, i + 1, JSON.stringify([siwc, i, out.payload?.error]))
        assert.equal(out.status, status)
        assert.equal(openAIAccountHold(f.vm.id), null)
        assert.equal(out.headers['retry-after'], '120')
      }
      const snap = await rt.fetchLiveSnapshot({ force: true, allowStale: false })
      const live = snap.nodes.find((node) => node.node_id === f.vm.id)
      assert.ok(live.sink_seq > 0)
      assert.equal(live.active_model_cooldowns, 0)
      assert.equal(live.consecutive_failures, 0)
      f.setInference(() => sse([completion()]))
      const recovered = await infer(f, 'openai.responses', { input: 'healthy', stream: false }, {
        schedulerRuntime: rt,
        native: async () => ({ ok: true, status: 200, body: completion().response }),
      })
      assert.equal(recovered.status, 200)
      const cleared = await rt.fetchLiveSnapshot({ force: true, allowStale: false })
      assert.equal(cleared.nodes.find((node) => node.node_id === f.vm.id).sink_seq, 0)
    } finally { await rt.shutdown({ drain: false, stopProcess: true }) }
  }
})

test('SIWC committed overload cannot exclude the only slot on a new turn in the same session', { timeout: 8000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const host = await listenGateway(t, f)
  let calls = 0
  f.setInference(() => ++calls === 1 ? sse([
    { type: 'response.output_text.delta', delta: 'partial' },
    { type: 'response.failed', response: { error: { type: 'overloaded_error', message: 'busy' } } },
  ], { 'retry-after': '90' }) : sse([completion('recovered')]))
  const socket = new WebSocket('ws://' + host + '/v1/responses', { headers: { 'x-session-id': 'two-turns' } })
  try {
    await once(socket, 'open')
    const first = await wsTurn(socket, { model, input: 'original' })
    assert.deepEqual(first.map((e) => e.type), ['response.output_text.delta', 'response.failed'])
    assert.equal(first.at(-1).response.error.headers['retry-after'], '90')
    assert.equal(calls, 1)
    const next = await wsTurn(socket, { model, input: 'new turn' })
    assert.equal(next.at(-1).response?.id, 'recovered')
    assert.equal(calls, 2)
  } finally { socket.terminate() }
})

test('Rust moves a committed SIWC session to an entitled backup on a WebSocket reconnect', {
  skip: !process.env.KIN_SCHEDULER_BIN, timeout: 15000,
}, async (t) => {
  const astra = 'gpt-6.2-astra'
  const pro500 = { codex: { plan_type: 'promax' } }
  const f = fixture(t, pro500, { catalogModel: astra })
  f.setCatalog((id) => jsonResponse({ models: [listedModel(astra, id === 'c-pro200' ? ['priority'] : ['ultrafast'])] }))
  await f.bind()
  const rt = rustScheduler(f)
  let socket
  try {
    await rt.start({ waitMs: 5000, startLoops: false })
    const host = await listenGateway(t, f, { schedulerRuntime: rt })
    const sessionId = 'ab9db943-ed62-4a43-8e95-2c2bf3702da1'
    const headers = { 'x-session-id': sessionId }
    const body = { model: astra, service_tier: 'ultrafast', input: 'Continue the existing conversation. '.repeat(16), stream: true }
    f.setInference(async (_wire, id) => {
      if (id !== f.vm.id) return sse([completion('backup-completed')])
      slot(f.root, 'b-ordinary')
      slot(f.root, 'c-pro200', { codex: { plan_type: 'pro' } })
      await f.bind('c-pro200')
      slot(f.root, 'd-backup', pro500)
      await f.bind('d-backup')
      await rt.syncConfigNow('backup_available')
      await rt.pushTelemetryNow()
      return sse([{ type: 'response.output_text.delta', delta: 'partial' },
        { type: 'error', code: 'server_is_overloaded', message: 'overloaded' }])
    })
    const first = await fetch('http://' + host + '/v1/responses', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const frame = JSON.parse((await first.text()).trimEnd().split('\n').at(-1).slice(6))
    assert.equal(frame.type, 'response.failed')
    assert.equal(frame.response.error.headers['retry-after'], '1')
    // The original slot stays eligible without an administrative reset.
    const snapshot = await rt.fetchLiveSnapshot({ force: true, allowStale: false })
    const original = snapshot.nodes.find((node) => node.node_id === f.vm.id)
    assert.ok(original.sink_seq > 0)
    assert.equal(original.active_model_cooldowns, 0)
    assert.equal(original.consecutive_failures, 0)
    socket = new WebSocket('ws://' + host + '/v1/responses', { headers })
    await once(socket, 'open')
    for (let turn = 0; turn < 2; turn++) {
      const frames = await wsTurn(socket, body)
      assert.equal(frames.at(-1).response.id, 'backup-completed')
    }
    assert.deepEqual(f.hits.filter(({ url }) => url.endsWith('/responses')).map(({ exit }) => exit.vmId),
      [f.vm.id, 'd-backup', 'd-backup'])
  } finally {
    socket?.terminate()
    await rt.shutdown({ drain: false, stopProcess: true })
  }
})

test('SIWC reports the location of unsupported tools and replay items without sending or penalizing a slot', async (t) => {
  const f = fixture(t)
  await f.bind()
  const runtime = createMockSchedulerRuntime({ projectRoot: f.root })
  for (const [body, param] of [
    [{ tools: [{ type: 'tool_search', execution: 'client' }] }, 'tools[0]'],
    [{ tools: [{ type: 'namespace', name: 'ns', tools: [{ type: 'image_generation' }] }] }, 'tools[0].tools[0]'],
    [{ input: [{ type: 'tool_search_call' }] }, 'input[0]'],
    [{ input: [{ role: 'user', content: 'hi' }, { type: 'tool_search_output' }] }, 'input[1]'],
    [{ input: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'AA==', format: 'wav' } }] }] }, 'input[0].content[0]'],
    [{ input: [{ type: 'agent_message', content: [] }] }, 'input[0].content'],
    [{ input: [{ type: 'agent_message', content: [{ type: 'input_text', text: '  ' }] }] }, 'input[0].content'],
    [{ input: [{ type: 'agent_message', content: [{ type: 'input_text', text: null }] }] }, 'input[0].content[0]'],
    [{ input: [{ type: 'agent_message', content: [{ type: 'input_image' }] }] }, 'input[0].content[0]'],
    [
      { input: [{ type: 'agent_message', content: [{ type: 'encrypted_content', encrypted_content: null }] }] },
      'input[0].content[0]',
    ],
  ]) {
    const result = await infer(f, 'openai.responses', { input: 'hello', stream: false, ...body }, { schedulerRuntime: runtime })
    assert.equal(result.status, 400)
    assert.equal(result.payload.error.code, 'siwc_unsupported_capability')
    assert.equal(result.payload.error.param, param)
    assert.equal(result.logBag.attempt_count, 0)
    assert.equal(result.logBag.upstream_status, null)
  }
  assert.equal(runtime.failures.length, 0)
  assert.equal(f.hits.filter(({ url }) => url.endsWith('/responses')).length, 0)
})

test('SIWC converts a plaintext V2 task in place and preserves surrounding tool history', async (t) => {
  const f = fixture(t)
  await f.bind()
  const content = [
    { type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/worker\nSender: /root\nPayload:\n' },
    { type: 'input_text', text: '  Review the parser and reply with 子任务完成。\n' },
  ]
  const task = { type: 'agent_message', id: 'amsg_1', author: '/root', recipient: '/root/worker', content }
  const call = {
    type: 'function_call',
    namespace: 'collaboration',
    name: 'spawn_agent',
    call_id: 'call_spawn',
    arguments: '{"message":"Review the parser"}',
    encrypted_function_args: [],
  }
  const output = { type: 'function_call_output', call_id: 'call_spawn', output: '{"task_name":"/root/worker"}' }
  const ordinary = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Delegate a review' }] }
  const result = await infer(f, 'openai.responses', { input: [ordinary, call, output, task], stream: false })

  assert.equal(result.status, 200)
  assert.equal(result.logBag.via, 'codex-siwc')
  const { init } = f.hits.find(({ url }) => url.endsWith('/responses'))
  assert.deepEqual(JSON.parse(init.body).input, [ordinary, call, output, { type: 'message', role: 'user', content }])
})

test('SIWC resumes a parent conversation with a wrapped agent reply at input[126].content[1]', async (t) => {
  const astra = 'gpt-6.2-astra'
  t.after(resetGptModelPolicy)
  syncGptIdsIntoPolicy([{ id: astra }])
  saveGptModelPolicy({ models: { [astra]: { enabled: true, expose_ultrafast: true } } })
  const f = fixture(t, { codex: { plan_type: 'promax' } }, { catalogModel: astra })
  await f.bind()
  const host = await listenGateway(t, f)
  const history = Array.from({ length: 125 }, (_, i) => ({ role: 'user', content: 'Turn ' + i }))
  const reasoning = { type: 'reasoning', summary: [], encrypted_content: 'opaque-reasoning' }
  const header = { type: 'input_text', text: 'Message Type: MESSAGE\nTask name: /root\nSender: /root/worker\nPayload:\n' }
  const payload = '  回放父会话\nKeep this whitespace.  '
  const reply = {
    type: 'agent_message',
    author: '/root/worker',
    recipient: '/root',
    content: [header, { type: 'encrypted_content', encrypted_content: payload }],
  }
  const followup = { role: 'user', content: 'Continue the review' }
  const response = await fetch('http://' + host + '/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: astra + '-ultrafast', input: [...history, reasoning, reply, followup], stream: false }),
  })
  assert.equal(response.status, 200, await response.text())
  const hops = f.hits.filter(({ url }) => url.endsWith('/responses'))
  assert.equal(hops.length, 1)
  assert.deepEqual(JSON.parse(hops[0].init.body).input, [
    ...history,
    reasoning,
    { type: 'message', role: 'user', content: [header, { type: 'input_text', text: payload }] },
    followup,
  ])
})

test('SIWC requests plaintext collaboration arguments and tells Codex which calls are plaintext', async (t) => {
  const f = fixture(t)
  await f.bind()
  const names = ['spawn_agent', 'send_message', 'followup_task']
  const tools = names.map((name) => ({
    type: 'function', name, parameters: { type: 'object', properties: { message: { type: 'string', encrypted: true } } },
  }))
  const namespaces = ['collaboration', 'other'].map((name) => ({ type: 'namespace', name, tools }))
  const calls = names.map((name, i) => ({
    type: 'function_call', namespace: 'collaboration', name, id: 'fc_' + i, call_id: 'call_' + i,
    arguments: JSON.stringify({ message: 'Check the parser' }),
  }))
  const explicit = { ...calls[0], id: 'fc_explicit', call_id: 'call_explicit', encrypted_function_args: ['message'] }
  const other = { ...calls[0], id: 'fc_other', call_id: 'call_other', namespace: 'other' }
  f.setInference((body) => {
    const [collaboration] = body.input.find((item) => item.type === 'additional_tools')?.tools || body.tools
    assert.notEqual(collaboration.name, 'collaboration')
    const alias = collaboration.name
    const output = [
      { ...calls[0], namespace: alias },
      { ...calls[1], name: alias + '.send_message', namespace: null },
      { ...calls[2], name: alias + '__followup_task', namespace: 'functions' },
      { ...explicit, namespace: alias },
      other,
    ]
    const completed = completion()
    completed.response.tools = body.tools
    completed.response.tool_choice = body.tool_choice
    completed.response.output = output.map((item) => {
      const { encrypted_function_args, ...terminalItem } = item
      return terminalItem
    })
    return sse([
      { type: 'response.output_item.added', output_index: 0, item: { ...output[0], arguments: '' } },
      { type: 'response.function_call_arguments.done', item_id: output[0].id, name: alias + '.spawn_agent', arguments: output[0].arguments },
      ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
      completed,
    ])
  })
  const expected = [...calls.map((call) => ({ ...call, encrypted_function_args: [] })), explicit, other]
  for (const stream of [false, true]) {
    const flat = { type: 'function', name: 'collaboration__lookup', parameters: { type: 'object', properties: {} } }
    const flatCall = { type: 'function_call', name: flat.name, call_id: 'call_flat', arguments: '{}' }
    const history = [
      ...(stream ? [flatCall, { type: 'function_call_output', call_id: 'call_flat', output: 'ok' }] : []),
      calls[0], { type: 'function_call_output', call_id: calls[0].call_id, output: 'queued' },
    ]
    const exposed = stream ? [...namespaces, { type: 'namespace', name: 'collaboration-optimize', tools: [] }, flat] : namespaces
    const params = stream ? { input: [{ type: 'additional_tools', role: 'developer', tools: exposed }, ...history] }
      : { input: history, tools: exposed }
    params.tool_choice = { type: 'allowed_tools', tools: [{ type: 'function', namespace: 'collaboration', name: 'spawn_agent' }] }
    const result = await infer(f, 'openai.responses', { ...params, stream })
    const sent = JSON.parse(f.hits.at(-1).init.body)
    const [collaboration, unrelated] = stream ? sent.input[0].tools : sent.tools
    assert.equal(collaboration.name, stream ? 'collaboration-optimize-2' : 'collaboration-optimize')
    assert.equal(sent.tool_choice.tools[0].namespace, collaboration.name)
    assert.deepEqual(sent.input.slice(-2), [{ ...calls[0], namespace: collaboration.name }, history.at(-1)])
    if (stream) assert.deepEqual(sent.input.find((item) => item.type === 'function_call' && item.call_id === 'call_flat'), flatCall)
    for (const tool of collaboration.tools) assert.deepEqual(tool.parameters.properties.message, { type: 'string' })
    assert.deepEqual(unrelated, namespaces[1])
    assert.equal(result.logBag.via, 'codex-siwc')
    if (stream) {
      const frames = result.text.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(5)))
      assert.equal(frames[0].item.namespace, 'collaboration')
      assert.equal(frames[1].name, 'spawn_agent')
      assert.equal(frames[1].namespace, 'collaboration')
      assert.deepEqual(frames.filter((event) => event.type === 'response.output_item.done').map((event) => event.item), expected)
      assert.deepEqual(frames.at(-1).response.output, expected)
    } else {
      assert.deepEqual(result.payload.output, expected)
      assert.equal(result.payload.tools[0].name, 'collaboration')
      assert.equal(result.payload.tool_choice.tools[0].namespace, 'collaboration')
    }
  }
})

test('SIWC carries one cache identity on the wire and collapses the last nonblank effort', async (t) => {
  const f = fixture(t)
  await f.bind()
  const input = [
    { type: 'configuration_update', reasoning: { effort: ' High ' } },
    { type: 'configuration_update', reasoning: { effort: null } },
    { type: 'configuration_update', reasoning: { effort: '   ' } },
    { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] },
  ]
  const result = await infer(f, 'openai.responses', { input, prompt_cache_key: 'session-for-cpa', stream: false }, {
    extraRouting: { ...routing, sticky: { outbound_session: 'passthrough' } },
  })
  assert.equal(result.status, 200)
  const { init } = f.hits.find(({ url }) => url.endsWith('/responses'))
  const sent = JSON.parse(init.body)
  assert.equal(sent.reasoning.effort, 'high')
  assert.ok(sent.input.every((item) => item.type !== 'configuration_update'))
  assert.equal(sent.input.at(-1).content[0].type, 'input_image')
  assert.equal(sent.prompt_cache_key, 'session-for-cpa')
  assert.equal(init.headers.session_id, sent.prompt_cache_key)
  assert.equal(init.headers['x-client-request-id'], sent.prompt_cache_key)
})

test('SIWC preserves explicit keys and reuses stable session keys across HTTP turns', async (t) => {
  const f = fixture(t)
  await f.bind()

  async function send(body, mode = 'rebuild') {
    const result = await infer(f, 'openai.responses', { ...body, stream: false }, {
      extraRouting: { ...routing, sticky: { outbound_session: mode } },
    })
    assert.equal(result.status, 200)
    const { init } = f.hits.at(-1)
    const key = JSON.parse(init.body).prompt_cache_key
    assert.equal(init.headers.session_id, key)
    assert.equal(init.headers['x-client-request-id'], key)
    assert.equal(result.logBag.outbound_session_id, key ?? null)
    return key
  }

  const first = { input: 'first turn', session_id: 'conversation-a' }
  const next = { input: 'next turn', session_id: 'conversation-a' }
  assert.equal(await send({ ...first, prompt_cache_key: 'client-key' }), 'client-key')
  assert.equal(await send({ ...next, prompt_cache_key: 'client-key' }), 'client-key')
  assert.equal(await send({ ...next, prompt_cache_key: 'replacement' }), 'replacement')

  const rebuilt = await send(first)
  assert.match(rebuilt, /^[0-9a-f-]{36}$/)
  assert.equal(await send(next), rebuilt)
  assert.notEqual(await send({ ...next, session_id: 'conversation-b' }), rebuilt)
  assert.equal(await send(next, 'passthrough'), 'conversation-a')

  const user = { role: 'user', content: 'Investigate how our gateway builds stable prompt cache keys across multiple conversation turns.' }
  const derived = await send({ input: [user] })
  assert.match(derived, /^[0-9a-f-]{36}$/)
  assert.equal(await send({ input: [user, { role: 'user', content: 'Continue the investigation.' }] }), derived)
  assert.equal(await send({ input: 'ping' }), undefined)
  assert.equal(await send({ input: 'ping', prompt_cache_key: '  ' }, 'passthrough'), undefined)

  const key = 'project/会话'
  const bodyOnly = await infer(f, 'openai.responses', { ...next, prompt_cache_key: key, stream: false })
  assert.equal(bodyOnly.status, 200)
  const { init } = f.hits.at(-1)
  assert.equal(JSON.parse(init.body).prompt_cache_key, key)
  assert.equal(init.headers.session_id, undefined)
  assert.equal(init.headers['x-client-request-id'], undefined)
  assert.equal(bodyOnly.logBag.outbound_session_id, key)
})

test('SIWC separates HTTP 200 from a terminal SSE error and gives an explicit status precedence', async (t) => {
  const f = fixture(t)
  await f.bind()
  for (const [code, status, expected] of [
    ['subscription_sharing_route_not_supported', null, 403],
    ['chatpass_v2_scope_not_authorized', null, 403],
    ['chatpass_v2_invalid_authorization_context', null, 403],
    ['chatpass_v2_scope_not_authorized', 422, 422],
  ]) {
    f.setInference(() => sse([{ type: 'response.failed', response: { error: { code, status_code: status, param: 'scope' } } }]))
    const result = await infer(f, 'openai.responses', { input: 'hello', stream: false })
    assert.equal(result.status, expected)
    assert.equal(result.payload.error.code, code)
    assert.equal(result.payload.error.param, 'scope')
    assert.equal(result.logBag.upstream_status, 200)
    assert.equal(result.logBag.failure_diagnostics.responseErrorStatus, expected)
    assert.equal(result.logBag.attempt_count, 1)
  }
})

test('the account model directory constrains inference and the panel test catalog', async (t) => {
  const f = fixture(t)
  await f.bind()
  const view = await resolveTestModels({ projectRoot: f.root, vmId: f.vm.id })
  assert.deepEqual(
    view.items.map(({ id, label }) => [id, label]),
    [[model, 'Mock GPT']],
  )
  const denied = await infer(f, 'openai.responses', { model: 'gpt-6.1-sol', input: 'hello', stream: false })
  assert.equal(denied.payload.error.code, 'model_not_allowed')
  assert.equal(f.hits.filter(({ url }) => url.endsWith('/responses')).length, 0)
  assert.equal(summarizeVm(getVm(f.root, f.vm.id), f.root).has_token, true)
})

test('the panel exposes only SIWC summary and limits management to administrators', async (t) => {
  const f = fixture(t)
  await f.bind()
  const cfg = { paths: { project: f.root }, rewrite: {}, base_url: '' }
  const detail = await buildVmDetail({
    cfg,
    id: f.vm.id,
    accountQuota: { config: {}, snapshot: () => ({ accounts: [] }) },
  })
  assert.equal(detail.data.vm.codex_siwc.enabled, true)
  assert.doesNotMatch(JSON.stringify(detail.data.vm.codex_siwc), /mock-access|mock-refresh|oaiapp_mock/)

  const ctx = {
    cfg,
    routingConfig: {},
    codexSiwc: f.siwc,
    requireAuth: () => true,
    json: (res, status, body) => Object.assign(res, { status, body }),
    readBody: async () => ({ enabled: false }),
  }
  const panel = createPanelHandler(ctx)
  const url = new URL('http://localhost/api/panel/vms/' + f.vm.id + '/siwc')
  const call = async (method, panelRole) => {
    const res = { setHeader() {} }
    await panel({ method, headers: {}, panelUser: 'operator', panelRole }, res, url)
    return res
  }
  assert.equal((await call('PATCH', 'user')).status, 403)
  assert.equal(f.siwc.view(f.vm.id).enabled, true)
  const toggled = await call('PATCH', 'admin')
  assert.equal(toggled.status, 200, JSON.stringify(toggled.body))
  assert.equal(toggled.body.data.enabled, false)
  assert.equal((await call('DELETE', 'admin')).body.data.bound, false)
})

test('GPT slot detail exposes independent Codex and SIWC expiries with either chain selected', async (t) => {
  const f = fixture(t)
  const [ordinary] = readCodexAccounts(f.root, f.vm.id)
  const jwtExpiry = Math.floor(f.options.now() / 1000) + 1200
  const storedExpiry = jwtExpiry + 700
  const subscription = new Date((jwtExpiry + 86_400) * 1000).toISOString()
  writeCodexAccounts(f.root, f.vm.id, [
    {
      ...ordinary,
      access_token: jwt({ exp: jwtExpiry }),
      expires_at: storedExpiry,
      chatgpt_subscription_active_until: subscription,
    },
  ])
  await f.bind()
  const detail = async () =>
    (
      await buildVmDetail({
        cfg: { paths: { project: f.root }, rewrite: {}, base_url: '' },
        id: f.vm.id,
        accountQuota: { config: {}, snapshot: () => ({ accounts: [] }) },
      })
    ).data.vm

  const siwc = await detail()
  assert.equal(siwc.codex_access_expires_at, jwtExpiry * 1000)
  assert.equal(siwc.codex_siwc.expires_at, f.options.now() + 3600_000)
  assert.equal(siwc.expires_at, siwc.codex_siwc.expires_at)
  assert.equal(siwc.chatgpt_subscription_active_until, subscription)
  await f.siwc.setEnabled(f.vm.id, false)
  const codex = await detail()
  assert.equal(codex.codex_access_expires_at, jwtExpiry * 1000)
  assert.equal(codex.codex_siwc.expires_at, siwc.codex_siwc.expires_at)
  assert.equal(codex.expires_at, storedExpiry * 1000)

  writeCodexAccounts(f.root, f.vm.id, [{ ...ordinary, expires_at: storedExpiry }])
  assert.equal((await detail()).codex_access_expires_at, storedExpiry * 1000)
  writeCodexAccounts(f.root, f.vm.id, [ordinary])
  assert.equal((await detail()).codex_access_expires_at, null)
  await f.siwc.unbind(f.vm.id)
  assert.equal((await detail()).codex_siwc.expires_at, null)
})

test('panel list and detail distinguish saved OAuth from the selected SIWC credential', async (t) => {
  const f = fixture(t)
  const id = f.vm.id
  const options = {
    cfg: { paths: { project: f.root }, rewrite: {}, base_url: '' },
    accountQuota: { config: {}, snapshot: () => ({ accounts: [] }) },
  }
  async function view() {
    const list = (await buildVmList(options)).data.items.find((vm) => vm.id === id)
    const detail = (await buildVmDetail({ ...options, id })).data.vm
    for (const field of ['codex_oauth', 'codex_access_expires_at', 'codex_siwc', 'has_token', 'has_refresh', 'unschedulable_reason']) {
      assert.deepEqual(list[field], detail[field], field)
    }
    return list
  }

  const native = { has_access: true, has_refresh: true, access_expires_at: null }
  assert.deepEqual((await view()).codex_oauth, native)
  await f.bind()
  const bound = await view()
  assert.deepEqual(bound.codex_oauth, native)
  assert.equal(bound.codex_siwc.status, 'ready')
  assert.equal(bound.has_token, true)

  writeCodexSiwc(f.root, id, { ...f.siwc.read(id), state: 'refresh_outcome_unknown', expires_at: 1 })
  options.accountQuota.runtimeRepo = {
    get: () => ({ worker_status: { credential: { has_access: true, has_refresh: true } } }),
  }
  const expired = await view()
  assert.deepEqual(expired.codex_oauth, native)
  assert.equal(expired.codex_siwc.bound, true)
  assert.equal(expired.codex_siwc.last_refresh_error.outcome_unknown, true)
  assert.equal(expired.has_token, false)
  assert.equal(expired.has_refresh, false)
  assert.equal(expired.availability.accept, false)
  assert.equal(expired.availability.reason, 'siwc_reauth_required')
  assert.equal(expired.unschedulable_text, 'SIWC 需重新绑定')

  delete options.accountQuota.runtimeRepo
  await f.siwc.setEnabled(id, false)
  const switched = await view()
  assert.deepEqual(switched.codex_oauth, native)
  assert.equal(switched.has_token, true)
  assert.equal(switched.has_refresh, true)
  assert.notEqual(switched.availability.reason, 'siwc_reauth_required')

  writeCodexAccounts(f.root, id, [])
  const empty = await view()
  const absent = { has_access: false, has_refresh: false, access_expires_at: null }
  assert.deepEqual(empty.codex_oauth, absent)
  assert.equal(empty.availability.reason, 'no_credential')
  const old = { ...f.vm, codex: { has_access: true, has_refresh: true, expires_at: Date.now() + 60_000 } }
  assert.deepEqual(summarizeVm(old, f.root).codex_oauth, absent)
  old.codex.refresh_token = 'legacy-refresh'
  assert.deepEqual(summarizeVm(old, f.root).codex_oauth, { ...absent, has_refresh: true })
})

test('SIWC continues to respect the existing Codex usage window', async (t) => {
  const f = fixture(t)
  await f.bind()
  persistCodexUsage(f.root, f.vm.id, {
    headers: {
      'x-codex-primary-used-percent': '100',
      'x-codex-primary-window-minutes': '300',
      'x-codex-primary-reset-after-seconds': '1200',
    },
  })
  const denied = await infer(f, 'openai.responses', { input: 'hello', stream: false })
  assert.equal(denied.payload.error.code, 'quota_exhausted')
  assert.equal(f.hits.filter(({ url }) => url.endsWith('/responses')).length, 0)
})

test('SIWC groups function tools while preserving the selected name and call IDs', async (t) => {
  const f = fixture(t)
  await f.bind()
  f.setInference((body) => {
    assert.deepEqual(body.input[0], {
      type: 'additional_tools',
      role: 'developer',
      tools: [{ type: 'function', name: 'lookup', description: '', parameters: { type: 'object', properties: {} } }],
    })
    assert.deepEqual(body.tool_choice, { type: 'function', name: 'lookup' })
    assert.equal(body.input.at(-1).call_id, 'call_prior')
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_next', name: 'lookup', arguments: '{}' }
    const completed = { ...completion(), response: { ...completion().response, output: [call] } }
    return sse([{ type: 'response.output_item.done', output_index: 0, item: call }, completed])
  })
  const result = await infer(f, 'openai.chat', {
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', tool_calls: [{ id: 'call_prior', function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_prior', content: 'result' },
    ],
    tools: [{ type: 'function', function: { name: 'lookup' } }],
    tool_choice: { type: 'function', function: { name: 'lookup' } },
    stream: false,
  })
  assert.equal(result.status, 200, JSON.stringify(result.payload))
  assert.equal(result.payload.choices[0].message.tool_calls[0].id, 'call_next')
})

test('custom tools keep the public Chat shape and full upstream call history', async (t) => {
  const f = fixture(t)
  await f.bind()
  f.setInference((body) => {
    assert.deepEqual(body.input[0].tools, [{ type: 'custom', name: 'format', format: { type: 'text' } }])
    assert.deepEqual(body.tool_choice, { type: 'custom', name: 'format' })
    assert.deepEqual(body.input.slice(-2), [
      { type: 'custom_tool_call', call_id: 'prior', name: 'format', input: 'hello' },
      { type: 'custom_tool_call_output', call_id: 'prior', output: 'done' },
    ])
    const call = { type: 'custom_tool_call', id: 'ct_new', call_id: 'call_new', name: 'format', input: 'hello again' }
    const completed = { ...completion(), response: { ...completion().response, output: [call] } }
    return sse([{ type: 'response.output_item.done', output_index: 0, item: call }, completed])
  })
  const body = {
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', tool_calls: [{ id: 'prior', type: 'custom', custom: { name: 'format', input: 'hello' } }] },
      { role: 'tool', tool_call_id: 'prior', content: 'done' },
    ],
    tools: [{ type: 'custom', custom: { name: 'format', format: { type: 'text' } } }],
    tool_choice: { type: 'custom', custom: { name: 'format' } },
  }
  const result = await infer(f, 'openai.chat', { ...body, stream: false })
  assert.equal(result.status, 200, JSON.stringify(result.payload))
  assert.deepEqual(result.payload.choices[0].message.tool_calls, [
    { id: 'call_new', type: 'custom', custom: { name: 'format', input: 'hello again' } },
  ])
  const stream = await infer(f, 'openai.chat', { ...body, stream: true })
  assert.match(stream.text, /"type":"custom","custom":\{"name":"format"/)
  assert.match(stream.text, /"custom":\{"input":"hello again"\}/)
})

async function listenGateway(t, f, { upstreamTransport = 'http', codexOps, logs = [], maxBodyBytes = 1024 * 1024, schedulerRuntime,
  managedKey, apiKeyStore, rateMultiplier = 1, failover = routing.failover, redaction } = {}) {
  const routingWithWs = {
    ...routing,
    failover,
    redaction,
    websocket: { enabled: true },
    codex: {
      ...routing.codex,
      websocket: { enabled: true },
      ...(upstreamTransport && { upstream_transport: upstreamTransport }),
      clients: { openai_compatible: 'allow', official_codex: 'allow', unknown: 'allow' },
    },
  }
  fs.mkdirSync(path.join(f.root, 'src', 'config'), { recursive: true })
  fs.writeFileSync(path.join(f.root, 'src', 'config', 'routing.json'), JSON.stringify(routingWithWs))
  const json = (res, status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  }
  const requireAuth = (req) => {
    req.apiKeyKind = managedKey ? 'managed' : 'master'
    if (managedKey) req.apiKeyRecord = managedKey
    req.presentedApiKey = 'mock-gateway-key'
    return true
  }
  const cfg = {
    rewrite: { enabled: false },
    distill: { enabled: false },
    intercept: { rules: [] },
    limits: { max_body_bytes: maxBodyBytes },
    paths: { project: f.root, data: f.root },
  }
  const { handleProtocol } = createHandleProtocol({
    schedulerRuntime: schedulerRuntime || createMockSchedulerRuntime({ projectRoot: f.root }),
    json,
    requireAuth,
    cfg,
    routingConfig: routingWithWs,
    requestLog: { start: () => ({ id: 'mock-log' }), finish: (_ctx, row) => logs.push(row) },
    groupsRepo: { rateMultiplier: () => rateMultiplier },
    apiKeyStore,
    readBody: async (req) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    },
    writeSSEHeaders: (res) => res.writeHead(200, { 'content-type': 'text/event-stream' }),
    apiScheduler: {},
    apiEndpointStore: {},
    accountQuota: { sessions: null, ingestHeaders() {} },
    stats: { requests: 0, errors: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
    codexSiwc: f.siwc,
    codexOps: codexOps || { writeCodexKernelConfig: () => assert.fail('native slot must stay untouched') },
  })
  const ws = createResponsesWsHandler({
    handleProtocol,
    requireAuth,
    json,
    maxBodyBytes,
    getRouting: () => routingWithWs,
  })
  const server = http.createServer((req, res) => {
    void handleProtocol(req, res, 'openai.responses', '/v1/responses').catch((err) => res.destroy(err))
  })
  server.on('upgrade', (req, socket, head) => {
    if (!ws.handleUpgrade(req, socket, head)) socket.destroy()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve) => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  return '127.0.0.1:' + server.address().port
}

function wsTurn(socket, body) {
  return new Promise((resolve) => {
    const frames = []
    const onMessage = (message) => {
      const frame = JSON.parse(message)
      frames.push(frame)
      if (['error', 'response.completed', 'response.failed'].includes(frame.type)) {
        socket.off('message', onMessage)
        resolve(frames)
      }
    }
    socket.on('message', onMessage)
    socket.send(JSON.stringify({ type: 'response.create', ...body }))
  })
}

test('SIWC wire HTTP reuses a real tunnel and releases a completed turn before delayed EOF', {
  timeout: 8000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => [completion('resp_http_' + i)])
  const logs = []
  const host = await listenGateway(t, f, { logs })
  const post = async () => {
    const response = await fetch('http://' + host + '/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: 'hello', stream: false }),
    })
    const payload = await response.json()
    assert.equal(response.status, 200, JSON.stringify(payload))
    return payload
  }
  const first = await post()
  const second = await post()
  assert.deepEqual([first.id, second.id], ['resp_http_1', 'resp_http_2'])
  assert.equal(upstream.tunnels.length, 1)
  assert.deepEqual(
    logs.map((r) => r.failure_diagnostics.transport.connectionReused),
    [false, true],
  )
  upstream.holdTail = true
  assert.equal((await post()).id, 'resp_http_3')
  const oldTail = upstream.tail
  assert.equal(oldTail.destroyed, false)
  const otherExit = await upstream.bindProxy()
  upstream.holdTail = false
  assert.equal((await post()).id, 'resp_http_4')
  assert.equal(oldTail.destroyed, false)
  oldTail.end()
  assert.deepEqual([upstream.tunnels.length, otherExit.length], [1, 1])
})

test('SIWC wire reuses TLS through a bound SOCKS5 exit for HTTP and WebSocket', { timeout: 8000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  await listenSiwcWireProvider(t, f, (_wire, i) => [completion('resp_socks_' + i)])
  let channels = 0
  const socks = createNodeEgressSocks({
    openChannel: async (_id, host, port) => {
      assert.equal(host, '127.0.0.1')
      channels++
      const socket = net.connect(port, host)
      await once(socket, 'connect')
      return socket
    },
  })
  await socks.listen()
  t.after(() => socks.close())
  const vm = { ...f.vm, proxy: { ...f.vm.proxy, url: socks.url('fixture') } }
  fs.writeFileSync(path.join(f.root, 'vms', vm.id + '.json'), JSON.stringify(vm))
  for (const id of [1, 2]) {
    const result = await infer(f, 'openai.responses', { input: 'http', stream: false })
    assert.equal(result.payload.id, 'resp_socks_' + id)
  }
  assert.equal(channels, 1)
  const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket' }))
  try {
    await wsTurn(client, { model, input: 'start' })
    const afterHandshake = channels
    const result = await wsTurn(client, { model, previous_response_id: 'resp_socks_3', input: 'continue' })
    assert.equal(result.at(-1).response.id, 'resp_socks_4')
    assert.equal(channels, afterHandshake)
  } finally {
    client.terminate()
  }
})

async function wireClient(host) {
  const socket = new WebSocket('ws://' + host + '/v1/responses', { headers: { 'x-session-id': 'same-client-session' } })
  await once(socket, 'open')
  return socket
}

test('SIWC wire WebSocket reuses one handshake and uploads only the tool result after a lite completion', {
  timeout: 8000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  const tool = {
    type: 'function',
    name: 'send_message',
    parameters: { properties: { message: { type: 'string', encrypted: true } } },
  }
  const definition = {
    type: 'additional_tools',
    role: 'developer',
    tools: [{ type: 'namespace', name: 'collaboration', tools: [tool] }],
  }
  const call = {
    type: 'function_call',
    namespace: 'collaboration-optimize',
    name: 'send_message',
    call_id: 'c1',
    arguments: '{"message":"check"}',
  }
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => {
    const end = completion('resp_ws_' + i)
    end.response.service_tier = 'default'
    if (i !== 1) return [end]
    end.response.output = []
    return [{ type: 'response.output_item.done', output_index: 0, item: call }, end]
  })
  const logs = []
  const host = await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', logs })
  const client = await wireClient(host)
  const other = await wireClient(host)
  try {
    const warm = (await wsTurn(client, { model, input: 'warm', generate: false })).at(-1)
    assert.equal(upstream.upgrades.length, 0)
    const first = await wsTurn(client, { model, previous_response_id: warm.response.id, input: [definition] })
    assert.equal(first[0].item.namespace, 'collaboration')
    assert.deepEqual(first[0].item.encrypted_function_args, [])
    const previous_response_id = first.at(-1).response.id
    const result = { type: 'function_call_output', call_id: call.call_id, output: 'delivered' }
    const frames = await wsTurn(client, {
      model,
      previous_response_id,
      service_tier: 'priority',
      input: [{ type: 'configuration_update', reasoning: { effort: 'high' } }, result],
    })
    assert.equal(frames.at(-1).response.id, 'resp_ws_2')
    const [a, b] = upstream.requests.map((req) => req.wire)
    assert.equal(a.type, 'response.create')
    assert.equal(a.store, false)
    assert.equal(a.stream, undefined)
    assert.equal(a.previous_response_id, undefined)
    assert.equal(b.previous_response_id, previous_response_id)
    assert.deepEqual(b.input, [result])
    assert.equal(b.reasoning.effort, 'high')
    assert.equal(b.service_tier, 'priority')
    assert.deepEqual([upstream.upgrades.length, upstream.tunnels.length], [1, 1])
    assert.equal(upstream.upgrades[0]['openai-beta'], 'responses_websockets=2026-02-06')
    assert.equal(logs.at(-1).completed_billing_tier, 'default')
    assert.ok(logs.at(-1).failure_diagnostics.firstOutputTextMs >= 0)
    assert.equal(logs.at(-2).failure_diagnostics.firstOutputTextMs, undefined)
    assert.deepEqual(logs.at(-1).failure_diagnostics.transport, {
      inbound: 'websocket',
      upstream: 'websocket',
      connectionReused: true,
      inputMode: 'incremental',
      inputBytes: Buffer.byteLength(JSON.stringify([result])),
    })
    assert.equal(
      (await wsTurn(other, { model, previous_response_id, input: 'elsewhere' }))[0].error.code,
      'previous_response_not_found',
    )
    assert.equal((await wsTurn(other, { model, input: 'separate' })).at(-1).response.id, 'resp_ws_3')
    assert.equal(upstream.upgrades.length, 2)
    assert.equal(upstream.requests[2].wire.previous_response_id, undefined)
    // Branch from the older local snapshot; the latest upstream response is resp_ws_2.
    await wsTurn(client, { model, previous_response_id, input: [result] })
    assert.equal(upstream.requests[3].wire.previous_response_id, undefined)
    assert.ok(upstream.requests[3].wire.input.some((item) => item.call_id === 'c1' && item.type === 'function_call'))
  } finally {
    client.terminate()
    other.terminate()
  }
})

test('SIWC wire verifies a full input prefix before inferring the previous response ID', {
  timeout: 8000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => [completion('resp_prefix_' + i)])
  const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket' }))
  const user = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
  try {
    const first = (await wsTurn(client, { model, input: [user('first')] })).at(-1)
    const full = [user('first'), ...first.response.output, user('second')]
    const second = (await wsTurn(client, { model, input: full })).at(-1)
    assert.equal(upstream.requests[1].wire.previous_response_id, first.response.id)
    assert.deepEqual(upstream.requests[1].wire.input, [user('second')])
    const replacement = [user('revised'), ...full.slice(1), ...second.response.output, user('third')]
    await wsTurn(client, { model, input: replacement })
    assert.equal(upstream.requests[2].wire.previous_response_id, undefined)
    assert.deepEqual(upstream.requests[2].wire.input, replacement)
  } finally {
    client.terminate()
  }
})

test('SIWC wire switches binding after token rotation and replays once on upstream history loss', {
  timeout: 8000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) =>
    i === 3
      ? [
          { type: 'response.created', response: { id: 'discarded' } },
          { type: 'error', status: 400, error: { code: 'previous_response_not_found' } },
        ]
      : [completion('resp_ws_' + i)],
  )
  const logs = []
  const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', logs }))
  try {
    await wsTurn(client, { model, input: 'first' })
    const saved = f.siwc.read(f.vm.id)
    writeCodexSiwc(f.root, f.vm.id, { ...saved, access_token: 'rotated-access' })
    const task = { type: 'agent_message', content: [{ type: 'encrypted_content', encrypted_content: 'old task' }] }
    await wsTurn(client, { model, previous_response_id: 'resp_ws_1', input: [task] })
    assert.deepEqual(
      upstream.upgrades.map((h) => h.authorization),
      ['Bearer mock-access', 'Bearer rotated-access'],
    )
    assert.equal(upstream.requests[1].wire.previous_response_id, undefined)
    assert.deepEqual(upstream.requests[1].wire.input.at(-1).content, [{ type: 'input_text', text: 'old task' }])
    const result = await wsTurn(client, { model, previous_response_id: 'resp_ws_2', input: 'third' })
    assert.deepEqual(
      result.map((r) => r.response?.id),
      ['resp_ws_4'],
    )
    assert.equal(upstream.requests[2].wire.previous_response_id, 'resp_ws_2')
    assert.equal(upstream.requests[3].wire.previous_response_id, undefined)
    assert.equal(upstream.requests[3].wire.input.length, 5)
    assert.equal(upstream.upgrades.length, 2)
    assert.equal(logs.at(-1).attempt_count, 2)
    assert.equal(logs.at(-1).failure_diagnostics.transport.recovery, 'previous_response_not_found')
  } finally {
    client.terminate()
  }
})

test('SIWC wire handshake 426 falls back to one full HTTP request and preserves the client connection', {
  timeout: 8000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => [completion('resp_' + i)])
  const logs = []
  const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', logs }))
  try {
    await wsTurn(client, { model, input: 'first' })
    await upstream.bindProxy()
    upstream.upgradeStatus = 426
    const response = await wsTurn(client, { model, previous_response_id: 'resp_1', input: 'second' })
    assert.equal(response.at(-1).response.id, 'resp_2')
    assert.equal(upstream.upgrades.length, 2)
    assert.deepEqual(
      upstream.requests.map((entry) => entry.websocket),
      [true, false],
    )
    const { wire, headers } = upstream.requests[1]
    assert.equal(headers.authorization, upstream.upgrades[1].authorization)
    assert.equal(wire.previous_response_id, undefined)
    assert.equal(wire.stream, true)
    assert.deepEqual(
      wire.input.map((item) => item.role),
      ['user', 'assistant', 'user'],
    )
    assert.equal(logs.at(-1).attempt_count, 1)
    assert.equal(logs.at(-1).failure_diagnostics.transport.recovery, 'handshake_426')
  } finally {
    client.terminate()
  }
})

for (const status of [429, 503]) {
  test('SIWC wire reselects an eligible SIWC slot after a pre-output ' + status, { timeout: 8000 }, async (t) => {
    const f = fixture(t)
    await f.bind()
    slot(f.root, 'b-ordinary')
    slot(f.root, 'c-siwc')
    await f.bind('c-siwc')
    const code = status === 429 ? 'subscription_sharing_usage_limit_exceeded' : 'server_is_overloaded'
    const upstream = await listenSiwcWireProvider(t, f, (_wire, i) =>
      i === 2 ? [{ type: 'error', status, error: { code, message: 'unavailable' } }] : [completion('resp_' + i)],
    )
    const backup = await upstream.bindProxy('c-siwc')
    const logs = []
    const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', logs }))
    try {
      await wsTurn(client, { model, input: 'first' })
      assert.equal(
        (await wsTurn(client, { model, previous_response_id: 'resp_1', input: 'second' })).at(-1).response.id,
        'resp_3',
      )
      assert.deepEqual(
        upstream.requests.map((req) => req.wire.previous_response_id),
        [undefined, 'resp_1', undefined],
      )
      assert.equal(upstream.requests[2].wire.input.length, 3)
      assert.deepEqual([upstream.tunnels.length, backup.length], [1, 1])
      assert.equal(logs.at(-1).vm_id, 'c-siwc')
    } finally {
      client.terminate()
    }
  })
}

test('SIWC wire never resends an accepted create after the peer disappears before any output', {
  timeout: 8000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  slot(f.root, 'b-siwc')
  await f.bind('b-siwc')
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i, socket) => {
    if (i !== 1) return [completion('resp_next')]
    socket.terminate()
    return []
  })
  const backup = await upstream.bindProxy('b-siwc')
  const logs = []
  const client = await wireClient(
    await listenGateway(t, f, {
      upstreamTransport: 'prefer_websocket',
      logs,
      failover: { max_same_account_retries: 2, max_account_switches: 1 },
    }),
  )
  try {
    const err = (await wsTurn(client, { model, input: 'only once' })).at(-1)
    assert.equal(err.type, 'error')
    assert.equal(upstream.requests.length, 1)
    assert.equal(backup.length, 0)
    assert.equal(logs.at(-1).attempt_count, 1)
    assert.equal(logs.at(-1).failure_diagnostics.transport.closeCode, 1006)
    assert.equal((await wsTurn(client, { model, input: 'new turn' })).at(-1).response.id, 'resp_next')
  } finally {
    client.terminate()
  }
})

test('SIWC wire close after output records the close code and last event without replaying the turn', {
  timeout: 8000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i, socket) => {
    if (i !== 2) return [completion('resp_' + i)]
    setImmediate(() => socket.close(1011, 'private close detail'))
    return [
      { type: 'response.created', response: { id: 'resp_2' } },
      { type: 'response.output_text.delta', sequence_number: 2, delta: 'partial text' },
    ]
  })
  const logs = []
  const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', logs }))
  try {
    await wsTurn(client, { model, input: 'first' })
    const frames = await wsTurn(client, { model, previous_response_id: 'resp_1', input: 'next' })
    assert.deepEqual(frames.map((e) => e.type), ['response.created', 'response.output_text.delta', 'response.failed'])
    assert.equal(frames.at(-1).response.error.code, 'siwc_upstream_stream_incomplete')
    assert.equal(upstream.requests.length, 2)
    const diag = logs.at(-1).failure_diagnostics
    assert.equal(diag.responseCommitted, true)
    assert.equal(diag.transport.connectionReused, true)
    assert.equal(diag.transport.closeCode, 1011)
    assert.equal(diag.lastEventType, 'response.output_text.delta')
    assert.ok(diag.lastEventAgoMs >= 0)
    assert.doesNotMatch(JSON.stringify(diag), /private close detail|partial text/)
    assert.equal((await wsTurn(client, { model, input: 'restart' })).at(-1).response.id, 'resp_3')
    assert.equal(upstream.upgrades.length, 2)
  } finally {
    client.terminate()
  }
})

test('SIWC wire HTTP preserves an unknown generation outcome before the first output', async (t) => {
  const f = fixture(t)
  await f.bind()
  slot(f.root, 'b-siwc')
  await f.bind('b-siwc')
  const upstream = await listenSiwcWireProvider(t, f, () => [
    { type: 'response.created', response: { id: 'accepted' } },
  ])
  const backup = await upstream.bindProxy('b-siwc')
  const result = await infer(
    f,
    'openai.responses',
    { input: 'once' },
    {
      pin: null,
      extraRouting: {
        ...routing,
        failover: { max_same_account_retries: 2, max_account_switches: 1 },
      },
    },
  )
  assert.equal(result.logBag.failure_diagnostics.upstreamSent, 'unknown')
  assert.equal(result.logBag.attempt_count, 1)
  assert.equal(upstream.requests.length, 1)
  assert.equal(backup.length, 0)
})

test('SIWC wire handshake rate limits preserve the upstream status without an HTTP generation', {
  timeout: 8000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  slot(f.root, 'b-ordinary')
  const upstream = await listenSiwcWireProvider(t, f, () => [])
  upstream.upgradeStatus = 429
  upstream.upgradeError = 'subscription_sharing_usage_limit_exceeded'
  const logs = []
  const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', logs }))
  try {
    const [frame] = await wsTurn(client, { model, input: 'limited' })
    assert.equal(frame.status, 429)
    assert.equal(frame.error.code, upstream.upgradeError)
    assert.equal(logs.at(-1).failure_diagnostics.upstreamHttpStatus, 429)
    assert.equal(logs.at(-1).failure_diagnostics.transport.inputBytes, 0)
    assert.deepEqual([upstream.upgrades.length, upstream.requests.length], [1, 0])
  } finally {
    client.terminate()
  }
})

test('SIWC wire cancels the active upstream socket and releases its lease when the client disconnects', {
  timeout: 8000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  const received = Promise.withResolvers()
  const released = Promise.withResolvers()
  const runtime = createMockSchedulerRuntime({
    projectRoot: f.root,
    onRelease: ({ payload }) => released.resolve(payload),
  })
  const upstream = await listenSiwcWireProvider(t, f, (_wire, _i, socket) => {
    received.resolve({ closed: once(socket, 'close') })
    return [{ type: 'response.created', response: { id: 'active' } }]
  })
  const client = await wireClient(
    await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', schedulerRuntime: runtime }),
  )
  // Wait for dispatch rather than an output frame: lifecycle events are buffered before commit.
  try {
    client.send(JSON.stringify({ type: 'response.create', model, input: 'cancel' }))
    const { closed } = await received.promise
    client.terminate()
    await closed
    assert.equal((await released.promise).outcome, 'aborted')
    assert.equal(upstream.requests.length, 1)
  } finally {
    client.terminate()
  }
})

test('SIWC wire matches masked history and restores output on an incremental WebSocket turn', {
  skip: !process.env.KIN_REDACT_BIN,
  timeout: 10000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  const secret = 'synthetic-secret'
  const upstream = await listenSiwcWireProvider(t, f, (wire, i) => {
    const end = completion('resp_mask_' + i)
    end.response.output[0].content[0].text = wire.input.at(-1).content[0].text
    return [end]
  })
  const client = await wireClient(
    await listenGateway(t, f, {
      upstreamTransport: 'prefer_websocket',
      redaction: { enabled: true, personal: false, secrets: false, words: [secret] },
    }),
  )
  try {
    const first = (await wsTurn(client, { model, input: secret })).at(-1)
    assert.equal(first.response.output[0].content[0].text, secret)
    await wsTurn(client, { model, previous_response_id: first.response.id, input: 'second ' + secret })
    assert.equal(upstream.requests[1].wire.previous_response_id, first.response.id)
    assert.equal(upstream.requests[1].wire.input.length, 1)
    assert.ok(upstream.requests.every(({ wire }) => !JSON.stringify(wire.input).includes(secret)))
  } finally {
    client.terminate()
    await ensureRedaction({})
  }
})

test('tagged Codex runs a real tool continuation and resumes its older parent transcript over SIWC WebSocket', {
  skip: !process.env.KIN_SIWC_CODEX_BIN,
  timeout: 60000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  slot(f.root, 'c-siwc')
  await f.bind('c-siwc')
  const tool = {
    type: 'function_call',
    namespace: 'functions',
    name: 'update_plan',
    id: 'fc_test',
    call_id: 'c_test',
    arguments: JSON.stringify({ plan: [{ step: 'Review the sample', status: 'completed' }] }),
  }
  const marker = 'Worker verified parent replay QC_9821.'
  const upstream = await listenSiwcWireProvider(t, f, (wire, i) => {
    if (i === 3)
      return [
        { type: 'response.created', sequence_number: 0, response: { id: 'partial', status: 'in_progress' } },
        {
          type: 'response.output_text.delta',
          sequence_number: 1,
          item_id: 'partial_msg',
          output_index: 0,
          content_index: 0,
          delta: 'Partial',
        },
        {
          type: 'error',
          sequence_number: 2,
          status: 503,
          error: { code: 'server_is_overloaded', message: 'at capacity' },
        },
      ]
    const end = completion('resp_cli_' + i)
    if (i === 1) end.response.output = [tool]
    else
      end.response.output[0].content[0].text = JSON.stringify(wire.input).includes(marker)
        ? 'Parent replay OK'
        : 'Tool turn OK'
    return [{ type: 'response.output_item.done', output_index: 0, item: end.response.output[0] }, end]
  })
  const backup = await upstream.bindProxy('c-siwc')
  const logs = []
  const host = await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', maxBodyBytes: 8 * 1024 * 1024, logs })
  const home = path.join(f.root, 'codex-home')
  const work = path.join(f.root, 'workspace')
  fs.mkdirSync(home)
  fs.mkdirSync(work)
  fs.writeFileSync(
    path.join(home, 'config.toml'),
    [
      'model_provider="fixture"',
      'model="' + model + '"',
      'approval_policy="never"',
      'sandbox_mode="read-only"',
      '[features]',
      'multi_agent_v2=true',
      '[model_providers.fixture]',
      'name="fixture"',
      'base_url="http://' + host + '/v1"',
      'wire_api="responses"',
      'supports_websockets=true',
      'request_max_retries=0',
      'stream_max_retries=2',
      'stream_idle_timeout_ms=9000',
      '[analytics]',
      'enabled=false',
    ].join('\n'),
  )
  async function run(args) {
    const child = spawn(process.env.KIN_SIWC_CODEX_BIN, args, {
      cwd: work,
      env: { ...process.env, CODEX_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '',
      stderr = ''
    child.stdout.on('data', (data) => {
      stdout += data
    })
    child.stderr.on('data', (data) => {
      stderr += data
    })
    const deadline = setTimeout(() => child.kill('SIGKILL'), 22000)
    try {
      const [exit] = await once(child, 'close')
      assert.equal(exit, 0, stderr.slice(-1200) + stdout.slice(-1600))
      const events = stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      assert.ok(
        events.some((e) => e.type === 'turn.completed'),
        stdout.slice(-1600),
      )
      return events
    } finally {
      clearTimeout(deadline)
    }
  }
  const prompt = 'Review the sample text.\n' + 'Long parent context for a local transport test.\n'.repeat(420)
  const events = await run(['exec', '--skip-git-repo-check', '--json', prompt])
  const id = events.find((e) => e.type === 'thread.started')?.thread_id
  assert.ok(id)
  assert.equal(upstream.requests.length, 2)
  assert.deepEqual(
    upstream.requests.map((req) => req.websocket),
    [true, true],
  )
  assert.equal(upstream.upgrades.length, 1)
  const second = upstream.requests[1].wire
  assert.equal(second.previous_response_id, 'resp_cli_1')
  assert.ok(second.input.some((item) => item.type === 'function_call_output' && item.call_id === tool.call_id))
  const incrementalBytes = Buffer.byteLength(JSON.stringify(second.input))
  const fullBytes = Buffer.byteLength(JSON.stringify([...upstream.requests[0].wire.input, tool, ...second.input]))
  assert.ok(incrementalBytes < Buffer.byteLength(prompt))
  t.diagnostic('Second-turn input used ' + incrementalBytes + ' bytes. Full replay would use ' + fullBytes + ' bytes.')
  const sessions = path.join(home, 'sessions')
  const files = fs.readdirSync(sessions, { recursive: true }).filter((p) => p.endsWith(id + '.jsonl'))
  assert.equal(files.length, 1)
  const file = path.join(sessions, files[0])
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n')
  const at = lines.findLastIndex((line) => JSON.parse(line).type === 'response_item')
  const message = {
    type: 'agent_message',
    author: '/root/worker',
    recipient: '/root',
    content: [
      { type: 'input_text', text: 'Message Type: MESSAGE\nTask name: /root\nSender: /root/worker\nPayload:\n' },
      { type: 'encrypted_content', encrypted_content: marker },
    ],
  }
  lines.splice(
    at + 1,
    0,
    JSON.stringify({ timestamp: JSON.parse(lines[at]).timestamp, type: 'response_item', payload: message }),
  )
  fs.writeFileSync(file, lines.join('\n') + '\n')
  const resumed = await run(['exec', 'resume', '--skip-git-repo-check', '--json', id, 'Continue this review'])
  assert.equal(resumed.find((e) => e.type === 'thread.started')?.thread_id, id)
  assert.ok(resumed.some((e) => e.item?.text === 'Parent replay OK'))
  assert.equal(upstream.requests.length, 4)
  assert.equal(backup.length, 1)
  assert.equal(
    logs.find((log) => log.error_code === 'server_is_overloaded').failure_diagnostics.clientRetryAfterSource,
    'gateway',
  )
  assert.equal(logs.at(-1).vm_id, 'c-siwc')
  assert.equal(upstream.requests.at(-1).wire.previous_response_id, undefined)
})

test('SIWC replays wrapped V2 messages over WebSocket and keeps malformed parts out of history', { timeout: 5000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const sent = []
  f.setInference((body) => {
    sent.push(body)
    return sse([completion('resp_agent_' + sent.length)])
  })
  const host = await listenGateway(t, f)
  const socket = new WebSocket('ws://' + host + '/v1/responses', { headers: { 'x-session-id': 'ws-siwc-agent' } })
  const task = {
    type: 'agent_message',
    author: '/root',
    recipient: '/root/worker',
    content: [{ type: 'input_text', text: 'Review the parser' }],
  }
  try {
    await once(socket, 'open')
    const first = (await wsTurn(socket, { model, input: [task] })).at(-1)
    assert.equal(first.type, 'response.completed')
    const previous_response_id = first.response.id
    const malformed = {
      ...task,
      content: [...task.content, { type: 'encrypted_content', encrypted_content: null }],
    }
    const rejected = (await wsTurn(socket, { model, previous_response_id, input: [malformed] })).at(-1)
    assert.equal(rejected.type, 'error')
    assert.equal(rejected.status, 400)
    assert.equal(rejected.error.code, 'siwc_unsupported_capability')
    assert.equal(rejected.error.param, 'input[2].content[1]')
    assert.doesNotMatch(rejected.error.message, /opaque-agent-payload|Review the parser/)
    assert.equal(sent.length, 1)

    const followup = [{ type: 'encrypted_content', encrypted_content: 'opaque-agent-payload' }]
    const next = (await wsTurn(socket, { model, previous_response_id, input: [{ ...task, content: followup }] })).at(-1)
    assert.equal(next.type, 'response.completed')
    assert.deepEqual(sent[0].input, [{ type: 'message', role: 'user', content: task.content }])
    assert.deepEqual(sent[1].input, [
      ...sent[0].input,
      ...first.response.output,
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'opaque-agent-payload' }] },
    ])
  } finally {
    socket.terminate()
  }
})

test('SIWC WebSocket continuation replays the client tool call under its upstream name', async (t) => {
  const f = fixture(t)
  await f.bind()
  const host = await listenGateway(t, f)
  const socket = new WebSocket('ws://' + host + '/v1/responses', { headers: { 'x-session-id': 'ws-agent-call' } })
  const tool = { type: 'function', name: 'send_message', parameters: { properties: { message: { type: 'string', encrypted: true } } } }
  const definition = { type: 'additional_tools', role: 'developer', tools: [{ type: 'namespace', name: 'collaboration', tools: [tool] }] }
  const call = { type: 'function_call', name: 'send_message', namespace: 'collaboration-optimize', id: 'fc_msg', call_id: 'call_msg', arguments: '{"message":"check"}' }
  const sent = []
  f.setInference((body) => {
    sent.push(body)
    const end = completion('resp_ws_' + sent.length)
    if (sent.length === 1) end.response.output = [call]
    return sse([end])
  })
  try {
    await once(socket, 'open')
    const first = (await wsTurn(socket, { model, input: [definition] })).at(-1)
    assert.deepEqual(first.response.output, [{ ...call, namespace: 'collaboration', encrypted_function_args: [] }])
    const output = { type: 'function_call_output', call_id: call.call_id, output: 'delivered' }
    const next = (await wsTurn(socket, { model, previous_response_id: first.response.id, input: [output] })).at(-1)
    assert.equal(next.type, 'response.completed')
    assert.deepEqual(sent[1].input, [sent[0].input[0], { ...call, encrypted_function_args: [] }, output])
  } finally {
    socket.terminate()
  }
})

test('WebSocket continuation replays the same history on the next SIWC slot after a pre-output 429', async (t) => {
  const f = fixture(t)
  await f.bind()
  slot(f.root, 'b-ordinary')
  slot(f.root, 'c-siwc')
  await f.bind('c-siwc')
  const calls = []
  f.setInference((body, vmId, init) => {
    calls.push({ vmId, input: body.input, key: body.prompt_cache_key, headers: init.headers })
    if (calls.length === 2) return jsonResponse({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }, 429)
    return sse([completion('resp_' + calls.length)])
  })
  const schedulerRuntime = createMockSchedulerRuntime({ projectRoot: f.root, stickyEnabled: true })
  const host = await listenGateway(t, f, { schedulerRuntime })
  const socket = new WebSocket('ws://' + host + '/v1/responses', { headers: { 'x-session-id': 'ws-siwc-retry' } })
  try {
    await once(socket, 'open')
    assert.equal((await wsTurn(socket, { model, input: 'first' })).at(-1).response.id, 'resp_1')
    const reply = await wsTurn(socket, { model, previous_response_id: 'resp_1', input: 'second' })
    assert.equal(reply.at(-1).response.id, 'resp_3')
    assert.deepEqual(calls.map((c) => c.vmId), [f.vm.id, f.vm.id, 'c-siwc'])
    assert.ok(calls[0].key)
    for (const call of calls) {
      assert.equal(call.key, calls[0].key)
      assert.equal(call.headers.session_id, call.key)
      assert.equal(call.headers['x-client-request-id'], call.key)
    }
    assert.deepEqual(calls[1].input, calls[2].input)
    assert.deepEqual(calls[2].input.map((item) => item.role), ['user', 'assistant', 'user'])
  } finally {
    socket.terminate()
  }
})

test('disconnecting while waiting for a shared SIWC grant releases the lease before renewal finishes', { timeout: 5000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const started = Promise.withResolvers()
  const shared = Promise.withResolvers()
  const released = Promise.withResolvers()
  const access = f.siwc.access.bind(f.siwc)
  f.siwc.access = () => { started.resolve(); return shared.promise }
  const runtime = createMockSchedulerRuntime({ projectRoot: f.root, onRelease: ({ payload }) => released.resolve(payload) })
  const host = await listenGateway(t, f, { schedulerRuntime: runtime })
  const abort = new AbortController()
  const request = fetch('http://' + host + '/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, input: 'waiting' }), signal: abort.signal,
  })
  try {
    await started.promise
    abort.abort()
    await request.catch(() => {})
    assert.equal((await released.promise).outcome, 'aborted')
    assert.equal(runtime.activeLeases.size, 0)
    assert.equal(f.hits.filter(({ url }) => url.endsWith('/responses')).length, 0)
  } finally {
    shared.resolve(await access(f.vm.id))
  }
})

for (const transport of ['http', 'websocket']) {
  for (const emitted of [false, true]) {
    test(`SIWC ${transport} cancellation ${emitted ? 'after' : 'before'} output releases the session without cooldown`, { timeout: 5000 }, async (t) => {
      const f = fixture(t)
      await f.bind()
      const started = Promise.withResolvers()
      // A resumed HTTP turn can finish before the WS close reaches the gateway.
      // Match each outcome to its own lease, regardless of notification order.
      const releases = new Map()
      const sessions = []
      const runtime = createMockSchedulerRuntime({
        projectRoot: f.root, sessionGate: true,
        onAcquire: ({ rec, params }) => {
          sessions.push([params.sessionId, params.isEphemeralProbe])
          releases.set(rec.leaseId, Promise.withResolvers())
        },
        onRelease: ({ leaseId, payload }) => releases.get(leaseId).resolve(payload.outcome),
      })
      const host = await listenGateway(t, f, { schedulerRuntime: runtime })
      f.setInference((_body, _slot, init) => {
        const pending = new PassThrough()
        init.signal.addEventListener('abort', () => pending.destroy(new Error('client disconnected')), { once: true })
        if (emitted) pending.write('data: {"type":"response.output_text.delta","delta":"partial"}\n\n')
        started.resolve()
        return new Response(pending, { headers: { 'content-type': 'text/event-stream' } })
      })
      // A short probe bypasses the session gate and can finish before the cancelled turn.
      const body = { model, input: 'Continue the scheduled test and wait for the next turn in this same conversation.', stream: true }
      const headers = { 'content-type': 'application/json', 'x-session-id': 'same-siwc-session' }
      const url = 'http://' + host + '/v1/responses'
      if (transport === 'http') {
        const abort = new AbortController()
        const reply = fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: abort.signal })
        await started.promise
        if (emitted) await (await reply).body.getReader().read()
        abort.abort()
        await reply.catch(() => {})
      } else {
        const socket = new WebSocket('ws://' + host + '/v1/responses', { headers })
        try {
          await once(socket, 'open')
          const feedback = emitted ? once(socket, 'message') : started.promise
          socket.send(JSON.stringify({ ...body, type: 'response.create' }))
          await feedback
        } finally {
          socket.terminate()
        }
      }
      f.setInference(() => sse([completion('continued')]))
      const resumed = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...body, stream: false }) })
      assert.deepEqual(await Promise.all([...releases.values()].map((item) => item.promise)), ['aborted', 'ok'])
      assert.equal((await resumed.json()).id, 'continued')
      assert.deepEqual(sessions, [['same-siwc-session', false], ['same-siwc-session', false]])
      assert.equal(runtime.activeLeases.size, 0)
      assert.equal(runtime.failures.length, 0)
      assert.equal(openAIAccountHold(f.vm.id), null)
    })
  }
}

test('SIWC locally acknowledges chained WebSocket prewarms and sends only the generating continuation', {
  timeout: 10000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  const outgoing = []
  f.setInference((body) => {
    outgoing.push(body)
    return sse([completion()])
  })
  const logs = []
  const host = await listenGateway(t, f, { upstreamTransport: 'http', logs })
  const client = new WebSocket('ws://' + host + '/v1/responses')
  const other = new WebSocket('ws://' + host + '/v1/responses')
  try {
    await Promise.all([once(client, 'open'), once(other, 'open')])
    const [created, completed] = await wsTurn(client, {
      model,
      generate: false,
      input: 'first',
      instructions: 'stay concise',
    })
    assert.equal(created.type, 'response.created')
    assert.equal(completed.type, 'response.completed')
    assert.equal(created.response.id, completed.response.id)
    assert.deepEqual(completed.response.usage, {
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 0,
    })
    const [, next] = await wsTurn(client, {
      previous_response_id: completed.response.id,
      generate: false,
      input: 'second',
    })
    assert.equal(next.type, 'response.completed')
    assert.equal(next.response.model, model)
    assert.equal(outgoing.length, 0)
    assert.deepEqual(
      logs.map((row) => [row.via, row.final_state, row.attempt_count]),
      [
        ['siwc-prewarm', 'siwc-prewarm', 0],
        ['siwc-prewarm', 'siwc-prewarm', 0],
      ],
    )
    const [wrongConnection] = await wsTurn(other, { model, input: 'other', previous_response_id: next.response.id })
    assert.equal(wrongConnection.error.code, 'previous_response_not_found')
    assert.equal(outgoing.length, 0)
    const [generated] = await wsTurn(client, { previous_response_id: next.response.id, generate: true, input: 'third' })
    assert.equal(generated.type, 'response.completed')
    assert.equal(outgoing.length, 1)
    assert.deepEqual(
      outgoing[0].input.map((item) => item.content[0].text),
      ['first', 'second', 'third'],
    )
    assert.equal(outgoing[0].instructions, 'stay concise')
    assert.equal(outgoing[0].model, model)
    assert.equal(Object.hasOwn(outgoing[0], 'generate'), false)
    assert.equal(Object.hasOwn(outgoing[0], 'previous_response_id'), false)
    assert.equal(logs.at(-1).via, 'codex-siwc')
  } finally {
    client.terminate()
    other.terminate()
  }
})

test('oversized SIWC WebSocket prewarm receives no unusable response ID', { timeout: 10000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const host = await listenGateway(t, f, { maxBodyBytes: 10 * 1024 * 1024 })
  const client = new WebSocket('ws://' + host + '/v1/responses')
  try {
    await once(client, 'open')
    const [frame] = await wsTurn(client, { model, generate: false, input: 'a'.repeat(8 * 1024 * 1024) })
    assert.equal(frame.type, 'error')
    assert.equal(frame.status, 413)
    assert.equal(frame.error.code, 'prewarm_input_too_large')
    assert.equal(f.hits.filter(({ url }) => url.endsWith('/responses')).length, 0)
  } finally {
    client.terminate()
  }
})

test('SIWC does not turn HTTP generate=false into inference and reports real upstream 400s', async (t) => {
  const f = fixture(t)
  await f.bind()
  const prewarm = await infer(f, 'openai.responses', { generate: false, input: 'prewarm' })
  assert.equal(prewarm.status, 400)
  assert.equal(prewarm.payload.error.code, 'unsupported_prewarm')
  assert.equal(f.hits.filter(({ url }) => url.endsWith('/responses')).length, 0)
  f.setInference((body) => {
    assert.equal(Object.hasOwn(body, 'generate'), false)
    return new Response(JSON.stringify({ detail: 'Unsupported parameter: example' }), {
      status: 400,
      headers: { 'x-request-id': 'mock-upstream-400' },
    })
  })
  const rejected = await infer(f, 'openai.responses', { generate: true, input: 'hello' })
  assert.equal(rejected.status, 400)
  assert.equal(rejected.payload.error.message, 'Unsupported parameter: example')
  assert.equal(rejected.logBag.upstream_status, 400)
  assert.equal(rejected.logBag.via, 'codex-siwc')
  assert.equal(rejected.logBag.failure_diagnostics.upstreamHttpStatus, 400)
  assert.equal(rejected.logBag.failure_diagnostics.upstreamRequestId, 'mock-upstream-400')
})

test('native Codex retains generate=false on WebSocket and rejects it on the HTTP-only upstream', {
  timeout: 10000,
}, async (t) => {
  for (const upstreamTransport of ['prefer_websocket', 'http']) {
    const f = fixture(t)
    const nativeHops = []
    const host = await listenGateway(t, f, {
      upstreamTransport,
      codexOps: {
        writeCodexKernelConfig: () => null,
        ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel: async ({ body, onEvent }) => {
          nativeHops.push(body)
          const terminal = completion('resp_native_prewarm')
          await onEvent('data: ' + JSON.stringify(terminal))
          return { ok: true, status: 200, body: terminal.response, terminalState: 'verified' }
        },
      },
    })
    const client = new WebSocket('ws://' + host + '/v1/responses')
    try {
      await once(client, 'open')
      const [frame] = await wsTurn(client, { model, input: 'warmup', generate: false })
      if (upstreamTransport === 'http') {
        assert.equal(frame.error.code, 'unsupported_prewarm')
        assert.equal(nativeHops.length, 0)
      } else {
        assert.equal(frame.response.id, 'resp_native_prewarm')
        assert.equal(nativeHops[0].generate, false)
      }
    } finally {
      client.terminate()
    }
  }
})

test('2cb27dffb SIWC HTTP Responses dispatches each SSE event through response.completed', { timeout: 15000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const host = await listenGateway(t, f)
  const text = fc.array(fc.constantFrom('a', '你好', '🌙', '\n', '\r', '"', '\\', 'data: ', '\n\n'), { maxLength: 8 })
    .map(parts => parts.join(''))
  await fc.assert(fc.asyncProperty(fc.array(text, { minLength: 1, maxLength: 7 }), async deltas => {
    const done = completion()
    done.response.output[0].content[0].text = deltas.join('')
    const events = [
      { type: 'response.created', response: { id: 'resp_mock', model } },
      ...deltas.map(delta => ({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta })),
      done,
    ]
    f.setInference(() => sse(events))
    const res = await fetch('http://' + host + '/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: 'hello', stream: true }),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /^text\/event-stream/)
    const records = (await res.text()).split('\n\n')
    assert.equal(records.pop(), '', 'the terminal event must end with a blank line')
    const frames = records.map(record => {
      const [name, data, ...extra] = record.split('\n')
      assert.deepEqual(extra, [])
      assert.match(data, /^data: /)
      const payload = JSON.parse(data.slice('data: '.length))
      assert.equal(name, 'event: ' + payload.type)
      return payload
    })
    assert.deepEqual(frames.map(frame => frame.type), events.map(event => event.type))
    assert.deepEqual(frames.slice(1, -1).map(frame => frame.delta), deltas)
  }), { seed: 493824, numRuns: 32, examples: [[['你好']], [['', '你好', '\n\ndata: 🌙']]] })
})

test('a managed key is debited at the requested SIWC Ultrafast rate regardless of the completion echo', async (t) => {
  const astra = 'gpt-6.2-astra'
  t.after(resetGptModelPolicy)
  syncGptIdsIntoPolicy([{ id: astra }])
  saveGptModelPolicy({ models: { [astra]: { enabled: true, expose_ultrafast: true } } })
  const f = fixture(t, { codex: { plan_type: 'promax' } }, { catalogModel: astra })
  await f.bind()
  const debits = []
  let terminalTier = 'default'
  f.setInference((wire) => {
    assert.equal(wire.service_tier, 'ultrafast')
    const end = completion()
    Object.assign(end.response, { model: astra, service_tier: terminalTier })
    return sse([{ type: 'response.created', response: { service_tier: 'auto' } }, end])
  })
  const logs = []
  const host = await listenGateway(t, f, {
    logs,
    managedKey: { id: 'k-siwc', group_id: 1, group_type: 'openai', allowed_vms: [f.vm.id] },
    rateMultiplier: 1.5,
    apiKeyStore: {
      acquire: () => ({ ok: true }),
      release() {},
      recordUsage(_key, usage, pricing) { debits.push({ usage, ...pricing }) },
    },
  })
  const standard = calculateCost({ input_tokens: 4, output_tokens: 2 }, astra).total_cost
  for (const echo of ['default', 'priority', 'ultrafast', 'auto', undefined]) {
    terminalTier = echo
    const response = await fetch('http://' + host + '/v1/responses', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: astra + '-ultrafast', input: 'test', stream: false }),
    })
    assert.equal(response.status, 200, await response.text())
    assert.equal(logs.at(-1).usage.service_tier, 'ultrafast')
    assert.equal(logs.at(-1).completed_billing_tier, echo === 'auto' ? null : echo ?? null)
    assert.equal(logs.at(-1).subscription_billing_tier, 'ultrafast')
    assert.equal(logs.at(-1).subscription_allowance_multiplier, 6)
    assert.equal(debits.at(-1).usage.service_tier, 'ultrafast')
    assert.equal(debits.at(-1).rateMultiplier, 1.5)
    assert.equal(debits.at(-1).officialCost, Number((standard * 6).toFixed(8)))
  }
  assert.equal(debits.length, 5)
})

test('native Codex OAuth bills the requested subscription speed independently of the completion echo', async (t) => {
  const slug = 'gpt-6.1-sol'
  const f = fixture(t, {}, { catalogModel: slug })
  const logs = []
  const debits = []
  const host = await listenGateway(t, f, {
    logs,
    managedKey: { id: 'k-oauth', group_id: 1, group_type: 'openai', allowed_vms: [f.vm.id] },
    rateMultiplier: 1.5,
    apiKeyStore: {
      acquire: () => ({ ok: true }), release() {}, recordUsage(_key, _usage, pricing) { debits.push(pricing) },
    },
    codexOps: {
      writeCodexKernelConfig: () => null, ensureCodexKernel: async () => ({ ok: true }),
      streamCodexKernel: async ({ onEvent }) => {
        const end = completion()
        Object.assign(end.response, { model: slug, service_tier: 'default' })
        await onEvent('data: ' + JSON.stringify(end))
        return { ok: true, status: 200, body: end.response, terminalState: 'verified' }
      },
    },
  })
  const standard = calculateCost({ input_tokens: 4, output_tokens: 2 }, slug).total_cost
  for (const [requested, factor] of [[undefined, 1], ['priority', 2.5], ['ultrafast', 8]]) {
    const response = await fetch('http://' + host + '/v1/responses', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: slug, service_tier: requested, input: 'test', stream: false }),
    })
    assert.equal(response.status, 200, await response.text())
    assert.equal(logs.at(-1).via, 'codex-kernel')
    assert.equal(logs.at(-1).completed_billing_tier, 'default')
    assert.equal(logs.at(-1).subscription_allowance_multiplier, factor)
    assert.equal(debits.at(-1).officialCost, Number((standard * factor).toFixed(8)))
    assert.equal(debits.at(-1).rateMultiplier, 1.5)
  }
})

test('HTTP and WebSocket send the selected speed alias tier to SIWC', { timeout: 5000 }, async (t) => {
  const base = 'gpt-6.2-sol'
  resetGptModelPolicy()
  t.after(resetGptModelPolicy)
  syncGptIdsIntoPolicy([{ id: base, catalog: { service_tiers: [{ id: 'priority', name: 'Fast' }] } }])
  saveGptModelPolicy({ models: { [base]: { enabled: true, expose_fast: true, expose_ultrafast: true } } })
  const f = fixture(t, { codex: { plan_type: 'pro' } }, { catalogModel: base })
  await f.bind()
  const seen = []
  f.setInference((body) => {
    seen.push([body.model, body.service_tier])
    return sse([completion('resp_speed_' + seen.length)])
  })

  const host = await listenGateway(t, f)
  const fast = await fetch('http://' + host + '/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: base + '-fast', input: 'fast turn', stream: false }),
  })
  assert.equal(fast.status, 200, await fast.text())

  const client = new WebSocket('ws://' + host + '/v1/responses')
  try {
    await once(client, 'open')
    const frames = await wsTurn(client, { model: base + '-ultrafast', input: 'ultrafast turn' })
    assert.equal(frames.at(-1)?.type, 'response.completed', JSON.stringify(frames))
  } finally {
    client.terminate()
  }
  assert.deepEqual(seen, [
    [base, 'priority'],
    [base, 'ultrafast'],
  ])
})

test('existing WebSocket continuation and panel test chat both reach SIWC', { timeout: 5000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const inputs = []
  f.setInference((body) => {
    assert.ok(body.input.every((item) => item.type !== 'configuration_update'))
    if (inputs.length === 1) assert.equal(body.reasoning.effort, 'high')
    assert.equal(Object.hasOwn(body, 'previous_response_id'), false)
    inputs.push(body.input)
    return sse([completion('resp_' + inputs.length)])
  })
  const host = await listenGateway(t, f)
  const client = new WebSocket('ws://' + host + '/v1/responses')
  try {
    await once(client, 'open')
    for (const id of [0, 1]) {
      const received = once(client, 'message')
      client.send(
        JSON.stringify({
          type: 'response.create',
          model,
          input: [
            ...(id ? [{ type: 'configuration_update', reasoning: { effort: 'high' } }] : []),
            { type: 'message', role: 'user', content: 'turn ' + id },
          ],
          ...(id ? { previous_response_id: 'resp_1' } : {}),
        }),
      )
      const [frame] = await received
      assert.equal(JSON.parse(frame).type, 'response.completed', frame.toString())
    }
    assert.deepEqual(
      inputs[1].map((item) => item.role),
      ['user', 'assistant', 'user'],
    )
  } finally {
    client.terminate()
  }
  const tested = await runVmTestChat({
    projectRoot: f.root,
    vmId: f.vm.id,
    model,
    prompt: 'panel test',
    apiKey: 'mock-gateway-key',
    baseUrl: 'http://' + host,
  })
  assert.equal(tested.ok, true, JSON.stringify(tested.error))
  assert.equal(tested.text, '你好')
  assert.equal(inputs.length, 3)
})

test('SIWC preserves context across effort changes and rejects unrepresentable updates before sending', async (t) => {
  const f = fixture(t)
  const source = persistentModel()
  source.supported_reasoning_levels.push({ effort: 'minimal' })
  f.setCatalog(() => jsonResponse({ models: [source] }))
  await f.bind()
  const call = (reasoning, updates) => infer(f, 'openai.responses', {
    reasoning, stream: false, input: [
      ...updates.map((fields) => ({ type: 'configuration_update', ...fields })),
      { type: 'message', role: 'user', content: 'next' },
    ],
  })
  const requests = () => f.hits.filter((r) => r.url.endsWith('/responses'))
  const base = { context: 'all_turns', summary: 'auto' }
  for (const effort of ['disabled', 'high', 'minimal']) {
    const top = await call({ ...base, effort }, [])
    assert.equal(top.status, 200)
    const update = await call(base, [{ reasoning: { effort } }])
    assert.equal(update.status, 200)
    assert.equal(update.logBag.actual_reasoning_effort, effort)
    for (const hit of requests().slice(-2)) {
      assert.deepEqual(JSON.parse(hit.init.body).reasoning, { ...base, effort })
    }
  }
  for (const [config, updates, param] of [
    [{ effort: 'persistent' }, [], 'reasoning.effort'],
    [base, [{ reasoning: { effort: 10 } }], 'input[0].reasoning.effort'],
    [base, [{ reasoning: { effort: 'bogus' } }, { reasoning: { effort: 'high' } }], 'input[0].reasoning.effort'],
    [base, [{ reasoning: { effort: 'disabled' }, text: { format: { type: 'json_object' } } }], 'input[0].text.format'],
    [base, [{ reasoning: { experimental: { persistent: { deadline: '24h' } } } }], 'input[0].reasoning.experimental'],
  ]) {
    const response = await call(config, updates)
    assert.equal(response.status, 400, JSON.stringify(response.payload))
    assert.equal(response.payload.error.param, param)
    assert.equal(requests().length, 6)
  }
  const denied = await call(base, [{ reasoning: { effort: 'ultra' } }])
  assert.equal(denied.status, 400)
  assert.equal(denied.payload.error.param, 'input[0].reasoning.effort')
  for (const reasoning_effort of ['invalid', 'disabled', 123, 'ultra']) {
    const alias = await infer(f, 'openai.responses', { input: 'next', reasoning_effort, stream: false })
    assert.equal(alias.status, 400)
    assert.equal(alias.payload.error.param, 'reasoning_effort')
  }
  assert.equal(requests().length, 6)
})

test('Persistent group is stable across permutations, duplicate accounts and incompatible failover', async (t) => {
  const f = fixture(t)
  const slotB = slot(f.root, 'b-small')
  const slotC = slot(f.root, 'c-large')
  const source = (seconds, clock) => {
    const row = persistentModel()
    row.model_messages.persistent_turn_budget.budget_seconds = seconds
    if (!clock) row.experimental_supported_tools = []
    return row
  }
  const sources = new Map([[f.vm.id, source(1800, true)], [slotB.id, source(300, false)], [slotC.id, source(1800, true)]])
  f.setCatalog((id) => jsonResponse({ models: [sources.get(id)] }))
  for (const id of sources.keys()) await f.bind(id)
  const rows = listVms(f.root).sort((a, b) => a.id.localeCompare(b.id))
  const menu = (slots) => codexClientCatalog({ data: [{ id: model, family: 'codex' }] }, {
    slots, clientVersion: '0.180.0',
  }).models[0]
  for (const slots of [rows, rows.toReversed(), [rows[1], rows[0]], [rows[1], rows[1], rows[0]]]) {
    const entry = menu(slots)
    assert.equal(entry.model_messages.persistent_turn_budget.budget_seconds, 1800)
    assert.ok(entry.experimental_supported_tools.includes('clock'))
  }
  const body = { input: 'test', reasoning: { effort: 'disabled' }, tools: [{ type: 'clock' }],
    prompt_cache_key: 'group-stable', stream: false }
  const rejected = await infer(f, 'openai.responses', body, { pin: slotB.id })
  assert.equal(rejected.status, 400)
  const calls = []
  f.setInference((_wire, id) => {
    calls.push(id)
    return id === f.vm.id ? jsonResponse({ error: { code: 'server_is_overloaded' } }, 503) : sse([completion('ok')])
  })
  const result = await infer(f, 'openai.responses', body, { pin: null })
  assert.equal(result.status, 200)
  assert.deepEqual(calls, [f.vm.id, slotC.id])
  sources.set(f.vm.id, source(300, false))
  await f.siwc.refreshModels(f.vm.id)
  assert.equal(menu(listVms(f.root)).model_messages.persistent_turn_budget.budget_seconds, 300)
  const same = await infer(f, 'openai.responses', body, { pin: null })
  assert.equal(same.status, 200)
  assert.deepEqual(calls, [f.vm.id, slotC.id, slotC.id])
  sources.set(slotC.id, source(300, false))
  await f.siwc.refreshModels(slotC.id)
  const incompatible = await infer(f, 'openai.responses', body, { pin: null })
  assert.equal(incompatible.status, 503)
  assert.equal(calls.length, 3)
})

test('Persistent WebSocket switches to high without losing reasoning context when the baseline omitted effort', async (t) => {
  const f = fixture(t)
  f.setCatalog(() => jsonResponse({ models: [persistentModel()] }))
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => [completion('switch-context-' + i)])
  const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket' }))
  const reasoning = { context: 'all_turns', summary: 'auto' }
  const input = (effort) => [{ type: 'configuration_update', reasoning: { effort } },
    { type: 'message', role: 'user', content: 'next' }]
  try {
    await wsTurn(client, { model, input: input('disabled'), reasoning })
    await wsTurn(client, { model, previous_response_id: 'switch-context-1', input: input('high') })
    await wsTurn(client, { model, previous_response_id: 'switch-context-2', input: 'continue' })
    assert.deepEqual(upstream.requests.map(({ wire }) => wire.reasoning),
      ['disabled', 'high', 'high'].map((effort) => ({ ...reasoning, effort })))
  } finally { client.terminate() }
})

test('Persistent stays disabled over SIWC HTTP and updates take precedence in both directions', async (t) => {
  const f = fixture(t)
  f.setCatalog(() => jsonResponse({ models: [persistentModel()] }))
  await f.bind()
  const input = [{ type: 'message', role: 'developer', content: '<persistent_mode>test</persistent_mode>' },
    { type: 'message', role: 'user', content: 'test' }]
  for (const [effort, updates, expected, stream] of [
    ['disabled', [], 'disabled', false],
    ['high', ['low', ' disabled ', '  ', null], 'disabled', true],
    ['disabled', ['high'], 'high', false],
  ]) {
    const result = await infer(f, 'openai.responses', {
      reasoning: { effort, context: 'all_turns', summary: 'auto' }, tools: [{ type: 'clock' }], stream,
      input: [...updates.map((value) => ({ type: 'configuration_update', reasoning: { effort: value } })), ...input],
    })
    const sent = JSON.parse(f.hits.filter((row) => row.url.endsWith('/responses')).at(-1).init.body)
    assert.deepEqual(sent.reasoning, { effort: expected, context: 'all_turns', summary: 'auto' })
    assert.deepEqual(sent.input, input)
    assert.deepEqual(sent.tools, [{ type: 'clock' }])
    assert.equal(result.logBag.reasoning_effort, expected === 'disabled' ? 'persistent' : expected)
    assert.equal(result.logBag.actual_reasoning_effort, expected)
    if (stream) assert.match(result.text, /response.completed/)
    else assert.equal(result.status, 200)
  }
})

test('Persistent selects only verified accounts, rejects an incompatible pin and refreshes old metadata', async (t) => {
  const f = fixture(t)
  const supported = slot(f.root, 'b-supported')
  f.setCatalog((id) => jsonResponse({ models: [id === supported.id ? persistentModel() : listedModel(model)] }))
  await f.bind()
  await f.bind(supported.id)
  const legacy = f.siwc.read(supported.id)
  delete legacy.models[0].catalog.model_messages
  delete legacy.models[0].persistent_checked
  writeCodexSiwc(f.root, supported.id, legacy)
  const body = { input: 'test', stream: false, reasoning: { effort: 'disabled' } }
  const bad = await infer(f, 'openai.responses', body)
  assert.equal(bad.status, 400)
  assert.equal(bad.payload.error.code, 'model_persistent_unavailable')
  f.setCatalog(() => jsonResponse({}, 503))
  const unknown = await infer(f, 'openai.responses', body, { pin: supported.id })
  assert.equal(unknown.status, 503)
  assert.equal(unknown.payload.error.code, 'persistent_catalog_unavailable')
  f.setCatalog(() => jsonResponse({ models: [persistentModel()] }))
  const ok = await infer(f, 'openai.responses', body, { pin: null })
  assert.equal(ok.status, 200, JSON.stringify(ok.payload))
  assert.deepEqual(f.hits.filter((r) => r.url.endsWith('/responses')).map((r) => r.exit.vmId), [supported.id])
})

test('native OAuth keeps the Persistent envelope and invalidates capability after credential replacement', async (t) => {
  const f = fixture(t)
  const id = f.vm.id
  const account = readCodexAccounts(f.root, id)[0]
  saveNativePersistentCatalog(f.root, id, account.access_token,
    [{ id: model, catalog: sanitizeCodexCatalogMetadata(persistentModel()) }])
  const input = [{ type: 'configuration_update', reasoning: { effort: 'disabled' } },
    { type: 'message', role: 'user', content: 'hello' }]
  const reasoning = { effort: 'disabled', context: 'all_turns' }
  let seen
  const out = await infer(f, 'openai.responses', { input, reasoning, stream: false }, {
    native: async ({ envelope }) => {
      seen = envelope.body
      return { ok: true, status: 200, body: completion().response }
    },
  })
  assert.equal(out.status, 200, JSON.stringify(out.payload))
  assert.deepEqual(seen.reasoning, reasoning)
  assert.deepEqual(seen.input, input)
  assert.equal(out.logBag.actual_reasoning_effort, 'disabled')
  writeCodexAccounts(f.root, id, [{ ...account, access_token: 'different-account' }])
  assert.equal(nativePersistentModels(f.root, id), null)
})

test('Persistent SIWC WebSocket keeps the prewarm defaults, replays history and switches back to high', { timeout: 8000 }, async (t) => {
  const f = fixture(t)
  f.setCatalog(() => jsonResponse({ models: [persistentModel()] }))
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => [completion('resp_persistent_' + i)])
  const host = await listenGateway(t, f, { upstreamTransport: 'prefer_websocket' })
  const client = await wireClient(host)
  try {
    const reasoning = { effort: 'disabled', context: 'all_turns' }
    const warm = (await wsTurn(client, { model, input: 'warm', reasoning, generate: false })).at(-1)
    assert.equal(warm.type, 'response.completed', JSON.stringify(warm))
    const first = (await wsTurn(client, { model, previous_response_id: warm.response.id, input: 'start' })).at(-1)
    assert.equal(first.type, 'response.completed', JSON.stringify(first))
    const last = (await wsTurn(client, { model, previous_response_id: first.response.id, input: [
      { type: 'configuration_update', reasoning: { effort: 'high' } },
      { type: 'message', role: 'user', content: 'finish' },
    ] })).at(-1)
    assert.equal(last.type, 'response.completed', JSON.stringify(last))
    assert.deepEqual(upstream.requests.map(({ wire }) => wire.reasoning), [reasoning, { ...reasoning, effort: 'high' }])
    assert.ok(upstream.requests.every((row) => row.websocket))
  } finally {
    client.terminate()
  }
})

test('Persistent overload retry skips the account without this mode and honors key scope', async (t) => {
  const f = fixture(t)
  f.setCatalog((id) => jsonResponse({ models: [id === 'b-ordinary' ? listedModel(model) : persistentModel()] }))
  await f.bind()
  for (const id of ['b-ordinary', 'c-persistent']) {
    slot(f.root, id)
    await f.bind(id)
  }
  const error = { code: 'server_is_overloaded', message: 'at capacity' }
  const body = { model, reasoning: { effort: 'disabled' }, input: 'test', stream: false }
  f.setInference((wire, id) => {
    assert.equal(wire.reasoning.effort, 'disabled')
    return id === f.vm.id ? jsonResponse({ error }, 503) : sse([completion('recovered')])
  })
  const first = await infer(f, 'openai.responses', body, { pin: null })
  assert.equal(first.payload.id, 'recovered')
  const confined = await infer(f, 'openai.responses', body, { pin: null,
    key: { group_type: 'openai', allowed_vms: [f.vm.id, 'b-ordinary'] } })
  assert.equal(confined.status, 503)
  assert.deepEqual(f.hits.filter((row) => row.url.endsWith('/responses')).map((r) => r.exit.vmId),
    [f.vm.id, 'c-persistent', f.vm.id])
})

const recoveryBudget = { max_same_account_retries: 3, max_account_switches: 1, same_account_retry_delay_ms: 0 }

async function handshakeFixture(t, {
  failover = recoveryBudget, backup = true, onSwitch, onBackupOpen, failBackup = false, pin = false, backupTiers,
} = {}) {
  let client
  t.after(() => client?.terminate())
  const f = fixture(t)
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => [completion('handshake_' + i)])
  if (backupTiers) f.setCatalog((id) => jsonResponse({ models: [listedModel(model, id === 'd-backup' ? backupTiers : undefined)] }))
  const shared = getVm(f.root, f.vm.id).proxy
  for (const [id, proxy] of [
    ['b-shared', shared],
    ['c-alias', { ...shared, id: 'alias' }],
    ...(backup ? [['d-backup', { ...shared, id: 'other' }]] : []),
  ]) {
    slot(f.root, id, { proxy })
    await f.bind(id)
  }
  if (backup) await upstream.bindProxy('d-backup')
  const logs = [], switches = [], releases = [], dials = []
  const runtime = createMockSchedulerRuntime({
    projectRoot: f.root,
    sessionGate: true,
    onSwitch({ body }) {
      switches.push(body)
      onSwitch?.(f, shared)
    },
    onRelease({ payload }) { releases.push(payload) },
  })
  const state = { fail: true }
  const host = await listenGateway(t, f, {
    upstreamTransport: 'prefer_websocket', logs, schedulerRuntime: runtime, failover,
    codexOps: {
      streamSiwcResponses(args) {
        const session = args.wsSession
        if (!Object.hasOwn(session, 'connect')) {
          const connect = session.connect.bind(session)
          session.connect = async (...params) => {
            const primary = params[1].proxyUrl === shared.url
            dials.push(primary ? 'primary' : 'backup')
            if (state.fail && (primary || failBackup)) {
              throw Object.assign(new Error('private-detail http://secret@127.0.0.1'), {
                code: dials.length === 1 ? 'ECONNRESET' : 'ETIMEDOUT',
              })
            }
            const opened = await connect(...params)
            if (!primary) onBackupOpen?.(f, shared)
            return opened
          }
        }
        return streamSiwcResponses(args)
      },
    },
  })
  client = new WebSocket('ws://' + host + '/v1/responses', {
    headers: { 'x-session-id': 'same-client-session', ...(pin && { 'x-kin-vm': f.vm.id }) },
  })
  await once(client, 'open')
  return { client, state, logs, dials, switches, releases, runtime, upstream }
}

test('SIWC retries a failed handshake on one independent exit without a duplicate create', { timeout: 8000 }, async (t) => {
  const { client, logs, dials, switches, releases, runtime, upstream } = await handshakeFixture(t)
  const reply = await wsTurn(client, { model, input: 'once' })
  assert.equal(reply.at(-1).type, 'response.completed', JSON.stringify(reply))
  assert.deepEqual(dials, ['primary', 'primary', 'backup'])
  assert.equal(switches.length, 1)
  assert.equal(switches[0].failure.error_signature, 'siwc_ws_handshake_not_sent')
  assert.deepEqual(switches[0].next_attempt.allowedNodeKeys, ['codex_vm:d-backup'])
  assert.equal(switches[0].next_attempt.siwcOnly, true)
  assert.equal(switches[0].next_attempt.noQueue, true)
  assert.equal(upstream.requests.length, 1)
  assert.equal(logs[0].attempt_count, 1)
  assert.equal(logs[0].vm_id, 'd-backup')
  const diag = logs[0].failure_diagnostics
  assert.equal(diag.firstTransportFailure.networkError, 'connection_reset')
  assert.equal(diag.reconnectSucceeded, false)
  assert.deepEqual(diag.egressFailover, { attempted: true, outcome: 'verified' })
  assert.doesNotMatch(JSON.stringify(diag), /private-detail|secret|127\.0\.0\.1|px-bound/)
  assert.deepEqual(releases.map((r) => r.outcome), ['ok'])
  assert.equal(runtime.inflightCount(), 0)
})

test('SIWC unsent handshake keeps the original 502 when no safe alternate exists or budgets run out', { timeout: 12000 }, async (t) => {
  for (const [options, expected] of [
    [{ backup: false }, 2],
    [{ pin: true }, 2],
    [{ failover: { ...recoveryBudget, max_total_attempts: 2 } }, 2],
    [{ failover: { ...recoveryBudget, max_account_switches: 0 } }, 2],
    [{ failBackup: true, failover: { ...recoveryBudget, max_account_switches: 3 } }, 3],
  ]) {
    const { client, dials, releases, runtime, upstream, logs } = await handshakeFixture(t, options)
    const [frame] = await wsTurn(client, { model, input: 'hello' })
    assert.equal(frame.status, 502)
    assert.equal(frame.error.code, 'siwc_upstream_transport')
    assert.equal(dials.length, expected)
    assert.equal(logs[0].attempt_count, 0)
    assert.equal(logs[0].failure_diagnostics.delivery, 'not_sent')
    assert.equal(logs[0].failure_diagnostics.transport.networkError, 'timeout')
    assert.equal(releases.at(-1).error_signature, 'siwc_ws_handshake_not_sent')
    assert.equal(upstream.requests.length, 0)
    assert.equal(runtime.inflightCount(), 0)
    client.terminate()
  }
})

test('SIWC does not downgrade Fast to recover a handshake on an incompatible exit', { timeout: 8000 }, async (t) => {
  const { client, switches, dials, runtime, upstream } = await handshakeFixture(t, { backupTiers: [] })
  const [frame] = await wsTurn(client, { model, input: 'fast', service_tier: 'priority' })
  assert.equal(frame.status, 502)
  assert.deepEqual(dials, ['primary', 'primary'])
  assert.equal(switches.length, 0)
  assert.equal(runtime.inflightCount(), 0)
  assert.equal(upstream.requests.length, 0)
})

for (const stage of ['onSwitch', 'onBackupOpen']) test(`SIWC refuses an alternate rebound to the failed tunnel at ${stage}`, {
  timeout: 8000,
}, async (t) => {
  const { client, dials, runtime, upstream, logs, releases } = await handshakeFixture(t, {
    [stage](f, proxy) {
      const file = path.join(f.root, 'vms', 'd-backup.json')
      fs.writeFileSync(file, JSON.stringify({ ...getVm(f.root, 'd-backup'), proxy }))
    },
  })
  const [frame] = await wsTurn(client, { model, input: 'hello' })
  assert.equal(frame.status, 502)
  assert.equal(logs[0].failure_diagnostics.egressFailover.outcome, 'exit_changed')
  assert.deepEqual(dials, stage === 'onSwitch' ? ['primary', 'primary'] : ['primary', 'primary', 'backup'])
  assert.equal(releases.at(-1).outcome, 'aborted')
  assert.equal(runtime.inflightCount(), 0)
  assert.equal(upstream.requests.length, 0)
})

test('SIWC keeps the selected pool and releases a fallback-pool lease before dialing', { timeout: 8000 }, async (t) => {
  const { client, runtime, releases, dials, upstream } = await handshakeFixture(t)
  const switchNode = runtime.switchNode.bind(runtime)
  runtime.switchNode = async (...args) => ({ ...await switchNode(...args), resolved_pool_id: 'other' })
  const [frame] = await wsTurn(client, { model, input: 'keep pool' })
  assert.equal(frame.status, 502)
  assert.deepEqual(dials, ['primary', 'primary'])
  assert.equal(releases.at(-1).outcome, 'aborted')
  assert.equal(runtime.inflightCount(), 0)
  assert.equal(upstream.requests.length, 0)
})

test('SIWC confirmed handshake rejection cannot supply the private transport signature', { timeout: 8000 }, async (t) => {
  const { client, state, upstream, logs, releases, switches } = await handshakeFixture(t, {
    failover: { max_same_account_retries: 0, max_account_switches: 0 },
  })
  state.fail = false
  upstream.upgradeStatus = 502
  upstream.upgradeError = 'siwc_ws_handshake_not_sent'
  const [frame] = await wsTurn(client, { model, input: 'rejected' })
  assert.equal(frame.status, 502)
  assert.equal(logs[0].failure_diagnostics.upstreamHttpStatus, 502)
  assert.equal(logs[0].failure_diagnostics.firstTransportFailure, undefined)
  assert.notEqual(releases.at(-1).error_signature, upstream.upgradeError)
  assert.equal(switches.length, 0)
})

test('SIWC does not move expanded history or tool results after handshake failure', { timeout: 8000 }, async (t) => {
  const { client, state, switches, upstream, runtime } = await handshakeFixture(t)
  state.fail = false
  const first = await wsTurn(client, { model, input: 'first' })
  state.fail = true
  const [frame] = await wsTurn(client, { model, previous_response_id: first.at(-1).response.id, input: 'continue' })
  assert.equal(frame.status, 502)
  const [tool] = await wsTurn(client, { model, input: [{ type: 'function_call_output', call_id: 'c', output: 'ok' }] })
  assert.equal(tool.status, 502)
  assert.equal(switches.length, 0)
  assert.equal(upstream.requests.length, 1)
  assert.equal(runtime.inflightCount(), 0)
})

for (const code of [1006, 1012, 1011]) {
  test('SIWC socket ' + code + ' preserves only verified parents before and after delivery', { timeout: 10000 }, async (t) => {
    const f = fixture(t)
    const source = persistentModel()
    source.supported_reasoning_levels.push({ effort: 'xhigh' })
    f.setCatalog(() => jsonResponse({ models: [source] }))
    await f.bind()
    const drop = (socket) => code === 1006 ? socket.terminate() : socket.close(code, 'private close reason')
    const tool = { type: 'function_call', name: 'lookup', call_id: 'only_once', arguments: '{}' }
    const upstream = await listenSiwcWireProvider(t, f, (_wire, i, socket) => {
      if (i === 2) {
        drop(socket)
        return []
      }
      if (i === 4) {
        setImmediate(() => drop(socket))
        return [
          { type: 'response.created', response: { id: 'partial' } },
          { type: 'response.output_item.done', output_index: 0, item: tool },
        ]
      }
      const end = completion('done_' + i)
      if (i === 1) end.response.output = [{ type: 'reasoning', encrypted_content: 'prior_reasoning', summary: [] }, tool]
      if (i === 5) setImmediate(() => drop(socket))
      return [end]
    })
    const logs = []
    const debits = []
    const client = await wireClient(await listenGateway(t, f, {
      upstreamTransport: 'prefer_websocket', logs, failover: recoveryBudget,
      managedKey: { id: 'key', group_id: 1, group_type: 'openai', allowed_vms: [f.vm.id] },
      apiKeyStore: {
        acquire: () => ({ ok: true }), release() {},
        recordUsage(_key, usage) { debits.push(usage) },
      },
    }))
    try {
      const first = await wsTurn(client, {
        model, input: 'begin', reasoning: { effort: 'xhigh', context: 'all_turns' },
        prompt_cache_key: 'stable-session', instructions: 'retain these instructions', tools: [{ type: 'clock' }],
      })
      assert.equal(first.at(-1).response?.id, 'done_1', JSON.stringify(first))
      const input = [
        { type: 'function_call_output', call_id: tool.call_id, output: 'tool result' },
        { type: 'configuration_update', reasoning: { effort: 'disabled' } },
        { type: 'configuration_update', reasoning: { effort: ' ' } },
        { type: 'message', role: 'developer', content: '<persistent_mode>budget 900 deadline 12:34</persistent_mode>' },
      ]
      const start = { model, input, previous_response_id: 'done_1' }
      const lost = (await wsTurn(client, start)).at(-1)
      assert.equal(lost.error?.code, 'siwc_upstream_stream_incomplete', JSON.stringify(lost))
      assert.equal(upstream.requests.length, 2)
      const diag = logs.at(-1).failure_diagnostics
      assert.equal(diag.transport.closeCode, code)
      assert.equal(diag.transport.inputMode, 'incremental')
      assert.equal(diag.delivery, 'unknown')
      assert.equal(diag.clientOutputStarted, false)
      assert.equal(debits.length, 1)
      // Only a new client turn may retry this uncertain creation.
      assert.equal((await wsTurn(client, start)).at(-1).response.id, 'done_3')
      const reset = upstream.requests[2].wire
      assert.equal(reset.previous_response_id, undefined)
      assert.equal(reset.reasoning.effort, 'disabled')
      assert.equal(reset.instructions, 'retain these instructions')
      assert.deepEqual(reset.tools, [{ type: 'clock' }])
      assert.ok(reset.input.some((item) => item.encrypted_content === 'prior_reasoning'))
      assert.deepEqual(reset.input.filter((item) => item.call_id).map((item) => item.call_id), ['only_once', 'only_once'])
      const partial = await wsTurn(client, { model, previous_response_id: 'done_3', input: 'continue' })
      assert.deepEqual(partial.map((e) => e.type), ['response.created', 'response.output_item.done', 'response.failed'])
      assert.equal(partial.at(-1).response.error.code, 'siwc_upstream_stream_incomplete')
      assert.equal(logs.at(-1).failure_diagnostics.clientOutputStarted, true)
      assert.equal(logs.at(-1).failure_diagnostics.phase, 'stream')
      assert.equal(logs.at(-1).failure_diagnostics.transport.closeCode, code)
      assert.doesNotMatch(JSON.stringify(logs.at(-1).failure_diagnostics), /private close reason|prior_reasoning|tool result/)
      const missing = await wsTurn(client, { model, previous_response_id: 'partial', input: 'bad parent' })
      assert.equal(missing.at(-1).error.code, 'previous_response_not_found')
      assert.equal(upstream.requests.length, 4)
      const branch = await wsTurn(client, { model, previous_response_id: 'done_3', input: [
        { type: 'configuration_update', reasoning: { effort: 'high' } },
        { type: 'message', role: 'user', content: 'exit' },
      ] })
      assert.equal(branch.at(-1).response.id, 'done_5')
      assert.equal(logs.at(-1).final_state, 'verified')
      assert.equal(logs.at(-1).output_tokens, 2)
      assert.equal(debits.length, 3)
      const replay = upstream.requests[4].wire
      assert.equal(replay.reasoning.effort, 'high')
      assert.ok(replay.input.some((item) => item.content === input.at(-1).content))
      assert.doesNotMatch(JSON.stringify(replay.input), /continue|bad parent/)
      assert.equal((await wsTurn(client, { model, previous_response_id: 'done_3', input: 'other branch' })).at(-1).response.id, 'done_6')
      assert.equal(upstream.requests[5].wire.reasoning.effort, 'disabled')
      assert.equal(upstream.requests[5].wire.previous_response_id, undefined)
      assert.ok(upstream.requests.every(({ wire }) => wire.prompt_cache_key === reset.prompt_cache_key))
      assert.equal(debits.length, 4)
      assert.equal(upstream.requests.length, 6)
    } finally {
      client.terminate()
    }
  })
}

test('SIWC retries a pre-send race once on the current binding and never uploads to a retired socket', {
  timeout: 10000,
}, async (t) => {
  const f = fixture(t)
  await f.bind()
  let peer
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i, socket) => {
    peer = socket
    return [completion('verified_' + i)]
  })
  const logs = []
  let race
  const codexOps = {
    streamSiwcResponses(args) {
      const session = args.wsSession
      if (!Object.hasOwn(session, 'connect')) {
        const connect = session.connect.bind(session)
        session.connect = async (...params) => {
          const connection = await connect(...params)
          if (race) {
            const run = race
            race = null
            await run(connection)
          }
          return connection
        }
      }
      return streamSiwcResponses(args)
    },
  }
  const client = await wireClient(await listenGateway(t, f, {
    upstreamTransport: 'prefer_websocket', logs, codexOps, failover: recoveryBudget,
  }))
  try {
    await wsTurn(client, { model, input: 'first' })
    for (const reason of [1006, 1012, 1011, 'credential_rotated', 'exit_changed']) {
      const n = upstream.requests.length
      race = async ({ socket, reused }) => {
        assert.equal(reused, true)
        if (reason === 'credential_rotated') {
          writeCodexSiwc(f.root, f.vm.id, { ...f.siwc.read(f.vm.id), access_token: 'fresh' })
        } else if (reason === 'exit_changed') {
          await upstream.bindProxy()
        } else {
          const closed = once(socket, 'close')
          if (reason === 1006) peer.terminate()
          else peer.close(reason)
          await closed
        }
      }
      const result = await wsTurn(client, { model, input: 'next', previous_response_id: 'verified_' + n })
      assert.equal(result.at(-1).type, 'response.completed', JSON.stringify(result))
      assert.equal(upstream.requests.length, n + 1)
      assert.equal(upstream.upgrades.length, n + 1)
      assert.equal(upstream.requests[n].wire.previous_response_id, undefined)
      assert.equal(upstream.requests[n].wire.input.length, 2 * n + 1)
      assert.equal(logs.at(-1).attempt_count, 1)
      const diag = logs.at(-1).failure_diagnostics
      if (typeof reason === 'number') {
        assert.equal(diag.reconnect, 'stale_socket')
        assert.equal(diag.reconnectCloseCode, reason)
        assert.equal(diag.reconnectSucceeded, true)
      } else {
        assert.equal(diag.reselection, reason)
        assert.equal(diag.reconnect, undefined)
      }
      assert.equal(diag.delivery, 'terminal')
    }
    assert.equal(upstream.upgrades.at(-1).authorization, 'Bearer fresh')
  } finally {
    client.terminate()
  }
})

test('SIWC credential rotation and a failed handshake have independent, bounded recovery', { timeout: 10000 }, async (t) => {
  const f = fixture(t)
  f.setCatalog(() => jsonResponse({ models: [persistentModel()] }))
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => [completion('verified_' + i)])
  for (const [cap, retries, expected] of [[3, 1, 3], [2, 1, 2], [4, 0, 2]]) {
    let dials = 0
    const logs = []
    const before = upstream.requests.length
    const codexOps = {
      streamSiwcResponses(args) {
        const session = args.wsSession
        if (!Object.hasOwn(session, 'connect')) {
          const connect = session.connect.bind(session)
          session.connect = async (...params) => {
            if (++dials === 2) throw new Error('dropped handshake')
            const connection = await connect(...params)
            if (dials === 1) {
              const record = f.siwc.read(f.vm.id)
              writeCodexSiwc(f.root, f.vm.id, { ...record, access_token: 'fresh-' + cap })
            }
            return connection
          }
        }
        return streamSiwcResponses(args)
      },
    }
    const client = await wireClient(await listenGateway(t, f, {
      upstreamTransport: 'prefer_websocket', logs, codexOps,
      failover: { ...recoveryBudget, max_total_attempts: cap, max_same_account_retries: retries },
    }))
    try {
      const result = await wsTurn(client, { model, input: 'test', reasoning: { effort: 'disabled' } })
      const diag = logs.at(-1).failure_diagnostics
      assert.equal(dials, expected)
      assert.equal(diag.reselection, 'credential_rotated')
      assert.equal(upstream.requests.length - before, expected === 3 ? 1 : 0)
      if (expected === 3) {
        assert.equal(result.at(-1).type, 'response.completed')
        assert.equal(diag.reconnect, 'handshake_failed')
        assert.equal(diag.reconnectSucceeded, true)
        assert.equal(upstream.requests.at(-1).headers.authorization, 'Bearer fresh-3')
      } else {
        assert.equal(diag.reconnectBlocked, 'handshake_failed')
        assert.equal(diag.delivery, 'not_sent')
      }
    } finally { client.terminate() }
  }
})

test('SIWC active heartbeats extend one idle window but cannot bypass progress or total deadlines', { timeout: 10000 }, async (t) => {
  const f = fixture(t)
  f.setCatalog(() => jsonResponse({ models: [persistentModel()] }))
  await f.bind()
  let mode
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i, socket) => {
    const pulse = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN || mode === 'silent') return
      if (mode === 'progress') socket.send(JSON.stringify({ type: 'response.in_progress' }))
      else socket.ping()
    }, 40)
    const finish = setTimeout(() => {
      clearInterval(pulse)
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(completion('done-' + i)))
    }, mode === 'heartbeat' ? 510 : 1050)
    socket.once('close', () => { clearInterval(pulse); clearTimeout(finish) })
    return [{ type: 'response.created', response: { id: 'active-' + i } }]
  })
  for (const [kind, reason] of [['heartbeat', null], ['silent', 'idle'], ['stalled', 'progress'], ['progress', null], ['limited', 'total']]) {
    mode = kind
    const wsSession = new SiwcResponsesSocket()
    try {
      const result = await streamSiwcResponses({
        siwc: f.siwc, exec: { vmId: f.vm.id }, routing, wsSession,
        body: { model, reasoning: { effort: 'disabled' }, input: [{ type: 'message', role: 'user', content: 'test' }] },
        onEvent: async () => {}, timeoutMs: kind === 'limited' ? 550 : 3000, idleTimeoutMs: 370,
      })
      assert.equal(result.timeoutReason ?? null, reason, kind)
      assert.equal(result.terminalState, reason ? 'incomplete' : 'verified', kind)
      assert.ok(result.lastBusinessEventAt)
      if (kind === 'heartbeat' || kind === 'stalled') assert.ok(result.lastHeartbeatAt)
      if (reason) assert.equal(result.siwcDelivery, 'unknown')
      if (wsSession.socket) {
        assert.equal(wsSession.socket.listenerCount('ping'), 0)
        assert.equal(wsSession.socket.listenerCount('pong'), 0)
      }
    } finally { wsSession.close() }
  }
  assert.equal(upstream.requests.length, 5)
})

test('SIWC recovery respects both the one-reconnect bound and the total attempt budget', { timeout: 10000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => i === 1 ? [completion('good')] :
    [{ type: 'error', status: 400, error: { code: 'previous_response_not_found' } }])
  for (const max of [1, 4]) {
    const logs = []
    let dials = 0
    const client = await wireClient(await listenGateway(t, f, {
      upstreamTransport: 'prefer_websocket', logs, failover: { ...recoveryBudget, max_total_attempts: max },
      codexOps: {
        streamSiwcResponses(args) {
          args.wsSession.connect = async () => {
            dials++
            throw new Error('simulated handshake failure')
          }
          return streamSiwcResponses(args)
        },
      },
    }))
    try {
      assert.equal((await wsTurn(client, { model, input: 'test' })).at(-1).type, 'error')
      assert.equal(dials, Math.min(2, max))
      assert.equal(logs.at(-1).failure_diagnostics.delivery, 'not_sent')
      assert.equal(logs.at(-1).failure_diagnostics.reconnectBlocked, 'handshake_failed')
      assert.equal(upstream.requests.length, 0)
    } finally {
      client.terminate()
    }
  }
  const client = await wireClient(await listenGateway(t, f, {
    upstreamTransport: 'prefer_websocket', failover: { ...recoveryBudget, max_total_attempts: 1 },
  }))
  try {
    await wsTurn(client, { model, input: 'first' })
    const miss = await wsTurn(client, { model, input: 'second', previous_response_id: 'good' })
    assert.equal(miss.at(-1).error.code, 'previous_response_not_found')
    assert.equal(upstream.requests.length, 2)
  } finally {
    client.terminate()
  }
})

test('SIWC abort interrupts only its own stalled SOCKS handshake', { timeout: 5000 }, async (t) => {
  const pending = []
  const proxy = net.createServer((socket) => {
    socket.on('error', () => {})
    pending.push(socket)
    socket.once('data', () => proxy.emit('greeting', socket))
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const agent = createSocksProxyAgent('socks5h://127.0.0.1:' + proxy.address().port, { keepAlive: true })
  t.after(() => {
    for (const socket of pending) socket.destroy()
    agent.destroy()
    proxy.close()
  })
  const start = async () => {
    const abort = new AbortController()
    const greeted = once(proxy, 'greeting')
    const session = new SiwcResponsesSocket()
    const rejected = assert.rejects(session.connect('https://localhost/', { agent }, {}, {}, abort.signal), { name: 'AbortError' })
    const [socket] = await greeted
    return { abort, socket, closed: Promise.all([once(socket, 'close'), rejected]) }
  }
  const first = await start()
  const second = await start()
  first.abort.abort()
  await first.closed
  assert.equal(second.socket.destroyed, false)
  second.abort.abort()
  await second.closed
  assert.equal(agent.totalSocketCount, 0)
})

test('SIWC abort during upload releases listeners and a late send error cannot terminate a replacement', async () => {
  const session = new SiwcResponsesSocket()
  const abort = new AbortController()
  const socket = new EventEmitter()
  let callback
  socket.readyState = WebSocket.OPEN
  socket.send = (_, cb) => { callback = cb }
  socket.terminate = () => { socket.readyState = WebSocket.CLOSED }
  session.socket = socket
  session.binding = {}
  const active = session.readTurn(socket, {}, abort.signal, () => {}, () => {})
  abort.abort()
  await assert.rejects(active, { name: 'AbortError' })
  assert.equal(socket.readyState, WebSocket.CLOSED)
  assert.equal(socket.listenerCount('message'), 0)
  session.socket = { terminate: () => assert.fail('replacement closed') }
  callback(new Error('late failure'))
})

test('SIWC cancellation during text or a tool call releases the active lease without failover', { timeout: 8000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const events = [
    { type: 'response.output_text.delta', delta: 'partial' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', name: 'test', call_id: 'c', arguments: '{}' } },
  ]
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => [events[i - 1]])
  for (const [i, event] of events.entries()) {
    const released = Promise.withResolvers()
    const schedulerRuntime = createMockSchedulerRuntime({
      projectRoot: f.root, onRelease: ({ payload }) => released.resolve(payload),
    })
    const client = await wireClient(await listenGateway(t, f, {
      upstreamTransport: 'prefer_websocket', schedulerRuntime, failover: recoveryBudget,
    }))
    try {
      client.send(JSON.stringify({ type: 'response.create', model, input: 'cancel now' }))
      const [data] = await once(client, 'message')
      assert.equal(JSON.parse(data).type, event.type)
    } finally {
      client.terminate()
    }
    assert.equal((await released.promise).outcome, 'aborted')
    assert.equal(upstream.requests.length, i + 1)
  }
})

test('SIWC client interrupts finish promptly and resume only the original input on the same connection', { timeout: 8000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const user = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => {
    if (i === 3) return [completion('finished')]
    return [
      { type: 'response.created', response: { id: 'active_' + i, status: 'in_progress' } },
      i === 1
        ? { type: 'response.output_text.delta', delta: 'discard this' }
        : { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', name: 'discard', call_id: 'c', arguments: '{}' } },
    ]
  })
  const logs = []
  const outcomes = []
  const schedulerRuntime = createMockSchedulerRuntime({
    projectRoot: f.root, onRelease: ({ payload }) => outcomes.push(payload.outcome),
  })
  const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', schedulerRuntime, logs }))
  const messages = on(client, 'message', { signal: AbortSignal.timeout(6000) })
  const next = async () => JSON.parse((await messages.next()).value[0])
  const input = [user('start'), user('choice one'), user('choice two')]
  try {
    for (let i = 0; i < 2; i++) {
      client.send(JSON.stringify({
        type: 'response.create', model, input: [input[i]], previous_response_id: i ? 'active_1' : undefined,
      }))
      const id = 'active_' + (i + 1)
      assert.equal((await next()).response.id, id)
      assert.equal((await next()).type, i ? 'response.output_item.done' : 'response.output_text.delta')
      const interrupt = JSON.stringify({ type: 'response.interrupt', response_id: id, mode: 'discard_partial_items' })
      client.send(interrupt)
      if (i === 1) client.send(interrupt)
      assert.equal((await next()).type, 'response.interrupt.accepted')
      const replies = [await next()]
      if (i === 1) replies.push(await next())
      assert.equal(replies.filter((frame) => frame.type === 'response.interrupt.accepted').length, i)
      const end = replies.find((frame) => frame.type === 'response.incomplete')
      assert.equal(end.type, 'response.incomplete')
      assert.equal(end.response.id, id)
      assert.equal(end.response.status, 'incomplete')
      assert.equal(end.response.incomplete_details.reason, 'interrupted')
      assert.deepEqual(end.response.output, [])
    }
    const done = await wsTurn(client, { model, input: [input[2]], previous_response_id: 'active_2' })
    assert.deepEqual(done.map((frame) => frame.type), ['response.completed'])
    assert.deepEqual(upstream.requests.map(({ wire }) => wire.input), [input.slice(0, 1), input.slice(0, 2), input])
    assert.ok(upstream.requests.every(({ wire }) => !wire.previous_response_id))
    assert.equal(outcomes.filter((outcome) => outcome === 'aborted').length, 2)
    assert.equal(logs.filter((row) => row.final_state === 'cancelled').length, 2)
  } finally {
    await messages.return()
    client.terminate()
  }
})

test('SIWC does not register interrupted or malformed completions as replay parents', { timeout: 8000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i) => [{
    type: i === 1 ? 'response.incomplete' : 'response.completed',
    response: { id: 'invalid_' + i, status: 'incomplete', incomplete_details: { reason: 'interrupted' }, output: [] },
  }])
  const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket' }))
  try {
    client.send(JSON.stringify({ type: 'response.create', model, input: 'interrupt' }))
    const [frame] = await once(client, 'message')
    assert.equal(JSON.parse(frame).type, 'response.incomplete')
    const invalid = await wsTurn(client, { model, input: 'invalid completion' })
    assert.equal(invalid.at(-1).error.code, 'siwc_upstream_stream_incomplete')
    for (const id of ['invalid_1', 'invalid_2']) {
      const miss = await wsTurn(client, { model, input: 'resume', previous_response_id: id })
      assert.equal(miss.at(-1).error.code, 'previous_response_not_found')
    }
    assert.equal(upstream.requests.length, 2)
  } finally {
    client.terminate()
  }
})

test('3d0924739 independent search preserves the selected slot for pinned and automatic requests', async t => {
  const f = fixture(t)
  await f.bind()
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.uuid(), async (pin, q) => {
    let calls = 0
    const logBag = {}
    const response = await handleCodexSearch({
      schedulerRuntime: typeof createMockSchedulerRuntime === 'function'
        ? createMockSchedulerRuntime({ projectRoot: f.root }) : undefined,
      req: { headers: pin ? { 'x-kin-vm': f.vm.id } : {}, apiKeyKind: 'master' },
      res: {}, json: (_res, status, payload) => ({ status, payload }),
      body: { model: 'gpt-6.1-sol', commands: { search_query: [{ q }] } },
      projectRoot: f.root,
      stats: { requests: 0, errors: 0, by_route: {} },
      logBag,
      ops: {
        fetchImpl: async () => {
          calls++
          return jsonResponse({ results: [{ type: 'text_result', text: q }] })
        },
      },
    })
    assert.equal(response.status, 200)
    assert.equal(calls, 1)
    assert.equal(logBag.vm_id, f.vm.id)
    assert.equal(response.payload.results[0].text, q)
  }), { seed: 124738, numRuns: 12, examples: [[true, 'pinned'], [false, 'automatic']] })
})

test('94eb0959e explicit overload before delivery visits each eligible owner at most once', async t => {
  const f = fixture(t)
  await f.bind()
  slot(f.root, 'b-same')
  writeCodexAccounts(f.root, 'b-same', readCodexAccounts(f.root, f.vm.id))
  writeCodexSiwc(f.root, 'b-same', f.siwc.read(f.vm.id))
  slot(f.root, 'c-other')
  await f.bind('c-other')
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.nat(4), fc.uuid(), async (asEvent, budget, token) => {
    const seen = []
    const error = { code: 'server_is_overloaded', message: 'fixture busy' }
    f.setInference((_body, id) => {
      seen.push(id)
      if (id === 'c-other') return sse([completion(token)])
      return asEvent ? sse([{ type: 'error', ...error }]) : jsonResponse({ error }, 503)
    })
    const extraRouting = { ...routing, failover: { max_same_account_retries: budget, max_account_switches: 1 } }
    const result = await infer(f, 'openai.responses', { model, input: token, stream: false }, { pin: null, extraRouting })
    assert.equal(result.payload.id, token)
    assert.equal(result.logBag.attempt_count, 2)
    assert.deepEqual(seen, [f.vm.id, 'c-other'])
  }), { seed: 468229, numRuns: 10 })
})

test('57282c0f6 SIWC permits one budgeted reconnect before dispatch and none after uncertain delivery', { timeout: 30000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_wire, i, socket) => {
    socket.terminate()
    return []
  })
  const check = fc.asyncProperty(fc.integer({ min: 1, max: 8 }), fc.nat(6), fc.nat(3), async (total, retries, drops) => {
    const start = upstream.requests.length
    const logs = []
    let dials = 0
    const host = await listenGateway(t, f, {
      upstreamTransport: 'prefer_websocket',
      logs,
      failover: { ...recoveryBudget, max_total_attempts: total, max_same_account_retries: retries },
      codexOps: {
        streamSiwcResponses(args) {
          const session = args.wsSession
          if (!Object.hasOwn(session, 'connect')) {
            const connect = session.connect.bind(session)
            session.connect = async (...params) => {
              if (++dials <= drops) throw new Error('dropped before send')
              return connect(...params)
            }
          }
          return streamSiwcResponses(args)
        },
      },
    })
    const client = await wireClient(host)
    try {
      const result = await wsTurn(client, { model, input: 'one turn' })
      const budget = Math.min(2, total, retries + 1)
      const sent = drops < budget
      assert.equal(result.at(-1).type, 'error')
      assert.equal(dials, Math.min(budget, drops + 1))
      assert.equal(upstream.requests.length - start, Number(sent))
      assert.equal(logs.at(-1).failure_diagnostics.delivery, sent ? 'unknown' : 'not_sent')
      if (sent) assert.equal(result.at(-1).error.code, 'siwc_upstream_stream_incomplete')
    } finally {
      client.terminate()
    }
  })
  await fc.assert(check, { seed: 1930201, numRuns: 24, examples: [[6, 4, 3], [4, 4, 0], [3, 1, 1], [1, 3, 1], [6, 0, 1]] })
})

test('495a3055f only tool results in the current turn or a previous response continue the session', async (t) => {
  const f = fixture(t)
  await f.bind()
  const seen = []
  const schedulerRuntime = createMockSchedulerRuntime({
    projectRoot: f.root,
    onAcquire: ({ params }) => seen.push(params.isToolContinuation),
  })
  const check = fc.asyncProperty(
    fc.constantFrom('openai.responses', 'openai.chat', 'anthropic.messages'),
    fc.array(fc.constantFrom('user', 'assistant', 'result', 'reasoning', 'call'), { minLength: 1, maxLength: 16 }),
    fc.constantFrom('', '  ', 'resp_previous'),
    async (protocol, events, previous) => {
      // Accumulate the turn in chronological order, independently of the tail scan.
      let pending = false
      const responses = protocol === 'openai.responses'
      const items = events.map((event, i) => {
        if (event === 'user') return { role: 'user', content: 'next' }
        pending = event === 'result'
        if (!pending) {
          if (responses && event === 'reasoning') return { type: 'reasoning', summary: [] }
          if (responses && event === 'call') return { type: 'function_call', name: 'run', call_id: 'fc' + i }
          return { role: 'assistant', content: 'done' }
        }
        if (responses) return { type: 'function_call_output', call_id: 'fc' + i, output: 'ok' }
        if (protocol === 'openai.chat') return { role: 'tool', tool_call_id: 'fc' + i, content: 'ok' }
        return { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'fc' + i, content: 'ok' }] }
      })
      const body = responses ? { input: items, previous_response_id: previous } : { messages: items, max_tokens: 16 }
      const result = await infer(f, protocol, { ...body, stream: false }, { schedulerRuntime })
      const expected = pending || (responses && previous.trim().length > 0)
      assert.deepEqual(seen.splice(0), [expected])
      // The scheduler sees the turn before HTTP checks the complete history.
      if (responses && previous) {
        assert.equal(result.status, 400)
        assert.equal(result.payload.error.code, 'siwc_unsupported_capability')
        assert.equal(result.payload.error.param, 'previous_response_id')
        assert.equal(result.logBag.failure_diagnostics, null)
      } else {
        assert.equal(result.status, 200)
        assert.equal(result.logBag.failure_diagnostics.scheduler.toolContinuation, expected)
      }
    },
  )
  await fc.assert(check, {
    seed: 1930301,
    numRuns: 128,
    examples: [
      ['openai.responses', ['result'], ''],
      ['openai.responses', ['user'], '  '],
      ['openai.responses', ['result', 'reasoning', 'user'], '  '],
      ['openai.responses', ['result', 'call'], 'resp_previous'],
      ['openai.chat', ['result', 'assistant', 'user'], ''],
      ['anthropic.messages', ['assistant', 'result', 'user'], ''],
    ],
  })
})

test('d7f2f0337 a local SIWC interrupt resumes input only on its own connection', { timeout: 30000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const history = []
  let step
  const upstream = await listenSiwcWireProvider(t, f, () => {
    if (!step) return [completion('finished')]
    const { id, tool } = step
    return [
      { type: 'response.created', response: { id, status: 'in_progress' } },
      tool
        ? {
            type: 'response.output_item.done',
            output_index: 0,
            item: { type: 'function_call', name: 'discard', call_id: id, arguments: '{}' },
          }
        : { type: 'response.output_text.delta', delta: 'discard' },
    ]
  })
  const schedulerRuntime = createMockSchedulerRuntime({
    projectRoot: f.root,
    onRelease: ({ payload }) => history.push(payload.outcome),
  })
  const host = await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', schedulerRuntime })
  const input = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
  const check = fc.asyncProperty(
    fc.array(fc.boolean(), { minLength: 1, maxLength: 3 }),
    fc.constantFrom('response_id', 'previous_response_id', 'both', 'implicit'),
    fc.boolean(),
    fc.uuid(),
    async (tools, target, duplicate, seed) => {
      const client = await wireClient(host)
      const other = await wireClient(host)
      const messages = on(client, 'message', { signal: AbortSignal.timeout(6000) })
      const next = async () => JSON.parse((await messages.next()).value[0])
      const offset = upstream.requests.length
      const past = history.length
      const turns = []
      let previous
      try {
        const create = (i) => {
          step = i < tools.length ? { id: 'active_' + i, tool: tools[i] } : null
          turns.push(input(step ? seed + '-' + i : 'continue'))
          client.send(JSON.stringify({ type: 'response.create', model, input: turns.slice(-1), previous_response_id: previous }))
        }
        create(0)
        for (const [i, tool] of tools.entries()) {
          const id = 'active_' + i
          assert.equal((await next()).response.id, id)
          assert.equal((await next()).type, tool ? 'response.output_item.done' : 'response.output_text.delta')
          const frame = { type: 'response.interrupt', mode: 'discard_partial_items' }
          if (target === 'both') Object.assign(frame, { response_id: 'wrong', previous_response_id: id })
          else if (target !== 'implicit') frame[target] = id
          client.send(JSON.stringify(frame))
          if (duplicate) client.send(JSON.stringify(frame))
          // Queue the next request immediately. Losing the interrupted input
          // now produces an observable error instead of an idle connection.
          previous = id
          create(i + 1)
          assert.equal((await next()).type, 'response.interrupt.accepted')
          const tail = [await next()]
          if (duplicate) tail.push(await next())
          assert.equal(tail.filter((x) => x.type === 'response.interrupt.accepted').length, Number(duplicate))
          const [end] = tail.filter((x) => x.type === 'response.incomplete')
          assert.deepEqual(end?.response, { id, status: 'incomplete', incomplete_details: { reason: 'interrupted' }, output: [] })
        }
        assert.equal((await next()).type, 'response.completed')
        const [outside] = await wsTurn(other, { model, input: turns.slice(-1), previous_response_id: previous })
        assert.equal(outside.error?.code, 'previous_response_not_found')
        const sent = upstream.requests.slice(offset)
        assert.deepEqual(sent.map((r) => r.wire.input), turns.map((_, i) => turns.slice(0, i + 1)))
        assert.ok(sent.every((r) => !r.wire.previous_response_id))
        assert.equal(history.slice(past).filter((value) => value === 'aborted').length, tools.length)
      } finally {
        await messages.return()
        other.terminate()
        client.terminate()
      }
    },
  )
  const key = '33333333-3333-4333-8333-333333333333'
  await fc.assert(check, {
    seed: 1930401,
    numRuns: 16,
    examples: [
      [[false], 'response_id', false, key],
      [[true, false, true], 'both', true, key],
      [[true], 'implicit', false, key],
      [[false, true], 'previous_response_id', true, key],
    ],
  })
})

test('native and SIWC effort updates follow the current credential and refreshed model catalog', async (t) => {
  const f = fixture(t)
  const { id } = f.vm
  const flag = 'supports_reasoning_effort_updates'
  const source = { ...listedModel(model), [flag]: true }
  const account = readCodexAccounts(f.root, id)[0]
  saveNativePersistentCatalog(f.root, id, account.access_token, [
    { id: model, catalog: sanitizeCodexCatalogMetadata(source) },
  ])
  const menu = () => codexClientCatalog({ data: [{ id: model, family: 'codex' }] }, {
    slots: [{ ...listVms(f.root)[0], nativePersistentModels: nativePersistentModels(f.root, id) }],
    clientVersion: '0.177.3',
  }).models[0]
  assert.equal(menu()[flag], true)
  assert.ok(!menu().supported_reasoning_levels.some((l) => l.effort === 'persistent'))
  writeCodexAccounts(f.root, id, [{ ...account, access_token: 'replacement' }])
  assert.equal(menu()[flag], false)
  f.setCatalog(() => jsonResponse({ models: [source] }))
  await f.bind()
  assert.equal(menu()[flag], true)
  f.setCatalog(() => jsonResponse({ models: [{ ...source, [flag]: false }] }))
  await f.siwc.refreshModels(id)
  assert.equal(menu()[flag], false)
})

test('SIWC renewal is shared within a binding, never across a rebind', { timeout: 5000 }, async (t) => {
  const f = fixture(t)
  const { id } = f.vm
  await f.bind()
  const started = Promise.withResolvers()
  const old = Promise.withResolvers()
  const fresh = Promise.withResolvers()
  const freshStarted = Promise.withResolvers()
  f.setRefresh(() => { started.resolve(); return old.promise })
  f.addTime(58 * 60_000)
  const first = f.siwc.renew(id)
  await started.promise
  await f.bind()
  const rebound = f.siwc.read(id)
  f.setRefresh(() => { freshStarted.resolve(); return fresh.promise })
  f.addTime(61 * 60_000)
  const second = f.siwc.renew(id)
  try {
    assert.notEqual(first, second)
    await freshStarted.promise
    assert.equal(renewalHits(f).length, 2)
    old.resolve(jsonResponse({ error: 'invalid_grant' }, 400))
    await first
    assert.equal(f.siwc.renew(id), second)
    assert.equal(f.siwc.read(id).state, 'refresh_pending')
  } finally {
    old.resolve(jsonResponse({ error: 'invalid_grant' }, 400))
    fresh.resolve(jsonResponse({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, scope }))
    await Promise.all([first, second])
  }
  assert.equal(f.siwc.read(id).revision, rebound.revision)
  assert.equal(f.siwc.read(id).access_token, 'new-access')
  assert.equal(f.siwc.view(id).status, 'ready')
})

test('switching off SIWC during renewal preserves a rotated grant without re-enabling the slot', async (t) => {
  const f = fixture(t)
  const { id } = f.vm
  await f.bind()
  const started = Promise.withResolvers()
  const reply = Promise.withResolvers()
  f.setRefresh(() => { started.resolve(); return reply.promise })
  f.addTime(61 * 60_000)
  const pending = f.siwc.access(id)
  await started.promise
  await f.siwc.setEnabled(id, false)
  reply.resolve(jsonResponse({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, scope }))
  await assert.rejects(pending, { code: 'siwc_reauth_required' })
  assert.equal(f.siwc.view(id).enabled, false)
  assert.equal(f.siwc.read(id).refresh_token, 'new-refresh')
  await f.siwc.setEnabled(id, true)
  assert.equal((await f.siwc.access(id)).access_token, 'new-access')
  assert.equal(renewalHits(f).length, 1)
})

test('rebinding clears a failed SIWC grant in scheduler and panel without resetting other account restrictions', async (t) => {
  const f = fixture(t)
  const { id } = f.vm
  const observed = []
  f.siwc.onBindingChanged = (_, view) => observed.push(view.status)
  await f.bind()
  f.addTime(58 * 60_000)
  f.setRefresh(() => jsonResponse({ error: 'invalid_grant' }, 400))
  await f.siwc.renew(id)
  assert.equal(observed.at(-1), 'reauth_required')
  const stale = f.siwc.read(id)
  const context = captureOpenaiAuth(f.root, id)
  recordOpenaiAuthResult(context, { status: 401, source: 'inference' })
  const nativeBlock = readOpenaiAuthBlock(f.root, id)
  assert.ok(nativeBlock)
  const hold = holdOpenAIAccount(id, { reason: 'siwc_rate_limited', until: Date.now() + 120_000 })
  await f.bind()
  await f.siwc.rejectAccess(id, stale)
  const binding = listVms(f.root)[0].codex_siwc
  assert.equal(observed.at(-1), 'ready')
  assert.equal(binding.status, 'ready')
  assert.equal(binding.last_refresh_error, undefined)
  assert.equal(f.siwc.read(id).access_rejected, false)
  assert.deepEqual(readOpenaiAuthBlock(f.root, id), nativeBlock)
  assert.deepEqual(openAIAccountHold(id), hold)
})

test('SIWC keeps the active effort across Astra model switches, compaction, tool results and branches', {
  timeout: 10000,
}, async (t) => {
  const newer = 'gpt-6.3-astra'
  const older = 'gpt-6.2-astra'
  const f = fixture(t)
  const update = (effort) => ({ type: 'configuration_update', reasoning: { effort } })
  const message = (content) => ({ type: 'message', role: 'user', content })
  const compact = { type: 'compaction', encrypted_content: 'compacted-history' }
  const task = { type: 'function_call', name: 'lookup', call_id: 'fc_test', arguments: '{}' }
  const result = { type: 'function_call_output', call_id: task.call_id, output: 'tool result' }
  f.setCatalog(() => jsonResponse({ models: [
    { ...persistentModel(newer), supports_reasoning_effort_updates: true },
    { ...listedModel(older), supports_reasoning_effort_updates: true,
      supported_reasoning_levels: [{ effort: 'high' }, { effort: 'max' }] },
  ] }))
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (wire, i) => {
    const end = completion('switch_' + i)
    end.response.model = wire.model
    if (i === 1) end.response.output = [task]
    return [end]
  })
  const logs = []
  const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', logs }))
  async function send(body, effort) {
    const event = (await wsTurn(client, body)).at(-1)
    assert.equal(event.type, 'response.completed', JSON.stringify(event))
    const { wire } = upstream.requests.at(-1)
    assert.equal(wire.model, body.model)
    assert.equal(wire.reasoning.effort, effort)
    assert.ok(wire.input.every((item) => item.type !== 'configuration_update'))
    assert.equal(logs.at(-1).actual_reasoning_effort, effort)
    assert.equal(logs.at(-1).reasoning_effort, effort === 'disabled' ? 'persistent' : effort)
    return wire
  }
  try {
    await send({
      model: newer, prompt_cache_key: 'stable', reasoning: { effort: 'xhigh', context: 'all_turns' },
      input: [compact, update('disabled'), message('begin')],
    }, 'disabled')
    const down = await send({
      model: older, previous_response_id: 'switch_1', input: [result, update('max'), update(' ')],
    }, 'max')
    assert.equal(down.previous_response_id, undefined)
    assert.deepEqual(down.input, [compact, message('begin'), task, result])
    const plain = await send({ model: older, previous_response_id: 'switch_2', input: 'follow-up' }, 'max')
    assert.equal(plain.previous_response_id, 'switch_2')
    const invalid = await wsTurn(client, { model: older, previous_response_id: 'switch_3', input: [update('disabled')] })
    assert.equal(invalid.at(-1).error.code, 'model_persistent_unavailable')
    assert.equal(upstream.requests.length, 3)
    const back = await send({
      model: newer, previous_response_id: 'switch_3', input: [update('disabled'), message('resume')],
    }, 'disabled')
    assert.equal(back.previous_response_id, undefined)
    assert.equal(back.reasoning.context, 'all_turns')
    assert.deepEqual(back.input[0], compact)
    const branch = await send({ model: newer, previous_response_id: 'switch_1', input: [result] }, 'disabled')
    assert.equal(branch.previous_response_id, undefined)
    assert.deepEqual(branch.input, down.input)
    assert.ok(upstream.requests.every(({ wire }) => wire.prompt_cache_key === down.prompt_cache_key))
    assert.equal(upstream.requests.length, 5)
  } finally {
    client.terminate()
  }
})

test('native OAuth forwards the complete cross-model timeline and checks Persistent on the last update', async (t) => {
  const f = fixture(t)
  const older = 'gpt-6.2-astra'
  const account = readCodexAccounts(f.root, f.vm.id)[0]
  saveNativePersistentCatalog(f.root, f.vm.id, account.access_token, [
    { id: older, catalog: sanitizeCodexCatalogMetadata({ ...listedModel(older), supports_reasoning_effort_updates: true }) },
  ])
  const input = [
    { type: 'configuration_update', reasoning: { effort: 'disabled' } },
    { type: 'message', role: 'user', content: 'prior task' },
    { type: 'configuration_update', reasoning: { effort: 'high' } },
  ]
  const sent = []
  const native = async ({ envelope }) => {
    sent.push(envelope.body.input)
    return { ok: true, status: 200, body: { ...completion().response, model: older } }
  }
  const body = { model: older, stream: false, input }
  const ok = await infer(f, 'openai.responses', body, { native })
  assert.equal(ok.status, 200, JSON.stringify(ok.payload))
  assert.equal(ok.logBag.actual_reasoning_effort, 'high')
  assert.deepEqual(sent, [input])
  const denied = await infer(f, 'openai.responses', { ...body, input: [...input, input[0]] }, { native })
  assert.equal(denied.payload.error.code, 'model_persistent_unavailable')
  assert.equal(sent.length, 1)
})

test('Rust scheduler inventory switches credential readiness immediately on SIWC rejection, rebind and disable', {
  skip: !process.env.KIN_SCHEDULER_BIN, timeout: 15000,
}, async (t) => {
  const f = fixture(t)
  const { id } = f.vm
  await f.bind()
  const rt = rustScheduler(f)
  f.siwc.onBindingChanged = (slot, binding) => rt.updateSiwcBinding(slot, binding)
  const checkInventory = async (ready) => {
    const current = rt.inventoryVms.find((vm) => vm.id === id)
    const panel = listVms(f.root).find((vm) => vm.id === id)
    for (const key of ['has_token', 'has_refresh', 'expires_at', 'auth_block', 'schedulable']) {
      assert.deepEqual(current[key], panel[key], key)
    }
    assert.equal(current.codex_siwc.status, panel.codex_siwc.status)
    const selection = await rt.explainDispatch({
      model, protocol: 'openai.responses', nodeTypes: ['codex_vm'], apiKeyKind: 'master',
    })
    assert.equal(selection.selected_node?.node_id === id, ready)
  }
  try {
    await rt.start({ waitMs: 5000, startLoops: false })
    f.addTime(58 * 60_000)
    f.setRefresh(() => jsonResponse({ error: 'invalid_grant' }, 400))
    await f.siwc.renew(id)
    await checkInventory(false)
    await f.bind()
    await checkInventory(true)
    recordOpenaiAuthResult(captureOpenaiAuth(f.root, id), { status: 401, source: 'inference' })
    await f.siwc.setEnabled(id, false)
    await checkInventory(false)
    assert.ok(rt.inventoryVms[0].auth_block)
    await f.siwc.setEnabled(id, true)
    await checkInventory(true)
    assert.equal(rt.inventoryVms[0].auth_block, null)
  } finally {
    await rt.shutdown({ drain: false, stopProcess: true })
  }
})

const fastestPolicy = { fast_only: 'fast', ultrafast_capable: 'ultrafast' }

function speedCatalog(tiers, persistent = true) {
  return { ...(persistent ? persistentModel() : listedModel(model)), service_tiers: tiers.map((id) => ({ id, name: id })) }
}

test('key speed overrides the input tier, skips unrelated keys and keeps the persistent envelope', async (t) => {
  const f = fixture(t)
  f.setCatalog(() => jsonResponse({ models: [speedCatalog(['priority'])] }))
  await f.bind()
  const key = { id: 'key-speed', openai_speed_policy: fastestPolicy }
  const body = { input: 'task', stream: false, reasoning: { effort: 'disabled' } }
  for (const service_tier of ['default', 'flex', 'ultrafast', null]) {
    const out = await infer(f, 'openai.responses', { ...body, service_tier }, { key })
    assert.equal(out.status, 200, JSON.stringify(out.payload))
    const sent = JSON.parse(f.hits.filter(h => h.url.endsWith('/responses')).at(-1).init.body)
    assert.equal(sent.service_tier, 'priority')
    assert.equal(sent.reasoning.effort, 'disabled')
    assert.equal(out.logBag.openai_speed_trace.client, service_tier)
    assert.equal(out.logBag.subscription_billing_tier, 'fast')
  }
  for (const other of [{ id: 'plain' }, { ...key, category: 'api' }]) {
    const out = await infer(f, 'openai.responses', body, { key: other })
    assert.equal(out.status, 200, JSON.stringify(out.payload))
    assert.equal(out.logBag.openai_speed_trace, undefined)
    assert.equal(JSON.parse(f.hits.at(-1).init.body).service_tier, undefined)
  }
})

test('key speed prioritizes eligible accounts and never combines speed and persistent from different accounts', async (t) => {
  const f = fixture(t)
  f.setCatalog(id => jsonResponse({ models: [id === 'z-ultra'
    ? speedCatalog(['priority', 'ultrafast'], false) : speedCatalog(['priority'])] }))
  await f.bind()
  slot(f.root, 'z-ultra')
  await f.bind('z-ultra')
  const key = { id: 'key-speed', openai_speed_policy: fastestPolicy }
  const run = partial => infer(f, 'openai.responses', { input: 'test', stream: false, ...partial }, { key, pin: null })
  const ordinary = await run({ model: model + '-fast' })
  assert.equal(ordinary.status, 200, JSON.stringify(ordinary.payload))
  assert.equal(ordinary.logBag.vm_id, 'z-ultra')
  assert.equal(JSON.parse(f.hits.at(-1).init.body).service_tier, 'ultrafast')
  const sdk = { reasoning: { experimental: { persistent: { deadline: '24h' } } }, tools: [{ type: 'clock' }] }
  const result = await run(sdk)
  assert.equal(result.status, 200, JSON.stringify(result.payload))
  assert.equal(result.logBag.vm_id, f.vm.id)
  assert.equal(result.logBag.openai_speed_trace.fallback, 'no_eligible_slot')
  const sent = JSON.parse(f.hits.at(-1).init.body)
  assert.equal(sent.service_tier, 'priority')
  assert.deepEqual(sent.reasoning, sdk.reasoning)
  assert.deepEqual(sent.tools, sdk.tools)
  const limited = await infer(f, 'openai.responses', { input: 'task', stream: false },
    { pin: null, key: { ...key, group_type: 'openai', allowed_vms: [f.vm.id] } })
  assert.equal(limited.logBag.openai_speed_trace.target, 'priority')
  assert.equal(limited.logBag.vm_id, f.vm.id)
})

test('key speed descends only after capacity failures and clears the explicit tier on standard fallback', async (t) => {
  const f = fixture(t)
  f.setCatalog(() => jsonResponse({ models: [speedCatalog(['priority', 'ultrafast'])] }))
  await f.bind()
  const key = { id: 'capacity', openai_speed_policy: fastestPolicy }
  const rt = createMockSchedulerRuntime({ projectRoot: f.root })
  const acquire = rt.acquireNode.bind(rt)
  const tiers = []
  rt.acquireNode = (params, ...rest) => {
    tiers.push(params.serviceTier)
    if (params.serviceTier) throw new SchedulerApiError({ status: 503, code: 'pool_exhausted' })
    return acquire(params, ...rest)
  }
  const result = await infer(f, 'openai.responses', { input: 'test', stream: false, service_tier: 'priority' },
    { key, schedulerRuntime: rt })
  assert.equal(result.status, 200, JSON.stringify(result.payload))
  assert.deepEqual(tiers, ['ultrafast', 'priority', null])
  assert.equal(result.logBag.openai_speed_trace.fallback, 'capacity')
  assert.equal(JSON.parse(f.hits.at(-1).init.body).service_tier, undefined)
  assert.equal(f.hits.filter(h => h.url.endsWith('/responses')).length, 1)
})

test('key speed uses credential-bound OAuth tiers for regular and persistent requests', async (t) => {
  const f = fixture(t)
  const account = readCodexAccounts(f.root, f.vm.id)[0]
  const seen = []
  for (const persistent of [false, true]) {
    saveNativePersistentCatalog(f.root, f.vm.id, account.access_token, [
      { id: model, catalog: sanitizeCodexCatalogMetadata(speedCatalog(['priority'], persistent)) },
    ])
    const out = await infer(f, 'openai.responses', {
      input: 'test', stream: false, ...(persistent && { reasoning: { effort: 'disabled' } }),
    }, {
      key: { id: 'native', openai_speed_policy: fastestPolicy },
      native: async ({ envelope }) => {
        seen.push(envelope.body)
        return { ok: true, status: 200, body: completion().response }
      },
    })
    assert.equal(out.status, 200, JSON.stringify(out.payload))
    assert.equal(seen.at(-1).service_tier, 'priority')
  }
  assert.equal(seen.at(-1).reasoning.effort, 'disabled')
})

test('GPT-6.3 Astra Persistent sends priority on both SIWC WebSocket turns and records the separate echo', { timeout: 10000 }, async (t) => {
  const astra = 'gpt-6.3-astra'
  const f = fixture(t, {}, { catalogModel: astra })
  f.setCatalog(() => jsonResponse({ models: [{ ...persistentModel(astra), service_tiers: [{ id: 'priority', name: 'Fast' }] }] }))
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_, i) => {
    const end = completion('resp_astra_fast_' + i)
    Object.assign(end.response, { model: astra, service_tier: 'default' })
    return [end]
  })
  const logs = []
  const client = await wireClient(await listenGateway(t, f, {
    logs, upstreamTransport: 'prefer_websocket',
    managedKey: { id: 'ws-astra', openai_speed_policy: fastestPolicy },
    apiKeyStore: { acquire: () => ({ ok: true }), release() {}, recordUsage() {} },
  }))
  try {
    const first = (await wsTurn(client, { model: astra, input: 'start', reasoning: { effort: 'disabled' } })).at(-1)
    assert.equal(first.type, 'response.completed', JSON.stringify(first))
    const next = (await wsTurn(client, { model: astra, previous_response_id: first.response.id, input: 'continue' })).at(-1)
    assert.equal(next.type, 'response.completed', JSON.stringify(next))
    assert.deepEqual(upstream.requests.map(({ wire }) => [wire.model, wire.service_tier, wire.reasoning?.effort]),
      [[astra, 'priority', 'disabled'], [astra, 'priority', 'disabled']])
    assert.equal(upstream.requests[1].wire.previous_response_id, first.response.id)
    assert.equal(logs.length, 2)
    for (const log of logs) {
      assert.equal(log.reasoning_effort, 'persistent')
      assert.equal(log.openai_speed_trace.sent, 'priority')
      assert.equal(log.completed_billing_tier, 'default')
      assert.equal(log.subscription_billing_tier, 'fast')
      assert.equal(log.subscription_allowance_multiplier, 2)
    }
  } finally { client.terminate() }
})

test('oversized SIWC history keeps the live parent for 100 Fast tool turns without retaining a partial replay', { timeout: 60000 }, async (t) => {
  const astra = 'gpt-6.3-astra'
  const f = fixture(t, {}, { catalogModel: astra })
  f.setCatalog(() => jsonResponse({ models: [{ ...persistentModel(astra), service_tiers: [{ id: 'priority', name: 'Fast' }] }] }))
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_, i) => {
    const end = completion('resp_large_' + i)
    end.response.model = astra
    end.response.output = [{ type: 'function_call', name: 'read', arguments: '{}', call_id: 'fc_' + i }]
    return [end]
  })
  const logs = []
  const key = { id: 'large-fast', openai_speed_policy: fastestPolicy }
  const host = await listenGateway(t, f, {
    logs, upstreamTransport: 'prefer_websocket', maxBodyBytes: 16 * 1024 * 1024, managedKey: key,
    apiKeyStore: { acquire: () => ({ ok: true }), release() {}, recordUsage() {} },
  })
  const client = await wireClient(host)
  const other = await wireClient(host)
  const base = { model: astra, prompt_cache_key: 'stable' }
  const follow = (i) => ({ ...base, previous_response_id: 'resp_large_' + i,
    input: [{ type: 'function_call_output', call_id: 'fc_' + i, output: 'ok' }] })
  try {
    const first = await wsTurn(client, {
      ...base, reasoning: { effort: 'high' }, tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }],
      input: [{ type: 'configuration_update', reasoning: { effort: 'disabled' } },
        { type: 'message', role: 'user', content: 'a'.repeat(9 * 1024 * 1024) }],
    })
    assert.equal(first.at(-1).type, 'response.completed')
    assert.equal((await wsTurn(other, follow(1)))[0].error.code, 'previous_response_not_found')
    for (let i = 1; i <= 100; ++i) {
      const body = follow(i)
      const terminal = (await wsTurn(client, body)).at(-1)
      assert.equal(terminal.type, 'response.completed', JSON.stringify(terminal))
      const { wire } = upstream.requests.at(-1)
      assert.equal(wire.previous_response_id, body.previous_response_id)
      assert.deepEqual(wire.input, body.input)
      assert.equal(wire.service_tier, 'priority')
      assert.equal(wire.reasoning.effort, 'disabled')
      const transport = logs.at(-1).failure_diagnostics.transport
      assert.equal(transport.snapshotExceeded, true)
      assert.equal(transport.inputMode, 'incremental')
      assert.equal(transport.connectionReused, true)
      assert.ok(transport.inputBytes < 128)
    }
    assert.equal((await wsTurn(client, follow(100)))[0].error.code, 'previous_response_not_found')
    assert.equal((await wsTurn(client, { ...follow(101), stream_id: 'other' }))[0].error.code, 'previous_response_not_found')
    key.id = 'other-key'
    assert.equal((await wsTurn(client, follow(101)))[0].error.code, 'previous_response_not_found')
    key.id = 'large-fast'
    const saved = f.siwc.read(f.vm.id)
    writeCodexSiwc(f.root, f.vm.id, { ...saved, access_token: 'rotated-access' })
    assert.equal((await wsTurn(client, follow(101)))[0].error.code, 'previous_response_not_found')
    assert.equal(upstream.upgrades.length, 1)
    assert.equal(upstream.requests.length, 101)
  } finally { client.terminate(); other.terminate() }
})

test('the rolling SIWC prefix survives a live-only turn and never drops a revised transcript', { timeout: 30000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_, i) => [completion('large_prefix_' + i)])
  const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', maxBodyBytes: 16 * 1024 * 1024 }))
  const user = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
  try {
    const big = user('z'.repeat(9 * 1024 * 1024))
    const first = (await wsTurn(client, { model, input: [big] })).at(-1).response
    const delta = user('continue')
    const second = (await wsTurn(client, { model, previous_response_id: first.id, input: [delta] })).at(-1).response
    const full = [big, ...first.output, delta, ...second.output, user('next')]
    const third = (await wsTurn(client, { model, input: full })).at(-1).response
    assert.equal(upstream.requests[2].wire.previous_response_id, second.id)
    assert.deepEqual(upstream.requests[2].wire.input, [user('next')])
    const revised = [user('revision'), ...full.slice(1), ...third.output, user('last')]
    await wsTurn(client, { model, input: revised })
    assert.equal(upstream.requests[3].wire.previous_response_id, undefined)
    assert.deepEqual(upstream.requests[3].wire.input, revised)
    assert.equal(upstream.upgrades.length, 1)
  } finally { client.terminate() }
})

test('oversized SIWC continuation never resends a delta as full history after upstream state loss', { timeout: 30000 }, async (t) => {
  const f = fixture(t)
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_, i) => i === 1 ? [completion('big_parent')] :
    [{ type: 'error', status: 400, error: { code: 'previous_response_not_found' } }])
  const client = await wireClient(await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', maxBodyBytes: 16 * 1024 * 1024 }))
  try {
    const first = await wsTurn(client, { model, input: 'a'.repeat(9 * 1024 * 1024) })
    assert.equal(first.at(-1).type, 'response.completed')
    const next = await wsTurn(client, { model, previous_response_id: 'big_parent', input: 'continue' })
    assert.equal(next.at(-1).error.code, 'previous_response_not_found')
    assert.equal(upstream.requests.length, 2)
    assert.equal(upstream.requests[1].wire.previous_response_id, 'big_parent')
  } finally { client.terminate() }
})

test('key speed applies on WebSocket prewarm, generation, and the next turn after policy changes', { timeout: 10000 }, async (t) => {
  const f = fixture(t)
  f.setCatalog(() => jsonResponse({ models: [speedCatalog(['priority', 'ultrafast'])] }))
  await f.bind()
  const upstream = await listenSiwcWireProvider(t, f, (_, i) => [completion('resp_speed_key_' + i)])
  const key = { id: 'ws-speed', openai_speed_policy: fastestPolicy }
  const host = await listenGateway(t, f, { upstreamTransport: 'prefer_websocket', managedKey: key,
    apiKeyStore: { acquire: () => ({ ok: true }), release() {}, recordUsage() {} } })
  const client = await wireClient(host)
  try {
    const reasoning = { effort: 'disabled' }
    const warm = (await wsTurn(client, { model, input: 'warm', generate: false, reasoning })).at(-1)
    assert.equal(warm.type, 'response.completed', JSON.stringify(warm))
    const turn = (await wsTurn(client, { model, previous_response_id: warm.response.id, input: 'task' })).at(-1)
    assert.equal(turn.type, 'response.completed', JSON.stringify(turn))
    key.openai_speed_policy = { fast_only: 'inherit', ultrafast_capable: 'fast' }
    const next = (await wsTurn(client, { model, previous_response_id: turn.response.id, input: 'continue' })).at(-1)
    assert.equal(next.type, 'response.completed', JSON.stringify(next))
    assert.deepEqual(upstream.requests.map(({ wire }) => [wire.service_tier, wire.reasoning?.effort]),
      [['ultrafast', 'disabled'], ['priority', 'disabled']])
  } finally { client.terminate() }
})

test('key speed failover changes tier before sending on a compatible persistent account', async (t) => {
  const f = fixture(t)
  f.setCatalog(id => jsonResponse({ models: [speedCatalog(id === f.vm.id ? ['priority', 'ultrafast'] : ['priority'])] }))
  await f.bind()
  for (const id of ['b-fast', 'c-forbidden']) {
    slot(f.root, id)
    await f.bind(id)
  }
  const seen = []
  f.setInference((wire, id) => {
    seen.push([id, wire.service_tier, wire.reasoning.effort])
    return id === f.vm.id ? jsonResponse({ error: { code: 'server_is_overloaded', message: 'busy' } }, 503)
      : sse([completion('recovered')])
  })
  const key = { id: 'key-switch', group_type: 'openai', allowed_vms: [f.vm.id, 'b-fast'], openai_speed_policy: fastestPolicy }
  const result = await infer(f, 'openai.responses', {
    model, reasoning: { effort: 'disabled' }, input: 'test', stream: false,
  }, { pin: null, key })
  assert.equal(result.payload?.id, 'recovered', JSON.stringify(result.payload))
  assert.deepEqual(seen, [[f.vm.id, 'ultrafast', 'disabled'], ['b-fast', 'priority', 'disabled']])
  assert.equal(result.logBag.subscription_billing_tier, 'fast')
  assert.equal(result.logBag.openai_speed_trace.sent, 'priority')
})

test('key speed resolves separate groups and never accelerates an unsupported model', async (t) => {
  const f = fixture(t)
  let tiers = []
  f.setCatalog(() => jsonResponse({ models: [speedCatalog(tiers)] }))
  await f.bind()
  const check = async (policy, expected) => {
    const key = { id: 'select', openai_speed_policy: policy }
    const out = await infer(f, 'openai.chat', {
      messages: [{ role: 'user', content: 'hello' }], stream: false,
    }, { key })
    assert.equal(out.status, 200, JSON.stringify(out.payload))
    assert.equal(JSON.parse(f.hits.at(-1).init.body).service_tier, expected)
  }
  const ultraOnly = { fast_only: 'inherit', ultrafast_capable: 'ultrafast' }
  await check(fastestPolicy, undefined)
  tiers = ['priority']
  await f.siwc.refreshModels(f.vm.id)
  await check(ultraOnly, undefined)
  await check(fastestPolicy, 'priority')
  tiers = ['priority', 'ultrafast']
  await f.siwc.refreshModels(f.vm.id)
  await check(ultraOnly, 'ultrafast')
  await check({ fast_only: 'inherit', ultrafast_capable: 'fast' }, 'priority')
  await check({ fast_only: 'fast', ultrafast_capable: 'inherit' }, undefined)
})

test('Rust scheduler confines forced speed to key-scoped slots and rechecks the persistent profile', {
  skip: !process.env.KIN_SCHEDULER_BIN, timeout: 15000,
}, async (t) => {
  const f = fixture(t)
  f.setCatalog(id => jsonResponse({ models: [speedCatalog(id === f.vm.id ? ['priority'] : ['priority', 'ultrafast'])] }))
  await f.bind()
  for (const id of ['b-ultra', 'c-forbidden']) {
    slot(f.root, id)
    await f.bind(id)
  }
  const rt = rustScheduler(f)
  try {
    await rt.start({ waitMs: 5000, startLoops: false })
    const key = { id: 'key-speed-rust', group_type: 'openai', allowed_vms: [f.vm.id, 'b-ultra'],
      allowed_models: [model], openai_speed_policy: fastestPolicy }
    const input = { model, input: 'local', stream: false, reasoning: { effort: 'disabled' } }
    const out = await infer(f, 'openai.responses', input, { key, pin: null, schedulerRuntime: rt })
    assert.equal(out.status, 200, JSON.stringify(out.payload))
    assert.equal(out.logBag.vm_id, 'b-ultra')
    assert.equal(JSON.parse(f.hits.at(-1).init.body).service_tier, 'ultrafast')
    const pinned = await infer(f, 'openai.responses', input, {
      key: { ...key, allowed_vms: [f.vm.id] }, pin: 'c-forbidden', schedulerRuntime: rt,
    })
    assert.equal(pinned.status, 200, JSON.stringify(pinned.payload))
    assert.equal(pinned.logBag.vm_id, f.vm.id)
    assert.equal(JSON.parse(f.hits.at(-1).init.body).service_tier, 'priority')
  } finally {
    await rt.shutdown({ drain: false, stopProcess: true })
  }
})

test('native Persistent cannot use Fast from a different account even without a key override', async (t) => {
  const f = fixture(t)
  const other = slot(f.root, 'b-fast')
  for (const [vm, row] of [[f.vm, speedCatalog([])], [other, speedCatalog(['priority'], false)]]) {
    const [account] = readCodexAccounts(f.root, vm.id)
    saveNativePersistentCatalog(f.root, vm.id, account.access_token, [
      { id: model, catalog: sanitizeCodexCatalogMetadata(row) },
    ])
  }
  const input = { input: 'test', stream: false, reasoning: { effort: 'disabled' }, service_tier: 'priority' }
  const native = async () => assert.fail('an incompatible account must not receive the request')
  const result = await infer(f, 'openai.responses', input, { pin: null, native })
  assert.equal(result.status, 400, JSON.stringify(result.payload))
  assert.equal(result.payload.error.code, 'model_persistent_unavailable')
  const sent = []
  const fallback = await infer(f, 'openai.responses', input, {
    pin: null, key: { id: 'key-mixed', openai_speed_policy: fastestPolicy },
    native: async ({ envelope }) => {
      sent.push(envelope.body)
      return { ok: true, status: 200, body: completion().response }
    },
  })
  assert.equal(fallback.status, 200, JSON.stringify(fallback.payload))
  assert.equal(fallback.logBag.vm_id, f.vm.id)
  assert.deepEqual(sent.map((body) => [body.service_tier, body.reasoning.effort]), [[undefined, 'disabled']])
})

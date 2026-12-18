import test from 'node:test'
import fc from 'fast-check'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { CodexBrowserLoginService, parseCodexBrowserCallback } from '../../src/lib/oauth/codex-browser-login.mjs'
import {
  cancelCodexAuthSession,
  exchangeCodexAuthCode,
  generateCodexAuthUrl,
} from '../../src/lib/oauth/codex-oauth.mjs'
import { openaiIdentityFromOauthTokens } from '../../src/lib/oauth/openai-jwt.mjs'

function tokens(email = 'first@example.test', accountId = 'account-first') {
  const claims = { email, 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }
  const token = 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature'
  return { access_token: token, id_token: token, refresh_token: 'refresh-private', expires_at: '2030-01-01' }
}

async function until(predicate) {
  const deadline = Date.now() + 1500
  while (!predicate()) {
    if (Date.now() > deadline) throw Error('browser login did not settle')
    await sleep(2)
  }
}

function fixture(t, options = {}) {
  const vm = {
    id: 'vm-first',
    device_id: 'device-first',
    proxy: { id: 'px-first', host: 'bound-proxy.test', port: 1080 },
    codex: { ...(options.identity || {}) },
  }
  const closeController = new AbortController()
  const calls = {
    acquired: [],
    generated: [],
    exchanged: [],
    tokenExits: [],
    committed: [],
    bound: [],
    persisted: [],
    statuses: [],
    cancelled: [],
    navigationUpdates: [],
    navigations: [],
    protocol: [],
    replies: [],
  }
  let callbackHandler,
    rejectAcquire,
    callbackNumber = 0
  let current = vm
  let tokenIdentity = options.tokenIdentity
  const cdp = {
    on(event, handler) {
      assert.equal(event, 'Fetch.requestPaused')
      callbackHandler = handler
    },
    off(event, handler) {
      assert.equal(event, 'Fetch.requestPaused')
      assert.equal(handler, callbackHandler)
      callbackHandler = null
    },
    async send(method, params) {
      calls.protocol.push({ method, params })
      if (method === 'Fetch.enable') {
        if (options.enableError) throw Error('callback interception unavailable')
        calls.enabled = params
      }
      if (closeController.signal.aborted) throw Error('CDP session closed')
      if (method === 'Fetch.fulfillRequest') calls.replies.push(params)
      if (method === 'Fetch.disable') calls.disabled = true
    },
    async detach() {
      calls.detached = true
    },
  }
  const live = {
    vmId: vm.id,
    proxyUrl: 'socks5h://bound-proxy.test:1080',
    closeSignal: closeController.signal,
    persistable: true,
    page: {
      async createCDPSession() {
        calls.cdpCreated = (calls.cdpCreated || 0) + 1
        return cdp
      },
      async goto(url, navigationOptions) {
        calls.navigation = url
        calls.navigations.push({ url, options: navigationOptions })
        if (calls.navigations.length === 1 && options.initialGotoWait) await options.initialGotoWait
      },
    },
    stream: {
      sendNavigation() {
        calls.navigationUpdates.push(live.canReturnToAuthorization?.() || false)
      },
    },
  }
  let state = { status: 'closed', vm_id: vm.id }
  const manager = {
    async acquire(vmId, args) {
      calls.acquired.push({ vmId, ...args })
      state = { status: options.queued ? 'queued' : 'starting', vm_id: vmId }
      if (options.queued) return new Promise((_, reject) => (rejectAcquire = reject))
      return live
    },
    state() {
      return state
    },
    assertCurrent() {
      if (closeController.signal.aborted) throw Object.assign(Error('closed'), { code: 'oauth_cancelled' })
      if (options.proxyChanged?.()) throw Object.assign(Error('proxy changed'), { code: 'browser_proxy_changed' })
    },
    setStatus(_live, status, message, details = {}) {
      state = { purpose: 'oauth', status, message, ...details }
      calls.statuses.push(state)
    },
    async bindAccount(_live, accountId) {
      calls.bound.push(accountId)
    },
    async persist(_live) {
      if (options.persistError) throw Error('private storage failure')
      calls.persisted.push(true)
    },
    async cancel() {
      calls.queueCancelled = true
      rejectAcquire?.(Object.assign(Error('cancelled'), { code: 'oauth_cancelled' }))
    },
  }
  const service = new CodexBrowserLoginService({
    browserManager: manager,
    proxyPool: options.proxyPool,
    siwc: options.siwc,
    getVm: () => current,
    ...(options.tokenIdentity !== undefined ? { getAccountIdentity: () => tokenIdentity } : {}),
    ...(options.now ? { now: options.now } : {}),
    async commitCredentials(value) {
      calls.committed.push(value)
      const identity = openaiIdentityFromOauthTokens(value.account)
      if (options.tokenIdentity !== undefined) tokenIdentity = identity
      if (!options.tokenOnly) vm.codex = { email: identity.email, chatgpt_account_id: identity.chatgpt_account_id }
      if (options.commitWait) await options.commitWait
      return { vm: { id: vm.id, email: identity.email }, platform: 'openai' }
    },
    generateAuthUrl(args) {
      calls.generated.push(args)
      const result = generateCodexAuthUrl(args)
      if (options.shortExpiry) result.expires_at = Date.now() + 15
      calls.grant = result
      return result
    },
    async exchangeCode(args) {
      calls.exchanged.push(args)
      if (options.exchange) return options.exchange(args)
      return exchangeCodexAuthCode({
        ...args,
        exchange: async ({ proxyUrl }) => {
          calls.tokenExits.push(proxyUrl)
          return { ok: true, ...tokens() }
        },
      })
    },
    cancelAuthSession(id) {
      calls.cancelled.push(id)
      cancelCodexAuthSession(id)
    },
  })
  t.after(() => service.stop())
  return {
    service,
    live,
    vm,
    manager,
    calls,
    close: () => closeController.abort(),
    remove: () => (current = null),
    setTokenIdentity: (identity) => (tokenIdentity = identity),
    async waiting() {
      await until(() => callbackHandler && calls.navigation)
    },
    async callback(parameters = {}) {
      let url = parameters.url
      if (!url) {
        const authorize = new URL(new URL(calls.navigation).searchParams.get('authorize_url'))
        const callback = new URL('http://localhost:1455/auth/callback')
        callback.searchParams.set('code', parameters.code ?? 'private-code')
        callback.searchParams.set('state', parameters.state ?? authorize.searchParams.get('state'))
        url = callback.href
      }
      const requestId = `callback-${++callbackNumber}`
      await callbackHandler({
        requestId,
        request: { url },
      })
      return calls.replies
        .filter((reply) => reply.requestId === requestId)
        .map((reply) => ({
          status: reply.responseCode,
          contentType: reply.responseHeaders.find((header) => header.name === 'Content-Type')?.value,
          body: Buffer.from(reply.body, 'base64').toString('utf8'),
        }))
    },
  }
}

test('the SIWC browser intercepts the SIWC redirect and commits through its shared callback', async (t) => {
  const authUrl = 'https://auth.openai.com/api/accounts/authorize?state=attempt'
  const callbackUrl = 'http://127.0.0.1:1455/auth/callback?state=attempt&code=hello&client_id=oaiapp_example'
  const accepted = []
  const f = fixture(t, {
    siwc: {
      authorization(vmId, sessionId) {
        assert.equal(vmId, 'vm-first')
        assert.equal(sessionId, 'attempt')
        return { session_id: sessionId, auth_url: authUrl, expires_at: Date.now() + 10_000 }
      },
      async finish(vmId, sessionId, url, { assertCurrent }) {
        assertCurrent()
        accepted.push({ vmId, sessionId, url })
        return { enabled: true }
      },
    },
  })
  f.service.start(f.vm.id, { siwcSession: 'attempt' })
  await f.waiting()
  assert.equal(f.calls.navigation, authUrl)
  assert.equal(f.calls.enabled.patterns[0].urlPattern, 'http://127.0.0.1:1455/auth/callback')
  assert.equal((await f.callback({ url: callbackUrl }))[0].status, 200)
  await until(() => f.calls.detached)
  assert.deepEqual(accepted, [{ vmId: f.vm.id, sessionId: 'attempt', url: callbackUrl }])
  assert.equal(f.calls.exchanged.length, 0)
  assert.equal(f.calls.committed.length, 0)
  assert.equal(f.calls.statuses.at(-1).status, 'oauth_complete')
  assert.equal(f.calls.statuses.at(-1).siwc_session_id, 'attempt')
})

test('closing the SIWC browser waits for a received callback to save the binding', async (t) => {
  const { promise, resolve } = Promise.withResolvers()
  let saved = false
  const f = fixture(t, {
    siwc: {
      authorization(_vmId, sessionId) {
        return {
          session_id: sessionId,
          auth_url: 'https://auth.example.test/authorize',
          expires_at: Date.now() + 10_000,
        }
      },
      async finish(_vmId, _sessionId, _url, { assertCurrent }) {
        await promise
        assertCurrent()
        saved = true
      },
    },
  })
  f.service.start(f.vm.id, { siwcSession: 'attempt' })
  await f.waiting()
  const callback = f.callback({ url: 'http://127.0.0.1:1455/auth/callback?state=attempt&code=fixture' })
  const close = f.service.settleBeforeClose(f.vm.id)
  resolve()
  const [replies, authorization] = await Promise.all([callback, close])
  assert.equal(replies[0].status, 200)
  assert.equal(saved, true)
  assert.equal(authorization.status, 'oauth_complete')
  assert.equal(authorization.siwc_session_id, 'attempt')
})

test('closing a browser that is still waiting for authorization cancels it', async (t) => {
  const f = fixture(t)
  f.service.start(f.vm.id)
  await f.waiting()
  assert.equal(await f.service.settleBeforeClose(f.vm.id), undefined)
  assert.equal(f.service.jobs.size, 0)
  assert.equal(f.calls.cancelled.length, 1)
  assert.equal(f.calls.committed.length, 0)
})

test('browser callback accepts only the exact redirect with a present matching state and code', () => {
  const url = 'http://localhost:1455/auth/callback?code=private&state=expected'
  assert.equal(parseCodexBrowserCallback(url, 'expected'), url)
  for (const invalid of [
    url.replace('localhost', 'localhost.attacker.test'),
    url.replace(':1455', ':1456'),
    url.replace('/auth/callback', '/other'),
    url.replace('&state=expected', ''),
    url.replace('state=expected', 'state=other'),
    url + '#fragment',
    url.replace('code=private', 'code='),
  ]) {
    assert.throws(() => parseCodexBrowserCallback(invalid, 'expected'))
  }
  assert.throws(() => parseCodexBrowserCallback(url.replace('code=private', 'error=access_denied'), 'expected'), {
    code: 'oauth_authorization_denied',
  })
})

test('first login commits through the shared chain, binds the slot profile and retains the browser', async (t) => {
  const f = fixture(t)
  f.service.start(f.vm.id)
  await f.waiting()
  const replies = await f.callback()
  await until(() => !f.service.jobs.size)
  const status = f.calls.statuses.at(-1)
  assert.equal(status.status, 'oauth_complete', status.error)
  assert.equal(f.calls.committed.length, 1)
  assert.equal(f.calls.committed[0].vmId, f.vm.id)
  assert.deepEqual(f.calls.tokenExits, [f.live.proxyUrl])
  assert.deepEqual(f.calls.bound, ['account-first'])
  assert.equal(f.calls.persisted.length, 1)
  assert.equal(status.result.vm.id, f.vm.id)
  assert.match(status.message, /凭据已保存.*开机并完成.*开启调度/)
  assert.equal(replies[0].status, 200)
  assert.match(replies[0].body, /开机并完成.*开启调度/)
  assert.equal(f.live.closeSignal.aborted, false)
  assert.equal(f.calls.disabled, true)
  assert.equal(f.calls.detached, true)
})

test('disabling the bound proxy while the browser is open stops the callback before token exchange', async (t) => {
  const proxy = { id: 'px-first', enabled: true }
  const f = fixture(t, { proxyPool: { snapshot: () => ({ proxies: [proxy] }) } })
  f.service.start(f.vm.id)
  await f.waiting()
  proxy.enabled = false
  const [reply] = await f.callback()
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.statuses.at(-1).error, 'proxy_unavailable')
  assert.equal(reply.status, 400)
  assert.deepEqual(f.calls.tokenExits, [])
  assert.equal(f.calls.committed.length, 0)
})

test('OAuth intercepts only documents at the exact callback path and its query string', async (t) => {
  const f = fixture(t)
  f.service.start(f.vm.id)
  await f.waiting()
  assert.equal(f.calls.cdpCreated, 1)
  assert.deepEqual(f.calls.enabled, {
    patterns: [
      { urlPattern: 'http://localhost:1455/auth/callback', requestStage: 'Request', resourceType: 'Document' },
      { urlPattern: 'http://localhost:1455/auth/callback\\?*', requestStage: 'Request', resourceType: 'Document' },
    ],
  })
  await f.service.cancel(f.vm.id)
  assert.equal(f.calls.disabled, true)
  assert.equal(f.calls.detached, true)
})

test('callback interception failure prevents authorization navigation and releases the CDP session', async (t) => {
  const f = fixture(t, { enableError: true })
  f.service.start(f.vm.id)
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.navigations.length, 0)
  assert.equal(f.calls.committed.length, 0)
  assert.equal(f.calls.cancelled.length, 1)
  assert.equal(f.calls.detached, true)
  assert.equal(f.calls.statuses.at(-1).error, 'oauth_browser_failed')
})

test('a duplicate paused callback receives conflict while the first exchange commits once', async (t) => {
  let finish
  const pending = new Promise((resolve) => (finish = resolve))
  const f = fixture(t, { exchange: () => pending })
  f.service.start(f.vm.id)
  await f.waiting()
  const first = f.callback()
  await until(() => f.calls.exchanged.length)
  const duplicate = await f.callback()
  assert.equal(duplicate[0].status, 409)
  assert.equal(f.calls.exchanged.length, 1)
  finish(tokens())
  const reply = await first
  await until(() => !f.service.jobs.size)
  assert.equal(reply[0].status, 200)
  assert.equal(reply[0].contentType, 'text/html; charset=utf-8')
  assert.equal(f.calls.committed.length, 1)
})

test('returning from an email page reuses the original OpenAI authorization and callback session', async (t) => {
  const f = fixture(t)
  f.service.start(f.vm.id)
  await f.waiting()
  const original = f.calls.navigation
  const sessionId = f.calls.grant.session_id
  assert.equal(f.live.canReturnToAuthorization(), true)
  await f.live.page.goto('https://auth.openai.com/email-confirmation?token=fixture-mail')
  const statusesBefore = f.calls.statuses.length
  await f.live.returnToAuthorization()
  assert.equal(f.calls.navigation, original)
  assert.deepEqual(f.calls.navigations.at(-1).options, { waitUntil: 'domcontentloaded', timeout: 45_000 })
  assert.equal(f.calls.statuses.length, statusesBefore)
  assert.equal(f.calls.generated.length, 1)
  assert.equal(f.calls.acquired.length, 1)
  await f.callback()
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.exchanged[0].sessionId, sessionId)
  assert.equal(f.calls.committed.length, 1)
  assert.equal(f.live.returnToAuthorization, undefined)
  assert.equal(f.live.canReturnToAuthorization, undefined)
  assert.equal(f.live.authorizationInProgress, undefined)
  assert.deepEqual(f.calls.navigationUpdates, [true, false, false])
})

test('a callback that interrupts initial OpenAI navigation owns completion until its commit settles', async (t) => {
  let interruptNavigation, finishCommit
  const initialGotoWait = new Promise((_, reject) => {
    interruptNavigation = reject
  })
  const commitWait = new Promise((resolve) => {
    finishCommit = resolve
  })
  const f = fixture(t, { initialGotoWait, commitWait })
  f.service.start(f.vm.id)
  await f.waiting()
  const callback = f.callback()
  await until(() => f.calls.committed.length)
  assert.equal(f.live.authorizationInProgress(), true)
  interruptNavigation(Error('navigation interrupted by callback'))
  await sleep(5)
  assert.equal(f.service.jobs.size, 1)
  assert.equal(f.calls.cancelled.length, 0)
  assert.equal(
    f.calls.statuses.some((status) => status.status === 'error'),
    false,
  )
  finishCommit()
  await callback
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.statuses.at(-1).status, 'oauth_complete')
  assert.equal(f.calls.committed.length, 1)
  assert.equal(f.live.authorizationInProgress, undefined)
})

test('interrupted OpenAI navigation reports the real callback failure and still permits cancellation', async (t) => {
  let interruptNavigation, rejectExchange
  const initialGotoWait = new Promise((_, reject) => {
    interruptNavigation = reject
  })
  const exchangeWait = new Promise((_, reject) => {
    rejectExchange = reject
  })
  const f = fixture(t, { initialGotoWait, exchange: () => exchangeWait })
  f.service.start(f.vm.id)
  await f.waiting()
  const callback = f.callback()
  await until(() => f.calls.exchanged.length)
  interruptNavigation(Error('navigation interrupted by callback'))
  await sleep(5)
  assert.equal(f.calls.cancelled.length, 0)
  rejectExchange(Object.assign(Error('exchange failure'), { code: 'fixture_exchange_failed' }))
  await callback
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.statuses.at(-1).error, 'fixture_exchange_failed')
  assert.equal(f.calls.committed.length, 0)

  let interruptSecond, finishExchange
  const secondGoto = new Promise((_, reject) => {
    interruptSecond = reject
  })
  const secondExchange = new Promise((resolve) => {
    finishExchange = resolve
  })
  const cancelled = fixture(t, { initialGotoWait: secondGoto, exchange: () => secondExchange })
  cancelled.service.start(cancelled.vm.id)
  await cancelled.waiting()
  const lateCallback = cancelled.callback()
  await until(() => cancelled.calls.exchanged.length)
  interruptSecond(Error('navigation interrupted by callback'))
  const cancellation = cancelled.service.cancel(cancelled.vm.id)
  finishExchange(tokens())
  await Promise.all([lateCallback, cancellation])
  assert.equal(cancelled.calls.committed.length, 0)
  assert.equal(
    cancelled.calls.statuses.some((status) => status.status === 'error'),
    false,
  )
})

test('OpenAI return navigation failure leaves the authorization waiting and retryable', async (t) => {
  const f = fixture(t)
  f.service.start(f.vm.id)
  await f.waiting()
  const goto = f.live.page.goto
  f.live.page.goto = async () => {
    throw Error('fixture network error')
  }
  const previousStatus = f.calls.statuses.at(-1)
  await assert.rejects(f.live.returnToAuthorization(), /fixture network error/)
  assert.equal(f.calls.statuses.at(-1), previousStatus)
  assert.equal(f.live.canReturnToAuthorization(), true)
  f.live.page.goto = goto
  await f.live.returnToAuthorization()
  await f.callback()
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.generated.length, 1)
})

test('OpenAI return refuses a changed proxy or account and an expired or cancelled job', async (t) => {
  let changed = false
  let now = Date.now()
  const f = fixture(t, { proxyChanged: () => changed, now: () => now })
  f.service.start(f.vm.id)
  await f.waiting()
  const returnToAuthorization = f.live.returnToAuthorization
  changed = true
  await assert.rejects(returnToAuthorization(), { code: 'browser_proxy_changed' })
  changed = false
  f.vm.codex = { chatgpt_account_id: 'other-account', email: 'other@example.test' }
  await assert.rejects(returnToAuthorization(), { code: 'oauth_account_changed' })
  f.vm.codex = {}
  now = f.calls.grant.expires_at
  assert.equal(f.live.canReturnToAuthorization(), false)
  await assert.rejects(returnToAuthorization(), { code: 'oauth_return_unavailable' })
  now = Date.now()
  await f.service.cancel(f.vm.id)
  await assert.rejects(returnToAuthorization(), { code: 'oauth_cancelled' })
  assert.equal(f.calls.navigations.length, 1)
  assert.equal(f.live.returnToAuthorization, undefined)
})

test('OpenAI disables authorization return when exchange starts and does not replace a newer owner on cleanup', async (t) => {
  let finish
  const exchange = new Promise((resolve) => {
    finish = resolve
  })
  const f = fixture(t, { exchange: () => exchange })
  f.service.start(f.vm.id)
  await f.waiting()
  const returnToAuthorization = f.live.returnToAuthorization
  const callback = f.callback()
  await until(() => f.calls.exchanged.length)
  assert.equal(f.live.canReturnToAuthorization(), false)
  await assert.rejects(returnToAuthorization(), { code: 'oauth_return_unavailable' })
  const newerReturn = async () => {}
  const newerCapability = () => true
  const newerProgress = () => false
  f.live.returnToAuthorization = newerReturn
  f.live.canReturnToAuthorization = newerCapability
  f.live.authorizationInProgress = newerProgress
  finish(tokens())
  await callback
  await until(() => !f.service.jobs.size)
  assert.equal(f.live.returnToAuthorization, newerReturn)
  assert.equal(f.live.canReturnToAuthorization, newerCapability)
  assert.equal(f.live.authorizationInProgress, newerProgress)
  assert.deepEqual(f.calls.navigationUpdates, [true, false])
})

test('reauthorization verifies the existing identity before saving credentials', async (t) => {
  const f = fixture(t, { identity: { email: 'FIRST@example.test', chatgpt_account_id: 'account-first' } })
  f.service.start(f.vm.id)
  await f.waiting()
  await f.callback()
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.committed.length, 1)
  assert.equal(f.calls.acquired[0].retain, true)
  assert.equal(f.calls.generated[0].installationId, f.vm.device_id)
})

test('token identity supports old slots whose VM metadata has no account id', async (t) => {
  const f = fixture(t, {
    identity: { email: 'first@example.test' },
    tokenIdentity: { email: 'FIRST@example.test', chatgpt_account_id: 'account-first' },
    tokenOnly: true,
  })
  f.service.start(f.vm.id)
  await f.waiting()
  await f.callback()
  await until(() => !f.service.jobs.size)
  assert.equal(f.vm.codex.chatgpt_account_id, undefined)
  assert.equal(f.calls.committed.length, 1)
  assert.deepEqual(f.calls.bound, ['account-first'])
  assert.equal(f.calls.statuses.at(-1).status, 'oauth_complete')
})

test('token account id takes precedence over stale VM metadata for account verification', async (t) => {
  const f = fixture(t, {
    identity: { email: 'first@example.test', chatgpt_account_id: 'stale-metadata-account' },
    tokenIdentity: { email: 'first@example.test', accountId: 'current-token-account' },
    exchange: () => tokens('first@example.test', 'different-account'),
  })
  f.service.start(f.vm.id)
  await f.waiting()
  await f.callback()
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.committed.length, 0)
  assert.equal(f.calls.statuses.at(-1).error, 'oauth_account_mismatch')
})

test('changes to the token identity invalidate a pending login even when VM metadata is unchanged', async (t) => {
  const f = fixture(t, {
    identity: { email: 'first@example.test' },
    tokenIdentity: { email: 'first@example.test', chatgpt_account_id: 'account-first' },
  })
  f.service.start(f.vm.id)
  await f.waiting()
  f.setTokenIdentity({ email: 'first@example.test', chatgpt_account_id: 'account-changed' })
  await f.callback()
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.exchanged.length, 0)
  assert.equal(f.calls.committed.length, 0)
  assert.equal(f.calls.statuses.at(-1).error, 'oauth_account_changed')
})

test('a different account is never committed or persisted over the slot owner', async (t) => {
  const f = fixture(t, { identity: { email: 'original@example.test', chatgpt_account_id: 'account-original' } })
  f.service.start(f.vm.id)
  await f.waiting()
  await f.callback()
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.committed.length, 0)
  assert.equal(f.calls.persisted.length, 0)
  assert.equal(f.live.persistable, false)
  assert.equal(f.vm.codex.chatgpt_account_id, 'account-original')
  assert.equal(f.calls.statuses.at(-1).error, 'oauth_account_mismatch')
})

test('an invalid callback state cannot reach the token endpoint', async (t) => {
  const f = fixture(t)
  f.service.start(f.vm.id)
  await f.waiting()
  await f.callback({ state: 'other-session' })
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.exchanged.length, 0)
  assert.equal(f.calls.committed.length, 0)
  assert.equal(f.calls.statuses.at(-1).error, 'state_mismatch')
})

test('repeated start requests share one authorization operation', async (t) => {
  const f = fixture(t)
  f.service.start(f.vm.id)
  f.service.start(f.vm.id)
  await f.waiting()
  assert.equal(f.calls.acquired.length, 1)
  assert.equal(f.calls.generated.length, 1)
  await f.service.cancel(f.vm.id)
  assert.equal(f.calls.committed.length, 0)
  assert.equal(f.calls.cancelled.length, 1)
  assert.equal(f.live.closeSignal.aborted, false)
})

test('cancelling a queued login removes its pending browser request', async (t) => {
  const f = fixture(t, { queued: true })
  f.service.start(f.vm.id)
  await f.service.cancel(f.vm.id)
  assert.equal(f.calls.queueCancelled, true)
  assert.equal(f.calls.generated.length, 0)
  assert.equal(f.service.jobs.size, 0)
})

test('closing a waiting browser detaches its callback CDP session and authorization session', async (t) => {
  const f = fixture(t)
  f.service.start(f.vm.id)
  await f.waiting()
  const sessionId = f.calls.grant.session_id
  f.close()
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.detached, true)
  assert.equal(
    f.calls.protocol.some((entry) => entry.method === 'Fetch.disable'),
    true,
  )
  assert.deepEqual(f.calls.cancelled, [sessionId])
  await assert.rejects(
    exchangeCodexAuthCode({
      sessionId,
      vmId: f.vm.id,
      code: 'unused',
      fetchImpl() {
        throw Error('must not send')
      },
    }),
    { code: 'session_expired' },
  )
  assert.equal(f.calls.committed.length, 0)
})

test('closing while exchange is in flight prevents a late token from being committed', async (t) => {
  let exchanged
  const pending = new Promise((resolve) => (exchanged = resolve))
  const f = fixture(t, { exchange: () => pending })
  f.service.start(f.vm.id)
  await f.waiting()
  const callback = f.callback()
  await until(() => f.calls.exchanged.length)
  f.close()
  exchanged(tokens())
  await callback
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.committed.length, 0)
})

test('cancelling waits for an in-flight commit and never rewrites its removed browser profile', async (t) => {
  let finishCommit
  const commitWait = new Promise((resolve) => (finishCommit = resolve))
  const f = fixture(t, { commitWait })
  f.service.start(f.vm.id)
  await f.waiting()
  const callback = f.callback()
  await until(() => f.calls.committed.length)
  let cancelled = false
  const cancellation = f.service.cancel(f.vm.id).then(() => (cancelled = true))
  f.remove()
  f.close()
  await sleep(5)
  assert.equal(cancelled, false)
  assert.equal(f.service.jobs.size, 1)
  finishCommit()
  await Promise.all([callback, cancellation])
  assert.equal(cancelled, true)
  assert.equal(f.calls.bound.length, 0)
  assert.equal(f.calls.persisted.length, 0)
  assert.equal(
    f.calls.statuses.some((status) => status.status === 'oauth_complete'),
    false,
  )
  assert.equal(f.service.jobs.size, 0)
})

test('a different current identity after commit cannot receive the old browser session', async (t) => {
  let finishCommit
  const commitWait = new Promise((resolve) => (finishCommit = resolve))
  const f = fixture(t, { commitWait })
  f.service.start(f.vm.id)
  await f.waiting()
  const callback = f.callback()
  await until(() => f.calls.committed.length)
  f.vm.codex = { email: 'another@example.test', chatgpt_account_id: 'account-another' }
  finishCommit()
  await callback
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.bound.length, 0)
  assert.equal(f.calls.persisted.length, 0)
  assert.equal(
    f.calls.statuses.some((status) => status.status === 'error'),
    false,
  )
})

test('expired authorization stops waiting without restarting or closing the browser', async (t) => {
  const f = fixture(t, { shortExpiry: true })
  f.service.start(f.vm.id)
  await f.waiting()
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.statuses.at(-1).error, 'session_expired')
  assert.equal(f.calls.committed.length, 0)
  assert.equal(f.live.closeSignal.aborted, false)
})

test('a changed slot binding or proxy blocks completion before credential commit', async (t) => {
  let proxyChanged = false
  const f = fixture(t, { proxyChanged: () => proxyChanged })
  f.service.start(f.vm.id)
  await f.waiting()
  proxyChanged = true
  await f.callback()
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.exchanged.length, 0)
  assert.equal(f.calls.committed.length, 0)
})

test('a slot changed by another import cannot receive the pending browser grant', async (t) => {
  const f = fixture(t)
  f.service.start(f.vm.id)
  await f.waiting()
  f.vm.codex = { email: 'other@example.test', chatgpt_account_id: 'account-other' }
  await f.callback()
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.exchanged.length, 0)
  assert.equal(f.calls.committed.length, 0)
  assert.equal(f.calls.statuses.at(-1).error, 'oauth_account_changed')
})

test('an incomplete token identity is not installed in an empty slot', async (t) => {
  const f = fixture(t, { exchange: () => ({ access_token: 'opaque-private-token' }) })
  f.service.start(f.vm.id)
  await f.waiting()
  await f.callback()
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.committed.length, 0)
  assert.equal(f.calls.bound.length, 0)
  assert.equal(f.calls.statuses.at(-1).error, 'oauth_identity_missing')
})

test('a webpage session save failure cannot revoke an already committed authorization', async (t) => {
  const f = fixture(t, { persistError: true })
  f.service.start(f.vm.id)
  await f.waiting()
  await f.callback()
  await until(() => !f.service.jobs.size)
  assert.equal(f.calls.committed.length, 1)
  assert.equal(f.calls.statuses.at(-1).status, 'oauth_complete')
  assert.equal(f.calls.statuses.at(-1).result.vm.id, f.vm.id)
  assert.match(f.calls.statuses.at(-1).message, /网页会话保存失败.*开机并完成/)
})

test('fork 982663f029 a disabled bound proxy rejects the pending callback despite unrelated enabled entries', async (t) => {
  await fc.assert(
    fc.asyncProperty(fc.uniqueArray(fc.nat(9999), { maxLength: 10 }), fc.nat(16), async (otherIds, at) => {
      const bound = { id: 'px-first', enabled: true }
      const proxies = otherIds.map((id) => ({ id: 'other-' + id, enabled: true }))
      proxies.splice(at, 0, bound)
      const f = fixture(t, { proxyPool: { snapshot: () => ({ proxies }) } })
      f.service.start(f.vm.id)
      await f.waiting()
      bound.enabled = false
      const [reply] = await f.callback()
      await until(() => !f.service.jobs.size)
      assert.equal(reply.status, 400)
      assert.equal(f.calls.statuses.at(-1).error, 'proxy_unavailable')
      assert.deepEqual(f.calls.tokenExits, [])
      assert.deepEqual(f.calls.committed, [])
      assert.deepEqual(f.calls.persisted, [])
    }),
    {
      seed: 1250440,
      numRuns: 32,
      examples: [
        [[], 0],
        [[1, 2], 1],
      ],
      endOnFailure: true,
    },
  )
})

test('fork 7bd07753bc an unverified or mismatched account leaves no persistable browser state', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('siwc_account_unverified', 'siwc_account_mismatch'),
      fc.boolean(),
      fc.boolean(),
      async (code, persistable, delayed) => {
        const error = Object.assign(new Error('synthetic identity rejection'), { code })
        const replies = []
        const failures = []
        const job = {
          siwcSession: 'test',
          live: { persistable },
          callbackSession: {
            async send(_, response) {
              replies.push(response.responseCode)
            },
          },
          completed: {
            reject(reason) {
              failures.push(reason)
            },
          },
        }
        const receiver = {
          assertCurrent() {
            return {}
          },
          siwc: {
            async finish() {
              if (delayed) await Promise.resolve()
              throw error
            },
          },
        }
        await CodexBrowserLoginService.prototype.acceptCallback.call(receiver, job, { requestId: 'test', request: {} })
        assert.deepEqual(replies, [400])
        assert.equal(failures.length, 1)
        assert.equal(failures[0], error)
        assert.equal(job.live.persistable, false)
        assert.notEqual(job.saved, true)
      },
    ),
    { seed: 1250441, numRuns: 48, examples: [['siwc_account_unverified', true, true]] },
  )
})

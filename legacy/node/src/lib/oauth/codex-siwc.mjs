import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { compactReceipts, withGrantLock } from './siwc-journal.mjs'
import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import fetch from 'node-fetch'
import {
  codexSiwcOwner,
  codexSiwcPath,
  readCodexSiwc,
  sameSiwcOwner,
  siwcCanRenew,
  siwcHasAccess,
  siwcRefreshDue,
  summarizeCodexSiwc,
  writeCodexSiwc,
} from '../vm/codex-siwc-store.mjs'
import { readCodexAccounts } from '../vm/codex-slot.mjs'
import { clearOpenAIAccountHold, openAIAccountHold } from '../pool/openai-account-runtime.mjs'
import { isCodexVm } from '../vm/vm-kind.mjs'
import { sanitizeCodexCatalogMetadata } from '../protocol/codex-models.mjs'
import { withVmLock } from '../vm/vm-file.mjs'
import { createProxyAgent } from '../vm/proxy-agent.mjs'
import { SiwcRefreshAgent } from '../transport/siwc-refresh.mjs'
import { resolveSlotOAuthProxy } from '../vm/proxy-resolve.mjs'
import { decodeJwtPayload } from './openai-jwt.mjs'

const ISSUER = 'https://auth.openai.com'
const TOKEN_URL = ISSUER + '/api/accounts/oauth/token'
const AUTHORIZE_URL = ISSUER + '/api/accounts/authorize'
const JWKS_URL = ISSUER + '/.well-known/jwks.json'
export const SIWC_RESOURCE = 'https://api.openai.com/v1'
export const SIWC_REDIRECT_URI = 'http://127.0.0.1:1455/auth/callback'
const DYNAMIC_CLIENT = 'dynamic_agent_client'
const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
const SCOPES = 'openid profile email offline_access resource.invoke ' + PLAN_SCOPE
const BIND_TTL = 5 * 60_000
const CATALOG_INTERVAL_MS = 10 * 60_000
const RENEWAL_BACKOFF_START = 30_000
const RENEWAL_BACKOFF_MAX = 5 * 60_000
const REJECTED_GRANTS = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
  'invalid_client',
])
const REFRESH_DIAGNOSTIC_CODES = new Set([
  ...REJECTED_GRANTS, 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
  'proxy_unavailable', 'proxy_required', 'siwc_token_exchange_failed', 'siwc_plan_scope_missing', 'siwc_grant_incomplete',
])

function issue(code, publicMessage, status = 400) {
  return Object.assign(new Error(publicMessage), { code, publicMessage, status })
}

function needSignIn() {
  return issue('siwc_reauth_required', '请在槽位凭据中重新绑定 SIWC，或手动切回普通 Codex。', 401)
}

function nonce() {
  return randomBytes(32).toString('base64url')
}

function instant(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  const ms = typeof value === 'number' || /^\d+(\.\d+)?$/.test(text) ? Number(value) * 1000 : Date.parse(text)
  return Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? ms : null
}

function paused(vm) {
  return !vm || vm.status === 'disabled' || vm.status === 'stopped' || !!vm.runtime?.stopped
}

function renewalBackoff(record, now) {
  const previous =
    Number.isSafeInteger(record.refresh_failures) && record.refresh_failures > 0 ? record.refresh_failures : 0
  const failures = Math.min(previous + 1, 5)
  const delay = Math.min(RENEWAL_BACKOFF_MAX, RENEWAL_BACKOFF_START * 2 ** (failures - 1))
  return { state: 'ready', refresh_failures: failures, retry_at: now + delay }
}

function refreshFailure(attempt, error, now) {
  let code = error?.code
  if (!REFRESH_DIAGNOSTIC_CODES.has(code)) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') code = 'request_timeout'
    else if (attempt.stage === 'proxy_selection') code = 'proxy_unavailable'
    else if (attempt.stage === 'proxy_connect') code = attempt.socks ? 'socks_connect_failed' : 'proxy_connect_failed'
    else if (attempt.stage === 'tls_handshake') code = 'tls_handshake_failed'
    else if (attempt.stage === 'token_response') code = 'token_response_invalid'
    else code = 'token_exchange_failed'
  }
  return {
    at: now,
    stage: attempt.stage,
    code,
    duration_ms: Math.max(0, now - attempt.startedAt),
    ...(attempt.httpStatus != null && { http_status: attempt.httpStatus }),
  }
}

function parseCallback(raw, attempt) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw issue('siwc_callback_invalid', '请粘贴 OpenAI 返回的完整回调 URL。')
  }
  if (url.origin + url.pathname !== SIWC_REDIRECT_URI || url.username || url.password || url.hash) {
    throw issue('siwc_callback_invalid', '回调地址与此次 SIWC 授权不匹配。')
  }
  const parameter = (key) => {
    const values = url.searchParams.getAll(key)
    if (values.length > 1) throw issue('siwc_callback_invalid', '授权回调包含重复参数。')
    return values[0] || ''
  }
  if (parameter('state') !== attempt.id) throw issue('siwc_state_mismatch', '回调状态与此次 SIWC 授权不匹配。')
  if (parameter('error')) return { denied: true }
  const code = parameter('code')
  const issuedId = parameter('client_id')
  const clientId = issuedId || attempt.clientId
  if (!code || !clientId || clientId === DYNAMIC_CLIENT || (attempt.clientId && clientId !== attempt.clientId)) {
    throw issue('siwc_callback_invalid', '授权回调缺少有效的授权码或客户端 ID。')
  }
  return { code, clientId }
}

function validateIdToken(token, keys, attempt, clientId, now) {
  try {
    const [head, body, signature, extra] = token.split('.')
    const header = JSON.parse(Buffer.from(head, 'base64url').toString())
    const claims = decodeJwtPayload(token)
    const key = keys.find((item) => item.kid === header.kid && item.kty === 'RSA')
    const audience = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud]
    if (
      extra !== undefined ||
      header.alg !== 'RS256' ||
      !key ||
      claims?.iss !== ISSUER ||
      !audience.includes(clientId) ||
      (audience.length > 1 && claims.azp !== clientId) ||
      claims.nonce !== attempt.nonce ||
      typeof claims.sub !== 'string' ||
      !claims.sub ||
      !Number.isFinite(claims.exp) ||
      claims.exp * 1000 <= now ||
      !verify(
        'RSA-SHA256',
        Buffer.from(head + '.' + body),
        createPublicKey({ key, format: 'jwk' }),
        Buffer.from(signature, 'base64url'),
      )
    ) {
      throw new Error('invalid claims or signature')
    }
    return claims
  } catch {
    throw issue('siwc_id_token_invalid', 'OpenAI 返回的 SIWC 身份凭据校验失败。')
  }
}

function verifiedEmail(identity) {
  return identity?.email_verified === true && typeof identity.email === 'string'
    ? identity.email.trim().toLowerCase()
    : ''
}

function tokenFields(payload, now, previous = {}) {
  const scope = Object.hasOwn(payload || {}, 'scope') ? payload.scope : previous.scope
  const rawTtl = payload?.expires_in
  const ttl = typeof rawTtl === 'number' || typeof rawTtl === 'string' ? Number(rawTtl) : NaN
  const expiresAt = now + ttl * 1000
  if (
    typeof payload?.access_token !== 'string' ||
    !payload.access_token.trim() ||
    typeof payload.refresh_token !== 'string' ||
    !payload.refresh_token.trim() ||
    !Number.isSafeInteger(ttl) ||
    ttl <= 0 ||
    expiresAt > 8.64e15 ||
    typeof scope !== 'string' ||
    !scope.trim()
  ) {
    throw issue('siwc_grant_incomplete', 'OpenAI 未返回可续期的 ChatGPT 计划授权。请重新绑定。')
  }
  if (!scope.split(/\s+/).includes(PLAN_SCOPE)) {
    throw issue('siwc_plan_scope_missing', 'OpenAI 授权缺少 ChatGPT 计划权限，请重新绑定。')
  }
  return {
    access_token: payload.access_token,
    refresh_token: payload.refresh_token,
    expires_at: expiresAt,
    earliest_refresh_at: instant(payload.earliest_refresh_at),
    scope,
    state: 'ready',
    access_rejected: false,
    retry_at: null,
    refresh_failures: 0,
    last_refresh_error: null,
  }
}

/** One control-plane owner for each slot's SIWC grant, including across restart. */
export class CodexSiwcService {
  constructor({ projectRoot, getVm, proxyPool, getPool, isRestoring, fetchImpl = fetch, now = Date.now, onBindingChanged, responsesUrl = SIWC_RESOURCE + '/responses' }) {
    Object.assign(this, { projectRoot, getVm, proxyPool, getPool, isRestoring, fetchImpl, now, onBindingChanged, responsesUrl })
    this.attempts = new Map()
    this.refreshes = new Map()
    this.flights = new Set()
    this.unsaved = new Map()
    this.stopping = false
    this.catalogs = new Map()
    this.inferenceExits = new Map()
  }

  locked(vmId, action) {
    // Slot lifecycle handlers can wait for a browser callback under the VM record lock.
    return withVmLock(codexSiwcPath(this.projectRoot, vmId), action)
  }

  read(vmId) {
    return readCodexSiwc(this.projectRoot, vmId)
  }

  write(vmId, record) {
    return writeCodexSiwc(this.projectRoot, vmId, record)
  }

  slot(vmId) {
    const vm = this.getVm(vmId)
    if (!vm || !isCodexVm(vm)) throw issue('vm_not_found', 'GPT 槽位不存在。', 404)
    const account = readCodexAccounts(this.projectRoot, vmId)[0] || {}
    return { vm, owner: codexSiwcOwner(account), account }
  }

  view(vmId) {
    const { owner } = this.slot(vmId)
    return summarizeCodexSiwc(this.read(vmId), owner, this.now())
  }

  slotExit(vm) {
    const proxyUrl = resolveSlotOAuthProxy(vm, this.proxyPool)
    return { proxyUrl, agent: proxyUrl ? createProxyAgent(proxyUrl, { requireTunnel: true }) : undefined }
  }

  inferenceExit(vmId) {
    const proxyUrl = resolveSlotOAuthProxy(this.slot(vmId).vm, this.proxyPool)
    const current = this.inferenceExits.get(vmId)
    if (current?.proxyUrl === proxyUrl) return current
    this.retireInferenceExit(vmId)
    const options = { keepAlive: true, requireTunnel: true }
    const DirectAgent = this.responsesUrl.startsWith('https:') ? HttpsAgent : HttpAgent
    const agent = proxyUrl ? createProxyAgent(proxyUrl, options) : new DirectAgent({ keepAlive: true })
    const exit = { agent, proxyUrl }
    this.inferenceExits.set(vmId, exit)
    return exit
  }

  retireInferenceExit(vmId) {
    const exit = this.inferenceExits.get(vmId)
    if (!exit) return
    this.inferenceExits.delete(vmId)
    // Node closes active sockets when they next become free. Other turns can finish.
    exit.agent.keepAlive = false
    for (const sockets of Object.values(exit.agent.freeSockets)) {
      for (const socket of sockets) socket.destroy()
    }
  }

  request(vmId, url, options = {}, { proxyUrl, agent } = this.slotExit(this.slot(vmId).vm)) {
    return this.fetchImpl(url, { ...options, redirect: 'manual', ...(agent ? { agent } : {}) }, { vmId, proxyUrl })
  }

  async postToken(vmId, fields, exit, attempt) {
    const signal = AbortSignal.timeout(15_000)
    if (attempt) {
      attempt.socks = /^socks5h?:/i.test(exit.proxyUrl)
      exit = { ...exit, agent: new SiwcRefreshAgent(exit.agent, signal, attempt) }
    }
    const response = await this.request(
      vmId,
      TOKEN_URL,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ ...fields, resource: SIWC_RESOURCE }).toString(),
        signal,
      },
      exit,
    )
    if (attempt) {
      attempt.stage = 'token_response'
      attempt.httpStatus = response.status
    }
    const payload = await response.json()
    if (!response.ok) {
      const proof = typeof payload?.error === 'string' ? payload.error : payload?.error?.code
      const rejected = (response.status === 400 || response.status === 401) && REJECTED_GRANTS.has(proof)
      const code = rejected ? proof : 'siwc_token_exchange_failed'
      throw issue(code, 'OpenAI 未完成 SIWC 换票。', response.status)
    }
    return payload
  }

  start(vmId) {
    return this.locked(vmId, () => {
      const { vm, owner, account } = this.slot(vmId)
      if (!owner.subject) throw issue('siwc_codex_login_required', '请先为该槽位完成普通 Codex 登录。', 409)
      resolveSlotOAuthProxy(vm, this.proxyPool)
      const current = this.attempts.get(vmId)
      if (current?.expires_at > this.now() && sameSiwcOwner(current.owner, owner)) return current.public

      const record =
        this.read(vmId) ||
        this.write(vmId, {
          host_id: 'urn:uuid:' + randomUUID(),
          enabled: false,
          state: 'unbound',
        })
      const clientId = sameSiwcOwner(record.owner, owner) ? record.client_id : null
      const attempt = {
        id: nonce(),
        nonce: nonce(),
        verifier: nonce(),
        clientId,
        siwcSubject: clientId ? record.siwc_subject || owner.subject : null,
        codexEmail: verifiedEmail(decodeJwtPayload(account.id_token)),
        owner,
        expires_at: this.now() + BIND_TTL,
      }
      const url = new URL(AUTHORIZE_URL)
      url.search = new URLSearchParams({
        client_id: clientId || DYNAMIC_CLIENT,
        ...(!clientId ? { agent_name_hint: 'vm2api' } : {}),
        ext_agent_host_id: record.host_id,
        response_type: 'code',
        redirect_uri: SIWC_REDIRECT_URI,
        resource: SIWC_RESOURCE,
        scope: SCOPES,
        state: attempt.id,
        nonce: attempt.nonce,
        code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
        code_challenge_method: 'S256',
      })
      attempt.public = { session_id: attempt.id, auth_url: url.href, expires_at: attempt.expires_at }
      this.attempts.set(vmId, attempt)
      return attempt.public
    })
  }

  assertAttempt(vmId, sessionId) {
    const attempt = this.attempts.get(vmId)
    if (!attempt || attempt.id !== sessionId || attempt.expires_at <= this.now()) {
      throw issue('siwc_session_expired', 'SIWC 授权会话已结束，请开始新的绑定。', 409)
    }
    if (!sameSiwcOwner(attempt.owner, this.slot(vmId).owner)) {
      throw issue('siwc_account_changed', '槽位账号已变化，请重新绑定。', 409)
    }
    return attempt
  }

  authorization(vmId, sessionId) {
    return this.assertAttempt(vmId, sessionId).public
  }

  cancel(vmId, sessionId) {
    const attempt = this.attempts.get(vmId)
    if (!attempt || (sessionId && sessionId !== attempt.id)) return false
    return this.attempts.delete(vmId)
  }

  async finish(vmId, sessionId, raw, { assertCurrent = () => {} } = {}) {
    const attempt = this.assertAttempt(vmId, sessionId)
    if (attempt.exchanging) throw issue('siwc_callback_busy', '此授权回调已在处理。', 409)
    const callback = parseCallback(raw, attempt)
    attempt.exchanging = true
    try {
      if (callback.denied) throw issue('siwc_access_denied', 'OpenAI 授权未完成。')
      const { code, clientId } = callback
      const payload = await this.postToken(vmId, {
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        code_verifier: attempt.verifier,
        redirect_uri: SIWC_REDIRECT_URI,
      })
      const fields = tokenFields(payload, this.now())
      const jwks = await this.request(vmId, JWKS_URL, { signal: AbortSignal.timeout(15_000) })
      if (!jwks.ok) throw issue('siwc_jwks_unavailable', '暂时无法核验 OpenAI 授权签名。', 502)
      const identity = validateIdToken(payload.id_token, (await jwks.json()).keys, attempt, clientId, this.now())
      const workspace = identity['https://api.openai.com/auth']?.chatgpt_account_id
      let accountMatches = identity.sub === (attempt.siwcSubject || attempt.owner.subject)
      // First-time registration can issue a subject specific to the new OAuth client.
      if (!accountMatches && !attempt.clientId) {
        const email = verifiedEmail(identity)
        if (!email || !attempt.codexEmail) {
          throw issue('siwc_account_unverified', '无法确认两个登录属于同一账号。请确认邮箱已验证后重新授权。', 409)
        }
        accountMatches = email === attempt.codexEmail
      }
      if (!accountMatches || (workspace && attempt.owner.workspace && workspace !== attempt.owner.workspace)) {
        throw issue('siwc_account_mismatch', '登录账号与槽位账号不一致。请选择此槽位原账号与工作区。', 409)
      }
      await this.locked(vmId, async () => {
        assertCurrent()
        this.assertAttempt(vmId, sessionId)
        const previous = this.read(vmId)
        this.write(vmId, {
          host_id: previous.host_id,
          enabled: true,
          owner: attempt.owner,
          client_id: clientId,
          siwc_subject: identity.sub,
          id_token: payload.id_token,
          revision: randomUUID(),
          ...fields,
        })
        // A fresh grant for the same account does not reset its upstream 429.
        if (!sameSiwcOwner(previous.owner, attempt.owner)) this.clearSiwcHold(vmId)
        await this.onBindingChanged?.(vmId, this.view(vmId))
      })
    } finally {
      this.cancel(vmId, sessionId)
    }
    await this.refreshModels(vmId).catch(() => {})
    return this.view(vmId)
  }

  clearSiwcHold(vmId) {
    if (openAIAccountHold(vmId)?.reason === 'siwc_rate_limited') clearOpenAIAccountHold(vmId)
  }

  async setEnabled(vmId, enabled) {
    const activated = await this.locked(vmId, async () => {
      const { owner } = this.slot(vmId)
      const record = this.read(vmId)
      if (enabled && !summarizeCodexSiwc(record, owner, this.now())?.has_token) throw needSignIn()
      this.cancel(vmId)
      if (record) this.write(vmId, { ...record, enabled })
      if (!enabled) {
        this.retireInferenceExit(vmId)
        this.clearSiwcHold(vmId)
      }
      if (record && enabled !== record.enabled) await this.onBindingChanged?.(vmId, this.view(vmId))
      return enabled && !record?.enabled
    })
    if (activated) await this.refreshModels(vmId).catch(() => {})
    return this.view(vmId)
  }

  unbind(vmId) {
    return this.locked(vmId, async () => {
      this.slot(vmId)
      const record = this.read(vmId)
      this.cancel(vmId)
      if (record) {
        const { host_id, owner, client_id, siwc_subject } = record
        this.write(vmId, { host_id, owner, client_id, siwc_subject, enabled: false, state: 'unbound' })
      }
      this.retireInferenceExit(vmId)
      this.clearSiwcHold(vmId)
      if (record) await this.onBindingChanged?.(vmId, this.view(vmId))
      return this.view(vmId)
    })
  }

  inUse(vmId, revision) {
    const vm = this.getVm(vmId)
    if (!vm || !isCodexVm(vm)) return false
    const record = this.read(vmId)
    const account = readCodexAccounts(this.projectRoot, vmId)[0]
    return (
      record?.enabled === true && record.revision === revision && sameSiwcOwner(record.owner, codexSiwcOwner(account))
    )
  }

  assertInUse(vmId, credential) {
    if (!this.inUse(vmId, credential.revision)) {
      throw issue('siwc_mode_changed', '槽位的 SIWC 绑定已变化，请重试。', 503)
    }
  }

  async access(vmId, { enabled = true } = {}) {
    const { owner } = this.slot(vmId)
    let record = this.read(vmId)
    if (!sameSiwcOwner(record?.owner, owner) || (enabled && !record.enabled) || record.state === 'unbound') {
      throw needSignIn()
    }
    const canRefresh = siwcCanRenew(record)
    if (canRefresh && (record.state === 'refresh_pending' || siwcRefreshDue(record) <= this.now())) {
      const renewal = this.renew(vmId, record.revision)
      if (!siwcHasAccess(record, this.now())) {
        await renewal
        record = this.read(vmId)
      } else {
        void renewal.catch(() => {})
      }
    }
    if (!record || !sameSiwcOwner(record.owner, this.slot(vmId).owner) || (enabled && !record.enabled)) {
      throw needSignIn()
    }
    if (siwcHasAccess(record, this.now())) return record
    if (!siwcCanRenew(record)) {
      throw needSignIn()
    }
    throw issue('siwc_refresh_pending', 'SIWC 正在等待可续期的时间。', 503)
  }

  renew(vmId, revision = this.read(vmId)?.revision) {
    const existing = this.refreshes.get(vmId)
    if (existing && existing.revision === revision) return existing.renewal
    // A replacement grant may need its own renewal before the old exchange
    // finishes. Only the current flight can remove itself from the slot.
    const renewal = this.performRenewal(vmId, revision).finally(() => {
      this.flights.delete(renewal)
      if (this.refreshes.get(vmId)?.renewal === renewal) this.refreshes.delete(vmId)
    })
    this.flights.add(renewal)
    this.refreshes.set(vmId, { revision, renewal })
    return renewal
  }

  // Match the exact binding and grant again after every asynchronous boundary.
  currentGrant(vmId, original) {
    const current = this.read(vmId)
    if (!current || current.revision !== original.revision || current.client_id !== original.client_id ||
        current.refresh_token !== original.refresh_token || !sameSiwcOwner(original.owner, current.owner)) return null
    const vm = this.getVm(vmId)
    return vm && isCodexVm(vm) && sameSiwcOwner(current.owner, this.slot(vmId).owner) ? current : null
  }

  async writeResult(vmId, original, fields) {
    return this.locked(vmId, () => {
      const current = this.currentGrant(vmId, original)
      if (!current) return false
      this.write(vmId, { ...current, ...fields })
      return true
    })
  }

  async performRenewal(vmId, revision) {
    const original = this.read(vmId)
    if (!siwcCanRenew(original) || original.revision !== revision || this.stopping || this.isRestoring?.()) return
    const now = this.now()
    const pending = original.state === 'refresh_pending' || original.state === 'save_pending'
    if (!pending && siwcRefreshDue(original) > now) return
    if (original.state === 'save_pending' && original.retry_at > now) return
    const { vm } = this.slot(vmId)
    if (!pending && paused(vm)) return
    let changed = false
    const interrupted = () => ({
      state: 'refresh_outcome_unknown', retry_at: null,
      last_refresh_error: { at: this.now(), stage: 'interrupted', code: 'refresh_interrupted' },
    })
    await withGrantLock(this.projectRoot, original, this.getPool?.(), async (journal) => {
      const record = this.currentGrant(vmId, original)
      if (!record || this.stopping || this.isRestoring?.()) return
      const { entry } = journal
      if (entry?.state === 'complete') {
        let saved
        try {
          saved = journal.recover(vmId)
        } catch {
          saved = interrupted()
        }
        // A provider returning the same RT must never cause a receipt loop.
        if (saved.refresh_token === record.refresh_token && saved.access_token === record.access_token) saved = interrupted()
        changed = await this.writeResult(vmId, record, saved)
        return
      }
      if (entry?.state === 'deferred' && entry.retry_at > this.now()) {
        changed = await this.writeResult(vmId, record, { state: 'ready', retry_at: entry.retry_at })
        return
      }
      let receipt = this.unsaved.get(journal.id)
      if (!receipt && (entry?.state === 'spent' || entry?.state === 'pending' || (pending && !entry))) {
        changed = await this.writeResult(vmId, record, interrupted())
        return
      }

      let fields
      if (!receipt) {
        if (paused(this.getVm(vmId)) || (record.state === 'ready' && siwcRefreshDue(record) > this.now())) return
        const attempt = { startedAt: this.now(), stage: 'proxy_selection' }
        let exit
        try {
          exit = this.slotExit(this.slot(vmId).vm)
        } catch (error) {
          const at = this.now()
          changed = await this.writeResult(vmId, record, {
            ...renewalBackoff(record, at), last_refresh_error: refreshFailure(attempt, error, at),
          })
          return
        }
        const claimed = await this.locked(vmId, () => {
          const current = this.currentGrant(vmId, record)
          if (!current || this.stopping || this.isRestoring?.() || paused(this.getVm(vmId))) return false
          journal.claim(this.now())
          try {
            this.write(vmId, { ...current, state: 'refresh_pending' })
          } catch (error) {
            // No exchange can have started until both writes complete.
            journal.save(journal.receipt(vmId, renewalBackoff(record, this.now()), this.now()))
            throw error
          }
          return true
        })
        if (!claimed) return
        if (!this.currentGrant(vmId, record)) {
          journal.save(journal.receipt(vmId, renewalBackoff(record, this.now()), this.now()))
          return
        }
        fields = await this.exchange(vmId, record, exit, attempt)
        receipt = journal.receipt(vmId, fields, this.now())
        this.unsaved.set(journal.id, receipt)
      }
      // Only retry local persistence. Never run exchange twice.
      for (const wait of [0, 100, 500, 2000]) {
        if (wait) await delay(wait)
        try {
          journal.save(receipt)
          this.unsaved.delete(journal.id)
          fields ??= receipt.state === 'deferred'
            ? { state: 'ready', retry_at: receipt.retry_at }
            : journal.recover(vmId, receipt)
          changed = await this.writeResult(vmId, record, fields)
          return
        } catch {
          // A failed directory fsync can leave a published replacement.
          if (!this.currentGrant(vmId, record)) {
            changed = true
            return
          }
        }
      }
      const at = this.now()
      changed = await this.writeResult(vmId, record, {
        ...renewalBackoff(record, at), state: 'save_pending',
        last_refresh_error: { at, stage: 'persistence', code: 'siwc_save_pending' },
      })
    })
    if (changed) await this.onBindingChanged?.(vmId, this.view(vmId))
  }

  async exchange(vmId, record, exit, attempt) {
    attempt.stage = 'token_exchange'
    let patch
    try {
      const payload = await this.postToken(
        vmId,
        {
          grant_type: 'refresh_token',
          client_id: record.client_id,
          refresh_token: record.refresh_token,
        },
        exit,
        attempt,
      )
      patch = { ...tokenFields(payload, this.now(), record), last_refresh_success_at: this.now() }
    } catch (error) {
      const now = this.now()
      if (['proxy_connect', 'connect', 'tls_handshake'].includes(attempt.stage)) {
        patch = renewalBackoff(record, now)
      } else if (attempt.stage === 'token_response' &&
        (REJECTED_GRANTS.has(error?.code) || error?.code === 'siwc_plan_scope_missing')) {
        patch = {
          state: 'reauth_required',
          access_token: null,
          refresh_token: null,
          id_token: null,
          retry_at: null,
          refresh_failures: 0,
          ...(error.code === 'invalid_client' ? { client_id: null } : {}),
        }
      } else {
        patch = { state: 'refresh_outcome_unknown', retry_at: null }
      }
      patch.last_refresh_error = refreshFailure(attempt, error, now)
    }
    return patch
  }

  rejectAccess(vmId, used) {
    return this.locked(vmId, () => {
      const current = this.read(vmId)
      if (current?.revision === used.revision && current.access_token === used.access_token) {
        this.write(vmId, { ...current, access_rejected: true })
        return this.onBindingChanged?.(vmId, this.view(vmId))
      }
    })
  }

  refreshModels(vmId) {
    const revision = this.read(vmId)?.revision
    const pending = this.catalogs.get(vmId)
    if (pending && pending.revision === revision) return pending.lookup
    const lookup = this.fetchModels(vmId, revision).finally(() => {
      if (this.catalogs.get(vmId)?.lookup === lookup) this.catalogs.delete(vmId)
    })
    this.catalogs.set(vmId, { revision, lookup })
    return lookup
  }

  async fetchModels(vmId, revision = this.read(vmId)?.revision) {
    const record = await this.access(vmId, { enabled: false })
    if (record.revision !== revision) throw needSignIn()
    const response = await this.request(vmId, SIWC_RESOURCE + '/models', {
      headers: { authorization: 'Bearer ' + record.access_token },
      signal: AbortSignal.timeout(15_000),
    })
    if (response.status === 401) await this.rejectAccess(vmId, record)
    if (!response.ok) throw issue('siwc_catalog_unavailable', '暂时无法取得该账号的 SIWC 模型目录。', 503)
    const { models } = await response.json()
    if (!Array.isArray(models)) throw issue('siwc_catalog_unavailable', 'OpenAI 返回的 SIWC 模型目录无效。', 503)
    const catalog = models
      .filter((row) => typeof row?.slug === 'string' && row.slug)
      .map((row) => ({
        id: row.slug,
        name: row.display_name || row.slug,
        visible: row.visibility === 'list',
        catalog: sanitizeCodexCatalogMetadata(row, { siwc: true }),
        ...(Array.isArray(row.supported_reasoning_levels) &&
          row.supported_reasoning_levels.some((level) => level?.effort === 'persistent') && { persistent_checked: true }),
      }))
    if (!catalog.length) {
      throw issue('siwc_catalog_unavailable', '该账号的 SIWC 模型目录没有可用条目。', 503)
    }
    return this.locked(vmId, () => {
      const current = this.read(vmId)
      if (current?.revision !== record.revision || !sameSiwcOwner(current.owner, this.slot(vmId).owner)) {
        throw needSignIn()
      }
      this.write(vmId, { ...current, models: catalog, models_fetched_at: this.now() })
      this.onBindingChanged?.(vmId, this.view(vmId))
      return catalog
    })
  }

  startMaintenance(listSlots) {
    this.stopping = false
    const compact = () => {
      try { compactReceipts(this.projectRoot, this.now()) } catch { /* Leave every receipt intact on read failure. */ }
    }
    this.compactionTimer = setInterval(compact, 86_400_000).unref()
    const updateCatalogs = (initial) => {
      for (const vm of listSlots()) {
        const binding = vm.codex_siwc
        if (paused(vm) || !binding?.enabled || !binding.has_token) continue
        if (!initial || binding.models_fetched_at == null || this.now() - binding.models_fetched_at >= CATALOG_INTERVAL_MS) {
          void this.refreshModels(vm.id).catch(() => {})
        }
      }
    }
    const tick = () => {
      for (const vm of listSlots()) {
        if (vm.codex_siwc?.has_refresh && !paused(vm)) {
          void this.access(vm.id, { enabled: false }).catch(() => {})
        }
      }
    }
    this.timer = setInterval(tick, 30_000).unref()
    this.catalogTimer = setInterval(() => updateCatalogs(false), CATALOG_INTERVAL_MS).unref()
    tick()
    updateCatalogs(true)
  }

  stopMaintenance() {
    this.stopping = true
    clearInterval(this.compactionTimer)
    clearInterval(this.timer)
    clearInterval(this.catalogTimer)
  }

  async drainRenewals(timeoutMs = 30_000) {
    if (!this.flights.size) return true
    let timer
    try {
      await Promise.race([
        Promise.allSettled([...this.flights]),
        new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs).unref() }),
      ])
      return this.flights.size === 0
    } finally {
      clearTimeout(timer)
    }
  }

  cancelBindings() {
    this.attempts.clear()
  }
}

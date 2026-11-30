import { cancelCodexAuthSession, exchangeCodexAuthCode, generateCodexAuthUrl } from './codex-oauth.mjs'
import { openaiIdentityFromOauthTokens } from './openai-jwt.mjs'
import { SIWC_REDIRECT_URI } from './codex-siwc.mjs'
import { CODEX_OAUTH_REDIRECT_URI } from '../protocol/codex-models.mjs'

const REDIRECT = new URL(CODEX_OAUTH_REDIRECT_URI)

function problem(code, message) {
  return Object.assign(new Error(message), { code, publicMessage: message })
}

function identityOf(vm) {
  return {
    accountId: String(vm?.codex?.chatgpt_account_id || vm?.chatgpt_account_id || ''),
    email: String(vm?.codex?.email || vm?.email || '')
      .trim()
      .toLowerCase(),
  }
}

function sameIdentity(left, right) {
  return left.accountId === right.accountId && left.email === right.email
}

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => {
    resolve = yes
    reject = no
  })
  // A callback may arrive before navigation returns or cancellation is awaited.
  promise.catch(() => {})
  return { promise, resolve, reject }
}

async function unlessCancelled(operation, signal) {
  if (signal.aborted) throw signal.reason
  let cancel
  const cancelled = new Promise((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
  })
  try {
    return await Promise.race([operation, cancelled])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export function parseCodexBrowserCallback(raw, expectedState) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw problem('oauth_callback_invalid', 'OpenAI 授权回调地址无效，请重新登录。')
  }
  if (url.origin !== REDIRECT.origin || url.pathname !== REDIRECT.pathname || url.hash) {
    throw problem('oauth_callback_invalid', 'OpenAI 授权回调地址与当前登录不匹配。')
  }
  if (!expectedState || url.searchParams.get('state') !== expectedState) {
    throw problem('state_mismatch', 'OpenAI 授权状态与当前登录不匹配，请重新登录。')
  }
  if (url.searchParams.has('error')) {
    throw problem('oauth_authorization_denied', 'OpenAI 授权未完成，请重新登录。')
  }
  if (!url.searchParams.get('code')?.trim()) {
    throw problem('code_required', 'OpenAI 授权回调未包含授权码，请重新登录。')
  }
  return url.href
}

/** The browser is a carrier for the existing PKCE and credential commit chain. */
export class CodexBrowserLoginService {
  constructor({
    browserManager,
    proxyPool,
    getVm,
    getAccountIdentity,
    commitCredentials,
    generateAuthUrl = generateCodexAuthUrl,
    exchangeCode = exchangeCodexAuthCode,
    cancelAuthSession = cancelCodexAuthSession,
    siwc = null,
    now = Date.now,
  } = {}) {
    Object.assign(this, {
      browserManager,
      proxyPool,
      getVm,
      getAccountIdentity,
      commitCredentials,
      generateAuthUrl,
      exchangeCode,
      cancelAuthSession,
      siwc,
      now,
    })
    this.jobs = new Map()
  }

  resolveIdentity(vmId, vm) {
    const fallback = identityOf(vm)
    const identity = this.getAccountIdentity?.(vmId)
    return {
      accountId: String(identity?.accountId || identity?.chatgpt_account_id || fallback.accountId),
      email: String(identity?.email || fallback.email)
        .trim()
        .toLowerCase(),
    }
  }

  start(vmId, { siwcSession = null } = {}) {
    const vm = this.getVm(vmId)
    if (!vm) throw problem('vm_not_found', '账号槽位不存在。')
    const current = this.jobs.get(vmId)
    if (current) {
      if (current.siwcSession !== siwcSession) throw problem('browser_busy', '请先关闭当前授权浏览器。')
      return this.browserManager.state(vmId)
    }
    if (siwcSession) this.siwc.authorization(vmId, siwcSession)
    const job = {
      vmId,
      siwcSession,
      expected: this.resolveIdentity(vmId, vm),
      abort: new AbortController(),
      completed: deferred(),
      installationId: vm.device_id || vm.codex?.installation_id,
    }
    this.jobs.set(vmId, job)
    job.promise = this.run(job)
    return this.browserManager.state(vmId)
  }

  assertCurrent(job) {
    if (job.abort.signal.aborted) throw job.abort.signal.reason
    const vm = this.getVm(job.vmId)
    if (!vm) throw problem('vm_not_found', '账号槽位已删除。')
    if (!sameIdentity(job.expected, this.resolveIdentity(job.vmId, vm))) {
      throw problem('oauth_account_changed', '槽位账号已变化，请重新打开浏览器登录。')
    }
    if (job.live) this.browserManager.assertCurrent(job.live)
    return vm
  }

  async run(job) {
    let onClosed
    try {
      job.live = await this.browserManager.acquire(job.vmId, { purpose: 'oauth', interactive: true, retain: true })
      this.assertCurrent(job)
      onClosed = () => job.abort.abort(problem('oauth_cancelled', '浏览器已关闭。'))
      job.live.closeSignal?.addEventListener('abort', onClosed, { once: true })
      if (job.live.closeSignal?.aborted) onClosed()
      this.assertCurrent(job)
      const generated = job.siwcSession
        ? this.siwc.authorization(job.vmId, job.siwcSession)
        : this.generateAuthUrl({
            vmId: job.vmId,
            proxyUrl: job.live.proxyUrl,
            installationId: job.installationId,
          })
      job.sessionId = generated.session_id
      if (!job.siwcSession) {
        const authorize = new URL(new URL(generated.auth_url).searchParams.get('authorize_url'))
        job.state = authorize.searchParams.get('state')
      }
      job.callbackSession = await job.live.page.createCDPSession()
      job.callbackHandler = (event) => {
        const callback = this.acceptCallback(job, event)
        job.callbackPromise ||= callback
        return callback
      }
      job.callbackSession.on('Fetch.requestPaused', job.callbackHandler)
      const callbackUrl = job.siwcSession ? SIWC_REDIRECT_URI : REDIRECT.origin + REDIRECT.pathname
      await job.callbackSession.send('Fetch.enable', {
        patterns: [callbackUrl, `${callbackUrl}\\?*`].map((urlPattern) => ({
          urlPattern,
          requestStage: 'Request',
          resourceType: 'Document',
        })),
      })
      job.timer = setTimeout(
        () => {
          job.abort.abort(problem('session_expired', 'OpenAI 授权已过期，请重新登录。'))
        },
        Math.max(0, generated.expires_at - this.now()),
      )
      job.timer.unref?.()
      job.canReturnToAuthorization = () =>
        this.jobs.get(job.vmId) === job &&
        !job.abort.signal.aborted &&
        !job.live.closeSignal?.aborted &&
        !job.exchanging &&
        !job.saved &&
        this.now() < generated.expires_at
      job.returnToAuthorization = async () => {
        this.assertCurrent(job)
        if (!job.canReturnToAuthorization())
          throw problem('oauth_return_unavailable', '当前 OpenAI 授权已结束，无法返回授权页。')
        await unlessCancelled(
          job.live.page.goto(generated.auth_url, { waitUntil: 'domcontentloaded', timeout: 45_000 }),
          job.abort.signal,
        )
      }
      job.live.returnToAuthorization = job.returnToAuthorization
      job.live.canReturnToAuthorization = job.canReturnToAuthorization
      job.authorizationInProgress = () => job.exchanging === true && !job.abort.signal.aborted
      job.live.authorizationInProgress = job.authorizationInProgress
      job.live.stream?.sendNavigation()
      this.browserManager.setStatus(job.live, 'opening', '正在打开 OpenAI 授权页面…')
      try {
        await unlessCancelled(
          job.live.page.goto(generated.auth_url, { waitUntil: 'domcontentloaded', timeout: 45_000 }),
          job.abort.signal,
        )
      } catch (error) {
        if (!job.exchanging || job.abort.signal.aborted) throw error
        await unlessCancelled(job.completed.promise, job.abort.signal)
      }
      if (!job.saved) {
        const message = job.siwcSession
          ? '请登录此槽位的 ChatGPT 账号并确认 SIWC 授权。绑定成功后窗口会自动关闭。'
          : '请在此窗口完成 OpenAI 登录、验证码及授权。'
        this.browserManager.setStatus(job.live, 'oauth_waiting', message)
      }
      await unlessCancelled(job.completed.promise, job.abort.signal)
    } catch (error) {
      if (job.saved) return
      if (job.live && error.code !== 'oauth_cancelled') {
        this.browserManager.setStatus(job.live, 'error', error.publicMessage || 'OpenAI 浏览器登录失败，请重新登录。', {
          error: error.code || 'oauth_browser_failed',
        })
      }
    } finally {
      clearTimeout(job.timer)
      let navigationChanged = false
      if (job.returnToAuthorization && job.live?.returnToAuthorization === job.returnToAuthorization) {
        delete job.live.returnToAuthorization
        delete job.live.canReturnToAuthorization
        navigationChanged = true
      }
      if (job.authorizationInProgress && job.live?.authorizationInProgress === job.authorizationInProgress) {
        delete job.live.authorizationInProgress
        navigationChanged = true
      }
      if (navigationChanged) job.live.stream?.sendNavigation()
      if (job.sessionId && !job.siwcSession) this.cancelAuthSession(job.sessionId)
      job.live?.closeSignal?.removeEventListener('abort', onClosed)
      // A callback can still be awaiting the shared credential commit after the
      // browser closes. Deletion must wait until it can no longer write state.
      await job.callbackPromise
      if (job.callbackSession) {
        job.callbackSession.off('Fetch.requestPaused', job.callbackHandler)
        await job.callbackSession.send('Fetch.disable').catch(() => {})
        await job.callbackSession.detach().catch(() => {})
      }
      if (this.jobs.get(job.vmId) === job) this.jobs.delete(job.vmId)
    }
  }

  async acceptCallback(job, { requestId, request }) {
    const respond = (status, body, contentType = 'text/plain; charset=utf-8') =>
      job.callbackSession
        .send('Fetch.fulfillRequest', {
          requestId,
          responseCode: status,
          responseHeaders: [{ name: 'Content-Type', value: contentType }],
          body: Buffer.from(body).toString('base64'),
        })
        .catch(() => {})
    if (job.exchanging || job.saved) {
      await respond(409, '正在保存授权，请稍候。')
      return
    }
    job.exchanging = true
    job.live.stream?.sendNavigation()
    try {
      const vm = this.assertCurrent(job)
      if (job.siwcSession) {
        const result = await this.siwc.finish(job.vmId, job.siwcSession, request.url, {
          assertCurrent: () => this.assertCurrent(job),
        })
        job.saved = true
        await respond(200, 'SIWC 已绑定并启用。请返回 vm2api 面板。')
        if (!job.live.closeSignal?.aborted) {
          this.browserManager.setStatus(job.live, 'oauth_complete', 'SIWC 已绑定并启用。', {
            siwc_session_id: job.siwcSession,
          })
        }
        job.completed.resolve(result)
        return
      }
      const callback = parseCodexBrowserCallback(request.url, job.state)
      const account = await this.exchangeCode({
        sessionId: job.sessionId,
        code: callback,
        vmId: job.vmId,
        vm,
        proxyPool: this.proxyPool,
      })
      this.assertCurrent(job)
      const identity = openaiIdentityFromOauthTokens(account)
      if (!identity.email || !identity.chatgpt_account_id) {
        throw problem('oauth_identity_missing', 'OpenAI 授权没有返回完整账号身份，尚未保存凭据。')
      }
      if (
        (job.expected.accountId && job.expected.accountId !== identity.chatgpt_account_id) ||
        (job.expected.email && job.expected.email !== identity.email.toLowerCase())
      ) {
        job.live.persistable = false
        throw problem('oauth_account_mismatch', '登录账号与此槽位不一致。请关闭窗口后重登原账号；其他账号请新建槽位。')
      }
      const result = await this.commitCredentials({ vmId: job.vmId, account })
      job.saved = true
      const committedVm = this.getVm(job.vmId)
      const committedIdentity = committedVm ? this.resolveIdentity(job.vmId, committedVm) : null
      const expectedIdentity = { accountId: identity.chatgpt_account_id, email: identity.email.toLowerCase() }
      if (
        job.abort.signal.aborted ||
        job.live.closeSignal?.aborted ||
        !committedVm ||
        !sameIdentity(committedIdentity, expectedIdentity)
      ) {
        await respond(200, '授权处理已结束，请返回面板。')
        job.completed.resolve(result)
        return
      }
      let message = 'OpenAI 授权成功，凭据已保存。请点击“开机并完成”启动此槽并开启调度。'
      try {
        this.browserManager.assertCurrent(job.live)
        job.live.persistable = true
        await this.browserManager.bindAccount(job.live, identity.chatgpt_account_id)
        await this.browserManager.persist(job.live)
      } catch {
        message =
          'OpenAI 凭据已保存；网页会话保存失败，需要时可重新登录 Platform。请点击“开机并完成”启动此槽并开启调度。'
      }
      await respond(
        200,
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>OpenAI 授权成功</title><body><h1>OpenAI 授权成功</h1><p>凭据已保存。请返回面板点击“开机并完成”，启动此槽并开启调度。</p></body></html>',
        'text/html; charset=utf-8',
      )
      if (!job.live.closeSignal?.aborted) {
        this.browserManager.setStatus(job.live, 'oauth_complete', message, { result })
      }
      job.completed.resolve(result)
    } catch (error) {
      if (error.code === 'siwc_account_mismatch' || error.code === 'siwc_account_unverified')
        job.live.persistable = false
      await respond(400, error.publicMessage || 'OpenAI 授权处理失败，请返回面板重新登录。')
      job.completed.reject(error)
    }
  }

  async cancel(vmId) {
    const job = this.jobs.get(vmId)
    if (!job) return
    job.abort.abort(problem('oauth_cancelled', 'OpenAI 登录已取消。'))
    if (!job.live) await this.browserManager.cancel(vmId)
    await job.promise
  }

  async settleBeforeClose(vmId) {
    const job = this.jobs.get(vmId)
    // An authorization code already received by the browser can be saved before
    // dismissing it. A browser still waiting for consent can close immediately.
    if (job?.callbackPromise) await job.promise
    else await this.cancel(vmId)

    const { purpose, status, message, result, siwc_session_id } = this.browserManager.state(vmId)
    if (purpose !== 'oauth') return
    if (status === 'oauth_complete') return { status, result, siwc_session_id }
    if (status === 'error') return { status, message }
  }

  async stop() {
    await Promise.all([...this.jobs.keys()].map((vmId) => this.cancel(vmId)))
  }
}

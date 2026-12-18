import { shareClose } from './close-operation.mjs'
import { waitForSignal } from '../core/abortable.mjs'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import { getVm as readVm } from '../vm/vm-registry.mjs'
import { hostProxyUrlForVm } from '../vm/slot-host.mjs'
import { hasBoundExit } from '../vm/egress.mjs'
import { createPlatformBrowserSession } from '../openai-api/platform-browser.mjs'
import { BrowserStream, broadcastBrowserStatus, closeBrowserClient } from './browser-stream.mjs'
import { isValidVmId } from '../vm/vm-file.mjs'

const BROWSER_PATH = /^\/api\/panel\/vms\/([^/]+)\/(?:openai-api\/)?browser$/
const IDLE_TIMEOUT = 15 * 60_000

function problem(code, message, status = 409) {
  return Object.assign(new Error(message), { code, status })
}

function checkBinding(live, current) {
  if (current.proxyUrl !== live.proxyUrl) throw problem('api_proxy_changed', '槽位代理已更换，请重新打开浏览器')
  if (live.accountId && current.accountId && live.accountId !== current.accountId)
    throw problem('api_account_changed', '槽位账号已变更，请重新打开浏览器')
  return current
}

function statusFields(live, includeMessage = false) {
  const { status, purpose, message, warning, statusDetails } = live
  return {
    status,
    purpose,
    ...(message || includeMessage ? { message } : {}),
    ...(warning ? { warning } : {}),
    ...statusDetails,
  }
}

function safeMessage(error) {
  return String(error?.message || '浏览器启动失败')
    .replace(/(?:sk-|cb_)[A-Za-z0-9_-]+/g, '[key]')
    .slice(0, 300)
}

function abortable(promise, signal, onAbort) {
  return waitForSignal(promise, signal, onAbort, () => problem('browser_cancelled', '浏览器任务已取消'))
}

/** One live browser, persistent identities per slot, and a priority queue for
 * background work. OAuth and Platform own their business logic on this session. */
export class SlotBrowserManager {
  constructor({
    cfg,
    profileRepo,
    runtime = null,
    getVm = (id) => readVm(cfg.paths.project, id),
    getAccountIdentity = (_id, vm) => vm.codex?.chatgpt_account_id || '',
    resolveProxy = hostProxyUrlForVm,
    resolveTimezone = () => '',
    prepareData = () => {},
    createSession = createPlatformBrowserSession,
    Stream = BrowserStream,
    now = Date.now,
  } = {}) {
    Object.assign(this, {
      cfg,
      profileRepo,
      runtime,
      getVm,
      getAccountIdentity,
      resolveProxy,
      resolveTimezone,
      prepareData,
      createSession,
      Stream,
      now,
    })
    this.jobs = new Map()
    this.states = new Map()
    this.queue = []
    this.tickets = new Map()
    this.proxyChanges = new Set()
    this.stopped = false
    this.active = null
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 })
  }

  currentVm(vmId) {
    const vm = this.getVm(vmId)
    if (!vm) throw problem('vm_not_found', '账号槽位不存在', 404)
    const proxyUrl = this.resolveProxy(vm)
    if (!hasBoundExit(vm.proxy) || !proxyUrl) throw problem('proxy_required', '槽位未绑定可用代理', 400)
    return { vm, proxyUrl, accountId: this.getAccountIdentity(vmId, vm) || '' }
  }

  state(vmId) {
    const live = this.jobs.get(vmId)
    if (live) return { vm_id: vmId, active: true, ...statusFields(live, true) }
    return this.states.get(vmId) || { vm_id: vmId, active: false, status: 'closed', purpose: null, message: null }
  }

  setStatus(live, status, message = null, details = {}) {
    if (live.closing || live.closeSignal.aborted) return
    this.#publish(live, status, message, details)
    live.stream?.sendNavigation?.()
  }

  #publish(live, status, message, statusDetails = {}) {
    Object.assign(live, { status, message, statusDetails })
    if (live.clients.size) this.send(live, { type: 'status', ...statusFields(live) })
  }

  send(live, message) {
    broadcastBrowserStatus(live.clients, message, (ws) => live.clients.delete(ws))
  }

  open(vmId, { purpose = 'oauth', interactive = true } = {}) {
    void this.acquire(vmId, { purpose, interactive, retain: interactive }).catch(() => {})
    return this.state(vmId)
  }

  async acquire(vmId, { purpose = 'platform', interactive = false, retain = interactive, signal } = {}) {
    signal?.throwIfAborted()
    if (this.stopped) throw problem('browser_stopped', '浏览器服务正在关闭')
    if (this.proxyChanges.has(vmId)) throw problem('browser_proxy_changing', '槽位代理正在变更，请稍后打开浏览器')
    const current = this.currentVm(vmId)
    let live = this.jobs.get(vmId)
    if (live) {
      const closing = live.closing || live.closeSignal.aborted
      if (closing && interactive)
        throw problem('browser_close_failed', live.message || '浏览器清理尚未完成，请重试关闭')
      if (!interactive && (closing || live.retained)) {
        await abortable(live.closed, signal)
        signal?.throwIfAborted()
        return this.acquire(vmId, { purpose, interactive, retain, signal })
      }
      checkBinding(live, current)
      live.retained ||= retain
      if (interactive) {
        live.purpose = purpose
        live.interactive = true
        if (this.active !== live && this.queue[0] !== live && this.#dequeue(live)) this.queue.unshift(live)
      }
      if (live.readyResolved) {
        signal?.throwIfAborted()
        return live
      }
      return abortable(live.ready, signal)
    }
    const ready = Promise.withResolvers()
    // A queued browser may fail before the caller starts awaiting its result.
    ready.promise.catch(() => {})
    const closed = Promise.withResolvers()
    const controller = new AbortController()
    live = {
      id: crypto.randomBytes(16).toString('hex'),
      vmId,
      purpose,
      interactive,
      retained: retain,
      proxyUrl: current.proxyUrl,
      accountId: this.profileRepo.get(vmId)?.account_id || current.accountId,
      status: 'queued',
      message: '浏览器任务已排队',
      clients: new Set(),
      touchedAt: this.now(),
      closeSignal: controller.signal,
      controller,
      ready: ready.promise,
      closed: closed.promise,
      resolveReady: ready.resolve,
      rejectReady: ready.reject,
      resolveClosed: closed.resolve,
    }
    this.jobs.set(vmId, live)
    if (interactive) this.queue.unshift(live)
    else this.queue.push(live)
    void this.drain()
    return abortable(live.ready, signal, () => {
      if (this.jobs.get(vmId) === live) void this.close(vmId, { reason: 'cancelled' }).catch(() => {})
    })
  }

  async drain() {
    if (this.draining || this.runtime?.isInstalling) return
    this.draining = true
    try {
      while (this.queue.length && !this.stopped && !this.runtime?.isInstalling) {
        const live = this.queue.shift()
        if (live.closeSignal.aborted) continue
        this.active = live
        live.starting = this.startSession(live)
        try {
          await live.starting
        } catch (error) {
          if (live.closing) await live.closing.catch(() => {})
          else if (!live.closeSignal.aborted) {
            this.setStatus(live, 'error', safeMessage(error), { error: error.code || 'browser_start_failed' })
            await this.#closeLive(live, 'error', error).catch(() => {})
          }
        }
        // Aborting input does not prove that the browser or its files exited.
        // A failed close keeps this slot occupied until a successful retry.
        await live.closed
        if (this.active === live) this.active = null
      }
    } finally {
      this.draining = false
    }
  }

  assertCurrent(live) {
    if (live.closeSignal.aborted || this.jobs.get(live.vmId) !== live) throw problem('browser_closed', '浏览器已关闭')
    return checkBinding(live, this.currentVm(live.vmId))
  }

  async startSession(live) {
    this.assertCurrent(live)
    const profile = this.profileRepo.get(live.vmId)
    this.setStatus(live, 'starting', '正在启动槽位浏览器')
    let browser
    try {
      this.prepareData()
      const launchConfig = this.runtime ? await this.runtime.launchConfig() : {}
      const { vm } = this.assertCurrent(live)
      const timezone = await this.resolveTimezone(vm, live.proxyUrl)
      this.assertCurrent(live)
      if (!profile) this.profileRepo.upsert(live.vmId, { account_id: live.accountId || '' })
      browser = await this.createSession({
        ...launchConfig,
        profileDir: this.profileDirectory(live.vmId),
        storageState: profile?.storage_state,
        proxyUrl: live.proxyUrl,
        timezone,
        signal: live.closeSignal,
      })
    } catch (error) {
      if (error.pendingSession) {
        live.browser = error.pendingSession
        this.watchProcessExit(live)
        live.pendingCloseError = error
      }
      throw error
    }
    live.browser = browser
    this.watchProcessExit(live)
    live.warning = browser.warning || null
    if (live.closing || live.closeSignal.aborted) return
    live.page = browser.page
    live.context = browser.context
    if (profile?.storage_state?.cookies_pending) await this.persist(live)
    if (live.closing || live.closeSignal.aborted) return
    const navigationLocked = () =>
      live.inputLocked === true ||
      live.closeSignal.aborted ||
      live.authorizationInProgress?.() === true ||
      live.status === 'opening' ||
      (live.purpose === 'oauth' && ['ready', 'starting'].includes(live.status))
    live.stream = new this.Stream({
      page: live.page,
      assertCurrent: () => this.assertCurrent(live),
      onInput: (input) => {
        if (live.status === 'closing' || live.status === 'close_failed') return false
        live.touchedAt = this.now()
        return !live.inputLocked || input.type === 'close' || input.type === 'continue'
      },
      onClose: () => this.close(live.vmId),
      onContinue: () => live.checkLogin?.(),
      onReturnToAuthorization: () => {
        this.assertCurrent(live)
        if (!live.canReturnToAuthorization?.()) {
          throw problem('oauth_return_unavailable', '当前授权会话不可返回，请重新登录。')
        }
        return live.returnToAuthorization()
      },
      canReturnToAuthorization: () => !navigationLocked() && live.canReturnToAuthorization?.() === true,
      isInputLocked: navigationLocked,
      isAuthorizationCompleting: () => live.authorizationInProgress?.() === true || live.status === 'oauth_complete',
      now: this.now,
    })
    for (const ws of live.clients) live.stream.attach(ws)
    this.setStatus(live, 'ready', '浏览器已就绪')
    live.resolveReady(live)
    live.readyResolved = true
    live.watchdog = setInterval(() => {
      try {
        this.assertCurrent(live)
        if (this.now() - live.touchedAt > IDLE_TIMEOUT) void this.close(live.vmId, { reason: 'idle' }).catch(() => {})
      } catch {
        void this.close(live.vmId, { reason: 'identity_changed' }).catch(() => {})
      }
    }, 2_000)
    live.watchdog.unref?.()
  }

  async persist(live) {
    if (!live.browser?.exportCookies || live.closeSignal.aborted || live.persistable === false || live.forget) return
    const observed = this.assertCurrent(live).accountId
    const owner = live.accountId
    const cookies = await live.browser.exportCookies()
    if (live.closeSignal.aborted || live.persistable === false || live.forget || live.accountId !== owner) return
    if (this.assertCurrent(live).accountId !== observed) return
    this.profileRepo.upsert(live.vmId, { storage_state: { cookies }, ...(owner ? { account_id: owner } : {}) })
  }

  watchProcessExit(live) {
    live.browser.exited?.then(() => {
      if (this.jobs.get(live.vmId) === live && !live.closing)
        void this.close(live.vmId, { reason: 'process_exited' }).catch(() => {})
    })
  }

  bindAccount(live, accountId) {
    const current = this.assertCurrent(live)
    if (current.accountId && current.accountId !== accountId)
      throw problem('api_account_changed', '槽位账号已变更，请重新打开浏览器')
    live.accountId = accountId
    this.profileRepo.upsert(live.vmId, { account_id: accountId })
  }

  async release(live) {
    if (!live.retained && this.jobs.get(live.vmId) === live) await this.close(live.vmId)
  }

  profileDirectory(vmId) {
    if (!isValidVmId(vmId)) throw problem('invalid_vm_id', '非法槽位 ID', 400)
    return path.join(this.cfg.paths.project, 'vms', vmId, 'browser-profile')
  }

  forgetProfile(vmId) {
    fs.rmSync(this.profileDirectory(vmId), { recursive: true, force: true })
    this.profileRepo.remove(vmId)
  }

  async close(vmId, { reason = 'closed', forget = false } = {}) {
    const live = this.jobs.get(vmId)
    if (!live) {
      if (forget) {
        this.forgetProfile(vmId)
        this.states.delete(vmId)
      }
      return this.state(vmId)
    }
    live.forget ||= forget
    return this.#closeLive(live, reason)
  }

  #closeLive(live, reason, startError = null) {
    return shareClose(live, async () => {
      this.beginClose(live)
      if (!startError && !live.forget && !live.persistAttempted) {
        live.persistAttempted = true
        try {
          await this.persist(live)
        } catch {
          live.warning = [live.warning, '本次浏览器会话保存失败，可能需要重新登录。'].filter(Boolean).join(' ')
        }
      }
      live.controller.abort(reason)
      live.cancel?.()
      if (live.starting) await live.starting.catch(() => {})
      await this.finishClose(live, reason, startError)
      return this.state(live.vmId)
    })
  }

  #dequeue(live) {
    const index = this.queue.indexOf(live)
    if (index < 0) return false
    this.queue.splice(index, 1)
    return true
  }

  beginClose(live) {
    if (this.active !== live) this.#dequeue(live)
    live.inputLocked = true
    live.stream?.sendNavigation?.()
    clearInterval(live.watchdog)
    for (const [ticket, grant] of this.tickets) if (grant.liveId === live.id) this.tickets.delete(ticket)
    if (live.status !== 'closing') this.#publish(live, 'closing', '正在关闭浏览器…')
    live.stream?.close()
  }

  async finishClose(live, reason, error = null) {
    try {
      if (live.pendingCloseError) {
        const failure = live.pendingCloseError
        live.pendingCloseError = null
        throw failure
      }
      if (live.browser) {
        await live.browser.close()
        const warning = live.browser.warning
        if (warning && !live.warning?.includes(warning))
          live.warning = [live.warning, warning].filter(Boolean).join(' ')
        live.browser = null
      }
      if (live.forget) this.forgetProfile(live.vmId)
    } catch (closeError) {
      this.#publish(live, 'close_failed', safeMessage(closeError))
      const failure = problem(closeError.code || 'browser_close_failed', live.message, 502)
      live.rejectReady(failure)
      throw failure
    }
    const final = {
      status: reason === 'error' ? 'error' : 'closed',
      purpose: live.purpose,
      message: error ? safeMessage(error) : null,
      warning: live.warning,
      statusDetails: error ? { error: error.code || 'browser_start_failed' } : {},
    }
    if (this.jobs.get(live.vmId) === live) this.jobs.delete(live.vmId)
    if (live.forget) this.states.delete(live.vmId)
    else this.states.set(live.vmId, { vm_id: live.vmId, active: false, ...statusFields(final, true) })
    live.rejectReady(error || problem('browser_closed', '浏览器已关闭'))
    live.resolveClosed({ reason })
    try {
      if (live.clients.size) this.send(live, { type: 'status', ...statusFields(final) })
    } finally {
      for (const ws of live.clients) closeBrowserClient(ws)
      live.clients.clear()
      void this.drain()
    }
  }

  cancel(vmId, options) {
    return this.close(vmId, options)
  }

  async withProxyChange(vmIds, change) {
    const ids = [...new Set(vmIds)]
    if (ids.some((id) => this.proxyChanges.has(id)))
      throw problem('browser_proxy_changing', '槽位代理正在变更，请稍后重试')
    for (const id of ids) this.proxyChanges.add(id)
    try {
      return await change()
    } finally {
      for (const id of ids) this.proxyChanges.delete(id)
    }
  }

  browserTicket(vmId, { purpose = 'oauth' } = {}) {
    this.currentVm(vmId)
    if (!this.runtime?.isInstalling) this.runtime?.launchConfig()
    if (!this.jobs.has(vmId)) this.open(vmId, { purpose, interactive: true })
    const live = this.jobs.get(vmId)
    if (live?.status === 'close_failed')
      throw problem('browser_close_failed', live.message || '浏览器清理未完成，请重试关闭')
    if (!live || live.closing || live.status === 'closing' || live.closeSignal.aborted)
      throw problem('browser_closed', '浏览器正在关闭，请稍后重试')
    live.retained = true
    const ticket = crypto.randomBytes(24).toString('hex')
    for (const [key, grant] of this.tickets) if (grant.expires < this.now()) this.tickets.delete(key)
    this.tickets.set(ticket, { vmId, liveId: live.id, expires: this.now() + 30_000 })
    return { ticket, url: `/api/panel/vms/${encodeURIComponent(vmId)}/browser?ticket=${ticket}` }
  }

  handleUpgrade(req, socket, head) {
    const url = new URL(req.url, 'http://127.0.0.1')
    const match = url.pathname.match(BROWSER_PATH)
    if (!match) return false
    let vmId
    try {
      vmId = decodeURIComponent(match[1])
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return true
    }
    const ticket = url.searchParams.get('ticket')
    const grant = this.tickets.get(ticket)
    this.tickets.delete(ticket)
    const live = this.jobs.get(vmId)
    let current = false
    try {
      if (live) {
        this.assertCurrent(live)
        current = true
      }
    } catch {}
    if (!grant || grant.vmId !== vmId || grant.liveId !== live?.id || grant.expires < this.now() || !current) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return true
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      live.clients.add(ws)
      live.touchedAt = this.now()
      ws.once('close', () => live.clients.delete(ws))
      ws.on('error', () => {})
      ws.on('message', (raw) => {
        if (live.stream) return
        try {
          if (JSON.parse(String(raw)).type === 'close') void this.close(vmId).catch(() => {})
        } catch {}
      })
      live.stream?.attach(ws)
      ws.send(JSON.stringify({ type: 'status', ...statusFields(live, true) }))
    })
    return true
  }

  async stop() {
    this.stopped = true
    // jobs owns every pending close. Retire the shared queue and grants just once.
    this.queue.length = 0
    this.tickets.clear()
    const results = await Promise.allSettled([...this.jobs.keys()].map((id) => this.close(id, { reason: 'shutdown' })))
    const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
    if (failures.length)
      throw Object.assign(new AggregateError(failures, '部分浏览器清理未完成'), { code: 'browser_close_failed' })
  }

  start() {
    this.stopped = false
  }
}

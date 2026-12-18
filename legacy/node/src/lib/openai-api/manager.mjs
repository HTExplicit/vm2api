import { waitForSignal } from '../core/abortable.mjs'
import crypto from 'node:crypto'
import { SlotBrowserManager } from '../browser/slot-browser-manager.mjs'
import { SlotBrowserRepo } from '../db/repos/slot-browser-repo.mjs'
import { withTransaction } from '../db/database.mjs'
import { hostProxyUrlForVm } from '../vm/slot-host.mjs'
import { isCodexVm, maskVmProxyPassword, normalizeVmKind } from '../vm/vm-registry.mjs'
import { runtimeKind } from '../vm/runtime-kind.mjs'
import { hasBoundExit } from '../vm/egress.mjs'
import { createPlatformBrowserSession } from './platform-browser.mjs'
import { PlatformAdapter, navigatePlatformForObservation } from './platform-adapter.mjs'
import { fetchBillingBalance } from './billing-client.mjs'
import { balanceRefreshIntervalMinutes } from './config.mjs'
import { accountApiKeyState, matchesApiKeyOwner, QUOTA_BLOCK } from './key-state.mjs'
import { observeApiCreditAccount, readApiCreditDetails } from '../oauth/openai-api-credits.mjs'

const IDLE_TIMEOUT = 15 * 60_000

function problem(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status })
}

function memoizeRead(read) {
  const values = new Map()
  return (id) => {
    if (!values.has(id)) values.set(id, read(id))
    return values.get(id)
  }
}

/** One browser task at a time. API inference itself never needs this browser. */
export class OpenaiApiManager {
  constructor({
    cfg,
    repo,
    credits,
    apiEndpointStore,
    readListMetadata,
    apiScheduler,
    createSession = createPlatformBrowserSession,
    browserManager,
    Adapter = PlatformAdapter,
    fetchBalance = fetchBillingBalance,
    getRouting = () => cfg?.routing || {},
    now = Date.now,
  } = {}) {
    Object.assign(this, {
      cfg,
      repo,
      credits,
      apiEndpointStore,
      readListMetadata,
      apiScheduler,
      Adapter,
      fetchBalance,
      getRouting,
      now,
    })
    this.queue = []
    this.jobs = new Map()
    this.sessions = new Map()
    this.balanceFailedAt = new Map()
    this.balanceTail = Promise.resolve()
    this.running = false
    this.stopped = false
    this.ownsBrowserManager = !browserManager
    this.browserManager =
      browserManager ||
      new SlotBrowserManager({
        cfg,
        profileRepo: new SlotBrowserRepo(repo.db),
        createSession,
        getVm: (id) => credits.accountForVm(id).vm,
        getAccountIdentity: (id) => credits.accountForVm(id).accountId,
      })
    this.profileRepo = this.browserManager.profileRepo
  }

  // The list uses placement for display. Identity, plan and key ownership come from the current binding.
  selectListSlot(vm) {
    const { platform, family } = normalizeVmKind(vm)
    return {
      id: vm.id,
      name: vm.name,
      node_id: vm.node_id || null,
      platform,
      family,
      runtime_type: runtimeKind(vm),
      proxy: maskVmProxyPassword(vm.proxy),
    }
  }

  view(vm) {
    return this.#accountView(vm)
  }

  // The list builder discards these lookups at the end of one synchronous response.
  createListView() {
    const organizations = memoizeRead((repo) => memoizeRead((id) => repo.getOrg(id)))
    const readOrg = (repo, id) => {
      const org = organizations(repo)(id)
      // Each row owns the nested grants returned to its caller.
      return org?.grants ? { ...org, grants: structuredClone(org.grants) } : org
    }
    const readEndpoint = memoizeRead((id) => this.apiEndpointStore.getRaw(id, { metadataOnly: true }))
    return (vm) => this.#accountView(vm, undefined, { readOrg, readEndpoint })
  }

  listAccountViews(vms) {
    if (
      !this.readListMetadata ||
      !Array.isArray(vms) ||
      !vms.length ||
      this.credits.repo !== this.repo ||
      this.profileRepo?.db !== this.repo.db ||
      this.apiEndpointStore?.db !== this.repo.db
    )
      return null
    return this.#batchViews(vms)
  }

  *#batchViews(vms) {
    // Bound query parameters and the lifetime of selected key and billing data.
    for (let offset = 0; offset < vms.length; offset += 128) {
      const slots = vms.slice(offset, offset + 128)
      const bindings = slots.map((vm) => (isCodexVm(vm) ? observeApiCreditAccount(this.credits, vm.id) : null))
      const metadata = this.readListMetadata(slots, bindings)
      for (const [i, vm] of slots.entries()) yield [vm, this.#accountView(vm, bindings[i], metadata[i])]
    }
  }

  #accountView(vm, observed, { details, readOrg, readEndpoint, readBilling } = {}) {
    // Resolve the current binding once for both projections, after the credit
    // view has excluded non-Codex slots. Each panel row gets its own observation.
    const loadDetails = () => (details ??= readApiCreditDetails(this.credits, this.repo, vm.id, observed, readOrg))
    const view = this.credits.view(vm, () => {
      const current = loadDetails()
      return this.credits.repo === this.repo
        ? current
        : readApiCreditDetails(this.credits, this.credits.repo, vm.id, current.context, readOrg)
    })
    if (!view) return null
    const { context, org, key: storedKey } = loadDetails()
    const key = matchesApiKeyOwner(storedKey, vm.id, context?.accountId) ? storedKey : null
    const record = context?.record
    const endpoint = key
      ? readEndpoint
        ? readEndpoint(key.endpoint_id)
        : this.apiEndpointStore.getRaw(key.endpoint_id, { metadataOnly: true })
      : null
    const state = accountApiKeyState({ vm, accountId: context?.accountId, record, key, endpoint, now: this.now() })
    const refresh = this.balanceRefreshView(vm.id, context?.accountId, record, view, readBilling)
    return {
      ...view,
      vm_id: vm.id,
      account_id: context?.accountId || null,
      email: context?.account?.email || '',
      key_id: (view.has_key && key?.id) || null,
      endpoint_id: (view.has_key && key?.endpoint_id) || null,
      project_id: org?.project_id || null,
      call_status: state.status,
      call_reason: state.reason,
      call_error: record?.call_error || null,
      cooldown_until: key?.cooldown_until || null,
      browser_active: !!this.browserManager.state(vm.id).active,
      balance_refresh_interval_minutes: balanceRefreshIntervalMinutes(this.getRouting()),
      balance_refresh_status: refresh.status,
      balance_refresh_message: refresh.message,
      quota_blocked: key?.cooldown_until === QUOTA_BLOCK,
    }
  }

  balanceRefreshView(vmId, accountId, record, view, readBilling) {
    const job = this.jobs.get(vmId)
    if (accountId && job?.accountId === accountId && !job.abort.signal.aborted)
      return { status: job.phase || 'queued', message: job.phaseMessage || '余额刷新已排队' }
    const error = view.balance_error || (record?.setup_status === 'error' ? record.last_error : null)
    if (record?.setup_status === 'needs_login')
      return { status: 'needs_login', message: record.last_error || 'Platform 会话需要补充登录，请连接 Platform' }
    if (error) return { status: 'error', message: error }
    if (view.has_key) {
      const profile = readBilling ? readBilling() : this.profileRepo.get(vmId, 'billing')
      const session = profile?.billing_session
      if (
        !session?.headers ||
        session.organization_id !== record?.organization_id ||
        (profile.account_id && profile.account_id !== accountId)
      )
        return { status: 'needs_login', message: '尚未保存 Billing 会话，请连接 Platform' }
    }
    return { status: 'idle', message: null }
  }

  assertAccountIdentity(vmId, expectedAccountId) {
    const context = this.credits.accountForVm(vmId)
    if (expectedAccountId != null && expectedAccountId !== context.accountId)
      throw problem('api_account_changed', '槽位账号已更换，请刷新后重试', 409)
    return context
  }

  resume(vmId, { account_id } = {}) {
    const { vm, accountId, record } = this.assertAccountIdentity(vmId, account_id)
    const key = this.repo.getKey(record?.key_id)
    if (!key || key.source_vm_id !== vmId || key.source_account_id !== accountId)
      throw problem('api_key_required', '账号尚未配置对应的 API key', 409)
    if (key.cooldown_until === QUOTA_BLOCK) {
      this.apiEndpointStore.setKeyCooldown(key.id, null)
      if (['credit_balance_exhausted', 'insufficient_quota'].includes(record.call_error?.code))
        this.repo.upsertAccount(accountId, { call_error: null })
      this.reload()
    }
    return this.view(vm)
  }

  resolveAccountKey(key) {
    try {
      const { vm, account, accountId, record } = this.credits.accountForVm(key.source_vm_id)
      const storedKey = this.repo.getKey(record?.key_id)
      if (!storedKey || storedKey.id !== key.id) return null
      const endpoint = this.apiEndpointStore.getRaw(storedKey.endpoint_id)
      const state = accountApiKeyState({ vm, accountId, record, key: storedKey, endpoint, now: this.now() })
      if (state.status === 'binding_error' || state.status === 'proxy_missing') return null
      const proxyUrl = hostProxyUrlForVm(vm)
      return {
        accountId,
        enabled: state.status === 'ready',
        proxyUrl,
        email: account.email || '',
        call_status: state.status,
        key: storedKey,
      }
    } catch {
      return null
    }
  }

  setEnabled(vmId, enabled, { account_id } = {}) {
    const { vm, accountId } = this.boundKey(vmId, account_id)
    this.repo.upsertAccount(accountId, { enabled: !!enabled })
    this.reload()
    return this.view(vm)
  }

  recordKeyError(key, error) {
    let context
    try {
      context = this.credits.accountForVm(key.source_vm_id)
    } catch {
      return
    }
    if (context.accountId !== key.source_account_id || context.record?.key_id !== key.id) return
    if (this.repo.getKey(key.id)?.api_key !== key.api_key) return
    this.repo.upsertAccount(context.accountId, {
      call_error: {
        code: error.code || 'api_error',
        message: safeMessage(error),
        at: new Date(this.now()).toISOString(),
      },
    })
  }

  boundKey(vmId, accountId) {
    const context = this.assertAccountIdentity(vmId, accountId)
    const key = this.repo.getKey(context.record?.key_id)
    if (!key || key.source_vm_id !== vmId || key.source_account_id !== context.accountId)
      throw problem('api_key_required', '账号尚未配置对应的 API key', 409)
    return { ...context, key }
  }

  revealKey(vmId, { account_id } = {}) {
    const { key } = this.boundKey(vmId, account_id)
    return { api_key: key.api_key }
  }

  bindKey(vmId, { account_id, api_key } = {}) {
    const context = this.assertAccountIdentity(vmId, account_id)
    if (!['claimed', 'pending'].includes(context.record?.claim_status))
      throw problem('api_promo_link_required', '请先查询并领取 API 赠额')
    if (this.jobs.has(vmId)) throw problem('api_task_busy', '账号正在执行 API 配置或余额任务，请完成后重试', 409)
    const secret = String(api_key || '').trim()
    if (secret.length < 4) throw problem('invalid_api_key', '请输入完整的官方 API key')
    const organizationId = context.record.organization_id
    if (!organizationId) throw problem('api_org_required', '账号尚未关联接收赠额的 API 组织', 409)
    this.saveBoundKey(context, { apiKey: secret, organizationId }, { replace: true })
    this.reload()
    return this.view(context.vm)
  }

  async removeKey(vmId, { account_id } = {}) {
    const context = this.assertAccountIdentity(vmId, account_id)
    if (this.jobs.has(vmId)) await this.cancel(vmId)
    const current = this.assertAccountIdentity(vmId, context.accountId)
    const key = this.repo.getKey(current.record?.key_id)
    if (key && (key.source_vm_id !== vmId || key.source_account_id !== context.accountId))
      throw problem('api_key_account_mismatch', '已保存的 API key 与当前账号不匹配', 409)
    this.repo.detachKey(context.accountId, current.record?.key_id)
    this.reload()
    return this.view(current.vm)
  }

  saveBoundKey(context, created, { replace = false, assertCurrent = () => {} } = {}) {
    return withTransaction(this.repo.db, () => {
      assertCurrent()
      const currentContext = this.assertAccountIdentity(context.vm.id, context.accountId)
      const current = currentContext.record
      if (current?.organization_id && current.organization_id !== created.organizationId)
        throw problem('platform_key_save_conflict', '账号的 API 组织已改变，请核对当前配置', 409)
      const sourceKeys = this.repo.db
        .prepare('SELECT id FROM api_endpoint_keys WHERE source_vm_id = ? AND source_account_id = ?')
        .all(context.vm.id, context.accountId)
        .map((row) => this.repo.getKey(row.id))
      const referenced = this.repo.getKey(current?.key_id)
      if (
        sourceKeys.length > 1 ||
        (referenced &&
          (referenced.source_vm_id !== context.vm.id || referenced.source_account_id !== context.accountId))
      )
        throw problem('platform_key_save_conflict', '账号 API key 关联不一致，请核对当前配置', 409)
      let key = referenced || sourceKeys[0]
      const existing = !!key
      const changed = existing && key.api_key !== created.apiKey
      if (changed && !replace)
        throw problem('platform_key_save_conflict', '账号已保存其他 API key，请核对当前配置，不会覆盖已有密钥', 409)
      if (!key) {
        const endpoint = this.apiEndpointStore.create({ kind: 'openai', name: `OpenAI API · ${context.account.email}` })
        key = this.apiEndpointStore.addKey(endpoint.id, {
          api_key: created.apiKey,
          source_vm_id: context.vm.id,
          source_account_id: context.accountId,
        })
      } else if (changed) {
        this.apiEndpointStore.updateKey(key.id, { api_key: created.apiKey, disabled: false, cooldown_until: null })
      }
      if (created.organizationName || created.projectId)
        this.repo.upsertOrg(created.organizationId, {
          ...(created.organizationName ? { display_name: created.organizationName } : {}),
          ...(created.projectId ? { project_id: created.projectId } : {}),
        })
      this.repo.upsertAccount(context.accountId, {
        vm_id: context.vm.id,
        organization_id: created.organizationId,
        key_id: key.id,
        enabled: current?.key_id === key.id ? !!current.enabled : true,
        ...(!existing || changed ? { setup_status: 'ready', last_error: null, call_error: null } : {}),
      })
      return this.repo.getKey(key.id)
    })
  }

  setup(vmId, accountId) {
    const context = this.assertAccountIdentity(vmId, accountId)
    if (!context.record?.key_id && !['claimed', 'pending'].includes(context.record?.claim_status))
      throw problem('api_promo_link_required', '请先查询并领取 API 赠额')
    this.enqueue(context, 'setup', true)
    return this.view(context.vm)
  }

  async refresh(vmId) {
    const context = this.credits.accountForVm(vmId)
    if (context.record?.key_id) this.enqueue(context, 'balance', true)
    else if (context.record?.claim_status === 'pending') await this.credits.refreshClaim(vmId)
    return this.view(context.vm)
  }

  enqueue(context, kind, interactive) {
    const vmId = context.vm.id
    const existing = this.jobs.get(vmId)
    if (existing) {
      if (existing.kind === 'balance' && kind === 'setup' && !existing.promoted) {
        existing.promoted = true
        // The HTTP refresh may be waiting for the same browser window.
        existing.abort.abort()
        void existing.finished.then(() => {
          if (!existing.promoted || this.stopped) return
          try {
            const current = this.credits.accountForVm(vmId)
            if (current.accountId === existing.accountId) this.enqueue(current, 'setup', true)
          } catch {
            /* A deleted slot has no task to promote. */
          }
        })
      } else if (kind === 'balance' && interactive && existing.kind === 'balance') {
        existing.interactive = true
      }
      return existing
    }
    if (!hasBoundExit(context.vm.proxy) || !hostProxyUrlForVm(context.vm))
      throw problem('proxy_required', '账号未绑定可用代理')
    let finished
    const job = {
      abort: new AbortController(),
      finished: new Promise((resolve) => {
        finished = resolve
      }),
      resolveFinished: () => finished(),
      vmId,
      accountId: context.accountId,
      kind,
      interactive,
      phase: 'queued',
      phaseMessage: kind === 'setup' ? 'API 配置任务已排队' : '余额刷新已排队',
    }
    if (kind === 'setup')
      this.repo.upsertAccount(context.accountId, { vm_id: vmId, setup_status: 'configuring', last_error: null })
    this.jobs.set(vmId, job)
    if (interactive) this.queue.unshift(job)
    else this.queue.push(job)
    this.drain()
    return job
  }

  drain() {
    if (this.stopped) return
    this.running = true
    while (this.queue.length) {
      const job = this.queue.shift()
      job.execution = this.runJob(job)
    }
    this.draining = Promise.allSettled([...this.jobs.values()].map((job) => job.finished))
  }

  async runJob(job) {
    try {
      await this.run(job)
      this.balanceFailedAt.delete(job.accountId)
    } catch (error) {
      let current
      try {
        current = this.credits.accountForVm(job.vmId)
      } catch {}
      if (error.code === 'platform_account_mismatch') {
        const live = this.sessions.get(job.vmId)
        if (live) live.persistable = false
      }
      if (current?.accountId === job.accountId && !job.abort.signal.aborted && this.jobs.get(job.vmId) === job) {
        this.balanceFailedAt.set(job.accountId, this.now())
        const login = error.code === 'platform_login_required'
        this.repo.upsertAccount(job.accountId, {
          setup_status: login ? 'needs_login' : 'error',
          last_error: safeMessage(error),
        })
        if (current.record?.organization_id)
          this.repo.upsertOrg(current.record.organization_id, { balance_error: safeMessage(error) })
      }
    } finally {
      const live = this.sessions.get(job.vmId)
      let terminal
      try {
        if (live?.job === job) {
          await this.persistSession(live)
          const status = this.repo.getAccount(job.accountId)?.setup_status || 'error'
          terminal = {
            status: status === 'ready' ? 'api_ready' : status,
            message: this.repo.getAccount(job.accountId)?.last_error,
          }
          live.adapter?.dispose?.()
          live.inputLocked = false
          live.cancel = null
          live.checkLogin = null
          await this.browserManager.release(live)
        }
      } catch (error) {
        terminal = null
        // Business work is finished; the shared browser manager retains failed
        // cleanup ownership and exposes its retryable close_failed state.
        console.warn('[openai-api] browser release failed', error.code || 'browser_cleanup_failed')
      } finally {
        if (live?.job === job && this.sessions.get(job.vmId) === live) this.sessions.delete(job.vmId)
        if (this.jobs.get(job.vmId) === job) this.jobs.delete(job.vmId)
        job.resolveFinished()
        this.running = this.jobs.size > 0
      }
      // A retry offered by this status must find the finished job removed.
      if (terminal) this.browserManager.setStatus(live, terminal.status, terminal.message)
    }
  }

  assertCurrent(job) {
    job.abort.signal.throwIfAborted()
    if (this.jobs.get(job.vmId) !== job) throw problem('api_task_replaced', 'API 任务已取消或替换')
    const context = this.credits.accountForVm(job.vmId)
    if (context.accountId !== job.accountId) throw problem('api_account_changed', '账号已更换，请重新打开配置', 409)
    const proxyUrl = hostProxyUrlForVm(context.vm)
    if (!hasBoundExit(context.vm.proxy) || !proxyUrl) throw problem('proxy_required', '账号未绑定可用代理')
    if (job.proxyUrl && job.proxyUrl !== proxyUrl)
      throw problem('api_proxy_changed', '账号代理已更换，请重新打开配置', 409)
    return context
  }

  async run(job) {
    if (job.kind === 'balance') return this.runBalance(job)
    return this.runBrowser(job)
  }

  async runBalance(job) {
    // HTTP jobs share one queue without reserving or launching a browser.
    const previous = this.balanceTail
    let release
    const finished = new Promise((resolve) => {
      release = resolve
    })
    this.balanceTail = previous.then(() => finished)
    try {
      job.phase = 'queued'
      job.phaseMessage = '等待前序余额刷新任务完成'
      await waitForSignal(previous, job.abort.signal)
      while (true) {
        const manual = [...this.browserManager.jobs.values()].find((live) => live.retained)
        if (!manual) break
        job.phaseMessage = '等待正在操作的账号浏览器关闭'
        await waitForSignal(manual.closed, job.abort.signal)
      }
      if (!job.interactive && !balanceRefreshIntervalMinutes(this.getRouting())) return
      const context = this.assertCurrent(job)
      job.proxyUrl = hostProxyUrlForVm(context.vm)
      const record = context.record
      const key = this.repo.getKey(record?.key_id)
      if (!key || key.source_vm_id !== job.vmId || key.source_account_id !== job.accountId)
        throw problem('api_key_account_mismatch', '已保存的 API key 与当前账号不匹配', 409)
      const profile = this.profileRepo.get(job.vmId)
      if (profile?.account_id && profile.account_id !== job.accountId)
        throw problem('platform_account_mismatch', '保存的 Platform 会话与当前账号不一致', 409)
      const session = profile?.billing_session
      if (!session?.headers || session.organization_id !== record.organization_id)
        throw problem('platform_login_required', '尚未保存 Billing 会话，请连接 Platform')
      job.phase = 'refreshing'
      job.phaseMessage = '正在通过 Billing 会话刷新余额'
      const { summary, cookies } = await this.fetchBalance({
        session,
        storageState: profile.storage_state,
        proxyUrl: job.proxyUrl,
        organizationId: record.organization_id,
        signal: job.abort.signal,
      })
      this.assertCurrent(job)
      if (this.browserManager.jobs.get(job.vmId)?.retained)
        throw problem('platform_browser_busy', '账号浏览器正在操作，请关闭后刷新余额', 409)
      const currentProfile = this.profileRepo.get(job.vmId)
      this.profileRepo.upsert(job.vmId, {
        storage_state: { ...currentProfile.storage_state, cookies, cookies_pending: true },
      })
      this.saveBalance(job, record.organization_id, summary)
      this.repo.upsertAccount(job.accountId, { setup_status: 'ready', last_error: null })
    } finally {
      release()
    }
  }

  async runBrowser(job) {
    const context = this.assertCurrent(job)
    job.proxyUrl = hostProxyUrlForVm(context.vm)
    job.phase = 'queued'
    job.phaseMessage = '等待账号浏览器就绪'
    const live = await this.browserManager.acquire(job.vmId, {
      purpose: 'platform',
      interactive: true,
      retain: true,
      signal: job.abort.signal,
    })
    if (this.stopped || job.abort.signal.aborted) {
      await this.browserManager.close(job.vmId)
      return
    }
    this.assertCurrent(job)
    const browser = live.browser
    live.job = job
    live.waiting = false
    live.inputLocked = true
    this.sessions.set(job.vmId, live)
    job.phase = 'refreshing'
    job.phaseMessage = '正在连接 Platform 以更新余额'
    this.browserManager.setStatus(live, 'opening', '正在打开 OpenAI Platform')
    const adapter = new this.Adapter({
      page: browser.page,
      context: browser.context,
      email: context.account.email,
      organizationId: context.record?.organization_id,
    })
    live.adapter = adapter
    const browserSignal = AbortSignal.any([job.abort.signal, live.closeSignal])
    await navigatePlatformForObservation(browser.page, 'https://platform.openai.com/settings/organization/general', {
      timeout: 45_000,
      signal: browserSignal,
    })
    let identity = await adapter.inspect({ timeout: 30_000, signal: browserSignal })
    if (!identity.authenticated) {
      this.repo.upsertAccount(job.accountId, { setup_status: 'needs_login', last_error: null })
      live.inputLocked = false
      this.browserManager.setStatus(live, 'needs_login', '请在此窗口完成 OpenAI Platform 登录')
      identity = await this.waitForLogin(live)
    }
    if (String(identity.email || '').toLowerCase() !== String(context.account.email || '').toLowerCase())
      throw problem('platform_account_mismatch', 'Platform 登录邮箱与当前账号不一致', 409)
    live.identityVerified = true
    live.inputLocked = true
    this.browserManager.bindAccount(live, job.accountId)
    this.assertCurrent(job)
    this.repo.upsertAccount(job.accountId, { setup_status: 'configuring', last_error: null })
    this.browserManager.setStatus(
      live,
      'configuring',
      context.record?.key_id ? '正在更新 Billing 会话' : '正在配置账号 API，请保留此窗口…',
    )
    await this.persistSession(live)
    let record = this.repo.getAccount(job.accountId)
    let organizationId = record.organization_id || identity.organizationId
    // A sole owned organization can be chosen for an external claim only after real Platform login.
    if (!organizationId && identity.organizations?.length === 1) organizationId = identity.organizations[0].id
    if (!organizationId) throw problem('api_org_required', '请在 Platform 中选择接收赠额的组织')
    const existingKey = record.key_id ? this.repo.getKey(record.key_id) : null
    if (existingKey && (existingKey.source_vm_id !== job.vmId || existingKey.source_account_id !== job.accountId))
      throw problem('api_key_account_mismatch', '已保存的 API key 与当前账号不匹配', 409)
    if (!existingKey) {
      const keyName = (job.keyName ||=
        'vm2api-' +
        crypto.createHash('sha256').update(job.accountId).digest('hex').slice(0, 12) +
        '-' +
        crypto.randomBytes(4).toString('hex'))
      const saveKey = async (created) => {
        assertSetupCurrent()
        if (!created.apiKey || !created.projectId) throw problem('platform_key_missing', 'Platform 未返回完整项目 key')
        const selectedOrganizationId = created.organizationId || organizationId
        if (selectedOrganizationId !== organizationId)
          throw problem('platform_key_save_conflict', '新 key 的组织与当前配置不一致，请核对当前账号配置', 409)
        const organizationName =
          created.organizationName || identity.organizations?.find((x) => x.id === organizationId)?.name || 'OpenAI'
        this.saveBoundKey(
          context,
          {
            apiKey: created.apiKey,
            organizationId,
            organizationName,
            projectId: created.projectId,
          },
          { assertCurrent: assertSetupCurrent },
        )
        this.reload()
      }
      const previousCheckLogin = live.checkLogin
      const setupSignal = AbortSignal.any([job.abort.signal, live.closeSignal])
      const assertSetupCurrent = () => {
        setupSignal.throwIfAborted()
        return this.assertCurrent(job)
      }
      live.checkLogin = () => {
        assertSetupCurrent()
        return adapter.continueKeySetup?.()
      }
      try {
        const created = await adapter.configure({
          organizationId,
          keyName,
          onKey: saveKey,
          signal: setupSignal,
          assertCurrent: assertSetupCurrent,
          onState: (status, message) => {
            assertSetupCurrent()
            const waiting = status === 'awaiting_key_input' || status === 'key_save_failed'
            live.waiting = waiting
            live.inputLocked = !waiting
            this.browserManager.setStatus(live, status, message)
          },
        })
        if (!this.repo.getAccount(job.accountId).key_id && created?.apiKey) await saveKey(created)
      } finally {
        live.checkLogin = previousCheckLogin
        live.waiting = false
        live.inputLocked = true
      }
    }
    record = this.repo.getAccount(job.accountId)
    if (!record.key_id) throw problem('platform_key_missing', '项目 key 尚未完成保存')
    try {
      await this.updateBalance(live, organizationId)
    } catch (error) {
      this.assertCurrent(job)
      if (existingKey || error.code === 'platform_login_required') throw error
      this.repo.upsertOrg(organizationId, { balance_error: safeMessage(error) })
    }
    this.assertCurrent(job)
    this.repo.upsertAccount(job.accountId, { setup_status: 'ready', last_error: null })
    this.reload()
    this.browserManager.setStatus(live, 'api_ready', 'API 配置已完成')
  }

  async updateBalance(live, organizationId) {
    this.assertCurrent(live.job)
    live.job.phase = 'refreshing'
    live.job.phaseMessage = '正在读取当前组织的官方 Billing 余额'
    const signal = AbortSignal.any([live.job.abort.signal, live.closeSignal])
    const result = await live.adapter.readBalance({ organizationId, signal })
    const billingSession = live.adapter.billingSessionFor(organizationId)
    if (!billingSession)
      throw problem('platform_billing_session_missing', '官方 Billing 尚未返回可复用会话，请重试连接 Platform', 409)
    const storage = { cookies: await live.browser.exportCookies() }
    this.assertCurrent(live.job)
    this.profileRepo.upsert(live.vmId, {
      account_id: live.job.accountId,
      billing_session: billingSession,
      storage_state: storage,
    })
    this.saveBalance(live.job, organizationId, result)
  }

  saveBalance(job, organizationId, result) {
    this.assertCurrent(job)
    if (result.balance == null || !/^-?\d+(?:\.\d+)?$/.test(String(result.balance)))
      throw problem('platform_balance_missing', '官方 Billing 尚未返回可用余额')
    this.repo.upsertOrg(organizationId, {
      balance: String(result.balance),
      paid_balance: result.paid_balance ?? null,
      grants: result.grants || [],
      next_expiring_amount: result.next_expiring_amount ?? null,
      next_expiring_at: result.next_expiring_at ?? null,
      balance_checked_at: new Date(this.now()).toISOString(),
      balance_error: null,
    })
  }

  async persistSession(live) {
    if (live.persistable === false) return
    try {
      await this.browserManager.persist(live)
    } catch {}
  }

  async waitForLogin(live) {
    live.waiting = true
    live.job.phase = 'needs_login'
    live.job.phaseMessage = '请在账号浏览器中完成 Platform 登录'
    return new Promise((resolve, reject) => {
      let inspecting = false
      const finish = (value, error) => {
        clearInterval(timer)
        live.closeSignal.removeEventListener('abort', live.cancel)
        live.waiting = false
        live.checkLogin = null
        live.cancel = null
        if (!error) {
          live.job.phase = 'refreshing'
          live.job.phaseMessage = '正在核对 Platform 登录及组织'
        }
        error ? reject(error) : resolve(value)
      }
      live.cancel = () => finish(null, problem('platform_login_required', '登录尚未完成，可继续配置'))
      live.closeSignal.addEventListener('abort', live.cancel, { once: true })
      live.checkLogin = async () => {
        if (inspecting) return
        inspecting = true
        try {
          this.assertCurrent(live.job)
          if (this.now() - live.touchedAt > IDLE_TIMEOUT) return live.cancel()
          const identity = await live.adapter.inspect()
          if (identity.authenticated) finish(identity)
        } catch (error) {
          finish(null, error)
        } finally {
          inspecting = false
        }
      }
      const timer = setInterval(() => void live.checkLogin?.(), 3_000)
      timer.unref?.()
    })
  }

  browserTicket(vmId) {
    this.credits.accountForVm(vmId)
    if (!this.jobs.has(vmId) || this.jobs.get(vmId).kind === 'balance') this.setup(vmId)
    return this.browserManager.browserTicket(vmId, { purpose: 'platform' })
  }

  handleUpgrade(req, socket, head) {
    return this.browserManager.handleUpgrade(req, socket, head)
  }

  async cancel(vmId, { forget = false, closeBrowser = true } = {}) {
    const active = this.sessions.get(vmId)
    if (!closeBrowser && active && !active.waiting)
      throw problem('platform_browser_busy', 'API 配置正在执行，请完成后再开始 OAuth 登录', 409)
    const currentJob = this.jobs.get(vmId)
    if (currentJob) {
      currentJob.promoted = null
      currentJob.abort.abort()
    }
    const queued = this.queue.filter((job) => job.vmId === vmId)
    this.queue = this.queue.filter((job) => job.vmId !== vmId)
    for (const job of queued) {
      job.resolveFinished()
      this.jobs.delete(vmId)
    }
    this.sessions.get(vmId)?.cancel?.()
    if (closeBrowser) await this.browserManager.close(vmId, { forget })
    const job = this.jobs.get(vmId)
    if (job) await job.finished
  }

  reload() {
    this.apiScheduler.reload(this.apiEndpointStore.listRaw())
  }

  async tick() {
    if (this.ticking || this.stopped) return
    this.ticking = true
    try {
      const interval = balanceRefreshIntervalMinutes(this.getRouting()) * 60_000
      const dueOrgs = new Set()
      const accounts = this.repo.listRefreshCandidates?.(interval > 0) ?? this.repo.listAccounts()
      const eligible = (a) =>
        interval &&
        a?.enabled &&
        a.key_id &&
        a.organization_id &&
        a.setup_status !== 'needs_login' &&
        !dueOrgs.has(a.organization_id) &&
        this.now() - (this.balanceFailedAt.get(a.account_id) ?? -Infinity) >= interval
      let snapshotValid = true
      for (const account of accounts) {
        if (this.stopped) break
        const pending = account.claim_status === 'pending' && account.operation_id
        // A recent clock can save a slot read, but cannot authorize a refresh.
        if (!pending) {
          if (!eligible(account)) continue
          if (snapshotValid && account.checked_at && this.now() - Date.parse(account.checked_at) < interval) continue
        }
        let context
        try {
          context = this.credits.accountForVm(account.vm_id)
          if (context.accountId !== account.account_id) continue
          if (pending) {
            snapshotValid = false
            await this.credits.refreshClaim(account.vm_id).catch(() => {})
            if (this.stopped || !eligible(account)) continue
            context = this.credits.accountForVm(account.vm_id)
            if (context.accountId !== account.account_id) continue
          }
        } catch {
          continue
        }
        const current = context.record === undefined ? account : context.record
        if (
          !eligible(current) ||
          current.vm_id !== account.vm_id ||
          current.organization_id !== account.organization_id
        )
          continue
        const org = this.repo.getOrg(current.organization_id)
        if (this.now() - Date.parse(org?.balance_checked_at || org?.updated_at || 0) < interval) continue
        try {
          this.enqueue(context, 'balance', false)
          dueOrgs.add(account.organization_id)
        } catch {
          /* The next cycle can use a restored proxy. */
        }
      }
    } finally {
      this.ticking = false
    }
  }

  start() {
    this.stopped = false
    this.browserManager.start()
    if (this.timer) return
    this.timer = setInterval(() => void this.tick(), 30_000)
    this.timer.unref?.()
  }

  async stop() {
    this.stopped = true
    clearInterval(this.timer)
    this.timer = null
    for (const job of this.queue) {
      job.resolveFinished()
      this.jobs.delete(job.vmId)
    }
    this.queue.length = 0
    for (const job of this.jobs.values()) job.abort.abort()
    if (this.ownsBrowserManager) await this.browserManager.stop()
    else for (const vmId of this.jobs.keys()) await this.browserManager.close(vmId)
    await this.draining
  }
}

function safeMessage(error) {
  return String(error?.message || 'API 配置失败')
    .replace(/sk-[A-Za-z0-9_-]+/g, '[key]')
    .slice(0, 300)
}

const PLATFORM_ORIGIN = 'https://platform.openai.com'
const KEYS_URL = `${PLATFORM_ORIGIN}/api-keys`
const BILLING_URL = `${PLATFORM_ORIGIN}/settings/organization/billing/overview`
export const BILLING_CREDIT_GRANTS_URL = 'https://api.openai.com/v1/dashboard/billing/credit_grants'
const BILLING_HEADERS = new Set([
  'accept',
  'accept-language',
  'authorization',
  'openai-organization',
  'origin',
  'referer',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'user-agent',
])
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const ORGANIZATION_ID = /^org[-_][a-z\d_-]+$/i
const PROJECT_ID = /^proj[-_][a-z\d_-]+$/i
const SECRET_KEY = /^sk-[a-z\d_-]{16,}$/i
const EXPIRATION_LABEL = /^(?:expiration|expiry|有效期(?:限)?|到期时间|过期时间|有効期限)\s*[:：]?/i
const NEVER = /^(?:never|no expiration|永不过期|永不|无期限|無期限|期限なし|なし)$/i
const KEY_INPUT_MESSAGE = '请手动选择期限并创建密钥，创建后会自动保存；不要关闭完整密钥弹窗。'

function problem(code, message, status = 409) {
  return Object.assign(new Error(message), { code, status })
}

function expectedPlatformNavigation(value, target) {
  const url = new URL(value)
  return (
    (url.origin === target.origin && url.pathname.replace(/\/$/, '') === target.pathname.replace(/\/$/, '')) ||
    ['https://auth.openai.com', 'https://auth0.openai.com'].includes(url.origin) ||
    (url.origin === PLATFORM_ORIGIN && /^\/(?:auth|login)(?:\/|$)/.test(url.pathname))
  )
}

// All observers retire synchronously on the first terminal event. In-flight page
// operations may settle later, including after a timeout or a caller abort.
function waitForPage(page, signal, timeout, timeoutError, observe) {
  signal?.throwIfAborted()
  const closedError = () => problem('platform_browser_closed', '账号浏览器已关闭')
  if (page.isClosed?.()) throw closedError()
  return new Promise((resolve, reject) => {
    const listeners = []
    const watch = {
      done: false,
      on(event, handler) {
        listeners.push([event, handler])
        page.on(event, handler)
      },
      resolve: (value) => finish(resolve, value),
      reject: (error) => finish(reject, error),
    }
    function finish(settle, value) {
      if (watch.done) return
      watch.done = true
      clearTimeout(deadline)
      clearTimeout(watch.poll)
      for (const [event, handler] of listeners) page.off(event, handler)
      signal?.removeEventListener('abort', aborted)
      settle(value)
    }
    function cancel(reason) {
      if (watch.done) return
      watch.reject(reason)
      watch.onCancel?.(reason)
    }
    const aborted = () => cancel(signal.reason)
    const deadline = setTimeout(() => (timeoutError ? cancel(timeoutError()) : watch.resolve(false)), timeout)
    watch.on('close', () => cancel(closedError()))
    signal?.addEventListener('abort', aborted, { once: true })
    try {
      observe(watch)
    } catch (error) {
      watch.reject(error)
    }
  })
}

/** A Chromium navigation abort is provisional only when this window actually continues. */
export async function navigatePlatformForObservation(page, url, { timeout = 30_000, signal, observed } = {}) {
  const expired = () => problem('platform_navigation_timeout', '等待官方页面接续导航超时，请在账号浏览器核对页面。')
  return waitForPage(page, signal, timeout, expired, (watch) => {
    const initialUrl = page.url()
    const target = new URL(url)
    let abortedNavigation = false
    let continued = false
    const confirm = () => {
      continued = true
      if (abortedNavigation) watch.resolve()
    }
    if (observed) observed.then(confirm, watch.reject)
    else
      watch.on('framenavigated', (frame) => {
        if (frame === page.mainFrame() && expectedPlatformNavigation(frame.url(), target)) confirm()
      })
    Promise.resolve()
      .then(() => {
        if (!watch.done) return page.goto(url, { waitUntil: 'domcontentloaded', timeout })
      })
      .then(
        () => watch.resolve(),
        (error) => {
          if (watch.done) return
          if (!/net::ERR_ABORTED/.test(error?.message || '')) return watch.reject(error)
          abortedNavigation = true
          if (continued || (!observed && page.url() !== initialUrl && expectedPlatformNavigation(page.url(), target)))
            watch.resolve()
        },
      )
  })
}

function withinBillingRead(page, signal, read) {
  const expired = () =>
    problem('platform_balance_unavailable', '等待当前组织的官方 Billing 余额超时，请在登录窗口核对页面。')
  return waitForPage(page, signal, 30_000, expired, (watch) => {
    const controller = new AbortController()
    const deadline = Date.now() + 30_000
    watch.onCancel = (reason) => controller.abort(reason)
    read({ signal: controller.signal, remaining: () => Math.max(1, deadline - Date.now()) }).then(
      watch.resolve,
      watch.reject,
    )
  })
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function items(value, fallback = []) {
  return Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : fallback
}

// The first owner of a local ID uses the ID directly. Only collisions need a
// qualified key. Validated IDs never contain the separator.
function metadataKey(rows, id, owner) {
  const first = rows.get(id)
  if (first === undefined || (first && (first.organizationId || null) === (owner || null))) return id
  return (owner || '') + ':' + id
}

function addEntity(rows, value, owner) {
  const pattern = owner === undefined ? ORGANIZATION_ID : PROJECT_ID
  if (!value || typeof value !== 'object' || !pattern.test(text(value.id))) return
  const id = value.id
  const key = owner === undefined ? id : metadataKey(rows, id, owner)
  if (rows.has(key)) return id
  const row = { id, name: text(value.title || value.name || value.display_name) || id }
  if (owner !== undefined) {
    if (value.is_default === true) row.is_default = true
    if (value.is_initial === true) row.is_initial = true
    row.organizationId = owner
  }
  rows.set(key, row)
  return id
}

// The public arrays may have been replaced, reordered or populated by a caller.
// Match the first live pair, even when an invalid stored ID resembles a map key.
function sameEntity(row, id, owner) {
  return row.id === id && (row.organizationId || null) === (owner || null)
}

function mergeMetadata(target, pending) {
  if (!pending.size) return
  if (pending.size === 1) {
    const update = pending.values().next().value
    const { id, organizationId } = update
    for (let i = 0; i < target.length; i++) {
      const row = target[i]
      if (!sameEntity(row, id, organizationId)) continue
      Object.assign(row, update)
      return
    }
    target.push(update)
    return
  }
  let remaining = pending.size
  for (const row of target) {
    const key = metadataKey(pending, row.id, row.organizationId)
    const update = pending.get(key)
    if (!update || !sameEntity(row, update.id, update.organizationId)) continue
    Object.assign(row, update)
    remaining--
    if (!remaining) return
    // Keep a consumed primary slot distinguishable from an unseen ID.
    pending.set(key, null)
  }
  for (const row of pending.values()) if (row) target.push(row)
}

/** Keep identity metadata only; session tokens and response bodies are never retained. */
export function platformIdentityObservation(url, payload, organizationHeader = '') {
  const view = collectIdentity(new URL(url).pathname, payload, organizationHeader)
  return { ...view, organizations: [...view.organizations.values()], projects: [...view.projects.values()] }
}

function collectIdentity(path, payload, organizationHeader) {
  const self = /\/(?:me|user|profile|onboarding|session)(?:\/|$)/i.test(path)
  const user =
    self &&
    [payload?.user, payload?.profile, payload?.data?.user, payload?.data, payload].find((value) =>
      EMAIL.test(text(value?.email)),
    )
  const email = text(user?.email) || null
  const currentOrganization =
    text(organizationHeader) ||
    text(payload?.organization_id || payload?.org_id) ||
    path.match(/\/organizations\/(org[-_][a-z\d_-]+)(?:\/|$)/i)?.[1]
  const organizationId = ORGANIZATION_ID.test(currentOrganization) ? currentOrganization : null
  const organizations = new Map()
  const projects = new Map()
  const projectOrganizationIds = new Set()
  const organizationPath = /\/(?:organizations|orgs)(?:\/|$)/i.test(path)
  if (self || organizationPath) {
    for (const value of [
      payload?.user?.orgs,
      payload?.user?.organizations,
      payload?.organizations,
      payload?.orgs,
      payload?.data?.organizations,
      payload?.data?.orgs,
    ]) {
      if (!value) continue
      for (const row of items(value)) {
        const organization = addEntity(organizations, row)
        const nested = organization && items(row.projects, null)
        if (!nested) continue
        projectOrganizationIds.add(organization)
        for (const project of nested) addEntity(projects, project, organization)
      }
    }
    if (organizationPath) {
      for (const row of items(payload)) addEntity(organizations, row)
      addEntity(organizations, payload)
    }
  }
  if (/\/projects\/?$/i.test(path)) {
    for (const row of items(payload?.projects || payload)) addEntity(projects, row, organizationId)
    addEntity(projects, payload?.project || payload, organizationId)
    if (organizationId && (items(payload, null) || items(payload?.projects, null)))
      projectOrganizationIds.add(organizationId)
  }
  return { email, organizations, projects, projectOrganizationIds: [...projectOrganizationIds], organizationId }
}

const MONEY_FIELDS = new Set(['total_available', 'total_paid_available', 'grant_amount', 'used_amount'])

function decimal(value) {
  if (typeof value !== 'string') return null
  const match = value.match(/^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i)
  if (!match) return null
  const fraction = match[3] || ''
  const scale = fraction.length - Number(match[4] || 0)
  let units = BigInt(match[2] + fraction) * (match[1] ? -1n : 1n)
  if (scale < 0) units *= 10n ** BigInt(-scale)
  return { units, scale: Math.max(0, scale) }
}

function decimalText({ units, scale }) {
  const negative = units < 0n
  let digits = (negative ? -units : units).toString().padStart(scale + 1, '0')
  if (scale) digits = `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/\.?0+$/, '')
  return `${negative && units !== 0n ? '-' : ''}${digits}`
}

function combineDecimals(a, b, subtract = false) {
  const scale = Math.max(a.scale, b.scale)
  return {
    units: a.units * 10n ** BigInt(scale - a.scale) + b.units * 10n ** BigInt(scale - b.scale) * (subtract ? -1n : 1n),
    scale,
  }
}

function grantTime(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const date = new Date(value * 1000)
  return Number.isFinite(date.getTime()) ? date : null
}

/** Read monetary JSON tokens before JavaScript can round them to binary floats. */
export function parsePlatformCreditSummary(raw, now = Date.now()) {
  const payload = JSON.parse(raw, (key, value, context) =>
    MONEY_FIELDS.has(key) && typeof value === 'number' ? context.source : value,
  )
  const balance = decimal(payload?.total_available)
  const paid = decimal(payload?.total_paid_available)
  const grants = []
  let nextExpiry = Infinity
  let expiring = null
  for (const row of items(payload?.grants)) {
    if (!row || row.is_scheduled || row.is_held_for_prepaid_transition) continue
    const effectiveAt = grantTime(row.effective_at)
    if (!effectiveAt || effectiveAt.getTime() > now) continue
    const expiresAt = row.expires_at === null ? null : grantTime(row.expires_at)
    if (row.expires_at !== null && (!expiresAt || expiresAt.getTime() <= now)) continue
    const granted = decimal(row.grant_amount)
    const used = decimal(row.used_amount)
    if (!granted || !used || granted.units < 0n || used.units < 0n) continue
    const remaining = combineDecimals(granted, used, true)
    if (remaining.units <= 0n) continue
    grants.push({
      id: text(row.id),
      name: text(row.name || row.title) || 'API credit',
      granted: decimalText(granted),
      remaining: decimalText(remaining),
      effective_at: effectiveAt.toISOString(),
      expires_at: expiresAt?.toISOString() ?? null,
    })
    // ISO years can differ in width. Compare timestamps and accumulate exact units.
    if (!expiresAt) continue
    const expiry = expiresAt.getTime()
    if (expiry > nextExpiry) continue
    expiring = expiry === nextExpiry ? combineDecimals(expiring, remaining) : remaining
    nextExpiry = expiry
  }
  return {
    balance: balance ? decimalText(balance) : null,
    paid_balance: paid ? decimalText(paid) : null,
    grants,
    next_expiring_amount: expiring ? decimalText(expiring) : null,
    next_expiring_at: expiring ? new Date(nextExpiry).toISOString() : null,
  }
}

/** Accept only an unmasked secret returned by the key-creation request. */
export function createdPlatformKey(url, method, payload) {
  if (method !== 'POST' || !/(?:api[-_]?keys|\/keys)(?:\/|$)/i.test(new URL(url).pathname)) return null
  const rows = [payload?.api_key, payload?.key, payload?.data?.api_key, payload?.data, payload]
  for (const row of rows) {
    if (typeof row === 'string' && SECRET_KEY.test(row)) return { apiKey: row, remoteKeyId: null }
    if (!row || typeof row !== 'object') continue
    const secret = [row.secret, row.secret_key, row.api_key, row.key, row.value, row.sensitive_id].find(
      (value) => typeof value === 'string' && SECRET_KEY.test(value),
    )
    if (secret) return { apiKey: secret, remoteKeyId: text(row.id) || null }
  }
  return null
}

function escaped(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function visibleOne(elements) {
  const visible = []
  for (const element of elements) {
    if (await element.isVisible()) visible.push(element)
    else await element.dispose()
  }
  if (visible.length === 1) return visible[0]
  await Promise.all(visible.map((element) => element.dispose()))
  return null
}

// Chromium computes accessible names; these helpers only enforce this workflow's
// unique visible control rule, without recreating a locator/auto-wait framework.
async function roleControl(page, scope, role, name) {
  const matched = []
  for (const element of await scope.$$(`aria/[role="${role}"]`)) {
    const node = await page.accessibility.snapshot({ root: element, interestingOnly: false })
    if (node && (typeof name === 'string' ? node.name === name : name.test(node.name))) matched.push(element)
    else await element.dispose()
  }
  return visibleOne(matched)
}

async function labelledControl(scope, labelName, selector) {
  const labels = []
  for (const label of await scope.$$('label')) {
    if (labelName.test(text(await label.evaluate((element) => element.textContent)))) labels.push(label)
    else await label.dispose()
  }
  const label = await visibleOne(labels)
  if (!label) return null
  try {
    const control = await label.evaluateHandle((element, selector) => {
      if (element.control?.matches(selector)) return element.control
      const controls = [...(element.parentElement?.querySelectorAll(selector) || [])].filter((candidate) => {
        const bounds = candidate.getBoundingClientRect()
        return bounds.width > 0 && bounds.height > 0 && candidate.checkVisibility({ visibilityProperty: true })
      })
      return controls.length === 1 ? controls[0] : null
    }, selector)
    const element = control.asElement()
    if (element && (await element.isVisible())) return element
    await control.dispose()
    return null
  } finally {
    await label.dispose()
  }
}

async function button(page, scope, name, message, timeout = 15_000) {
  try {
    const ready = await page.waitForFunction(
      (root, source, flags) => {
        const match = new RegExp(source, flags)
        return [...(root || document).querySelectorAll('button, [role="button"]')].some((element) => {
          const labelled = (element.getAttribute('aria-labelledby') || '')
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent || '')
            .join(' ')
            .trim()
          const name = element.getAttribute('aria-label') || labelled || element.textContent || ''
          const bounds = element.getBoundingClientRect()
          return (
            bounds.width > 0 &&
            bounds.height > 0 &&
            element.checkVisibility({ visibilityProperty: true }) &&
            match.test(name.replace(/\s+/g, ' ').trim())
          )
        })
      },
      { timeout },
      scope === page ? null : scope,
      name.source,
      name.flags,
    )
    await ready.dispose()
  } catch {
    throw problem('platform_page_changed', message)
  }
  const found = await roleControl(page, scope, 'button', name)
  if (!found) throw problem('platform_page_changed', '官方页面的操作入口不唯一，请核对后重试配置')
  return found
}

export class PlatformAdapter {
  constructor({ page, context, email, organizationId = '', onKey = null, now = Date.now }) {
    this.page = page
    this.context = context
    this.email = text(email).toLowerCase()
    this.organizationId = organizationId
    this.onKey = onKey
    this.now = now
    this.identity = { email: null, organizations: [], projects: [], organizationId: null }
    this.projectLists = new Set()
    this.creditSummaries = new Map()
    this.billingSessions = new Map()
    this.creditSequences = new Map()
    this.creditSequence = 0
    this.creditRequests = new WeakMap()
    this.createdKey = null
    this.keySave = null
    this.keyCallback = null
    this.keySetup = null
    this.pending = new Set()
    this.keyRequests = new WeakMap()
    this.responseHandler = (response) => {
      const pending = this.observe(response).catch(() => {})
      this.pending.add(pending)
      pending.finally(() => this.pending.delete(pending))
    }
    page.on('response', this.responseHandler)
    this.requestHandler = (request) => {
      try {
        if (request.url().split('?')[0] === BILLING_CREDIT_GRANTS_URL && request.method() === 'GET')
          this.creditRequests.set(request, ++this.creditSequence)
        const setup = this.keySetup
        const pending = this.observeKeyRequest(request).catch((error) => {
          if (setup && this.keySetup === setup) setup.reject(error)
        })
        this.keyRequests.set(request, pending)
        this.pending.add(pending)
        pending.finally(() => this.pending.delete(pending))
      } catch (error) {
        this.keySetup?.reject(error)
      }
    }
    page.on('request', this.requestHandler)
  }

  dispose() {
    if (this.keySetup) {
      this.keySetup.reject(problem('platform_browser_closed', '账号浏览器已关闭'))
      this.endKeySetup(this.keySetup)
    }
    this.page.off('response', this.responseHandler)
    this.page.off('request', this.requestHandler)
    this.billingSessions.clear()
  }

  billingSessionFor(organizationId) {
    if (!this.email || this.identity.email !== this.email) return null
    const session = this.billingSessions.get(organizationId)
    return session ? structuredClone(session) : null
  }

  async observe(response) {
    const url = new URL(response.url())
    if (!['platform.openai.com', 'api.openai.com'].includes(url.hostname) || !response.ok()) return
    if (!(response.headers()['content-type'] || '').includes('json')) return
    const request = response.request()
    await this.keyRequests.get(request)
    const headers = request.headers()
    const keySetup = this.keySetup
    const matchingKey = !!keySetup && keySetup.request === request
    if (url.origin === 'https://api.openai.com' && url.pathname === '/v1/dashboard/billing/credit_grants') {
      const organizationId = headers['openai-organization']
      if (request.method() !== 'GET' || !ORGANIZATION_ID.test(text(organizationId))) return
      const sequence = this.creditRequests.get(request)
      // A response to a request started before this adapter attached is not a new sample.
      if (!sequence) return
      const summary = parsePlatformCreditSummary(await response.text(), this.now())
      const allHeaders = request.headers()
      if (sequence > (this.creditSequences.get(organizationId) || 0)) {
        this.creditSummaries.set(organizationId, summary)
        this.creditSequences.set(organizationId, sequence)
        if (summary.balance != null && allHeaders.authorization && allHeaders['user-agent']) {
          this.billingSessions.set(organizationId, {
            organization_id: organizationId,
            headers: Object.fromEntries(Object.entries(allHeaders).filter(([name]) => BILLING_HEADERS.has(name))),
            captured_at: new Date(this.now()).toISOString(),
          })
        }
      }
      return
    }
    let payload
    try {
      payload = await response.json()
    } catch (error) {
      if (!matchingKey) throw error
    }
    if (matchingKey && keySetup && this.keySetup === keySetup) keySetup.responseConfirmed = true
    const observed = collectIdentity(url.pathname, payload, headers['openai-organization'])
    if (observed.email) this.identity.email = observed.email.toLowerCase()
    if (observed.organizationId) this.identity.organizationId = observed.organizationId
    for (const organizationId of observed.projectOrganizationIds) this.projectLists.add(organizationId)
    mergeMetadata(this.identity.organizations, observed.organizations)
    mergeMetadata(this.identity.projects, observed.projects)
    const created = createdPlatformKey(url.href, request.method(), payload)
    if (created && matchingKey && !this.createdKey && keySetup && this.keySetup === keySetup) {
      await this.saveCreatedKey(created, keySetup)
    }
  }

  assertKeySetup(setup) {
    setup.signal?.throwIfAborted()
    setup.assertCurrent?.()
    if (this.keySetup !== setup) throw problem('api_task_replaced', 'API 配置任务已结束')
    if (this.identity.email !== this.email)
      throw problem('platform_account_mismatch', '当前 Platform 登录邮箱与这个账号不一致，请退出后使用对应账号登录。')
    if (this.identity.organizationId !== setup.organizationId)
      throw problem('platform_organization_unconfirmed', '当前 Platform 组织已变化，请核对后重新配置。')
  }

  async observeKeyRequest(request) {
    const setup = this.keySetup
    if (!setup || request.method() !== 'POST') return false
    const url = new URL(request.url())
    if (
      url.protocol !== 'https:' ||
      !['platform.openai.com', 'api.openai.com'].includes(url.hostname) ||
      !/(?:api[-_]?keys|\/keys)\/?$/i.test(url.pathname)
    )
      return false
    // Request body retrieval is asynchronous in Puppeteer. Reserve submission
    // immediately so a manual request cannot race a second automatic click.
    setup.requestObserved = true
    const pathScope = url.pathname.match(
      /^\/dashboard\/organizations\/(org[-_][a-z\d_-]+)\/projects\/(proj[-_][a-z\d_-]+)\/api_keys\/?$/i,
    )
    if (/^\/dashboard\/organizations(?:\/|$)/i.test(url.pathname) && !pathScope) {
      setup.domTainted = true
      setup.allowDom = false
      return false
    }
    if (setup.request) {
      if (setup.request !== request) {
        setup.domTainted = true
        setup.allowDom = false
      }
      return setup.request === request
    }
    let body
    try {
      body = JSON.parse(await request.fetchPostData())
    } catch {
      setup.domTainted = true
      return false
    }
    if (this.keySetup !== setup) return false
    if (setup.request && setup.request !== request) {
      setup.domTainted = true
      setup.allowDom = false
      return false
    }
    const headers = request.headers()
    const name = text(body?.name)
    const projects = [
      pathScope?.[2],
      body?.project_id,
      body?.project?.id,
      typeof body?.project === 'string' ? body.project : undefined,
      headers['openai-project'],
    ].filter((value) => value != null)
    const organizations = [
      pathScope?.[1],
      headers['openai-organization'],
      body?.organization_id,
      body?.organization?.id,
      typeof body?.organization === 'string' ? body.organization : undefined,
    ].filter((value) => value != null)
    if (
      name !== setup.keyName ||
      !projects.length ||
      !organizations.length ||
      projects.some((value) => value !== setup.projectId) ||
      organizations.some((value) => value !== setup.organizationId)
    ) {
      setup.domTainted = true
      return false
    }
    this.assertKeySetup(setup)
    setup.request = request
    setup.allowDom = !setup.domTainted
    return true
  }

  beginKeySetup(options) {
    const setup = { ...options, request: null, responseConfirmed: false, allowDom: false, saving: false }
    setup.result = new Promise((resolve, reject) => {
      setup.resolve = resolve
      setup.reject = reject
    })
    setup.result.catch(() => {})
    this.keySetup = setup
    this.createdKey = null
    this.keySave = null
    this.keyCallback = (created) =>
      options.onKey?.({
        ...created,
        organizationId: setup.organizationId,
        organizationName: setup.organizationName,
        projectId: setup.projectId,
      })
    setup.aborted = () => setup.reject(setup.signal.reason)
    setup.closed = () => setup.reject(problem('platform_browser_closed', '账号浏览器已关闭'))
    setup.signal?.addEventListener('abort', setup.aborted, { once: true })
    this.page.on('close', setup.closed)
    setup.poll = setInterval(() => {
      void this.checkKeySetup().catch(setup.reject)
    }, 300)
    return setup
  }

  setKeyState(setup, status, message) {
    this.assertKeySetup(setup)
    if (setup.status === status) return
    setup.status = status
    setup.onState?.(status, message)
  }

  saveCreatedKey(created, setup) {
    this.assertKeySetup(setup)
    if (setup.saving) return this.keySave
    this.createdKey ||= created
    setup.saving = true
    setup.saveFailed = false
    this.keySave = Promise.resolve()
      .then(async () => {
        this.assertKeySetup(setup)
        await this.keyCallback(this.createdKey)
        this.assertKeySetup(setup)
        setup.saved = true
        this.setKeyState(setup, 'configuring', '密钥已保存，正在继续配置账号 API…')
        setup.resolve({
          ...this.createdKey,
          organizationId: setup.organizationId,
          organizationName: setup.organizationName,
          projectId: setup.projectId,
        })
      })
      .catch((error) => {
        try {
          this.assertKeySetup(setup)
          setup.saveFailed = true
          this.setKeyState(setup, 'key_save_failed', '完整密钥尚未完成本地保存，请保留当前窗口并点击“重试保存”。')
          if (!setup.onState) setup.reject(error)
        } catch (invalid) {
          setup.reject(invalid)
        }
        throw error
      })
      .finally(() => {
        setup.saving = false
      })
    this.keySave.catch(() => {})
    return this.keySave
  }

  async checkKeySetup({ retrySave = false } = {}) {
    const setup = this.keySetup
    if (!setup || setup.saved) return
    this.assertKeySetup(setup)
    if (setup.checking) return setup.checking
    setup.checking = (async () => {
      if (this.createdKey) {
        if (retrySave && setup.saveFailed && !setup.saving) {
          await this.saveCreatedKey(this.createdKey, setup).catch(() => {})
        }
        return
      }
      if (!setup.responseConfirmed || !setup.allowDom) return
      const revealed = await this.page.$$eval('dialog, [role="dialog"]', (dialogs) => {
        const secrets = []
        for (const dialog of dialogs) {
          if (!dialog.getClientRects().length || getComputedStyle(dialog).visibility === 'hidden') continue
          for (const element of dialog.querySelectorAll('input, textarea, code, pre')) {
            const value = String(element.value || element.textContent || '').trim()
            if (/^sk-[a-z\d_-]{16,}$/i.test(value)) secrets.push(value)
          }
        }
        return [...new Set(secrets)]
      })
      this.assertKeySetup(setup)
      if (revealed.length === 1 && !this.createdKey && setup.allowDom) {
        await this.saveCreatedKey({ apiKey: revealed[0], remoteKeyId: null }, setup).catch(() => {})
      }
    })().finally(() => {
      setup.checking = null
    })
    return setup.checking
  }

  continueKeySetup() {
    return this.checkKeySetup({ retrySave: true })
  }

  endKeySetup(setup) {
    clearInterval(setup.poll)
    clearTimeout(setup.timeout)
    setup.signal?.removeEventListener('abort', setup.aborted)
    this.page.off('close', setup.closed)
    if (this.keySetup === setup) {
      this.keySetup = null
      this.keyCallback = null
      this.createdKey = null
      this.keySave = null
    }
  }

  async settled() {
    await Promise.all([...this.pending])
  }

  async goto(url) {
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    await this.page.waitForSelector('body', { visible: true, timeout: 15_000 })
    await this.settled()
  }

  isGeneralOrganizationPage() {
    const url = new URL(this.page.url())
    return url.origin === PLATFORM_ORIGIN && /^\/settings\/organization\/general\/?$/.test(url.pathname)
  }

  async readGeneralOrganization() {
    if (this.identity.email !== this.email || !this.isGeneralOrganizationPage()) return null
    const input = await roleControl(this.page, this.page, 'textbox', /^Organization ID$/i)
    if (!input) return null
    if (!(await input.evaluate((element) => element.tagName === 'INPUT' && element.readOnly === true))) {
      await input.dispose()
      return null
    }
    const id = text(await input.evaluate((element) => element.value))
    await input.dispose()
    if (
      this.identity.email !== this.email ||
      !this.isGeneralOrganizationPage() ||
      !ORGANIZATION_ID.test(id) ||
      !this.identity.organizations.some((organization) => organization.id === id)
    )
      return null
    return id
  }

  async waitForGeneralOrganization(id, { signal, timeout = 10_000 } = {}) {
    signal?.throwIfAborted()
    if (!this.isGeneralOrganizationPage()) return false
    return waitForPage(this.page, signal, timeout, null, (watch) => {
      const check = async () => {
        try {
          const state = await this.requireLogin({ signal })
          if (watch.done) return
          if (state.organizationId === id) return watch.resolve(true)
          if (!this.isGeneralOrganizationPage()) return watch.resolve(false)
          watch.poll = setTimeout(check, 100)
        } catch (error) {
          watch.reject(error)
        }
      }
      void check()
    })
  }

  async inspect({ timeout = 0, signal } = {}) {
    signal?.throwIfAborted()
    if (timeout > 0) {
      const expired = () =>
        problem('platform_identity_unavailable', '等待官方账号信息超时，请稍后重试余额刷新或在账号浏览器核对页面。')
      return waitForPage(this.page, signal, timeout, expired, (watch) => {
        let inspecting = false
        let changed = false
        const check = async () => {
          changed = true
          if (inspecting) return
          inspecting = true
          try {
            while (changed && !watch.done) {
              changed = false
              const state = await this.inspect({ signal })
              if (watch.done) return
              const url = new URL(this.page.url())
              const login =
                ['auth.openai.com', 'auth0.openai.com'].includes(url.hostname) ||
                (url.hostname === 'platform.openai.com' && /^\/(?:auth|login)(?:\/|$)/.test(url.pathname))
              if (state.authenticated || login) watch.resolve(state)
            }
          } catch (error) {
            watch.reject(error)
          } finally {
            inspecting = false
          }
        }
        watch.on('response', check)
        watch.on('framenavigated', check)
        void check()
      })
    }
    await this.settled()
    signal?.throwIfAborted()
    const url = new URL(this.page.url())
    if (url.hostname !== 'platform.openai.com' || /^\/(?:auth|login)(?:\/|$)/.test(url.pathname)) {
      return { authenticated: false, email: null, organizations: [] }
    }
    // Profile pages expose an explicitly labelled email input. Never infer the
    // logged-in user from email addresses in a members or usage table.
    const emailInput = await roleControl(this.page, this.page, 'textbox', /^email(?: address)?$/i)
    if (emailInput && !this.identity.email) {
      const actual = text(await emailInput.evaluate((element) => element.value)).toLowerCase()
      if (EMAIL.test(actual) && /\/(?:profile|account)(?:\/|$)/.test(url.pathname)) this.identity.email = actual
    }
    await emailInput?.dispose()
    if (this.identity.email && this.identity.email !== this.email) {
      throw problem('platform_account_mismatch', '当前 Platform 登录邮箱与这个账号不一致，请退出后使用对应账号登录。')
    }
    const organizationId = await this.readGeneralOrganization()
    signal?.throwIfAborted()
    if (organizationId) this.identity.organizationId = organizationId
    return {
      authenticated: this.identity.email === this.email,
      email: this.identity.email,
      organizations: [...this.identity.organizations],
      organizationId: this.identity.organizationId,
    }
  }

  async requireLogin({ signal } = {}) {
    const state = await this.inspect({ signal })
    if (!state.authenticated) {
      throw problem('platform_login_required', '请先在账号专用浏览器中完成 OpenAI Platform 登录。')
    }
    return state
  }

  async selectOrganization(id, { signal } = {}) {
    await this.requireLogin({ signal })
    if (!ORGANIZATION_ID.test(text(id))) throw problem('platform_organization_required', '请选择接收额度的 API 组织。')
    if (this.identity.organizationId === id) return
    if (await this.waitForGeneralOrganization(id, { signal })) return
    signal?.throwIfAborted()
    const target = this.identity.organizations.find((row) => row.id === id)
    if (!target) throw problem('platform_organization_unavailable', '当前 Platform 登录未发现这个 API 组织。')
    const current = this.identity.organizations.find((row) => row.id === this.identity.organizationId)
    const names = current ? new RegExp(`organization|${escaped(current.name)}`, 'i') : /organization/i
    const switcher =
      (await roleControl(this.page, this.page, 'combobox', /organization/i)) ||
      (await roleControl(this.page, this.page, 'button', names))
    if (!switcher) throw problem('platform_organization_selection_required', '请在登录窗口选择目标 API 组织后继续。')
    await switcher.asLocator().click()
    await switcher.dispose()
    const option =
      (await roleControl(this.page, this.page, 'option', target.name)) ||
      (await roleControl(this.page, this.page, 'menuitem', target.name))
    if (!option) throw problem('platform_organization_selection_required', '请在登录窗口选择目标 API 组织后继续。')
    await option.asLocator().click()
    await option.dispose()
    // A subsequent first-party request must confirm the chosen organization.
    await this.goto(KEYS_URL)
    if (this.identity.organizationId !== id) {
      throw problem('platform_organization_unconfirmed', '尚未确认 Platform 已切换到目标 API 组织，请核对后继续。')
    }
  }

  async ensureProject() {
    await this.settled()
    if (!this.projectLists.has(this.identity.organizationId)) {
      throw problem('platform_projects_unavailable', '尚未取得当前组织的官方项目列表，请在登录窗口核对项目页面。')
    }
    const projects = this.identity.projects.filter((row) => row.organizationId === this.identity.organizationId)
    const marked = projects.filter((row) => row.is_default === true || row.is_initial === true)
    const defaults = marked.length ? marked : projects.filter((row) => /^default project$/i.test(row.name))
    if (!defaults.length) {
      throw problem(
        'platform_default_project_unavailable',
        '未找到当前组织的 Default project，请在登录窗口核对项目权限。',
      )
    }
    if (defaults.length > 1) {
      throw problem('platform_project_ambiguous', '当前组织的默认项目标识不唯一，请在登录窗口核对。')
    }
    return defaults[0]
  }

  async selectProject(dialog, project) {
    const select = await labelledControl(dialog, /^project$/i, 'select, [role="button"], [role="combobox"], button')
    if (!select) throw problem('platform_project_selection_required', '请在官方创建 key 对话框中选择 Default project。')
    try {
      const native = await select.evaluate((element) => element.tagName === 'SELECT')
      if (native) {
        const options = await select.$$eval(
          'option',
          (options, name) =>
            options.filter((option) => option.textContent.trim() === name).map((option) => option.value),
          project.name,
        )
        if (options.length !== 1)
          throw problem('platform_project_selection_required', '未找到唯一的 Default project 选项。')
        await select.select(options[0])
        return
      }
      if (text(await select.evaluate((element) => element.innerText)).toLowerCase() === project.name.toLowerCase())
        return
      await select.asLocator().click()
    } finally {
      await select.dispose()
    }
    const option = await roleControl(this.page, this.page, 'option', project.name)
    if (!option) {
      throw problem('platform_project_selection_required', '未找到 Default project 选项，请在登录窗口选择后继续。')
    }
    await option.asLocator().click()
    await option.dispose()
  }

  async selectExpiration(dialog) {
    const expiration =
      (await labelledControl(dialog, EXPIRATION_LABEL, 'select, [role="combobox"], button, [role="button"]')) ||
      (await roleControl(this.page, dialog, 'combobox', EXPIRATION_LABEL)) ||
      (await roleControl(this.page, dialog, 'button', EXPIRATION_LABEL))
    if (!expiration)
      throw problem('platform_expiration_required', '未找到官方 key 到期时间选择框，请手动选择期限并创建密钥。')
    try {
      const native = await expiration.evaluate((element) => element.tagName === 'SELECT')
      const selected = async () =>
        text(
          await expiration.evaluate((element) =>
            element.tagName === 'SELECT' ? element.selectedOptions[0]?.textContent || '' : element.innerText,
          ),
        )
          .replace(EXPIRATION_LABEL, '')
          .trim()
      if (NEVER.test(await selected())) return
      if (native) {
        const options = await expiration.$$eval(
          'option',
          (options, source, flags) =>
            options
              .filter((option) => new RegExp(source, flags).test(option.textContent.trim()))
              .map((option) => option.value),
          NEVER.source,
          NEVER.flags,
        )
        if (options.length !== 1)
          throw problem('platform_expiration_required', '官方页面未提供唯一的 Never 期限，请手动选择期限并创建密钥。')
        await expiration.select(options[0])
      } else {
        await expiration.asLocator().click()
        const ready = await this.page.waitForSelector('aria/[role="option"]', { visible: true, timeout: 3_000 })
        await ready.dispose()
        const option = await roleControl(this.page, this.page, 'option', NEVER)
        if (!option) throw problem('platform_expiration_required', '未找到官方 Never 期限，请手动选择期限并创建密钥。')
        await option.asLocator().click()
        await option.dispose()
      }
      if (!NEVER.test(await selected()))
        throw problem('platform_expiration_required', '尚未确认官方 key 的期限，请手动选择期限并创建密钥。')
    } finally {
      await expiration.dispose()
    }
  }

  async configure({
    organizationId = this.organizationId,
    keyName,
    onKey = this.onKey,
    signal,
    assertCurrent,
    onState,
  }) {
    signal?.throwIfAborted()
    assertCurrent?.()
    await this.requireLogin({ signal })
    await this.selectOrganization(organizationId, { signal })
    const organizationName =
      this.identity.organizations.find((row) => row.id === organizationId)?.name || organizationId
    await this.goto(KEYS_URL)
    const name = text(keyName)
    if (!name) throw problem('platform_key_name_required', '缺少账号专用 key 名称。')
    const create = await button(
      this.page,
      this.page,
      /^(?:create (?:new )?secret key|create (?:new )?api key|创建(?:新的)?密钥)$/i,
      '等待官方创建 API key 入口超时，可在当前窗口重试配置',
      30_000,
    )
    await create.asLocator().click()
    await create.dispose()
    try {
      const ready = await this.page.waitForSelector('dialog, [role="dialog"]', { visible: true, timeout: 15_000 })
      await ready.dispose()
    } catch {
      throw problem('platform_page_changed', '未找到官方创建 API key 对话框。')
    }
    const dialog = await visibleOne(await this.page.$$('dialog, [role="dialog"]'))
    if (!dialog) throw problem('platform_page_changed', '未找到官方创建 API key 对话框。')
    try {
      const loaded = await this.page.waitForFunction(
        (dialog) =>
          ![...dialog.querySelectorAll('*')].some(
            (element) =>
              element.checkVisibility({ visibilityProperty: true }) &&
              /^Loading projects(?:\.{3}|…)?$/i.test(element.textContent.trim()),
          ),
        { timeout: 20_000 },
        dialog,
      )
      await loaded.dispose()
      await this.settled()
      const project = await this.ensureProject()
      const nameInput = await labelledControl(
        dialog,
        /^Name(?:\s*\(?Optional\)?)?$/i,
        'input[type="text"], input:not([type])',
      )
      if (!nameInput) throw problem('platform_page_changed', '未找到官方 key 名称输入框。')
      await nameInput.asLocator().fill(name)
      await nameInput.dispose()
      await this.selectProject(dialog, project)
      const setup = this.beginKeySetup({
        organizationId,
        organizationName,
        projectId: project.id,
        keyName: name,
        onKey,
        signal,
        assertCurrent,
        onState,
      })
      try {
        try {
          await this.selectExpiration(dialog)
          this.assertKeySetup(setup)
          const submit = await button(
            this.page,
            dialog,
            /^(?:create secret key|create key|创建密钥)$/i,
            '未找到官方创建 key 提交按钮。',
          )
          // This creates a remote credential. Perform one action, without a locator retry.
          if (!setup.requestObserved && !this.createdKey) await submit.click()
          await submit.dispose()
        } catch (error) {
          this.assertKeySetup(setup)
          if (!onState) throw error
          if (!this.createdKey) this.setKeyState(setup, 'awaiting_key_input', KEY_INPUT_MESSAGE)
        }
        setup.timeout = setTimeout(() => {
          if (setup.saved || setup.saveFailed) return
          try {
            if (onState)
              this.setKeyState(
                setup,
                'awaiting_key_input',
                '尚未取得完整密钥，请核对官方创建结果；不要重复创建，保留完整密钥弹窗后点击“检查创建结果”。',
              )
            else
              setup.reject(
                problem(
                  'platform_key_unconfirmed',
                  '尚未取得官方新 key 的完整 secret，请核对创建结果后继续，不会自动重复创建。',
                ),
              )
          } catch (error) {
            setup.reject(error)
          }
        }, 9_000)
        return await setup.result
      } finally {
        this.endKeySetup(setup)
      }
    } finally {
      await dialog.dispose()
    }
  }

  async readBalance({ organizationId = this.organizationId, signal } = {}) {
    return withinBillingRead(this.page, signal, async ({ signal: readSignal, remaining }) => {
      await this.requireLogin({ signal: readSignal })
      // Onboarding can identify the user before the selected organization is observed.
      // Only a GET started during this read can confirm the exact Billing organization.
      if (this.identity.organizationId && this.identity.organizationId !== organizationId)
        await this.selectOrganization(organizationId, { signal: readSignal })
      readSignal.throwIfAborted()
      const requestFloor = this.creditSequence
      this.creditSummaries.delete(organizationId)
      this.billingSessions.delete(organizationId)
      let responseListener
      let aborted
      const unavailable = () =>
        problem('platform_balance_unavailable', '尚未取得当前组织的官方 Billing 余额，请在登录窗口核对页面。')
      const observed = new Promise((resolve, reject) => {
        responseListener = async (response) => {
          const request = response.request()
          if (
            response.url().split('?')[0] !== BILLING_CREDIT_GRANTS_URL ||
            !response.ok() ||
            request.method() !== 'GET' ||
            request.headers()['openai-organization'] !== organizationId ||
            !(this.creditRequests.get(request) > requestFloor)
          )
            return
          try {
            await this.settled()
            readSignal.throwIfAborted()
            if (
              !(this.creditSequences.get(organizationId) > requestFloor) ||
              this.creditSummaries.get(organizationId)?.balance == null
            )
              throw unavailable()
            resolve()
          } catch (error) {
            reject(error)
          }
        }
        aborted = () => reject(readSignal.reason)
        this.page.on('response', responseListener)
        readSignal.addEventListener('abort', aborted, { once: true })
      })
      // Register before navigation; the Billing request can finish before DOMContentLoaded.
      observed.catch(() => {})
      try {
        await navigatePlatformForObservation(this.page, BILLING_URL, {
          timeout: remaining(),
          signal: readSignal,
          observed,
        })
        await observed
        await this.settled()
        const state = await this.requireLogin({ signal: readSignal })
        if (state.organizationId && state.organizationId !== organizationId)
          throw problem('platform_organization_unconfirmed', '当前 Platform 组织已变化，请核对后重试余额刷新。')
        readSignal.throwIfAborted()
        return {
          ...this.creditSummaries.get(organizationId),
          displayName: state.organizations.find((row) => row.id === organizationId)?.name || organizationId,
        }
      } finally {
        this.page.off('response', responseListener)
        readSignal.removeEventListener('abort', aborted)
      }
    })
  }
}

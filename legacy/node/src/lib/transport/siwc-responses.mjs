import { createHash } from 'node:crypto'
import { stableStringify } from '../cache/cache-client.mjs'
import { raceWithSignal } from '../core/abortable.mjs'
import { retryAfterSeconds } from '../core/errors.mjs'
import { codexLimitCode, codexOverloadCode } from '../protocol/codex-overload-attempt.mjs'
import { recordCompletedResponseItem, mergeCompletedResponseItems, responsesFailedEvent } from '../protocol/codex-convert.mjs'
import { sameSiwcOwner, siwcCatalogSupportsTier, siwcModelAvailable, siwcSpeedError } from '../vm/codex-siwc-store.mjs'
import { codexReasoning, effortDenied, persistentCapability, persistentCatalogEntry, persistentError } from '../protocol/codex-persistent.mjs'
import { codexSpeedTier } from '../protocol/gpt-ids.mjs'
import { isOpenAIResponsesCommitEvent, readApiSseLines } from '../pool/api-protocol.mjs'
import { parseSseDataLine } from '../protocol/stream-keepalive.mjs'
import { cancellableDialAgent } from './siwc-websocket.mjs'
import { createStreamTiming } from '../protocol/stream-timing.mjs'
import { prepareSiwcCollaboration, restoreSiwcCollaboration } from './siwc-collaboration.mjs'
import { createSseRestorer, ensureRedaction, maskJson, restoreJsonValue } from '../redaction/runtime.mjs'

const UNSUPPORTED_TOOLS = new Set([
  'image_generation',
  'file_search',
  'code_interpreter',
  'computer',
  'computer_use',
  'computer_use_preview',
  'mcp',
  'tool_search',
  'programmatic_tool_calling',
])
const OMIT_FIELDS = [
  'background',
  'conversation',
  'generate',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'prompt',
  'prompt_cache_options',
  'prompt_cache_retention',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
]
const EVENT_STATUS = {
  previous_response_not_found: 400,
  server_is_overloaded: 503,
  subscription_sharing_usage_unavailable: 503,
  subscription_sharing_user_unavailable: 503,
  subscription_sharing_invalid_user: 401,
  subscription_sharing_user_not_eligible: 403,
  subscription_sharing_route_not_supported: 403,
  chatpass_v2_scope_not_authorized: 403,
  chatpass_v2_invalid_authorization_context: 403,
  subscription_sharing_unsupported_capability: 400,
}

function unsupportedItem(param, type) {
  return { param, message: `SIWC 不支持 ${param} 中的 ${type}。` }
}

function unsupportedTool(tools, path) {
  if (!Array.isArray(tools)) return null
  for (const [index, tool] of tools.entries()) {
    const param = `${path}[${index}]`
    if (UNSUPPORTED_TOOLS.has(tool?.type)) return unsupportedItem(param, tool.type)
    const nested = unsupportedTool(tool?.tools, param + '.tools')
    if (nested) return nested
  }
  return null
}

function agentMessageText(part) {
  if (part?.type === 'input_text') return part.text
  // Codex can put the original tool argument in this wrapper. Replay its value verbatim, as CPA does.
  if (part?.type === 'encrypted_content') return part.encrypted_content
}

function agentMessageProblem(content, param) {
  let hasText = false
  if (Array.isArray(content)) {
    for (const [index, part] of content.entries()) {
      const partParam = `${param}[${index}]`
      const text = agentMessageText(part)
      if (typeof text !== 'string') {
        return { param: partParam, message: 'SIWC 代理消息需要字符串类型的 input_text.text 或 encrypted_content.encrypted_content。' }
      }
      if (text.trim()) hasText = true
    }
  }
  return hasText ? null : { param, message: 'SIWC 代理消息需要至少一段非空文本。' }
}

export function siwcRequestProblem(body, nativeOnly = false) {
  if (nativeOnly) return { message: 'SIWC 槽位不支持此专用接口。' }
  if (body?.previous_response_id) {
    return { param: 'previous_response_id', message: 'SIWC 的 HTTP 调用需要在 input 中携带完整历史。' }
  }
  const config = codexReasoning(body)
  if (config.invalid || config.unsupported) {
    return { param: config.invalid || config.unsupported, message: 'SIWC 无法等价传递此推理配置。' }
  }
  const toolProblem = unsupportedTool(body?.tools, 'tools') ||
    unsupportedTool(body?.tool_choice?.tools, 'tool_choice.tools') ||
    unsupportedTool(body?.tool_choice?.allowed_tools?.tools, 'tool_choice.allowed_tools.tools')
  if (toolProblem) return toolProblem
  if (UNSUPPORTED_TOOLS.has(body?.tool_choice?.type)) return unsupportedItem('tool_choice', body.tool_choice.type)
  for (const [index, item] of (Array.isArray(body?.input) ? body.input : []).entries()) {
    const param = `input[${index}]`
    if (['tool_search_call', 'tool_search_output', 'input_audio'].includes(item?.type)) return unsupportedItem(param, item.type)
    if (item?.type === 'additional_tools') {
      const problem = unsupportedTool(item.tools, param + '.tools')
      if (problem) return problem
    }
    if (item?.type === 'agent_message') {
      const problem = agentMessageProblem(item.content, param + '.content')
      if (problem) return problem
    }
    for (const field of ['content', 'output']) {
      if (!Array.isArray(item?.[field])) continue
      const audio = item[field].findIndex((part) => part?.type === 'input_audio')
      if (audio >= 0) return unsupportedItem(`${param}.${field}[${audio}]`, 'input_audio')
    }
  }
  return null
}

function prepareSiwcBody(body, outboundSessionId, inherited) {
  const next = { ...body, model: String(body.model).split('/').at(-1), stream: true, store: false }
  const tier = codexSpeedTier(next.service_tier)
  if (tier) next.service_tier = tier
  if (typeof next.prompt_cache_key !== 'string' || !next.prompt_cache_key.trim()) {
    if (outboundSessionId) next.prompt_cache_key = outboundSessionId
    else delete next.prompt_cache_key
  }
  for (const field of OMIT_FIELDS) delete next[field]
  if (Array.isArray(next.input)) {
    // SIWC accepts reasoning effort at the request level.
    const { update } = codexReasoning(next)
    if (update) {
      next.reasoning = { ...next.reasoning, effort: update }
      if (next.reasoning.experimental?.persistent) {
        const { persistent, ...others } = next.reasoning.experimental
        if (Object.keys(others).length) next.reasoning.experimental = others
        else delete next.reasoning.experimental
      }
    }
    next.input = next.input
      .filter((item) => item?.type !== 'configuration_update')
      .map((item) => {
        if (item?.type !== 'agent_message') return item
        return {
          type: 'message',
          role: 'user',
          content: item.content.map((part) => ({ type: 'input_text', text: agentMessageText(part) })),
        }
      })
  }
  let insertedTools = false
  if (Array.isArray(next.tools)) {
    const flat = next.tools.filter((tool) => tool?.type === 'function' || tool?.type === 'custom')
    if (flat.length) {
      next.tools = next.tools.filter((tool) => !flat.includes(tool))
      insertedTools = true
      next.input = [{ type: 'additional_tools', role: 'developer', tools: flat }, ...(next.input || [])]
    }
  }
  const collaboration = prepareSiwcCollaboration(next, inherited)
  return { outgoing: next, collaboration, insertedTools }
}

export function formatSiwcBody(body, outboundSessionId) {
  return prepareSiwcBody(body, outboundSessionId).outgoing
}

// A dial error can include the proxy URL and credentials. Only return a
// bounded category, never an exception, URL or untrusted error code.
function networkErrorCategory(error, timedOut) {
  const code = error?.code || error?.cause?.code
  if (timedOut || code === 'ETIMEDOUT' || /timed? ?out/i.test(error?.message)) return 'timeout'
  if (['proxy_connect_failed', 'proxy_unavailable', 'proxy_required'].includes(code) ||
      error?.name === 'SocksClientError' || /socks|proxy connect/i.test(error?.message)) return 'proxy_connect'
  if (['ECONNRESET', 'EPIPE'].includes(code)) return 'connection_reset'
  if (code === 'ECONNREFUSED') return 'connection_refused'
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return 'dns'
  if (/^(ERR_TLS_|ERR_SSL_|CERT_)/.test(code)) return 'tls'
  return 'handshake_failed'
}

function failure(status, code, message, extras = {}) {
  return {
    ok: false,
    status,
    committed: false,
    terminalState: 'rejected',
    ...extras,
    body: { error: { type: 'api_error', code, message } },
  }
}

function eventFailure(event) {
  if (event.type !== 'response.failed' && event.type !== 'response.error' && event.type !== 'error') return null
  return event.response?.error || event.error || event.body?.error || event
}

function failureStatus(error, event, httpStatus) {
  for (const value of [httpStatus, error.status_code, error.status, event.status_code, event.status]) {
    const status = Number(value)
    if (Number.isInteger(status) && status >= 400 && status < 600) return status
  }
  return Object.hasOwn(EVENT_STATUS, error.code) ? EVENT_STATUS[error.code] : 502
}

// Only upstream error objects are eligible. Text, local admission errors and
// successful event envelopes must never put an account into cooldown.
export function siwcFailureInfo(event, headers, httpStatus, now = Date.now()) {
  const error = event.response?.error || event.error || event.body?.error || event
  const rawStatus = failureStatus(error, event, httpStatus)
  const fields = [error.code, event.code, error.type, error.error_type, event.error_type, event.type]
  const limit = codexLimitCode(fields)
  const responseHeaders = [headers, event.headers, error.headers, event.response?.headers]
  let hint
  let seconds
  for (const source of responseHeaders) {
    hint = source?.['retry-after'] ?? source?.['Retry-After']
    seconds = retryAfterSeconds(hint, now)
    if (seconds != null && Number.isSafeInteger(now + seconds * 1000)) break
    seconds = null
  }
  if (seconds != null) headers['retry-after'] = String(hint)
  const overload = !limit && codexOverloadCode(rawStatus, ...fields)
  if (overload) {
    const explicit = httpStatus ?? error.status_code ?? error.status ?? event.status_code ?? event.status
    return { status: explicit == null ? 503 : rawStatus, code: overload }
  }
  // An explicit authentication rejection must still invalidate the active grant.
  if (rawStatus !== 429 && (!limit || rawStatus === 401 || rawStatus === 403)) {
    return { status: rawStatus, code: error.code || 'siwc_upstream_error' }
  }
  let source = 'retry-after'
  if (seconds == null) {
    for (const key of ['resets_at', 'resets_in_seconds']) {
      for (const item of [error, event, event.response, event.body]) {
        const value = item?.[key]
        if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(\.\d+)?$/.test(value))) continue
        const delay = Math.ceil(Number(value) - (key === 'resets_at' ? now / 1000 : 0))
        if (delay > 0 && Number.isSafeInteger(now + delay * 1000)) {
          seconds = delay
          source = key
          break
        }
      }
      if (seconds != null) break
    }
    if (seconds == null) {
      seconds = 60
      source = 'default'
    }
    headers['retry-after'] = String(seconds)
  }
  const code = limit || error.code || 'rate_limit_exceeded'
  return {
    status: 429, code,
    cooldown: { scope: code === 'model_cooldown' ? 'model' : 'account', source, seconds, until: now + seconds * 1000 },
  }
}

// Token renewal and catalog fetches are shared by callers. A disconnected caller
// releases its lease immediately while the shared operation finishes normally.
function hasOutputText(event) {
  const textPart = (part) => part?.type === 'output_text' && typeof part.text === 'string' && part.text.length > 0
  const message = (item) => item?.type === 'message' && item.content?.some?.(textPart)
  return (
    (event.type === 'response.output_text.delta' && typeof event.delta === 'string' && event.delta.length > 0) ||
    (event.type === 'response.output_text.done' && typeof event.text === 'string' && event.text.length > 0) ||
    textPart(event.part) ||
    message(event.item) ||
    event.response?.output?.some?.(message)
  )
}

function createEventReader({ collaboration, timing, armIdle, headers, rejectAccess, onEvent }) {
  const turn = { committed: false, terminal: null }
  const pending = []
  turn.line = async (line, receivedAt, event = parseSseDataLine(line)) => {
    armIdle()
    if (!event) return
    turn.lastEventType = event.type
    turn.lastEventAt = receivedAt
    if (collaboration && restoreSiwcCollaboration(event, collaboration)) line = 'data: ' + JSON.stringify(event)
    const requestId = event.headers?.['x-request-id'] ?? event.headers?.['X-Request-Id']
    if (requestId && !headers['x-request-id']) headers['x-request-id'] = requestId
    turn.responseId = event.response?.id || event.response_id || turn.responseId
    if (Number.isInteger(event.sequence_number)) turn.nextSequence = event.sequence_number + 1
    timing.observe(event, receivedAt)
    if (turn.firstOutputTextAt == null && hasOutputText(event)) turn.firstOutputTextAt = receivedAt
    const error = eventFailure(event)
    if (error) {
      const { status, code, cooldown } = siwcFailureInfo(event, headers)
      const hint = headers['retry-after']
      turn.terminal = failure(status, code, error.message || 'SIWC 响应失败。', {
        cooldown,
        ...(cooldown && { originalEventStatus: error.status_code ?? error.status ?? event.status_code ?? event.status }),
        committed: turn.committed,
        responseErrorStatus: status,
        upstreamErrorEventType: event.type,
        terminalState: turn.committed ? 'incomplete' : 'rejected',
      })
      if (error.param != null) turn.terminal.body.error.param = error.param
      if (status === 401) await rejectAccess()
      if (turn.committed) {
        const detail = event.response?.error || event.error || turn.terminal.body.error
        const addHint = hint != null && !detail.headers?.['retry-after'] && !detail.headers?.['Retry-After']
        const overload = !cooldown && codexOverloadCode(status, code)
        if (event.type === 'response.failed' && event.response?.error && !addHint && !cooldown &&
            (!overload || detail.code === code)) {
          await onEvent(line)
        } else {
          const wireError = addHint
            ? { ...detail, headers: { ...detail.headers, 'retry-after': String(hint) } }
            : detail
          const failed = responsesFailedEvent(
            cooldown ? { ...wireError, code, status_code: status } : overload ? { ...wireError, code } : wireError,
            turn.responseId,
            event.sequence_number ?? turn.nextSequence,
            event.response,
          )
          await onEvent('data: ' + JSON.stringify(failed))
        }
      }
      return false
    }
    const completes = event.type === 'response.completed'
    if (completes && event.response?.status !== 'completed') {
      // Never forward an invalid completion to the downstream replay cache.
      turn.terminal = failure(502, 'siwc_upstream_stream_incomplete', 'SIWC 响应缺少有效的完成状态。', {
        committed: turn.committed, terminalState: 'incomplete', upstreamSent: 'unknown',
        responseId: turn.responseId, nextSequence: turn.nextSequence,
      })
      return false
    }
    const incomplete = event.type === 'response.incomplete'
    if (!turn.committed) {
      pending.push(line)
      if (!completes && !incomplete && !isOpenAIResponsesCommitEvent(event)) return
      turn.committed = true
      for (const buffered of pending.splice(0)) await onEvent(buffered)
    } else {
      await onEvent(line)
    }
    if (completes || incomplete) {
      turn.terminal = {
        ok: true,
        status: 200,
        committed: true,
        terminalState: completes ? 'verified' : 'incomplete',
        body: event.response,
      }
      return false
    }
  }
  return turn
}

// node-fetch supplies the native ClientRequest to its agent. Observe the actual socket assigned to this POST.
const usedHttpSockets = new WeakSet()
function observeHttpExit(exit, signal, onSocket, onRequest) {
  const dial = cancellableDialAgent(exit.agent, signal)
  const agent = Object.create(dial)
  agent.addRequest = (req, options) => {
    onRequest()
    req.once('socket', (socket) => {
      onSocket(usedHttpSockets.has(socket))
      usedHttpSockets.add(socket)
    })
    dial.addRequest(req, options)
  }
  return { ...exit, agent }
}

function drainHttpTail(body, abort, idleTimeoutMs) {
  if (body.destroyed || body.readableEnded) return
  const deadline = setTimeout(() => {
    abort.abort()
    body.destroy()
  }, idleTimeoutMs).unref()
  const done = () => {
    clearTimeout(deadline)
    body.off('end', done).off('close', done)
  }
  body.once('end', done).once('close', done).resume()
}

export async function streamSiwcResponses({
  siwc,
  exec,
  routing,
  body,
  envelope,
  signal,
  timeoutMs = 600_000,
  idleTimeoutMs = 180_000,
  redactionPrincipal,
  redactionSession,
  onEvent,
  onUpstreamRequest,
  onDispatch,
  acceptHandshakeExit,
  excludedSiwcOwners,
  reserveHistoryRetry,
  persistentGroupId,
  reasoningConfig,
  wsSession,
  previousId,
  liveParent,
}) {
  const { vmId } = exec
  const abort = new AbortController()
  const combined = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal
  let timeoutReason
  const expire = (reason) => {
    timeoutReason ??= reason
    abort.abort()
  }
  const total = setTimeout(() => expire('total'), timeoutMs).unref()
  let idle, used, response, turn, transport, recovery
  let timing = createStreamTiming()
  let headers = {}
  let upstreamHttpStatus
  let upstreamSent = '0'
  let phase = 'prepare'
  let activeSocket
  let progressAt, heartbeatAt
  const armIdle = () => {
    progressAt = Date.now()
    clearTimeout(idle)
    idle = setTimeout(() => expire('idle'), idleTimeoutMs).unref()
  }
  // Ping/pong proves transport liveness only. Bound silent model time even
  // if the other peer sends heartbeats indefinitely.
  const heartbeat = () => {
    if (combined.aborted) return
    heartbeatAt = Date.now()
    const remaining = progressAt + 2 * idleTimeoutMs - heartbeatAt
    clearTimeout(idle)
    if (remaining <= 0) return expire('progress')
    idle = setTimeout(() => expire(remaining <= idleTimeoutMs ? 'progress' : 'idle'),
      Math.min(idleTimeoutMs, remaining)).unref()
  }
  const result = (outcome) => ({
    ...outcome,
    ...timing.snapshot(),
    firstOutputTextAt: turn?.firstOutputTextAt,
    headers,
    upstreamHttpStatus,
    siwcRevision: used?.revision,
    siwcTransport: transport,
    ...(wsSession && {
      siwcPhase: outcome.ok ? 'terminal' : phase,
      ...(heartbeatAt && { lastHeartbeatAt: heartbeatAt }),
      ...(turn?.lastEventAt && { lastBusinessEventAt: turn.lastEventAt }),
      ...(timeoutReason && { timeoutReason }),
      siwcDelivery: upstreamSent === '0' ? 'not_sent' : turn?.terminal ? 'terminal' : 'unknown',
    }),
  })
  try {
    if ((envelope?.body || body)?.generate === false) {
      return failure(400, 'unsupported_prewarm', 'SIWC 上游不支持 generate=false 预热。')
    }
    combined.throwIfAborted()
    used = await raceWithSignal(siwc.access(vmId), combined)
    const sourceBody = envelope?.body || body
    const tier = codexSpeedTier(sourceBody.service_tier)
    const needsCatalog = !used.models || (tier && siwcCatalogSupportsTier(used, sourceBody.model, tier) === null)
    const models = needsCatalog ? await raceWithSignal(siwc.refreshModels(vmId), combined) : used.models
    if (!siwcModelAvailable(models, body.model))
      return failure(400, 'model_not_allowed', '此 SIWC 账号的模型目录不包含所选模型。')
    const state = await ensureRedaction(routing || {}, { projectRoot: siwc.projectRoot })
    const redaction = state.enabled
      ? { principal: redactionPrincipal, session: redactionSession, maxBodyBytes: state.maxBodyBytes }
      : null
    const prepared = prepareSiwcBody(envelope?.body || body, envelope?.session?.session_id, liveParent?.collaboration)
    const outgoing = redaction ? await maskJson(prepared.outgoing, redaction) : prepared.outgoing
    // The converter prepends flat tools to the transcript. A direct delta must
    // not re-append this synthetic item or change an existing namespace binding.
    const contextDigest = wsSession && createHash('sha256').update(stableStringify([
      redaction, prepared.insertedTools ? outgoing.input[0] : null, prepared.collaboration?.alias ?? null,
    ])).digest('hex')
    if (liveParent && prepared.insertedTools) outgoing.input = outgoing.input.slice(1)
    const config = reasoningConfig || codexReasoning(outgoing)
    const { persistent } = config
    const checkBinding = () => {
      combined.throwIfAborted()
      siwc.assertInUse(vmId, used)
      const live = siwc.read(vmId)
      if (wsSession && live?.access_token !== used.access_token) {
        throw Object.assign(new Error('SIWC credential rotated before send'), { beforeSend: true, rotated: true })
      }
      const denied = effortDenied(live?.models, sourceBody.model, config)
      if (denied) throw Object.assign(new Error(denied.message), { denial: denied })
      const meta = persistent && persistentCatalogEntry(live?.models, sourceBody.model)
      if (persistent && (!meta || (persistentGroupId && persistentCapability(meta)?.id !== persistentGroupId))) {
        const denial = persistentError()
        throw Object.assign(new Error(denial.message), { denial })
      }
      if (tier && !siwcCatalogSupportsTier(live, sourceBody.model, tier)) {
        const denial = siwcSpeedError(sourceBody.model, tier)
        throw Object.assign(new Error(denial.message), { denial })
      }
    }
    checkBinding()
    if (excludedSiwcOwners?.some((owner) => sameSiwcOwner(owner, used.owner))) {
      return failure(503, 'siwc_mode_changed', '该槽位当前绑定的 SIWC 账号本轮已过载或限流。')
    }
    const cacheKey = outgoing.prompt_cache_key
    onDispatch?.(used.owner)
    const sessionHeaders =
      typeof cacheKey === 'string' && /^[\x21-\x7e]+$/.test(cacheKey)
        ? { session_id: cacheKey, 'x-client-request-id': cacheKey }
        : {}
    const authHeaders = { authorization: 'Bearer ' + used.access_token, 'user-agent': 'vm2api', ...sessionHeaders }
    const record = (protocol, reused, wire) => {
      transport = {
        upstream: protocol,
        connectionReused: reused,
        inputMode: wire ? (wire.previous_response_id ? 'incremental' : 'full') : null,
        inputBytes: wire ? Buffer.byteLength(JSON.stringify(wire.input ?? [])) : 0,
        ...(recovery && { recovery }),
      }
      onUpstreamRequest?.(sessionHeaders, cacheKey, used.owner, wire)
    }
    const rejected = async (status, raw) => {
      upstreamHttpStatus = status
      if (status === 401) await siwc.rejectAccess(vmId, used)
      const payload = redaction && raw ? await restoreJsonValue(raw, redaction) : raw
      const error = payload?.error || payload?.response?.error || payload?.body?.error
      const info = siwcFailureInfo(payload || {}, headers, status)
      const out = failure(
        info.status,
        info.code,
        error?.message || payload?.detail || 'OpenAI 未接受 SIWC 请求。',
        { cooldown: info.cooldown },
      )
      if (error && typeof error === 'object') {
        Object.assign(out.body.error, error, { code: info.code })
        if (info.cooldown) {
          if (Object.hasOwn(error, 'status')) out.body.error.status = info.status
          if (Object.hasOwn(error, 'status_code')) out.body.error.status_code = info.status
        }
      }
      return result(out)
    }
    const startTurn = () => {
      turn = createEventReader({
        collaboration: prepared.collaboration,
        timing,
        armIdle,
        headers,
        onEvent,
        rejectAccess: () => siwc.rejectAccess(vmId, used),
      })
      armIdle()
      return redaction ? createSseRestorer(redaction) : null
    }

    const exitChanged = () => {
      wsSession.close()
      return result(failure(502, 'siwc_exit_changed', 'SIWC 备用出口已变化。', {
        upstreamSent, admissionBlocked: true, exitMismatch: true,
      }))
    }
    const missingParent = (reason) => {
      if (wsSession?.previous === liveParent && liveParent) wsSession.close()
      transport = { upstream: 'websocket', snapshotExceeded: true, recovery: reason, inputBytes: 0 }
      return result(failure(400, 'previous_response_not_found',
        'The live SIWC parent is unavailable. Resend full input without previous_response_id.', { upstreamSent }))
    }
    if (liveParent && !wsSession) return missingParent('no_live_socket')
    if (wsSession) {
      armIdle()
      transport = { upstream: 'websocket', connectionReused: false, inputMode: null, inputBytes: 0 }
      phase = 'handshake'
      const exit = siwc.inferenceExit(vmId)
      if (acceptHandshakeExit?.(exit) === false) return exitChanged()
      const reuseBlock = wsSession.reuseBlock(exit, used, authHeaders)
      if (liveParent) {
        if (reuseBlock) return missingParent(reuseBlock)
        if (wsSession.previous !== liveParent || liveParent.contextDigest !== contextDigest ||
            liveParent.model !== outgoing.model || liveParent.streamId !== outgoing.stream_id) {
          return missingParent('context_changed')
        }
      }
      const connection = await wsSession.connect(
        siwc.responsesUrl,
        exit,
        used,
        authHeaders,
        combined,
      )
      if (connection.socket) {
        const { socket } = connection
        activeSocket = socket
        transport.connectionReused = connection.reused
        for (;;) {
          phase = 'before_send'
          checkBinding()
          const currentExit = siwc.inferenceExit(vmId)
          if (currentExit !== exit) {
            if (acceptHandshakeExit?.(currentExit) === false) return exitChanged()
            throw Object.assign(new Error('SIWC exit changed before send'), { beforeSend: true, exitChanged: true })
          }
          const frame = wsSession.frame(outgoing, previousId, recovery === 'previous_response_not_found', liveParent)
          if (!frame) return missingParent('context_changed')
          const restorer = startTurn()
          const doneItems = new Map()
          let output
          const closeCode = await wsSession.readTurn(
            socket,
            frame.wire,
            combined,
            () => {
              record('websocket', connection.reused || !!recovery, frame.wire)
              if (liveParent) transport.snapshotExceeded = true
              if (!frame.wire.previous_response_id && !recovery) {
                transport.fullReason = reuseBlock || (previousId ? 'parent_or_prefix_changed' : 'full_input')
              }
              phase = 'upload'
              upstreamSent = 'unknown'
            },
            async (raw, at) => {
              phase = 'stream'
              const event = JSON.parse(raw)
              recordCompletedResponseItem(doneItems, event)
              if (event.type === 'response.completed') output = event.response?.output
              const line = 'data: ' + raw
              if (!restorer) return turn.line(line, at, event)
              for (const prefix of restorer.before(line)) await turn.line(prefix, at)
              return turn.line(await restorer.line(line), at)
            },
            () => {
              if (phase === 'upload') phase = 'awaiting_event'
            },
            heartbeat,
          )
          if (!turn.terminal && closeCode != null) transport.closeCode = closeCode
          if (!turn.terminal && restorer) {
            for (const line of restorer.finish()) await turn.line(line, Date.now())
          }
          if (
            !liveParent && !recovery &&
            frame.wire.previous_response_id &&
            !turn.committed &&
            turn.terminal?.body?.error?.code === 'previous_response_not_found' &&
            !combined.aborted && reserveHistoryRetry?.() !== false
          ) {
            recovery = 'previous_response_not_found'
            upstreamSent = '0'
            timing = createStreamTiming()
            headers = {}
            continue
          }
          if (turn.terminal?.terminalState === 'verified' && wsSession.socket === socket) {
            const replay = mergeCompletedResponseItems(output, doneItems)
            // Canonicalize the client-visible tool spelling and its explicit plaintext argument list for replay.
            const collaboration = prepared.collaboration
            const items = collaboration
              ? replay.map((item) => {
                  const event = { type: 'response.output_item.done', item }
                  restoreSiwcCollaboration(event, collaboration)
                  return collaboration.replayItem(event.item)
                })
              : replay
            wsSession.remember(frame, turn.responseId, items)
            const parent = wsSession.previous
            if (parent) {
              const defaults = collaboration && JSON.stringify(collaboration.defaults)
              if (!defaults || Buffer.byteLength(defaults) <= 64 * 1024) {
                parent.contextDigest = contextDigest
                if (defaults) parent.collaboration = JSON.parse(defaults)
              }
            }
          } else {
            wsSession.close(socket)
          }
          break
        }
      } else if (connection.status === 426) {
        recovery = 'handshake_426'
      } else {
        headers = connection.headers
        record('websocket', false, null)
        return await rejected(connection.status, connection.payload)
      }
    }

    if (!turn) {
      checkBinding()
      const { stream_id, ...wire } = outgoing
      phase = 'http'
      const httpExit = siwc.inferenceExit(vmId)
      if (wsSession && acceptHandshakeExit?.(httpExit) === false) return exitChanged()
      const exit = observeHttpExit(
        httpExit,
        combined,
        (reused) => {
          transport.connectionReused = reused
          upstreamSent = 'unknown'
        },
        () => {
          upstreamSent = '0'
        },
      )
      record('http', null, wire)
      upstreamSent = 'unknown'
      response = await siwc.request(
        vmId,
        siwc.responsesUrl,
        {
          method: 'POST',
          signal: combined,
          headers: { ...authHeaders, 'content-type': 'application/json', accept: 'text/event-stream' },
          body: JSON.stringify(wire),
        },
        exit,
      )
      upstreamSent = 'unknown'
      upstreamHttpStatus = response.status
      headers = Object.fromEntries(response.headers)
      if (!response.ok) return await rejected(response.status, await response.json().catch(() => null))
      const restorer = startTurn()
      response.body.setEncoding('utf8')
      await readApiSseLines(response.body.iterator({ destroyOnReturn: false }), turn.line, restorer)
    }
    if (wsSession && !turn.terminal && upstreamSent === 'unknown') transport.networkError = 'stream_interrupted'
    return result(
      turn.terminal ||
        failure(502, 'siwc_upstream_stream_incomplete', 'SIWC 响应在终止事件前断开。', {
          committed: turn.committed,
          lastEventType: turn.lastEventType,
          lastEventAgoMs: turn.lastEventAt == null ? null : Math.max(0, Date.now() - turn.lastEventAt),
          responseId: turn.responseId,
          nextSequence: turn.nextSequence,
          upstreamSent,
          terminalState: 'incomplete',
          transportError: !turn.committed,
        }),
    )
  } catch (error) {
    if (transport && Number.isInteger(error.closeCode)) transport.closeCode = error.closeCode
    if (activeSocket) wsSession.close(activeSocket)
    else if (phase === 'handshake') wsSession.close()
    if (error.denial) {
      return result({ ok: false, status: 400, committed: false, admissionBlocked: true,
        terminalState: 'rejected', upstreamSent, body: { error: error.denial } })
    }
    const committed = turn?.committed === true
    if (signal?.aborted) {
      return result(failure(499, 'client_cancelled', '客户端已取消请求。', {
        committed, upstreamSent, terminalState: 'cancelled', transportError: false,
      }))
    }
    if (wsSession && upstreamSent === 'unknown' && phase !== 'http' && !turn?.terminal) {
      transport.networkError = combined.aborted ? 'timeout' : 'stream_interrupted'
      return result(failure(502, 'siwc_upstream_stream_incomplete', 'SIWC 响应在终止事件前断开。', {
        committed, upstreamSent, terminalState: 'incomplete', responseId: turn?.responseId,
        nextSequence: turn?.nextSequence, lastEventType: turn?.lastEventType,
        lastEventAgoMs: turn?.lastEventAt == null ? null : Math.max(0, Date.now() - turn.lastEventAt),
        failureReason: combined.aborted ? 'stream_timeout' : 'websocket_interrupted',
      }))
    }
    if (phase === 'handshake' && !error.status && upstreamHttpStatus == null) {
      transport.networkError = networkErrorCategory(error, combined.aborted)
    }
    return result(
      failure(
        error.status || 502,
        error.publicMessage ? error.code : 'siwc_upstream_transport',
        error.publicMessage || 'SIWC 调用中断或出口不可用。',
        {
          committed,
          responseId: turn?.responseId,
          nextSequence: turn?.nextSequence,
          upstreamSent,
          ...(wsSession && upstreamSent === '0' && !error.status && (error.beforeSend || phase === 'handshake') && {
            siwcReconnect: error.rotated ? 'credential_rotated' : error.exitChanged ? 'exit_changed' :
              error.beforeSend ? 'stale_socket' : 'handshake_failed',
          }),
          transportError: !error.status,
          terminalState: committed ? 'incomplete' : 'rejected',
        },
      ),
    )
  } finally {
    clearTimeout(total)
    clearTimeout(idle)
    if (response?.body?.destroy) {
      if (turn?.terminal) drainHttpTail(response.body, abort, idleTimeoutMs)
      else if (!response.body.readableEnded) {
        abort.abort()
        response.body.destroy()
      }
    }
  }
}

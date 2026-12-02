import { SIWC_RESOURCE } from '../oauth/codex-siwc.mjs'
import { sameSiwcOwner, siwcModelAvailable } from '../vm/codex-siwc-store.mjs'
import { isOpenAIResponsesCommitEvent, readApiSseLines } from '../pool/api-protocol.mjs'
import { parseSseDataLine } from '../protocol/stream-keepalive.mjs'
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
  server_is_overloaded: 503,
  subscription_sharing_usage_limit_exceeded: 429,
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

function prepareSiwcBody(body, outboundSessionId) {
  const next = { ...body, model: String(body.model).split('/').at(-1), stream: true, store: false }
  if (typeof next.prompt_cache_key !== 'string' || !next.prompt_cache_key.trim()) {
    if (outboundSessionId) next.prompt_cache_key = outboundSessionId
    else delete next.prompt_cache_key
  }
  for (const field of OMIT_FIELDS) delete next[field]
  if (Array.isArray(next.input)) {
    // SIWC accepts reasoning effort at the request level.
    const update = next.input.findLast((item) =>
      item?.type === 'configuration_update' && typeof item.reasoning?.effort === 'string' && item.reasoning.effort.trim(),
    )
    if (update) next.reasoning = { ...next.reasoning, effort: update.reasoning.effort.trim().toLowerCase() }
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
  if (Array.isArray(next.tools)) {
    const flat = next.tools.filter((tool) => tool?.type === 'function' || tool?.type === 'custom')
    if (flat.length) {
      next.tools = next.tools.filter((tool) => !flat.includes(tool))
      next.input = [{ type: 'additional_tools', role: 'developer', tools: flat }, ...(next.input || [])]
    }
  }
  const collaboration = prepareSiwcCollaboration(next)
  return { outgoing: next, collaboration }
}

export function formatSiwcBody(body, outboundSessionId) {
  return prepareSiwcBody(body, outboundSessionId).outgoing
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
  return event.response?.error || event.error || event
}

export function siwcFailedResponseEvent(error, responseId, sequenceNumber, response) {
  return {
    type: 'response.failed',
    ...(sequenceNumber != null && { sequence_number: sequenceNumber }),
    response: { object: 'response', ...(responseId && { id: responseId }), ...response, status: 'failed', error },
  }
}

function failureStatus(error, event) {
  for (const value of [error.status_code, error.status, event.status_code, event.status]) {
    const status = Number(value)
    if (Number.isInteger(status) && status >= 400 && status < 600) return status
  }
  return Object.hasOwn(EVENT_STATUS, error.code) ? EVENT_STATUS[error.code] : 502
}

// Token renewal and catalog fetches are shared by callers. A disconnected caller
// releases its lease immediately while the shared operation finishes normally.
async function waitForShared(operation, signal) {
  let onAbort
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([operation, cancelled])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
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
  excludedSiwcOwners,
}) {
  const { vmId, projectRoot } = exec
  const timing = createStreamTiming()
  const abort = new AbortController()
  const combined = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal
  const total = setTimeout(() => abort.abort(), timeoutMs).unref()
  let idle
  let response
  let used
  let committed = false
  let responseId
  let nextSequence
  let headers = {}
  let terminal
  const armIdle = () => {
    clearTimeout(idle)
    idle = setTimeout(() => abort.abort(), idleTimeoutMs).unref()
  }
  try {
    if ((envelope?.body || body)?.generate === false) {
      return failure(400, 'unsupported_prewarm', 'SIWC 上游不支持 generate=false 预热。')
    }
    combined.throwIfAborted()
    used = await waitForShared(siwc.access(vmId), combined)
    const models = used.models || (await waitForShared(siwc.refreshModels(vmId), combined))
    if (!siwcModelAvailable(models, body.model)) {
      return failure(400, 'model_not_allowed', '此 SIWC 账号的模型目录不包含所选模型。')
    }
    const state = await ensureRedaction(routing || {}, { projectRoot })
    const redaction = state.enabled
      ? { principal: redactionPrincipal, session: redactionSession, maxBodyBytes: state.maxBodyBytes }
      : null
    const prepared = prepareSiwcBody(envelope?.body || body, envelope?.session?.session_id)
    const outgoing = redaction ? await maskJson(prepared.outgoing, redaction) : prepared.outgoing
    combined.throwIfAborted()
    siwc.assertInUse(vmId, used)
    if (excludedSiwcOwners?.some((owner) => sameSiwcOwner(owner, used.owner))) {
      return failure(503, 'siwc_mode_changed', '该槽位当前绑定的是本轮已过载的 SIWC 账号。')
    }
    const cacheKey = outgoing.prompt_cache_key
    const sessionHeaders = typeof cacheKey === 'string' && /^[\x21-\x7e]+$/.test(cacheKey)
      ? { session_id: cacheKey, 'x-client-request-id': cacheKey }
      : {}
    const request = siwc.request(vmId, SIWC_RESOURCE + '/responses', {
      method: 'POST',
      signal: combined,
      headers: {
        authorization: 'Bearer ' + used.access_token,
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'user-agent': 'vm2api',
        ...sessionHeaders,
      },
      body: JSON.stringify(outgoing),
    })
    onUpstreamRequest?.(sessionHeaders, cacheKey, used.owner)
    response = await request
    headers = Object.fromEntries(response.headers)
    if (!response.ok) {
      if (response.status === 401) await siwc.rejectAccess(vmId, used)
      const raw = await response.json().catch(() => null)
      const payload = redaction && raw ? await restoreJsonValue(raw, redaction) : raw
      const error = payload?.error
      const out = failure(
        response.status,
        error?.code || 'siwc_upstream_error',
        error?.message || payload?.detail || 'OpenAI 未接受 SIWC 请求。',
        { headers, upstreamHttpStatus: response.status, siwcRevision: used.revision },
      )
      if (error && typeof error === 'object') Object.assign(out.body.error, error)
      return out
    }

    const pending = []
    response.body.setEncoding('utf8')
    armIdle()
    await readApiSseLines(
      response.body,
      async (line, receivedAt) => {
        armIdle()
        const event = parseSseDataLine(line)
        if (!event) return
        if (prepared.collaboration && restoreSiwcCollaboration(event, prepared.collaboration)) {
          line = 'data: ' + JSON.stringify(event)
        }
        responseId = event.response?.id || event.response_id || responseId
        if (Number.isInteger(event.sequence_number)) nextSequence = event.sequence_number + 1
        timing.observe(event, receivedAt)
        const error = eventFailure(event)
        const completes = event.type === 'response.completed' && event.response?.status === 'completed'
        const incomplete = event.type === 'response.incomplete'
        if (error) {
          const status = failureStatus(error, event)
          const retryAfter = event.headers?.['retry-after'] ?? event.headers?.['Retry-After']
          if (retryAfter != null && !headers['retry-after']) headers['retry-after'] = String(retryAfter)
          terminal = failure(status, error.code || 'siwc_upstream_error', error.message || 'SIWC 响应失败。', {
            committed,
            responseErrorStatus: status,
            upstreamErrorEventType: event.type,
            terminalState: committed ? 'incomplete' : 'rejected',
          })
          if (error.param != null) terminal.body.error.param = error.param
          if (status === 401) await siwc.rejectAccess(vmId, used)
          if (committed) {
            // Codex classifies overloads from response.failed.response.error on both transports.
            const detail = event.response?.error || event.error || terminal.body.error
            const hint = headers['retry-after']
            const addHint = hint && !detail.headers?.['retry-after'] && !detail.headers?.['Retry-After']
            if (event.type === 'response.failed' && event.response?.error && !addHint) {
              await onEvent(line)
            } else {
              const wireError = addHint ? { ...detail, headers: { ...detail.headers, 'retry-after': hint } } : detail
              const failed = siwcFailedResponseEvent(wireError, responseId, event.sequence_number ?? nextSequence, event.response)
              await onEvent('data: ' + JSON.stringify(failed))
            }
          }
          return false
        }
        if (!committed) {
          pending.push(line)
          if (!completes && !incomplete && !isOpenAIResponsesCommitEvent(event)) return
          committed = true
          for (const buffered of pending.splice(0)) await onEvent(buffered)
        } else {
          await onEvent(line)
        }
        if (completes || incomplete) {
          terminal = {
            ok: true,
            status: 200,
            committed,
            terminalState: completes ? 'verified' : 'incomplete',
            body: event.response,
          }
          return false
        }
      },
      redaction ? createSseRestorer(redaction) : null,
    )
    return {
      ...(terminal ||
        failure(502, 'siwc_upstream_stream_incomplete', 'SIWC 响应在终止事件前断开。', {
          committed,
          responseId, nextSequence,
          terminalState: 'incomplete',
          transportError: !committed,
        })),
      ...timing.snapshot(),
      headers,
      upstreamHttpStatus: response.status,
      siwcRevision: used.revision,
    }
  } catch (error) {
    const transport = !error.status && !signal?.aborted
    return failure(
      error.status || (signal?.aborted ? 499 : 502),
      error.publicMessage ? error.code : 'siwc_upstream_transport',
      error.publicMessage || 'SIWC 调用中断或出口不可用。',
      {
        ...timing.snapshot(),
        committed,
        responseId, nextSequence,
        headers,
        upstreamHttpStatus: response?.status,
        siwcRevision: used?.revision,
        transportError: transport,
        terminalState: signal?.aborted ? 'cancelled' : committed ? 'incomplete' : 'rejected',
      },
    )
  } finally {
    clearTimeout(total)
    clearTimeout(idle)
    response?.body?.destroy?.()
  }
}

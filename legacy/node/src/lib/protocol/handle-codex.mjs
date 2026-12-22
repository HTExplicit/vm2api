/**
 * Codex hop from handle-protocol backed solely by Rust `kin-scheduler` (M3 / D4).
 * Claude convert/pool/CRS never runs here; OpenAI nodes are hard-locked to passthrough.
 */
import crypto, { createHash } from 'node:crypto'
import { codexOverloadCode, codexUpstreamOverload, recordCodexOverloadAttempt } from './codex-overload-attempt.mjs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveStreamIdleTimeoutMs } from '../core/config.mjs'
import { upstreamRiskClientError } from './intercept-gate.mjs'
import { buildAnthropicSseError } from './stream-truncation.mjs'
import { isClientStream, fromClaudeToOpenAIChat, fromClaudeToOpenAICompletions } from './convert.mjs'
import { codexViewOfResponsesHistory } from './responses-replay.mjs'
import { getVm, listVms, markUnschedulable, persistCodexUsage, summarizeVm } from '../vm/vm-registry.mjs'
import { readCodexSiwc, sameSiwcOwner, siwcCatalogSupportsTier, siwcSpeedError } from '../vm/codex-siwc-store.mjs'
import { codexSpeedTier, isAstraUltrafast } from './gpt-ids.mjs'
import { modelMatchesAllowlist } from '../pool/slot-model-gate.mjs'
import { siwcRequestProblem, streamSiwcResponses } from '../transport/siwc-responses.mjs'
import { codexIdentityFromUserAgent, codexUserAgentOverride, computedUpstreamTransport, isCodexProtocolAllowed, isCodexVm, normalizeCodexRouting } from './codex-route.mjs'
import { keyAllowsVm, keyScopeFromRequest, vmPoolDenial } from '../admin/key-scope.mjs'
import { keyAllowsModel, parseKeyAllowedModels } from '../admin/key-models.mjs'
import { isLeftoverQuotaScheduleOff } from '../pool/availability.mjs'
import { ownerScopeFromRequest, pinnedVmIdFromRequest, vmMatchesOwnerScope } from '../admin/resource-owner.mjs'
import { restrictCodexClient } from './codex-restriction.mjs'
import {
  responsesSseToChatChunk,
  responsesSseToAnthropicEvents,
  createAnthropicSseState,
  createResponsesSseEventNamer,
  responsesFailedEvent,
  createChatSseState,
  createCodexResponseAssembler,
  parseResponsesSseLine,
  codexBodyToAnthropicMessage,
  restoreCodexChatCustomTools,
  codexCompatibleFunctionTools,
  isToolArgumentsError,
  toCodexResponses,
} from './codex-convert.mjs'
import { completedBillingTier, normalizeOpenaiServiceTier, subscriptionAllowanceMultiplier } from '../admin/pricing.mjs'
import { disjointOpenaiUsage, mergeUsage, preferUsage } from './openai-usage.mjs'
import { getCacheRuntime } from '../cache/index.mjs'
import { isPelicanTestRequest, pelicanTestAdmission } from '../admin/pelican-test.mjs'
import {
  acquireCodexKernelInFlight,
  callCodexAccountOp,
  codexKernelHealth,
  invalidateCodexKernelHealthCache,
  streamCodexKernel,
} from '../transport/codex-kernel-client.mjs'
import { ensureRedaction, maskJson, restoreJsonValue } from '../redaction/runtime.mjs'
import {
  codexKernelRequestOptions,
  codexKernelRunId,
  ensureCodexKernel,
  getCodexKernelMode,
  upsertSharedCodexAccount,
  writeCodexKernelConfig,
} from '../transport/codex-kernel-supervisor.mjs'
import { deriveCodexIdentityFromComputerProfile, readComputerProfile } from '../identity/unified-identity.mjs'
import { isLocalEgressProxy } from '../vm/egress.mjs'
import { resolveSlotOAuthProxy } from '../vm/proxy-resolve.mjs'
import { vmNodeId } from '../cluster/placement.mjs'
import { hostProxyUrlForVm } from '../vm/slot-host.mjs'
import { openaiUsageAccountId, readCodexAccounts, upsertCodexAccount, persistCodexCredentialState, markCodexGrantDead } from '../vm/codex-slot.mjs'
import {
  captureOpenaiAuth,
  isOpenaiAuthCurrent,
  isOpenaiCredentialCurrent,
  openaiAuthBlock,
  recordOpenaiAuthResult,
} from '../oauth/openai-auth-state.mjs'
import {
  clientBlockErrorOf,
  applyGateDecisionToLogBag,
  isTrustedGateDecision,
  projectCandidateAccounts,
  resolveRiskRepos,
  runUnifiedPreDispatch,
} from './unified-pre-dispatch.mjs'
import {
  CODEX_APP_VERSION,
  CODEX_CATALOG_ORIGINATOR,
  CODEX_IMAGE_EDITS_URL,
  CODEX_IMAGE_GENERATIONS_URL,
  CODEX_SEARCH_URL,
  CODEX_USER_AGENT,
  makeProxyFetch,
  refreshCodexAccessToken,
} from './codex-models.mjs'
import { effortDenied, persistentCapability, persistentError } from './codex-persistent.mjs'
import { keySpeedPlan, nativeTierSupport, speedChoices } from './codex-key-speed.mjs'
import { sdkCodexBody } from './codex-sdk-persistent.mjs'
import { nativePersistentModels, persistentGroup, slotPersistentCatalog, withPersistentCatalogs } from './codex-persistent-catalog.mjs'
import { codexScopedSlots } from './codex-client-catalog.mjs'
import {
  CODEX_AUDIO_UNSUPPORTED, classifyCodexFailure,
  codexAdmissionBlock, codexMaxSessions, codexSlotAllowsModel, isCodexFailoverError,
  isCodexSlotReady, siwcAllowsServiceTier,
} from '../pool/codex-slot-pool.mjs'
import { CLIENT_POOL_BUSY_MESSAGE, CLIENT_POOL_UNAVAILABLE_MESSAGE, ErrorCode, makeClientOverload429Error, retryAfterSeconds, sanitizeErrorToken } from '../core/errors.mjs'
import { BoundedLruCache } from '../cache/cache-client.mjs'
import { applyOpenaiWashLog } from './openai-wash.mjs'
import { appendOpenAiSystemPrompt } from './openai-system-prompt.mjs'
import { canonicalImageToolModel, imageGenerationTools, mappedImageModel } from './image-tool-models.mjs'
import { getGptModelPolicy, isGptModelEnabled, isImageToolModelEnabled, resolveGptSpeedAlias } from './gpt-model-policy.mjs'
import { keyModelError } from '../admin/key-models.mjs'
import { reasoningEffortOf, sessionIdForLog } from './log-fields.mjs'
import { redactHeaders } from '../admin/request-log.mjs'
import {
  extractCallerSession,
  extractFirstUserIdentity,
  firstUserIdentityText,
  outboundSessionMode,
  resolveOutboundSessionId,
  resolveSchedulerIdentity,
  uuidFromSeed,
} from '../identity/identity-rewrite.mjs'
import { clientIp } from '../pool/sticky-router.mjs'
import { beginSiwcFeedback, finishSiwcFeedback, holdOpenAIAccount, siwcModelCooldown } from '../pool/openai-account-runtime.mjs'
import { withCredentialRefreshLock } from '../transport/go-worker-client.mjs'
import { queueAllowedByHeaders } from './queue-hint.mjs'
import {
  SchedulerApiError,
  SchedulerUnavailableError,
  VIRTUAL_POOL_IDS,
  classifyErrorClass,
  formatNodeKey,
  resolveExitId,
  formatSchedulerError,
} from '../scheduler/scheduler-runtime.mjs'

const CODEX_WS_CONNECTION_LIMIT = 'websocket_connection_limit_reached'

// Official Codex client headers for ChatGPT Responses. Auth is attached by the kernel.
const CODEX_KERNEL_HEADER_ALLOWLIST = Object.freeze([
  'openai-beta',
  'session-id',
  'thread-id',
  'x-client-request-id',
  'x-codex-beta-features',
  'x-codex-installation-id',
  'x-codex-parent-thread-id',
  'x-codex-turn-metadata',
  'x-codex-turn-state',
  'x-codex-window-id',
  'x-openai-internal-codex-responses-lite',
  'x-openai-memgen-request',
  'x-openai-subagent',
])

function headerString(headers, name) {
  const value = headers?.[name]
  return typeof value === 'string' && value.trim() ? value : ''
}

function codexKernelHeaders(reqHeaders = {}, body = {}, session = null) {
  const headers = {}
  for (const name of CODEX_KERNEL_HEADER_ALLOWLIST) {
    const value = headerString(reqHeaders, name)
    if (value) headers[name] = value
  }
  if (typeof session?.session_id === 'string' && session.session_id) {
    headers['session-id'] = session.session_id
  }
  const model = typeof body?.model === 'string' ? body.model.trim() : ''
  if (model) {
    const tier = typeof body?.service_tier === 'string' ? body.service_tier.trim().toLowerCase() : ''
    headers['x-codex-routing-hint'] =
      tier && tier !== 'default' && tier !== 'standard' && tier !== 'auto'
        ? `model=${model};tier=${tier}`
        : `model=${model}`
  }
  return headers
}

// A borrowed slot can own a response without owning the session's sticky pin.
const codexResponseOwners = new BoundedLruCache(2048)
const responseOwnerTtlMs = 30 * 60_000

function responseOwnerKey(projectRoot, id) {
  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify([projectRoot, id]))
    .digest('hex')
  return `sched:codex-response:${digest}`
}

async function lookupResponseOwner(projectRoot, id) {
  const key = responseOwnerKey(projectRoot, id)
  const local = codexResponseOwners.get(key)
  if (local.hit) return local.value
  const cache = getCacheRuntime()?.stateClient
  if (cache?.hasRedis) return (await cache.get(key)).value
}

function sessionFrom(req, body) {
  const headers = req.headers || {}
  return {
    session_id:
      headers['x-session-id'] ||
      headers['session-id'] ||
      headers['x-conversation-id'] ||
      body?.conversation_id ||
      body?.session_id ||
      null,
    previous_response_id: body?.previous_response_id || null,
  }
}

// Check the original input with the same turn boundaries as the native gateway.
function hasTrailingToolResult(protocol, body) {
  const responses = protocol === 'openai.responses'
  const items = responses ? body.input : body.messages
  if (!Array.isArray(items)) return false
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item?.role === 'assistant') break
    if (responses) {
      const type = typeof item?.type === 'string' ? item.type : ''
      if (type === 'reasoning' || type.endsWith('_call')) break
      if (type.endsWith('_call_output')) return true
    } else if (protocol === 'openai.chat' && item?.role === 'tool') {
      return true
    } else if (protocol === 'anthropic.messages' && Array.isArray(item?.content)) {
      if (item.content.some((block) => block?.type === 'tool_result')) return true
    }
  }
  return false
}

function codexSchedulerDiagnostics(decision, toolContinuation, failure) {
  const { sticky_escape: escape, affinity, slot_switch: change } = decision.explain || {}
  const prior = decision.prior_node_key
  const moved = prior && prior !== decision.selected_node?.node_key
  const reason =
    escape?.reason ||
    sanitizeErrorToken(failure?.error_signature) ||
    failure?.error_class ||
    (moved && affinity?.notes?.find((n) => n.node === prior)?.reason) ||
    change?.cause ||
    ((moved || decision.stood_in) && affinity?.why)
  return {
    toolContinuation,
    ...(affinity?.why && { affinity: affinity.why }),
    ...(reason && { switchReason: reason }),
    ...(escape && { previousTtftMs: escape.ttft_ms ?? null, previousErrorRate: escape.error_rate }),
  }
}

/** Structural failure evidence only: never retain tool inputs, outputs or raw call IDs. */
export function codexToolHistorySummary(body, req = {}) {
  const input = Array.isArray(body?.input) ? body.input : []
  const calls = new Set()
  const missing = new Set()
  const sampled = new Set()
  let toolCallCount = 0
  let toolOutputCount = 0
  let unmatchedOutputCount = 0
  for (const item of input) {
    if (item?.type === 'function_call' || item?.type === 'custom_tool_call') {
      toolCallCount++
      calls.add(`${item.type}:${item.call_id}`)
    } else if (item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output') {
      toolOutputCount++
      if (!calls.size || !calls.has(`${item.type.slice(0, -7)}:${item.call_id}`)) {
        unmatchedOutputCount++
        if (missing.size === 8) continue
        const id = String(item.call_id || '')
        if (sampled.has(id)) continue
        // Bound both sets independently, including a truncated digest collision.
        if (sampled.size < 8) sampled.add(id)
        missing.add(createHash('sha256').update(id).digest('hex').slice(0, 12))
      }
    }
  }
  return {
    transport: req._kinResponsesWs ? 'websocket' : 'http',
    replayExpanded: req._kinResponsesWs?.replayExpanded === true,
    inputCount: input.length,
    toolCallCount,
    toolOutputCount,
    unmatchedOutputCount,
    unmatchedCallIdHashes: [...missing],
  }
}

/** Session seed identity: first non-empty input item, first non-reminder block (firstUserIdentityText). */
function firstUserIdentityFromCodex(body = {}) {
  if (typeof body?.input === 'string') return body.input
  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      const texts =
        typeof item === 'string'
          ? [item]
          : typeof item?.content === 'string'
            ? [item.content]
            : Array.isArray(item?.content)
              ? item.content.map((part) =>
                  typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '',
                )
              : []
      const text = firstUserIdentityText(texts).trim()
      if (text) return text
    }
  }
  return extractFirstUserIdentity(body?.messages) || String(body?.prompt || '')
}

/** Codex failover shares the Claude pool's attempt budget. */
export function codexFailoverBudget(routing = {}) {
  const failover = routing?.failover || {}
  const attempts = Number(failover.max_total_attempts)
  const switches = Number(failover.max_account_switches)
  const sameRetries = Number(failover.max_same_account_retries)
  return {
    maxAttempts: Number.isFinite(attempts) && attempts > 0 ? Math.min(64, Math.floor(attempts)) : 12,
    maxSwitches: Number.isFinite(switches) && switches >= 0 ? Math.min(63, Math.floor(switches)) : 3,
    maxSameAccountRetries: Number.isFinite(sameRetries) && sameRetries >= 0 ? Math.min(16, Math.floor(sameRetries)) : 3,
  }
}

function upstreamSentOf(result) {
  const raw = result?.upstreamSent ?? result?.headers?.['x-kin-upstream-sent']
  return raw == null ? '' : String(raw).trim().toLowerCase()
}

function codexWebsocketExpired(result) {
  return result?.body?.error?.code === CODEX_WS_CONNECTION_LIMIT
}

/** Same-account retries are only useful for transient failures; auth and quota errors switch seats. */
export function isRetryableSameCodexAccount(
  result,
  { headersSent = false, conversionError = null, signal = null } = {},
) {
  if (!result || result.ok === true || result.committed === true || headersSent || conversionError) return false
  if (upstreamSentOf(result) === 'unknown') return false
  if (signal?.aborted) return false
  const status = Number(result.status) || 0
  const code = String(result.body?.error?.code || result.error_code || '')
  const message = String(result.body?.error?.message || result.error || '')
  if (
    /content_policy|refusal|usage_policy|guard|tool_arguments_mismatch|upstream_protocol_error/i.test(
      `${code} ${message}`,
    )
  )
    return false
  if (result.transportError === true || status === 0) return true
  if (status === 408) return true
  if (status === 500 || status === 502 || status === 503 || status === 504) {
    return (
      code === '' ||
      /server_error|provider_error|upstream_error|overloaded_error|internal_error|server_is_overloaded|transport/i.test(
        code,
      )
    )
  }
  return false
}

function applyCodexRebuildBody(body, sessionId, mode) {
  const out = { ...body }
  if (mode !== 'rebuild') return out
  out.prompt_cache_key = sessionId
  delete out.conversation_id
  delete out.session_id
  return out
}

function siwcPromptCacheKey(body, mode, callerSession, identity) {
  const key = body.prompt_cache_key
  if (typeof key === 'string' && key.trim()) return key

  const explicitSession = callerSession || (identity.sessionSource === 'explicit' ? identity.sessionId : '')
  if (mode === 'passthrough' && explicitSession) return explicitSession
  const hasDerivedSession =
    identity.sessionSource === 'derived_first_turn' ||
    identity.sessionSource === 'derived_multi_turn' ||
    (identity.sessionSource === 'subagent' && identity.parentSessionId)
  const sessionId = explicitSession || (hasDerivedSession ? identity.sessionId : '')
  return sessionId ? uuidFromSeed(`codex\0${sessionId}`) : undefined
}

function codexQuotaFailure(result) {
  if (codexUpstreamOverload(result)) return null
  const code = String(result?.body?.error?.code || result?.body?.response?.error?.code || result?.error_code || '')
  if (code === 'usage_limit_reached' || classifyCodexFailure(result)?.reason === 'usage_limit_reached') return 'quota_exhausted'
  return Number(result?.status) === 429 ? 'rate_limited' : null
}

function siwcProviderStatus(result) {
  return result?.upstreamHttpStatus ?? result?.responseErrorStatus ?? null
}

// Reserved for local transport evidence. Provider error codes are untrusted.
const SIWC_HANDSHAKE_NOT_SENT = 'siwc_ws_handshake_not_sent'

function unsentSiwcHandshake(result) {
  return result?.siwcPhase === 'handshake' && result.siwcDelivery === 'not_sent' &&
    result.siwcReconnect === 'handshake_failed' && result.transportError === true &&
    result.status === 502 && result.body?.error?.code === 'siwc_upstream_transport' &&
    !result.committed && !result.cooldown && !result.grantDead &&
    upstreamSentOf(result) === '0' && siwcProviderStatus(result) == null
}

// Compare the binding AND the actual tunnel endpoint. Two proxy records
// may point at the same address. Keep these identities out of diagnostics.
function siwcRoute(vm, url) {
  const id = resolveExitId({ vm })
  const endpoint = url === '' && isLocalEgressProxy(vm.proxy)
    ? 'direct' : resolveExitId({ proxyUrl: url })
  return id && endpoint ? { id, endpoint } : null
}

function independentExit(route, failed) {
  return !!route && failed.length > 0 &&
    failed.every((other) => other && other.id !== route.id && other.endpoint !== route.endpoint)
}

// A switch must intersect, never replace, the original authorization and
// speed constraints. Empty allowedNodeKeys means unrestricted in Rust.
function handshakeAlternates({ slots, projectRoot, siwc, failedExits, owner, allowedNodeKeys,
  excludeNodes, body, speedTier, reasoning, groupId }) {
  if (!owner || !failedExits.length || failedExits.includes(null)) return []
  const rows = slots.filter((slot) => {
    if (!slot.codex_siwc?.enabled || !isCodexSlotReady(slot) || slot.unschedulable ||
        (allowedNodeKeys && !allowedNodeKeys.includes(formatNodeKey('codex_vm', slot.id)))) return false
    try {
      const live = getVm(projectRoot, slot.id)
      const binding = readCodexSiwc(projectRoot, slot.id)
      if (!live || !binding?.enabled || sameSiwcOwner(owner, binding.owner)) return false
      return independentExit(siwcRoute(live, resolveSlotOAuthProxy(live, siwc.proxyPool)), failedExits)
    } catch {
      // Missing or unresolvable bindings cannot establish a different route.
      return false
    }
  })
  const [choice] = speedChoices({ rows, model: body.model, tiers: [speedTier] }, {
    excludeNodes, siwcOnly: true, reasoning, groupId,
    clock: reasoning?.sdk || body.tools?.some?.((t) => t?.type === 'clock'),
  })
  return choice?.slots.map((slot) => formatNodeKey('codex_vm', slot.id)) || []
}

function siwcModelOverloaded(result) {
  return siwcProviderStatus(result) != null && !!codexUpstreamOverload(result)
}

// Only hash when saving or consulting a retry. Other turns on the same socket
// must not inherit these exclusions, even during a long Retry-After.
function overloadTurnDigest(input) {
  const hash = createHash('sha256')
  for (const item of Array.isArray(input) ? input : [input]) hash.update(JSON.stringify(item ?? null)).update('\n')
  return hash.digest('hex')
}

function ingestCodexHop(projectRoot, vmId, result, policy, auth) {
  persistCodexUsage(projectRoot, vmId, {
    headers: result?.headers,
    quotaExceeded: codexQuotaFailure(result) === 'quota_exhausted',
    policy,
    auth,
    fromHop: true,
  })
}

function execFor(projectRoot, vm) {
  return {
    vmId: vm.id,
    homeDir: path.join(projectRoot, 'vms', vm.id, 'cli-home'),
    vm,
  }
}

function resolveCodexSlotIdentity(projectRoot, vm, fallbackInstallationId = null) {
  const vmId = String(vm?.id || '').trim()
  const fallbackId = String(fallbackInstallationId || vm?.codex?.installation_id || vm?.device_id || '').trim() || null
  if (projectRoot && vmId) {
    try {
      const profile = readComputerProfile(path.join(projectRoot, 'data', 'computers', vmId))
      if (profile) {
        const derived = deriveCodexIdentityFromComputerProfile(profile, { installationId: fallbackId })
        if (derived) {
          return {
            deviceId: derived.deviceId || fallbackId,
            clientEnvironment: derived.clientEnvironment || null,
            telemetryRuntime: derived.telemetryRuntime || null,
          }
        }
      }
    } catch {}
  }
  const guest = vm?.runtime
  const telemetryRuntime =
    guest?.identity_collected_at && guest.guest_platform && guest.guest_os_version && guest.guest_arch
      ? {
          runtime_os: guest.guest_platform,
          runtime_os_version: guest.guest_os_version,
          runtime_arch: guest.guest_arch,
        }
      : null
  return {
    deviceId: fallbackId,
    clientEnvironment: null,
    telemetryRuntime,
  }
}

function isKernelReauthRequired(result) {
  if (!result || result.ok === true) return false
  if (Number(result.status) !== 401) return false
  if (result.reauthRequired === true) return true
  const code = String(result.body?.error?.code || result.code || '')
    .trim()
    .toLowerCase()
  return code === 'reauth_required'
}

export function isRetryableCodexTransport(result) {
  if (!result || result.ok === true) return false
  if (result.committed === true) return false
  const sent = upstreamSentOf(result)
  if (sent === 'unknown' || sent === '1') return false
  const code = String(result.body?.error?.code || result.error_code || '')
  const msg = String(result.body?.error?.message || result.error || '')
  const status = Number(result.status) || 0
  if (result.transportError === true) return true
  if (status === 0) return true
  if (status === 502 && /upstream_transport|worker_transport|transport/i.test(`${code} ${msg}`)) return true
  return /upstream_transport|worker_transport_error/i.test(code)
}

export function isCodexGrantDead(result) {
  if (!result || result.ok === true) return false
  const status = Number(result.status) || 0
  if (status !== 401 && status !== 403) return false
  const hay = `${result.body?.error?.code || ''} ${result.body?.error?.message || ''} ${result.error_code || ''}`
  return /token_revoked|invalidated oauth token|token has been revoked|oauth_revoked/i.test(hay)
}

/**
 * Short process-local hold for an account that just failed upstream. This is
 * not the operator scheduling switch: it expires by itself and keeps the next
 * request from spending another turn on a rate-limited account. Authentication
 * failures use persistent credential state. Committed streams are never parked.
 */
export function codexFailureHold(result, now = Date.now()) {
  if (!result || result.ok === true || result.committed === true || result.admissionBlocked) return null
  if (codexUpstreamOverload(result)) return null
  const status = Number(result.status) || 0
  const code = String(result.body?.error?.code || result.error_code || '')
  const message = String(result.body?.error?.message || result.error || '')
  if (status === 400 || status === 422) return null
  if (
    /content_policy|refusal|usage_policy|guard|tool_arguments_mismatch|upstream_protocol_error/i.test(
      `${code} ${message}`,
    )
  )
    return null
  if (isCodexGrantDead(result)) return { until: Number.MAX_SAFE_INTEGER, reason: 'oauth_revoked' }
  if (status === 401 || code === 'credential_blocked') return null
  if (status === 403) return { until: now + 5 * 60_000, reason: 'permission_denied' }
  if (codexQuotaFailure(result) === 'quota_exhausted') return null
  if (codexQuotaFailure(result) === 'rate_limited') {
    const headers = result.headers || {}
    const retry = retryAfterSeconds(
      headers['retry-after'] ?? headers['Retry-After'] ?? headers.get?.('retry-after'),
      now,
    )
    return { until: now + (retry ?? 60) * 1000, reason: 'rate_limited' }
  }
  if (status === 408 || status >= 500) return { until: now + 30_000, reason: 'upstream_5xx' }
  if (result.transportError === true || status === 0) return { until: now + 30_000, reason: 'transport_error' }
  return null
}

function blockedCodexResult(block = { error: 'credential_blocked' }) {
  if (block.code && (block.code === 'model_effort_unavailable' || block.param === 'service_tier' || block.param === 'reasoning.effort')) {
    return { ok: false, status: 400, committed: false, admissionBlocked: true, terminalState: 'rejected', body: { error: block } }
  }
  const status = block.error === 'capacity_unavailable' ? 429 : 503
  const message =
    block.error === 'credential_blocked'
      ? '账号认证失败，已停止分配，请刷新凭据'
      : block.error === 'quota_exhausted'
        ? '账号额度受限，已停止分配'
        : '账号暂时不可用'
  return {
    ok: false,
    status,
    committed: false,
    admissionBlocked: true,
    retryAt: block.retryAt,
    body: {
      error: { type: 'api_error', code: block.error, message },
    },
  }
}

function liveCodexAdmissionBlock(projectRoot, vmId, routing, nativeOAuth = false, model = null, tier = null) {
  const vm = getVm(projectRoot, vmId)
  if (!vm) return { error: 'no_codex_vm' }
  const now = Date.now()
  const slot = nativeOAuth ? summarizeCodexOAuthSlot(vm, projectRoot, routing) : summarizeVm(vm, projectRoot, routing)
  if (tier && !siwcAllowsServiceTier(slot, model, tier)) return siwcSpeedError(model, tier)
  if (nativeOAuth && (!hasCodexOAuthCredential(slot, now) || openaiAuthBlock(slot))) return { error: 'credential_blocked' }
  if (nativeOAuth && slot.schedulable === false && !isLeftoverQuotaScheduleOff(slot)) return { error: 'no_codex_vm' }
  const block = codexAdmissionBlock(slot, now, normalizeCodexRouting(routing.codex).quota)
  if (block || nativeOAuth || !slot.codex_siwc?.enabled) return block
  const until = siwcModelCooldown(vmId, model, now)
  return until ? { error: 'capacity_unavailable', reason: 'model_cooldown', retryAt: until } : null
}

async function checkSiwcSpeed(slots, model, tier, siwcOnly, siwc) {
  if (!siwcOnly && !slots.some((slot) => slot.codex_siwc?.enabled)) return null
  const candidates = slots.filter((slot) =>
    (!siwcOnly || slot.codex_siwc?.enabled) && modelMatchesAllowlist(model, slot.allowed_models ?? slot.policy?.allowed_models))
  const ready = candidates.filter((slot) => isCodexSlotReady(slot) && !slot.unschedulable)
  const supports = (slot) => siwcAllowsServiceTier(slot, model, tier)
  if (ready.some(supports)) return null
  if (!isGptModelEnabled(String(model).split('/').at(-1)) && (siwcOnly || candidates.every((slot) => slot.codex_siwc?.enabled))) {
    return { type: 'invalid_request_error', code: 'model_disabled', param: 'model', message: `基础模型 ${model} 已停用。` }
  }
  const unknown = ready.filter((slot) => slot.codex_siwc?.enabled && siwcCatalogSupportsTier(slot.codex_siwc, model, tier) === null)
  const refreshed = await Promise.allSettled(unknown.map(async (slot) => {
    await siwc.refreshModels(slot.id)
    const binding = siwc.view(slot.id)
    return binding.enabled && siwcCatalogSupportsTier(binding, model, tier)
  }))
  if (refreshed.some((r) => r.status === 'fulfilled' && r.value === true)) return null
  if (refreshed.some((r) => r.status === 'rejected' || r.value === null)) {
    return { type: 'api_error', code: 'siwc_catalog_unavailable', message: '暂时无法确认可访问账号的 SIWC 速度档位。' }
  }
  // Capacity and availability errors for a known eligible slot belong to the scheduler.
  return candidates.some(supports) ? null : siwcSpeedError(model, tier)
}

/** Idle SOCKS / first hop 502 is retryable only before any SSE byte is committed. */
/** Lowercased tier; empty, oversized or control-character values are not a tier. */
function normalizeServiceTier(raw) {
  if (typeof raw !== 'string') return null
  const tier = raw.trim().toLowerCase()
  return tier && tier.length <= 64 && !/[\x00-\x1f\x7f]/.test(tier) ? tier : null
}

function sseFieldEvent(line, field) {
  if (typeof line !== 'string' || !line.startsWith('data:')) return null
  if (!line.includes(field) && !line.includes('\\u')) return null
  return parseResponsesSseLine(line).event
}

export function serviceTierFromSseLine(line, event = sseFieldEvent(line, 'service_tier')) {
  return normalizeServiceTier(event?.response?.service_tier ?? event?.service_tier)
}

export function usageFromSseLine(line, event = sseFieldEvent(line, 'usage')) {
  const usage = event?.response?.usage || event?.usage
  return usage && typeof usage === 'object' ? usage : null
}

export function imageGenUsageFromSseLine(line, event = sseFieldEvent(line, 'tool_usage')) {
  if (event?.type !== 'response.completed' && event?.type !== 'response.incomplete') return null
  const usage = event.response?.tool_usage?.image_gen
  return usage && typeof usage === 'object' ? usage : null
}

function resolveImageRequest(req, source) {
  const target = mappedImageModel(source, getGptModelPolicy().image_model_mappings)
  for (const model of new Set([source, target])) {
    if (isImageToolModelEnabled(model) === false) {
      return { error: { type: 'invalid_request_error', code: 'model_disabled',
        message: `image model '${model}' is disabled by gateway GPT model policy` } }
    }
    const denied = keyModelError(req, model)
    if (denied) return { error: denied.body.error }
  }
  return { target }
}

function clientGoneSignal(req, res) {
  const controller = new AbortController()
  const onGone = () => controller.abort()
  req?.once?.('aborted', onGone)
  res?.once?.('close', onGone)
  if (req?.aborted || res?.destroyed) onGone()
  return {
    signal: controller.signal,
    settle() {
      req?.off?.('aborted', onGone)
      res?.off?.('close', onGone)
    },
  }
}

function isAbortErr(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR')
}

function deterministicUuidFromSeed(seed) {
  const hash = crypto.createHash('sha256').update(String(seed)).digest()
  hash[6] = (hash[6] & 0x0f) | 0x40
  hash[8] = (hash[8] & 0x3f) | 0x80
  const hex = hash.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function parseRetryAfterSec(headers) {
  const retryHdr = Number(headers?.['retry-after'] ?? headers?.['Retry-After'])
  return Number.isFinite(retryHdr) && retryHdr > 0 ? Math.max(1, Math.ceil(retryHdr)) : undefined
}

function persistCodexSlotFailure(
  projectRoot,
  vmId,
  result,
  cls,
  rt = null,
  { lifecycleTracker = null, deadSlotReapConfig = null } = {},
) {
  if (!projectRoot || !vmId || !cls) return
  const status = Number(result?.status) || 0
  const desc = result?.body?.error?.message || result?.body?.error?.code || result?.error || null
  if (cls.grantDead) {
    try {
      persistCodexCredentialState(projectRoot, vmId, { error: 'oauth_revoked' })
      markCodexGrantDead(projectRoot, vmId, { description: desc, status }, { lifecycleTracker, deadSlotReapConfig })
      rt?.enqueueTelemetry?.([
        {
          node_key: formatNodeKey('codex_vm', vmId),
          schedulable: false,
          unschedulable_reason: 'oauth_revoked',
        },
      ])
    } catch {}
    return
  }
  if (cls.organizationDisabled) {
    try {
      markUnschedulable(
        projectRoot,
        vmId,
        'organization_disabled',
        {
          message: desc ? String(desc).slice(0, 300) : null,
          upstream: status || null,
        },
        { lifecycleTracker, deadSlotReapConfig, actor: 'system' },
      )
      rt?.enqueueTelemetry?.([
        {
          node_key: formatNodeKey('codex_vm', vmId),
          schedulable: false,
          unschedulable_reason: 'organization_disabled',
        },
      ])
    } catch {}
  }
}

function buildCodexFailureReport(result, classification = null) {
  const httpStatus = Number(result?.status) || 0
  if (result?.staleFeedback) return { http_status: httpStatus, error_class: 'request_protocol' }
  if (unsentSiwcHandshake(result)) {
    return { http_status: 502, error_class: 'transport', error_signature: SIWC_HANDSHAKE_NOT_SENT }
  }
  const overload = codexUpstreamOverload(result)
  if (overload) return { http_status: httpStatus, error_class: 'overloaded529', error_signature: overload }
  const code = String(result?.body?.error?.code || result?.error_code || result?.error || '').trim()
  const msg = String(result?.body?.error?.message || result?.error || '').trim()
  const signature = classification?.reason === CODEX_AUDIO_UNSUPPORTED
    ? CODEX_AUDIO_UNSUPPORTED
    : code === CODEX_AUDIO_UNSUPPORTED ? 'invalid_request'
      : code === SIWC_HANDSHAKE_NOT_SENT ? 'siwc_upstream_error' : code
  let errorClass
  if (result?.cooldown) {
    errorClass = 'rate_limit429'
  } else if (signature === CODEX_AUDIO_UNSUPPORTED) {
    errorClass = classification.errorClass
  } else if (result?.grantDead === true || isCodexGrantDead(result)) {
    errorClass = 'permanent_ban'
  } else if (code === 'usage_limit_reached') {
    errorClass = 'quota_exhausted'
  } else if (code === 'siwc_mode_changed') {
    errorClass = 'request_protocol'
  } else {
    errorClass = classifyErrorClass({
      status: httpStatus,
      errorCode: code,
      reason: msg,
      isTransport: Boolean(result?.transportError) || httpStatus === 0,
      isTimeout: httpStatus === 408 || httpStatus === 504 || code === 'upstream_timeout',
    })
  }
  const retryAfterSec = retryAfterSeconds(result?.headers?.['retry-after'] ?? result?.headers?.['Retry-After'])
  return {
    http_status: httpStatus,
    error_class: errorClass,
    ...(signature ? { error_signature: signature.slice(0, 128) } : {}),
    ...(msg ? { error_message: msg.slice(0, 300) } : {}),
    ...(retryAfterSec != null ? { retry_after_sec: retryAfterSec } : {}),
    ...(result?.cooldown && { cooldown_scope: result.cooldown.scope === 'model' ? result.cooldownModel : '*' }),
  }
}

function failedLease(report, error_class = report.error_class) {
  const { http_status, error_signature, error_message, retry_after_sec, cooldown_scope } = report
  return {
    outcome: report.error_class === 'timeout' ? 'timeout' : 'error',
    http_status: http_status || undefined,
    error_class: cooldown_scope || report.error_class === 'overloaded529' ? report.error_class : error_class,
    error_signature, error_message, retry_after_sec,
    ...(cooldown_scope && { cooldown_scope }),
  }
}

function replyNoCapacity(res, json, retryAfterSec) {
  const error = makeClientOverload429Error({ code: 'no_capacity', retryAfterSec })
  res.setHeader?.('retry-after', String(error.retryAfterSec))
  return json(res, error.status, error.body)
}

function respondCodexSchedulerError({ res, json, stats, logBag, err }) {
  stats.errors++
  if (err instanceof SchedulerUnavailableError || err?.code === 'scheduler_unavailable') {
    logBag.error_code = 'scheduler_unavailable'
    logBag.error_message = err?.message || 'Rust scheduler sidecar is unavailable'
    logBag.final_state = 'scheduler_unavailable'
    if (!res.headersSent) res.setHeader?.('retry-after', '1')
    return json(res, 503, {
        type: 'error',
        error: {
          type: 'api_error',
          code: 'scheduler_unavailable',
          message: logBag.error_message,
        },
    })
  }
  const formatted = formatSchedulerError(err)
  logBag.error_code = formatted.code
  logBag.error_message = formatted.body?.error?.message || null
  if (formatted.explain) logBag.scheduler_explain = formatted.explain
  if (formatted.code === 'pool_exhausted') {
    const schedulerExcluded = {}
    for (const { reason } of formatted.explain?.excluded || []) {
      schedulerExcluded[reason] = (schedulerExcluded[reason] || 0) + 1
    }
    // Rust computes the earliest retry across all restricted candidates.
    // Keep its hint with the aggregate counts; never expose node details.
    logBag.failure_diagnostics = {
      ...logBag.failure_diagnostics,
      schedulerExcluded,
      ...(formatted.retryAfterSec != null && { schedulerRetryAfterSec: formatted.retryAfterSec }),
    }
  }
  logBag.final_state = formatted.status === 422 ? 'poison_abort' : 'failed'
  if (formatted.retryAfterSec != null && !res.headersSent) {
    res.setHeader?.('retry-after', String(formatted.retryAfterSec))
  }
  return json(res, formatted.status, formatted.body)
}

function validateCodexPreconditions({
  projectRoot,
  req,
  keyScope,
  ownerScope,
  pinVmId,
  model,
  protocol,
  res,
  json,
  stats,
  logBag,
}) {
  const scope = keyScope || keyScopeFromRequest(req)
  const poolDenial = vmPoolDenial(scope)
  if (poolDenial) {
    stats.errors++
    logBag.error_code = 'vm_pool_unavailable'
    const response = json(res, 403, {
      error: {
        type: 'permission_error',
        code: 'vm_pool_unavailable',
        message: poolDenial.message || '账号池不可用',
      },
    })
    return { ok: false, response, scope }
  }
  if (scope.group_type === 'anthropic') {
    stats.errors++
    logBag.error_code = 'key_group_mismatch'
    const response = json(res, 403, {
      error: { type: 'permission_error', code: 'key_group_mismatch', message: '此密钥不能调用 openai' },
    })
    return { ok: false, response, scope }
  }
  const owner = ownerScope || ownerScopeFromRequest(req)
  const pin = pinVmId === undefined ? pinnedVmIdFromRequest(req) : pinVmId
  if (pin) {
    const vm = getVm(projectRoot, pin)
    if (!vm || !isCodexVm(vm)) {
      stats.errors++
      logBag.error_code = 'platform_mismatch'
      const response = json(res, 400, {
        error: { type: 'invalid_request_error', code: 'platform_mismatch', message: `vm '${pin}' is not a GPT slot` },
      })
      return { ok: false, response, scope, pin }
    }
    if (!vmMatchesOwnerScope(vm, owner) || !keyAllowsVm(scope, vm)) {
      stats.errors++
      logBag.error_code = 'key_group_mismatch'
      const response = json(res, 403, {
        error: { type: 'permission_error', code: 'key_group_mismatch', message: '此密钥不能调用 openai' },
      })
      return { ok: false, response, scope, pin }
    }
    if (!codexSlotAllowsModel(vm, model, undefined, protocol)) {
      stats.errors++
      logBag.error_code = 'model_not_allowed'
      const response = json(res, 400, {
        error: {
          type: 'invalid_request_error',
          code: 'model_not_allowed',
          message: `model '${model || ''}' is not allowed on any GPT slot`,
          param: 'model',
        },
      })
      return { ok: false, response, scope, pin }
    }
  }
  return { ok: true, scope, owner, pin }
}

export function reasoningHistoryFallback(args, result) {
  if (process.env.KIN_CODEX_REASONING_HISTORY_FALLBACK === '0') return null
  const body = args.body
  const error = result?.body?.error || result?.body?.response?.error
  if (result?.ok || result?.committed || result?.transportError || args.signal?.aborted) return null
  if (![500, 502].includes(Number(result?.status)) || error?.code !== 'server_error') return null
  if (body?.model !== 'gpt-6-astra' || body?.reasoning?.context !== 'all_turns' || !Array.isArray(body.input))
    return null
  if (String(args.envelope?.headers?.['x-openai-internal-codex-responses-lite']).toLowerCase() !== 'true') return null
  if (body.previous_response_id || args.envelope?.session?.previous_response_id) return null
  const encrypted = (item) =>
    item?.type === 'reasoning' && typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0
  const history = body.input.filter(encrypted)
  const originalBytes = Buffer.byteLength(JSON.stringify(history.map((item) => item.encrypted_content)))
  if (originalBytes <= 128 * 1024) return null
  let retainedBytes = 2
  const keep = new Set()
  for (let i = body.input.length - 1; i >= 0; i--) {
    const item = body.input[i]
    if (!encrypted(item)) continue
    const bytes = Buffer.byteLength(JSON.stringify(item.encrypted_content)) + (keep.size ? 1 : 0)
    if (retainedBytes + bytes > 120 * 1024) break
    retainedBytes += bytes
    keep.add(i)
  }
  if (!keep.size || keep.size === history.length) return null
  const nextBody = { ...body, input: body.input.filter((item, i) => !encrypted(item) || keep.has(i)) }
  return {
    args: { ...args, body: nextBody, envelope: { ...args.envelope, body: nextBody } },
    info: {
      original_array_bytes: originalBytes,
      retained_array_bytes: retainedBytes,
      original_items: history.length,
      retained_items: keep.size,
      omitted_items: history.length - keep.size,
    },
  }
}

export async function runCodexKernelHop({ hop, args = {}, onEvent, onReasoningFallback, onAttempt, direct = false } = {}) {
  let emitted = false
  const wrapped = async (line) => {
    emitted = true
    if (onEvent) await onEvent(line)
  }
  const invoke = async (hopArgs) => {
    const startedAt = Date.now()
    const res = await hop({ ...hopArgs, onEvent: wrapped })
    if (onAttempt) onAttempt(res, startedAt)
    return res
  }
  let result = await invoke(args)
  if (direct) return result
  if (!result?.ok && !emitted && isRetryableCodexTransport(result)) {
    result = { ...(await invoke(args)), transport_retried: true }
  }
  const fallback = !emitted && !result?.transport_retried ? reasoningHistoryFallback(args, result) : null
  if (fallback) {
    if (onReasoningFallback)
      await onReasoningFallback({ originalResult: result, body: fallback.args.body, ...fallback.info })
    if (args.signal?.aborted) return result
    result = {
      ...(await invoke(fallback.args)),
      reasoning_history_retried: true,
      reasoning_history_fallback: fallback.info,
    }
  }
  return result
}

export async function handleCodexProtocol({
  req,
  res,
  protocol,
  ctx,
  inbound,
  logBag,
  stats,
  json,
  writeSSEHeaders,
  routing = {},
  projectRoot,
  ops = {},
  body = null,
  captureOutbound = false,
  requestStartedAt = Date.now(),
  preDispatchDecision = null,
  settings = null,
  refusalGuards = null,
  refusalDevices = null,
  refusalSessions = null,
  keyScope = null,
  sessions = null,
  afterHop = null,
  recordFinal400 = null,
  ownerScope = null,
  pinVmId = undefined,
  poolAccess = null,
  originPoolId = null,
  jevDowngradePoolId = null,
  inboundIdentity = null,
  isAdminDiagnostic = undefined,
  allowQueue = undefined,
  schedulerRuntime = null,
  cfg = null,
  siwc = null,
  siwcOverloadRetries = null,
  requestLog = null,
  attemptsRepo = null,
}) {
  const codex = normalizeCodexRouting(routing.codex)
  const allowed = isCodexProtocolAllowed(protocol, { codex })
  if (!allowed.ok) {
    stats.errors++
    logBag.via = 'codex-kernel'
    logBag.error_code = allowed.code
    return json(res, 400, {
      error: {
        type: 'invalid_request_error',
        code: allowed.code,
        message: `protocol '${protocol}' is not allowed on the Codex hop`,
      },
    })
  }
  const restriction = restrictCodexClient(req.headers, ctx.body || inbound, { codex }, protocol)
  if (!restriction.ok) {
    stats.errors++
    logBag.via = 'codex-kernel'
    logBag.error_code = restriction.code
    return json(res, 403, {
      error: { type: 'permission_error', code: restriction.code, message: restriction.message },
    })
  }
  if (protocol === 'openai.responses') {
    const replay = codexViewOfResponsesHistory(ctx.body)
    if (replay !== ctx.body) ctx = { ...ctx, body: replay }
  }
  const alias = resolveGptSpeedAlias(ctx.body?.model, { allowSiwc: true })
  const converted = toCodexResponses(protocol, ctx.body, codex.convert, alias)
  if (!converted.ok) {
    stats.errors++
    logBag.via = 'codex-kernel'
    applyOpenaiWashLog(logBag, {
      inboundPath: ctx.path,
      inboundProtocol: protocol,
      converted: false,
    })
    logBag.error_code = converted.code
    return json(res, 400, {
      error: {
        type: 'invalid_request_error',
        code: converted.code,
        ...(converted.param && { param: converted.param }),
        message: converted.message || 'request could not be converted to Codex Responses',
      },
    })
  }
  applyOpenaiWashLog(logBag, {
    inboundPath: ctx.path,
    inboundProtocol: protocol,
    converted: converted.converted,
    outboundBody: converted.body,
  })
  // Keep the original declarations for continuation storage and SIWC. Resolve once per turn.
  const mappedTools = new Map()
  for (const tool of imageGenerationTools(converted.body)) {
    const source = typeof tool.model === 'string' ? tool.model.trim() : ''
    if (!source) continue
    const { target, error } = resolveImageRequest(req, source)
    if (error) {
      stats.errors++
      logBag.via = 'codex-kernel'
      logBag.error_code = error.code
      return json(res, 400, { error })
    }
    logBag.image_model = canonicalImageToolModel(target) || target
    if (target !== source) mappedTools.set(tool, { ...tool, model: target })
  }

  // Enforce pre-dispatch JEV BEFORE Rust `acquireNode` so blocked requests reserve zero slots.
  if (!isTrustedGateDecision(preDispatchDecision || req?._preDispatchDecision) && settings) {
    const riskState = resolveRiskRepos({ settings, refusalGuards, refusalDevices, refusalSessions })
    const candidateAccounts = projectCandidateAccounts({
      projectRoot,
      keyScope,
      ownerScope,
      platform: 'openai',
    })
    const decision = await runUnifiedPreDispatch({
      req,
      inbound: inbound || body,
      body: body || converted.body || inbound,
      headers: req.headers,
      distillRules: cfg?.distill,
      policy: riskState.policy,
      settings,
      repo: riskState.repo,
      devices: riskState.devices,
      sessions: riskState.sessions,
      requestId: res?._kinRequestId || '',
      candidateAccounts,
      poolJevProfile: req?.poolJevProfile || keyScope?.jev_profile || null,
      channel: 'openai',
      backend: 'oauth',
      openaiPlatform: true,
    })
    applyGateDecisionToLogBag(decision, logBag)
    if (decision.action === 'block') {
      stats.errors++
      logBag.via = decision.via
      logBag.attempt_count = 0
      logBag.final_state = decision.final_state
      logBag.error_code = decision.error_code
      logBag.error_message = decision.message
      if (decision.error_details) {
        logBag.error_details = { ...(logBag.error_details || {}), ...decision.error_details }
      }
      logBag.intercept = decision.intercept || null
      logBag.jev_state = decision.jev_state || null
      if (decision.retry_after_sec) res.setHeader?.('retry-after', String(decision.retry_after_sec))
      const clientErr = clientBlockErrorOf(decision)
      return json(res, clientErr.status, clientErr.body)
    }
  }

  const preCheck = validateCodexPreconditions({
    projectRoot,
    req,
    keyScope,
    ownerScope,
    pinVmId,
    model: converted.body?.model,
    res,
    json,
    stats,
    logBag,
  })
  if (!preCheck.ok) return preCheck.response
  if (preCheck.pin) {
    const block = liveCodexAdmissionBlock(projectRoot, preCheck.pin, routing, false, converted.body.model)
    if (block) return rejectCodexAdmission({ res, json, stats, logBag, picked: block, model: converted.body.model })
  }

  const rt = schedulerRuntime || req?._schedulerRuntime || null
  if (!rt) {
    return respondCodexSchedulerError({
      res,
      json,
      stats,
      logBag,
      err: new SchedulerUnavailableError('Rust scheduler runtime is unavailable for Codex dispatch', {
        reason: 'runtime_missing',
      }),
    })
  }

  const stream =
    protocol === 'google.gemini'
      ? String(ctx?.path || '').includes(':streamGenerateContent')
      : isClientStream(inbound || ctx.body, req.headers) && ctx.body?.stream !== false
  const inboundSession = sessionFrom(req, converted.body)
  const sessionMode = outboundSessionMode(routing)
  const wsChainSessionId = String(req._responsesWsChainSessionId || '').trim()
  const isResponsesWs = Boolean(req._kinResponsesWs || req._responsesWsReplay)
  const callerSession = extractCallerSession({
    inbound: inbound || body || ctx.body,
    body: body || ctx.body,
      headers: req.headers,
    }) || wsChainSessionId
  if (!logBag.session_id) logBag.session_id = sessionIdForLog(callerSession)
  const firstUserIdentity = firstUserIdentityFromCodex(converted.body)
  const promptedBody = appendOpenAiSystemPrompt(converted.body, routing.compatibility?.openai_system_prompt)
  const nativeImageFields = {}
  if (mappedTools.size) {
    const rewrite = (tools) => tools.map((tool) => mappedTools.get(tool) || tool)
    if (Array.isArray(promptedBody.tools)) nativeImageFields.tools = rewrite(promptedBody.tools)
    if (Array.isArray(promptedBody.input)) {
      nativeImageFields.input = promptedBody.input.map((item) =>
        item?.type === 'additional_tools' && Array.isArray(item.tools) ? { ...item, tools: rewrite(item.tools) } : item,
      )
    }
  }
  const hop = ops.streamCodexKernel || streamCodexKernel
  const writeCfg = ops.writeCodexKernelConfig || writeCodexKernelConfig
  const ensure = ops.ensureCodexKernel || ensureCodexKernel
  const anthropicSse = protocol === 'anthropic.messages' ? createAnthropicSseState() : null
  const chatSse =
    protocol === 'openai.chat' || protocol === 'openai.completions'
      ? createChatSseState()
      : null

  const effectivePoolAccess = poolAccess || req?._poolAccess || null
  const effectiveIdentity =
    inboundIdentity ||
    ctx?.inboundIdentity ||
    resolveSchedulerIdentity({
      inbound: inbound || body || converted.body,
      headers: req.headers,
      poolId: originPoolId || effectivePoolAccess?.effectivePool?.id || '',
      apiKeyId: req.apiKeyRecord?.id || '',
      wsChainSessionId,
      isResponsesWs,
      requestedModel: converted.body?.model || body?.model || '',
    })
  const siwcCacheKey = siwcPromptCacheKey(
    converted.body,
    sessionMode,
    (sessionMode === 'passthrough' && inboundSession.session_id) || callerSession,
    effectiveIdentity,
  )
  const resolvedOriginPoolId =
    originPoolId ||
    effectivePoolAccess?.originPool?.id ||
    effectivePoolAccess?.effectivePool?.id ||
    preCheck.scope?.vm_pool_id ||
    VIRTUAL_POOL_IDS.codex
  const isManagedPool = Boolean(effectivePoolAccess && effectivePoolAccess.legacy === false)
  const reasoning = converted.reasoning
  const persistent = reasoning?.persistent === true
  if (reasoning?.requested) logBag.reasoning_effort = reasoning.requested
  const requestedAlias = ctx.requestedSpeedAlias || (alias.kind === 'tier' ? ctx.body.model : null)
  const keyModels = effectivePoolAccess?.allowedModels?.length
    ? effectivePoolAccess.allowedModels
    : parseKeyAllowedModels(req.apiKeyRecord?.allowed_models)
  const resolvedAllowedNodeKeys =
    !isManagedPool && Array.isArray(preCheck.scope?.allowed_vms) && preCheck.scope.allowed_vms.length > 0
      ? preCheck.scope.allowed_vms.map((id) => formatNodeKey('codex_vm', id))
      : undefined
  const resolvedAcquireSessionId =
    (effectiveIdentity?.generated ? callerSession || effectiveIdentity.sessionId : effectiveIdentity?.sessionId) ||
    callerSession ||
    crypto.randomUUID()
  const resolvedSessionIdSource =
    effectiveIdentity?.generated && callerSession ? 'explicit' : effectiveIdentity?.sessionSource || null
  const isDerivedCodexSession =
    resolvedSessionIdSource === 'derived_first_turn' ||
    resolvedSessionIdSource === 'derived_multi_turn' ||
    resolvedSessionIdSource === 'derived_digest'
  const rawPreviousId = [inboundSession.previous_response_id, body?.previous_response_id, inbound?.previous_response_id]
    .find((id) => typeof id === 'string' && id.trim())
  // The connection-local replay store already verified and expanded this turn.
  // Never send a replay hint for it to an unrelated account.
  const expanded = !rawPreviousId && req._kinResponsesWs?.replayExpanded === true
  const replayId = req?._responsesWsReplay?.previous_response_id
  const previousId = rawPreviousId || (!expanded && replayId)
  const hasPreviousResponseId = Boolean(rawPreviousId || replayId)
  const keyScopeId = JSON.stringify([req.apiKeyKind, req.apiKeyRecord?.id])
  const liveParent = req._kinResponsesWs?.liveParent
  const responseOwner = liveParent?.owner || (previousId && (await lookupResponseOwner(projectRoot, previousId)))
  const ownerNode = responseOwner && formatNodeKey('codex_vm', responseOwner.vmId)
  const rejectContinuation = () => {
    stats.errors++
    if (liveParent) {
      logBag.via = 'codex-siwc'
      logBag.failure_diagnostics = { component: 'codex-siwc', responseCommitted: false,
        transport: { upstream: 'websocket', recovery: 'live_parent_unavailable', snapshotExceeded: true } }
    }
    logBag.error_code = hasPreviousResponseId ? 'previous_response_not_found' : 'state_reference_invalid'
    logBag.final_state = 'failed'
    return json(res, 400, {
      error: {
        type: 'invalid_request_error',
        code: logBag.error_code,
        message: 'Cannot resume the conversation on this slot.',
      },
    })
  }
  // Only an explicitly single-slot route can pass an unknown raw ID upstream.
  // Session affinity can still point to A after a turn borrowed B.
  const singleSlot = preCheck.pin
    ? formatNodeKey('codex_vm', preCheck.pin)
    : resolvedAllowedNodeKeys?.length === 1 && resolvedAllowedNodeKeys[0]
  if (
    (liveParent && (previousId !== liveParent.id || !liveParent.owner || req._kinResponsesWs.siwcSocket.previous !== liveParent ||
      String(converted.body.model).split('/').at(-1) !== liveParent.model)) ||
    (previousId && !responseOwner && !(rawPreviousId && singleSlot)) ||
    (responseOwner &&
      (responseOwner.keyScopeId !== keyScopeId || (preCheck.pin && preCheck.pin !== responseOwner.vmId))) ||
    (ownerNode && resolvedAllowedNodeKeys && !resolvedAllowedNodeKeys.includes(ownerNode))
  ) {
    return rejectContinuation()
  }
  const scopedSpeedSlots = () => codexScopedSlots(rt.inventoryVms ?? listVms(projectRoot), {
    keyScope: preCheck.scope, ownerScope: preCheck.owner, poolAccess: effectivePoolAccess,
    snapshot: rt.lastSnapshot, pin: preCheck.pin || responseOwner?.vmId,
  })
  const plan = await keySpeedPlan({
    key: req.apiKeyRecord, model: converted.body.model, slots: scopedSpeedSlots, projectRoot, siwc,
    version: codex.catalog_client_version,
  })
  const clientTier = normalizeServiceTier(converted.body.service_tier)
  const originalTier = normalizeServiceTier(inbound?.service_tier) ?? clientTier
  const speedTraceClient = ['priority', 'fast', 'ultrafast', 'auto', 'standard', 'default', 'flex'].includes(originalTier)
    ? originalTier : null
  let speedTier = plan?.target ?? codexSpeedTier(clientTier)
  const serviceTier = speedTier || clientTier
  const restrictedToSiwc = Boolean(liveParent || ctx.siwcOnly || alias.siwcOnly)
  const siwcOnly = restrictedToSiwc || isAstraUltrafast(converted.body.model, speedTier)
  const isToolContinuation = hasPreviousResponseId || hasTrailingToolResult(protocol, inbound || ctx.body)
  const input = Array.isArray(converted.body?.input) ? converted.body.input : []
  const isAudio = (part) => part?.type === 'input_audio' || part?.type === 'audio_url'
  const currentAudio = input.some(
    (item) =>
      isAudio(item) ||
      ((!item?.type || item.type === 'message') && Array.isArray(item?.content) && item.content.some(isAudio)),
  )
  const inputAudio = currentAudio || responseOwner?.inputAudio === true
  const boundFile = (part) =>
    part?.file_id ||
    part?.input_audio?.file_id ||
    part?.file?.file_id ||
    [part?.audio_url, part?.image_url, part?.file_url].some(
      (url) => typeof url === 'string' && url.startsWith('sediment://'),
    )
  const boundAudio =
    currentAudio &&
    (hasPreviousResponseId ||
      Boolean(effectiveIdentity?.parentSessionId) ||
      input.some(
        (item) =>
          (typeof item?.type === 'string' && item.type.endsWith('_call_output')) ||
          boundFile(item) ||
          (Array.isArray(item?.content) && item.content.some(boundFile)),
      ))
  const gateDerivedCodexSessions = codex?.gate_derived_sessions === true
  const baseAcquireParams = {
    requestId: crypto.randomUUID(),
    originPoolId: resolvedOriginPoolId,
    jevDowngradePoolId: jevDowngradePoolId || logBag.jev_downgrade_pool_id || null,
    apiKeyRecord: req.apiKeyRecord || null,
    apiKeyKind: req.apiKeyKind || null,
    poolAccess: effectivePoolAccess,
    ownerScope: preCheck.owner,
    allowedNodeKeys: ownerNode ? [ownerNode] : resolvedAllowedNodeKeys,
    codexResponseNode: ownerNode,
    // Rust checks the wire model. Carry this one authorized alias through its exact-ID check.
    ...(requestedAlias && keyModels.length && keyAllowsModel(keyModels, requestedAlias) &&
      { allowedModels: [converted.body.model] }),
    nodeTypes: ['codex_vm'],
    model: String(converted.body?.model || ''),
    serviceTier,
    inputAudio,
    ...(siwcOnly && { siwcOnly: true }),
    modelFamily: 'openai',
    protocol: protocol || 'openai.responses',
    machineId: effectiveIdentity?.machineId || null,
    sessionId: resolvedAcquireSessionId,
    legacySessionId: !callerSession && effectiveIdentity?.legacySessionId ? effectiveIdentity.legacySessionId : null,
    sessionIdSource: resolvedSessionIdSource,
    parentSessionId: effectiveIdentity?.parentSessionId || null,
    isEphemeralProbe: isResponsesWs ? false : Boolean(effectiveIdentity?.isEphemeralProbe),
    isToolContinuation: isToolContinuation || boundAudio,
    // Previous-response continuations must retain FIFO ordering on every attempt.
    // Derived stateless sessions skip FIFO queuing by default (preserving L1 stickiness)
    // unless `routing.codex.gate_derived_sessions` is explicitly enabled.
    ...((codex.skip_session_gate || (isDerivedCodexSession && !gateDerivedCodexSessions)) && !hasPreviousResponseId
      ? { skipSessionGate: true }
      : {}),
    noQueue: allowQueue === false || !queueAllowedByHeaders(req.headers),
    isAdminDiagnostic: isAdminDiagnostic !== undefined ? Boolean(isAdminDiagnostic) : Boolean(preCheck.pin),
    pinNodeKey: preCheck.pin ? formatNodeKey('codex_vm', preCheck.pin) : null,
  }

  logBag.scheduler_session_id = baseAcquireParams.sessionId

  // HTTP reconnects and WS turns share the handler. Keep an overload retry inside
  // the original caller, pool, session, model and speed tier.
  const retryKey = siwcOverloadRetries && !preCheck.pin && protocol === 'openai.responses' &&
    effectiveIdentity.sessionSource !== 'generated_random'
    ? JSON.stringify([
        req.apiKeyRecord?.id || req.apiKeyKind, preCheck.owner?.type, preCheck.owner?.userId,
        resolvedOriginPoolId, baseAcquireParams.jevDowngradePoolId, baseAcquireParams.sessionId,
        baseAcquireParams.model, serviceTier, persistent,
      ])
    : null
  let retryRoute = siwcOverloadRetries?.get(retryKey)
  if (retryRoute && retryRoute.expiresAt <= Date.now()) {
    siwcOverloadRetries.delete(retryKey)
    retryRoute = null
  }
  if (retryRoute && retryRoute.turn !== overloadTurnDigest(converted.body.input)) retryRoute = null
  if (retryRoute) {
    baseAcquireParams.siwcOnly = true
    baseAcquireParams.noQueue = true
  }
  const excludedNodeKeys = new Set(retryRoute?.excludeNodes)
  const modelGatedNodeKeys = new Set()
  let lastAudioRejection = false
  const overloadedOwners = [...(retryRoute?.owners || [])]
  const retryExclusions = () => {
    const keys = new Set(excludedNodeKeys)
    for (const vm of rt.inventoryVms ?? listVms(projectRoot)) {
      if (!vm.codex_siwc?.enabled) continue
      if (siwcModelCooldown(vm.id, converted.body.model)) keys.add(formatNodeKey('codex_vm', vm.id))
      if (!overloadedOwners.length) continue
      const owner = readCodexSiwc(projectRoot, vm.id)?.owner
      if (overloadedOwners.some((failed) => sameSiwcOwner(failed, owner))) keys.add(formatNodeKey('codex_vm', vm.id))
    }
    return [...keys]
  }
  const gone = clientGoneSignal(req, res)
  // Bind the capability, never an account. Re-evaluate current permissions
  // and inventory on every acquisition, including overload reconnects.
  const groupKey = persistent && (callerSession || siwcCacheKey || hasPreviousResponseId)
    ? createHash('sha256').update(JSON.stringify([
        projectRoot, req.apiKeyRecord?.id || req.apiKeyKind, preCheck.owner?.userId, resolvedOriginPoolId,
        baseAcquireParams.jevDowngradePoolId, preCheck.pin, callerSession || siwcCacheKey || resolvedAcquireSessionId,
        converted.body.model, plan ? 'key-policy' : speedTier,
      ])).digest('hex') : null
  const cachedGroup = groupKey && persistentSessions.get(groupKey)
  const inherited = req._kinResponsesWs?.persistentProfile
  const sameModel = inherited && inherited.model === converted.body.model && (plan || inherited.tier === speedTier)
  let groupId = retryRoute?.groupId || (sameModel && inherited.id) || (cachedGroup?.until > Date.now() ? cachedGroup.id : undefined)
  const persistentAdmission = async () => {
    const model = converted.body.model
    const scoped = scopedSpeedSlots().filter((vm) => (!baseAcquireParams.siwcOnly || vm.codex_siwc?.enabled) &&
      modelMatchesAllowlist(model, vm.allowed_models ?? vm.policy?.allowed_models))
    const ready = scoped.filter((vm) => isCodexSlotReady(vm) && !vm.unschedulable)
    const rows = await withPersistentCatalogs(ready, projectRoot, siwc, codex.catalog_client_version)
    const matched = rows.filter((vm) => codexSlotAllowsModel(vm, model, speedTier) &&
      (!speedTier || vm.codex_siwc?.enabled || nativeTierSupport(vm.nativePersistentModels, model, speedTier) !== false))
    const candidates = reasoning.sdk ? matched.filter((slot) =>
      slotPersistentCatalog(slot, model)?.experimental_supported_tools?.includes('clock')) : matched
    const group = persistentGroup(candidates, model, null, groupId)
    if (!group) {
      const unknown = rows.some((vm) => vm.persistentUnknown || (!vm.codex_siwc?.enabled && !vm.nativePersistentModels))
      const error = persistentError(unknown || Boolean(groupId) || (!ready.length && scoped.length > 0))
      if (reasoning.sdk && error.param) error.param = reasoning.param
      return error
    }
    // Retained by acquire, overload advice and switchNode. Empty lists mean allow-all in Rust.
    if (!group.clock && converted.body.tools?.some?.((tool) => tool?.type === 'clock')) {
      return { ...persistentError(), param: 'tools', message: '所选持续推理账号组没有开放 clock 工具。' }
    }
    groupId = group.id
    if (req._kinResponsesWs) req._kinResponsesWs.persistentProfile = { model, tier: speedTier, id: groupId }
    baseAcquireParams.allowedNodeKeys = group.slots.map((vm) => formatNodeKey('codex_vm', vm.id))
    return null
  }
  const speedAdmission = (onlySiwc, exclusions) => {
    const slots = scopedSpeedSlots().filter((vm) => !exclusions.includes(formatNodeKey('codex_vm', vm.id)))
    return checkSiwcSpeed(slots, converted.body.model, speedTier, onlySiwc, siwc)
  }
  // Retry admission only on a definitive capacity rejection. A lost scheduler
  // reply or a committed generation must never start another attempt here.
  const acquireWithPolicy = async (excludeNodes, switchRequest = null) => {
    const choices = speedChoices(plan, {
      excludeNodes, siwcOnly: restrictedToSiwc || Boolean(retryRoute || siwcFailover),
      reasoning, clock: reasoning?.sdk || converted.body.tools?.some?.((t) => t?.type === 'clock'), groupId,
    })
    if (!choices.length) return null
    let busy = false
    for (const [index, choice] of choices.entries()) {
      const next = {
        ...baseAcquireParams, serviceTier: choice.tier, siwcOnly: Boolean(choice.only),
        allowedNodeKeys: choice.slots.map((vm) => formatNodeKey('codex_vm', vm.id)),
        noQueue: Boolean(baseAcquireParams.noQueue || siwcFailover || index + 1 < choices.length),
        attemptNo: attempts + 1, excludeNodes, modelGatedNodeKeys: [...modelGatedNodeKeys],
      }
      try {
        const acquired = switchRequest && index === 0
          ? await rt.switchNode({ ...switchRequest, next_attempt: next }, { signal: gone.signal })
          : await rt.acquireNode(next, { signal: gone.signal })
        speedTier = choice.tier
        baseAcquireParams.serviceTier = speedTier
        baseAcquireParams.siwcOnly = next.siwcOnly
        baseAcquireParams.allowedNodeKeys = next.allowedNodeKeys
        if (persistent) {
          groupId = choice.groupId
          if (req._kinResponsesWs) req._kinResponsesWs.persistentProfile = { model: plan.model, tier: speedTier, id: groupId }
        }
        logBag.openai_speed_trace = {
          client: speedTraceClient, target: plan.target, sent: speedTier || 'default',
          fallback: speedTier === plan.target ? null : busy ? 'capacity' : 'no_eligible_slot',
        }
        return acquired
      } catch (error) {
        if (!(error instanceof SchedulerApiError) || index + 1 === choices.length ||
            !['pool_exhausted', 'pool_overloaded', 'node_busy', 'session_node_busy'].includes(error.code)) throw error
        if (switchRequest) activeLeaseId = null
        busy = true
      }
    }
  }
  const codexTimingAttempts = []
  const failoverBudget = codexFailoverBudget(routing)
  const sameRetryDelay = Number(routing?.failover?.same_account_retry_delay_ms)
  const sameRetryDelayMs =
    Number.isFinite(sameRetryDelay) && sameRetryDelay >= 0 ? Math.min(10_000, sameRetryDelay) : 100
  logBag.via = 'codex-kernel'
  logBag.attempt_count = 0

  let activeLeaseId = null
  let kernelLease = null
  let activeVmId = null
  let activeStoodIn = false
  let activeResetGeneration = 0
  let activeSlotSwitched = false
  let activeCommitted = false
  let commitPromise = null
  let last = null
  let siwcFailover = null
  let staleFeedback = false
  let lastSiwcLimit
  let websocketRecoveryTried = false
  let hops = 0
  let attempts = retryRoute?.attempts || 0
  let siwcReconnect = retryRoute?.siwcReconnect || null
  const failedExits = []
  let firstTransportFailure
  let egressFailover
  let siwcReselection = retryRoute?.siwcReselection || null
  let historyRetried = retryRoute?.historyRetried === true
  let siwcDeadline
  let switches = retryRoute?.switches || 0
  let counted = false
  let compatibleTools = null

  const releaseActiveLeaseNow = async (payload) => {
    const lid = activeLeaseId
    activeLeaseId = null
    if (!lid) return
    try {
      await rt.releaseLease(lid, staleFeedback ? { outcome: 'aborted' } : payload)
    } catch {}
  }

  const markCommitted = () => {
    activeCommitted = true
    if (activeLeaseId && !commitPromise) {
      const lid = activeLeaseId
      commitPromise = rt.commitLease(lid).catch(() => {})
    }
  }

  const adviseOverloadRetry = async (frame) => {
    if (!retryKey || switches >= failoverBudget.maxSwitches || attempts >= failoverBudget.maxAttempts) return
    const excludeNodes = retryExclusions()
    const error = frame.response.error
    const advice = error.headers?.['retry-after'] ?? error.headers?.['Retry-After']
    if (!plan && speedTier) await speedAdmission(true, excludeNodes)
    const options = plan ? speedChoices(plan, {
      excludeNodes, siwcOnly: true, groupId, reasoning,
      clock: reasoning?.sdk || converted.body.tools?.some?.((t) => t?.type === 'clock'),
    }).map(({ tier, slots }) => ({
      serviceTier: tier, allowedNodeKeys: slots.map((vm) => formatNodeKey('codex_vm', vm.id)),
    })) : [{}]
    let available = false
    for (const option of options) {
      const preview = await rt.explainDispatch(
        { ...baseAcquireParams, ...option, siwcOnly: true, noQueue: true, excludeNodes },
        { signal: gone.signal },
      ).catch(() => null)
      if (preview?.ok) { available = true; break }
      if (gone.signal.aborted) return
    }
    if (gone.signal.aborted || !available) return
    if (advice == null) error.headers = { ...error.headers, 'retry-after': '1' }
    // Keep exclusions through the advertised delay and the client's reconnect.
    const delay = retryAfterSeconds(advice) ?? 1
    siwcOverloadRetries.delete(retryKey)
    if (siwcOverloadRetries.size >= 4096) siwcOverloadRetries.delete(siwcOverloadRetries.keys().next().value)
    siwcOverloadRetries.set(retryKey, {
      turn: overloadTurnDigest(converted.body.input),
      excludeNodes: [...excludedNodeKeys], owners: overloadedOwners, attempts, switches: switches + 1, groupId,
      siwcReconnect, siwcReselection, historyRetried,
      expiresAt: Date.now() + (delay + 60) * 1000,
    })
    logBag.failure_diagnostics.clientRetryAfterSource = advice == null ? 'gateway' : 'upstream'
  }

  const rejectUnavailableRetry = () => {
    stats.errors++
    const error = { type: 'api_error', code: 'server_is_overloaded', message: 'No alternate SIWC slot is available for this model.' }
    Object.assign(logBag, { via: 'codex-siwc', final_state: 'rejected', error_code: error.code, error_message: error.message })
    return json(res, 503, { error })
  }

  try {
    let acquired
    try {
      const excludeNodes = retryExclusions()
      if (plan) {
        acquired = await acquireWithPolicy(excludeNodes)
        if (!acquired) {
          if (retryRoute) return rejectUnavailableRetry()
          const error = persistent ? persistentError(Boolean(groupId) || plan.rows.some((vm) =>
            vm.persistentUnknown || (!vm.codex_siwc?.enabled && !vm.nativePersistentModels))) : siwcSpeedError(plan.model, plan.target)
          return rejectCodexAdmission({ res, json, stats, logBag, picked: error })
        }
      } else if (speedTier) {
        const denied = await speedAdmission(baseAcquireParams.siwcOnly, excludeNodes)
        if (denied) {
          if (retryRoute && denied.code !== 'siwc_catalog_unavailable') return rejectUnavailableRetry()
          return rejectCodexAdmission({ res, json, stats, logBag, picked: denied })
        }
      }
      if (!plan && persistent) {
        const denied = await persistentAdmission()
        if (denied) return rejectCodexAdmission({ res, json, stats, logBag, picked: denied })
      }
      acquired ??= await rt.acquireNode(
        { ...baseAcquireParams, attemptNo: 1, excludeNodes },
        { signal: gone.signal },
      )
    } catch (err) {
      if (isAbortErr(err, gone.signal)) {
        logBag.final_state = 'cancelled'
        return
      }
      if (
        inputAudio &&
        !err?.explain?.order?.length &&
        err?.explain?.excluded?.some((e) => e.detail === CODEX_AUDIO_UNSUPPORTED)
      ) {
        stats.errors++
        logBag.error_code = CODEX_AUDIO_UNSUPPORTED
        logBag.final_state = 'failed'
        return json(res, 400, {
          error: {
            type: 'invalid_request_error',
            code: 'invalid_value',
            param: 'input',
            message: 'No available slot supports audio input for this model.',
          },
        })
      }
      if (retryRoute && err instanceof SchedulerApiError &&
          ['pool_exhausted', 'pool_overloaded', 'node_busy', 'session_node_busy'].includes(err.code)) return rejectUnavailableRetry()
      return respondCodexSchedulerError({ res, json, stats, logBag, err })
    }

    activeLeaseId = acquired.lease_id
    activeVmId = String(acquired.selected_node?.node_id || '')
    activeStoodIn = acquired.stood_in === true
    activeResetGeneration = Number(acquired.reset_generation) || 0
    const priorNodeKey = String(acquired.prior_node_key || acquired.parent_node_key || '').trim()
    const selectedNodeKey = activeVmId ? formatNodeKey('codex_vm', activeVmId) : ''
    activeSlotSwitched = Boolean(
      activeStoodIn ||
        acquired.sticky_rebound === true ||
        (priorNodeKey && selectedNodeKey && priorNodeKey !== selectedNodeKey),
    )
    const unsafeRawId =
      rawPreviousId &&
      !responseOwner &&
      (singleSlot !== selectedNodeKey ||
        activeSlotSwitched ||
        activeResetGeneration > 0 ||
        acquired.sticky_generation > 1)
    if (
      (ownerNode && selectedNodeKey !== ownerNode) ||
      unsafeRawId ||
      (!ownerNode && boundAudio && activeSlotSwitched)
    ) {
      await releaseActiveLeaseNow({ outcome: 'aborted' })
      return rejectContinuation()
    }
    let scheduler = codexSchedulerDiagnostics(acquired, isToolContinuation || boundAudio)
    let activePoolId = acquired.resolved_pool_id
    if (activePoolId) logBag.resolved_pool_id = activePoolId

    const finishSwitch = ({ aborted, fatalErr }) => {
      if (aborted) {
        logBag.final_state = 'cancelled'
        return
      }
      return respondCodexSchedulerError({ res, json, stats, logBag, err: fatalErr })
    }
    const switchCodexNode = async (failureReport, alternateKeys = null) => {
      if (gone.signal.aborted) {
        await releaseActiveLeaseNow({ outcome: 'aborted' })
        return { ok: false, aborted: true }
      }
      const failedNodeKey = formatNodeKey('codex_vm', activeVmId)
      excludedNodeKeys.add(failedNodeKey)
      if (failureReport.error_signature === CODEX_AUDIO_UNSUPPORTED) modelGatedNodeKeys.add(failedNodeKey)
      switches += 1
      const release = { outcome: failureReport.error_class === 'timeout' ? 'timeout' : 'error', ...failureReport }
      if (egressFailover && !alternateKeys) {
        // The alternate may have stopped or failed admission after selection.
        // There is no provider failure to charge until a request was sent.
        await releaseActiveLeaseNow(logBag.attempt_count ? release : { outcome: 'aborted' })
        return { ok: false, exhausted: true }
      }
      if (switches > failoverBudget.maxSwitches || attempts >= failoverBudget.maxAttempts || preCheck.pin || boundAudio || previousId) {
        await releaseActiveLeaseNow(release)
        return { ok: false, exhausted: true }
      }
      const prevLeaseId = activeLeaseId
      try {
        const excludeNodes = retryExclusions()
        if (!alternateKeys && !plan && speedTier) await speedAdmission(!!siwcFailover || baseAcquireParams.siwcOnly, excludeNodes)
        // A transport retry keeps the admitted tier and capability group.
        // Do not run speed fallback again or queue behind the failed exit.
        const switched = plan && !alternateKeys
          ? await acquireWithPolicy(excludeNodes, { release_lease_id: prevLeaseId, failure: failureReport })
          : await rt.switchNode(
              {
                release_lease_id: prevLeaseId,
                failure: failureReport,
                next_attempt: {
                  ...baseAcquireParams,
                  ...(siwcFailover && { siwcOnly: true, noQueue: true }),
                  ...(alternateKeys && { allowedNodeKeys: alternateKeys }),
                  attemptNo: attempts + 1,
                  excludeNodes,
                  modelGatedNodeKeys: [...modelGatedNodeKeys],
                },
              },
              { signal: gone.signal },
            )
        if (!switched) {
          await releaseActiveLeaseNow(release)
          return { ok: false, exhausted: true }
        }
        activeLeaseId = switched.lease_id
        if (alternateKeys && (switched.resolved_pool_id !== activePoolId ||
            !alternateKeys.includes(formatNodeKey('codex_vm', switched.selected_node?.node_id)))) {
          await releaseActiveLeaseNow({ outcome: 'aborted' })
          return { ok: false, exhausted: true }
        }
        activeVmId = String(switched.selected_node?.node_id || '')
        activeStoodIn = switched.stood_in === true
        activeResetGeneration = Number(switched.reset_generation) || activeResetGeneration
        activeSlotSwitched = true
        scheduler = codexSchedulerDiagnostics(switched, isToolContinuation, failureReport)
        activeCommitted = false
        commitPromise = null
        activePoolId = switched.resolved_pool_id
        if (activePoolId) logBag.resolved_pool_id = activePoolId
        return { ok: true }
      } catch (switchErr) {
        if (isAbortErr(switchErr, gone.signal)) {
          await releaseActiveLeaseNow({ outcome: 'aborted' })
          return { ok: false, aborted: true }
        }
        // A scheduler reply consumes the old lease. A lost exchange may not have sent it.
        if (switchErr instanceof SchedulerApiError) activeLeaseId = null
        else await releaseActiveLeaseNow(release)
        if (
          switchErr instanceof SchedulerUnavailableError ||
          switchErr?.code === 'scheduler_unavailable' ||
          (switchErr instanceof SchedulerApiError && (switchErr.code === 'poison_abort' || switchErr.status === 422))
        ) {
          return { ok: false, fatalErr: switchErr }
        }
        return { ok: false, exhausted: true, switchErr }
      }
    }

    for (;;) {
      kernelLease?.()
      kernelLease = null
      if (gone.signal.aborted) {
        logBag.final_state = 'cancelled'
        return
      }
      const vm = getVm(projectRoot, activeVmId)
      const useSiwc = vm && readCodexSiwc(projectRoot, vm.id)?.enabled === true
      const nativeResponses = !useSiwc && protocol === 'openai.responses'
      staleFeedback = false
      const wsSession = req._kinResponsesWs?.siwcSocket
      const useSiwcWs = useSiwc && wsSession && computedUpstreamTransport(routing) === 'prefer_websocket'
      if (liveParent && (!useSiwcWs || vm.id !== responseOwner.vmId || wsSession.previous !== liveParent)) {
        await releaseActiveLeaseNow({ outcome: 'aborted' })
        return rejectContinuation()
      }
      if (wsSession && !useSiwcWs) wsSession.close()
      const modeChanged = vm && (baseAcquireParams.siwcOnly || siwcFailover) && !useSiwc
      const tierDenied = vm && speedTier &&
        !siwcAllowsServiceTier(summarizeVm(vm, projectRoot, routing), converted.body.model, speedTier)
      if (!vm || !isCodexVm(vm) || modeChanged || tierDenied) {
        if (tierDenied) {
          last = blockedCodexResult(siwcSpeedError(converted.body.model, speedTier))
          logBag.via = 'codex-siwc'
        }
        const report = tierDenied
          ? { http_status: 400, error_class: 'request_protocol', error_signature: last.body.error.code }
          : modeChanged
            ? buildCodexFailureReport(blockedCodexResult({ error: 'siwc_mode_changed' }))
            : { http_status: 503, error_class: 'server5xx', error_signature: 'codex_vm_missing' }
        const sw = await switchCodexNode(report)
        if (sw.ok) continue
        if (sw.aborted || sw.fatalErr) return finishSwitch(sw)
        if (retryRoute && !logBag.attempt_count && !tierDenied) return rejectUnavailableRetry()
        break
      }
      attempts += 1
      if (attempts > failoverBudget.maxAttempts) {
        await releaseActiveLeaseNow({ outcome: 'error' })
        break
      }
      if (!counted) {
        counted = true
        stats.requests++
        stats.by_route[protocol] = (stats.by_route[protocol] || 0) + 1
      }

      if (useSiwc && reasoning?.unsupported) {
        await releaseActiveLeaseNow({ outcome: 'aborted' })
        return rejectCodexAdmission({ res, json, stats, logBag, picked: {
          error: 'siwc_unsupported_capability', param: reasoning.unsupported,
          message: 'SIWC 无法等价传递此动态配置。',
        } })
      }
      const prewarm = req._kinResponsesWs?.prewarm
      if (
        protocol === 'openai.responses' &&
        (useSiwc ? inbound?.generate === false : prewarm && computedUpstreamTransport(routing) === 'http')
      ) {
        try {
          if (useSiwc) {
            logBag.vm_id = vm.id
            logBag.via = 'codex-siwc'
          }
          const supported = useSiwc && !!prewarm
          const events = supported && prewarm(converted.body.model)
          if (!events) {
            stats.errors++
            const code = supported ? 'prewarm_input_too_large' : 'unsupported_prewarm'
            const message = supported
              ? '预热上下文超过 WebSocket 续接缓存上限。'
              : useSiwc
                ? 'SIWC 仅支持在客户端 WebSocket 上执行 generate=false 预热。'
                : 'generate=false warmup requires upstream WebSocket'
            logBag.error_code = code
            logBag.error_message = message
            const param = supported ? 'input' : 'generate'
            return json(res, supported ? 413 : 400, { error: { type: 'invalid_request_error', code, message, param } })
          }
          logBag.via = 'siwc-prewarm'
          logBag.final_state = 'siwc-prewarm'
          logBag.usage = { input_tokens: 0, output_tokens: 0 }
          writeSSEHeaders(res)
          for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
          return res.end()
        } finally {
          await releaseActiveLeaseNow({ outcome: 'ok' })
        }
      }
      const localExit = isLocalEgressProxy(vm.proxy)
      if (useSiwc) {
        const problem = siwcRequestProblem(protocol === 'openai.responses' ? (inbound || ctx.body) : converted.body)
        if (problem) {
          await releaseActiveLeaseNow({ outcome: 'aborted' })
          stats.errors++
          logBag.vm_id = vm.id
          logBag.via = 'codex-siwc'
          logBag.upstream_status = null
          logBag.failure_diagnostics = null
          logBag.final_state = 'rejected'
          logBag.error_code = 'siwc_unsupported_capability'
          logBag.error_message = problem.message
          return json(res, 400, { error: { type: 'invalid_request_error', code: logBag.error_code, ...problem } })
        }
      }
      const pelicanTest = isPelicanTestRequest(req)
      const existingKernel = !useSiwc && pelicanTest
        ? await (ops.codexKernelHealth || codexKernelHealth)(execFor(projectRoot, vm), { timeoutMs: 2500 })
        : null
      const slotProxyUrl = localExit && !vmNodeId(vm) ? '' : hostProxyUrlForVm(vm)
      const baseSlotIdentity = resolveCodexSlotIdentity(projectRoot, vm)
      const written = useSiwc || (pelicanTest && !existingKernel?.ok) ? null : writeCfg(projectRoot, vm, {
        proxyUrl: slotProxyUrl,
        proxyRequired: true,
        routing,
        codexIdentity: baseSlotIdentity,
      })
      const slotIdentity = resolveCodexSlotIdentity(
        projectRoot,
        vm,
        written?.installationId || baseSlotIdentity.deviceId,
      )
      if (!useSiwc && !pelicanTest) kernelLease = acquireCodexKernelInFlight(vm.id)
      const ready = useSiwc
        ? { ok: !!siwc }
        : pelicanTest
          ? existingKernel
          : await ensure(execFor(projectRoot, vm), {
        leaseId: activeLeaseId,
        requestLease: kernelLease,
        projectRoot,
        routing,
        proxyUrl: slotProxyUrl,
        proxyRequired: true,
        codexIdentity: slotIdentity,
      })
      if (!ready?.ok) {
        last = {
          ok: false,
          status: 503,
          committed: false,
          body: {
            error: {
              type: 'api_error',
              code: 'codex_kernel_unavailable',
              message: `Codex kernel 未就绪（${ready?.reason || 'not_ready'}）。GPT 槽走独立 kernel，不是 wrap cli-hop。`,
            },
          },
        }
        if (!res.headersSent) {
          const sw = await switchCodexNode({
            http_status: 503,
            error_class: 'server5xx',
            error_signature: 'codex_kernel_unavailable',
            error_message: last.body.error.message,
          })
          if (sw.ok) continue
          if (sw.aborted || sw.fatalErr) return finishSwitch(sw)
          break
        }
        await releaseActiveLeaseNow({ outcome: 'error', http_status: 503, error_class: 'server5xx' })
        stats.errors++
        logBag.error_code = 'codex_kernel_unavailable'
        return json(res, 503, last.body)
      }

      hops += 1
      // A VM label cannot establish ownership after an account has been replaced.
      const siwcOwner = useSiwc && readCodexSiwc(projectRoot, vm.id)?.owner
      const workspace = useSiwc ? siwcOwner?.workspace : searchCredentials(projectRoot, vm).accountId
      const principal = workspace || siwcOwner?.subject
        ? createHash('sha256').update(JSON.stringify([useSiwc, workspace, siwcOwner?.subject])).digest('hex')
        : null
      const latestOwner = previousId && codexResponseOwners.get(responseOwnerKey(projectRoot, previousId)).value
      const owner = latestOwner || responseOwner
      if (
        owner &&
        (!principal ||
          owner.keyScopeId !== keyScopeId ||
          owner.vmId !== vm.id ||
          owner.principal !== principal ||
          (owner.inputAudio && !inputAudio))
      ) {
        await releaseActiveLeaseNow({ outcome: 'aborted' })
        return rejectContinuation()
      }
      const rememberOwner = async (id) => {
        if (protocol === 'openai.responses' && typeof id === 'string' && id.length > 0 && id.length <= 256) {
          const key = responseOwnerKey(projectRoot, id)
          const metadata = { vmId: vm.id, keyScopeId, principal, inputAudio }
          if (useSiwcWs && principal && wsSession.previous?.id === id) wsSession.previous.owner = metadata
          codexResponseOwners.set(key, metadata, responseOwnerTtlMs)
          const cache = getCacheRuntime()?.stateClient
          if (cache?.hasRedis) await cache.set(key, metadata, { ttlMs: responseOwnerTtlMs })
        }
      }
      logBag.vm_id = vm.id
      if (!useSiwc) logBag.attempt_count += 1
      logBag.via = useSiwc ? 'codex-siwc' : 'codex-kernel'
      logBag.usage_account_id = openaiUsageAccountId(searchCredentials(projectRoot, vm).accountId)
      if (chatSse) chatSse.nativeCustomTools = useSiwc
      const assembler = stream ? null : createCodexResponseAssembler()
      const nameSseEvent = createResponsesSseEventNamer()
      let responseServiceTier = null
      let streamedUsage = null
      let streamedImageUsage = null
      let conversionError = null
      let errorEmitted = false
      let overloadFrame = null
      let responseId = null
      let expiredConnectionFrame = null
      let siwcAttemptOwner
      let handshakeRoute
      const attemptStartedAt = Date.now()
      const kernelRunId = useSiwc ? null : codexKernelRunId(vm.id)
      let outboundSessionId = siwcCacheKey
      if (!useSiwc) {
        const passthrough = sessionMode === 'passthrough'
        const keepSession = passthrough && !activeSlotSwitched && activeResetGeneration === 0
        const epoch = `${activeStoodIn ? 'standin' : 'vm'}:${vm.id}`
        outboundSessionId = (keepSession && inboundSession.session_id) || resolveOutboundSessionId(callerSession, {
          mode: sessionMode,
          officialClient: passthrough,
          vmId: vm.id,
          accountId: vm.id,
          firstUserIdentity,
          clientIp: clientIp(req),
          userAgent: req.headers?.['user-agent'] || '',
          slotSwitched: activeSlotSwitched,
          sessionPurified: activeSlotSwitched || activeResetGeneration > 0,
          epoch: activeResetGeneration > 0 ? `${epoch}:rg${activeResetGeneration}` : epoch,
        })
      }
      const session = {
        session_id: outboundSessionId,
        previous_response_id: rawPreviousId || null,
      }
      logBag.outbound_session_id = sessionIdForLog(outboundSessionId)
      const liveRequestId = res?._kinRequestId || req?._kinRequestId
      const publishSession = () => {
        if (!liveRequestId) return
        requestLog?.updatePhase?.(liveRequestId, {
          phase: attempts > 1 ? 'retrying' : 'upstream',
          attempt_count: logBag.attempt_count,
          vm_id: vm.id,
          session_id: logBag.session_id,
          outbound_session_id: logBag.outbound_session_id,
        })
      }
      publishSession()
      // OpenAI / Codex nodes strictly enforce passthrough (zero Anthropic prompt injection).
      let outboundBody = applyCodexRebuildBody(
        { ...promptedBody, ...(!useSiwc && nativeImageFields), ...(!useSiwc && compatibleTools && { tools: compatibleTools }), stream: true },
        outboundSessionId,
        sessionMode,
      )
      const outboundEffort = reasoning?.sdk ? (useSiwc ? null : 'disabled') : reasoning?.effort || reasoningEffortOf(outboundBody)
      if (outboundEffort) {
        logBag.actual_reasoning_effort = outboundEffort
      } else if (logBag.reasoning_effort === 'none') {
        logBag.actual_reasoning_effort = 'none'
      }
      if (plan && !speedTier) delete outboundBody.service_tier
      else if ((plan || useSiwc) && speedTier) outboundBody.service_tier = speedTier
      const outboundHeaders = useSiwc ? {} : codexKernelHeaders(req.headers, outboundBody, session)
      if (captureOutbound) logBag.outbound_body = useSiwc ? null : outboundBody
      logBag.outbound_headers = redactHeaders(outboundHeaders)
      let hopEmitted = false
      let hopAuth = null
      let nativeAccessUsed = null
      let triedNativeRefresh = false
      const guardedHop = async (args) => {
        hopAuth = null
        if ((readCodexSiwc(projectRoot, vm.id)?.enabled === true) !== useSiwc) {
          return blockedCodexResult({ error: 'siwc_mode_changed' })
        }
        if (speedTier && !useSiwc && (plan || persistent)) {
          const support = nativeTierSupport(nativePersistentModels(projectRoot, vm.id, true), outboundBody.model, speedTier)
          if (support === false || (plan && support !== true)) return blockedCodexResult(siwcSpeedError(outboundBody.model, speedTier))
        }
        if (reasoning?.effort && !persistent && !useSiwc) {
          const denied = effortDenied(nativePersistentModels(projectRoot, vm.id), outboundBody.model, reasoning)
          if (denied) return blockedCodexResult(denied)
        }
        let persistentMeta
        if (persistent) {
          const live = useSiwc ? { codex_siwc: siwc.view(vm.id) } : { nativePersistentModels: nativePersistentModels(projectRoot, vm.id) }
          persistentMeta = slotPersistentCatalog(live, outboundBody.model)
          if (!baseAcquireParams.allowedNodeKeys.includes(formatNodeKey('codex_vm', vm.id)) ||
              persistentCapability(persistentMeta)?.id !== groupId) {
            return blockedCodexResult(persistentError())
          }
        }
        if (isPelicanTestRequest(req)) {
          const blocked = pelicanTestAdmission({ projectRoot, vmId: vm.id, model: outboundBody.model, routing })
          if (blocked) return blockedCodexResult({ error: blocked.code })
        }
        const blocked = liveCodexAdmissionBlock(projectRoot, vm.id, routing, false, outboundBody.model, speedTier)
        if (blocked) return blockedCodexResult(blocked)
        logBag.upstream_response_model = null
        if (useSiwc) {
          siwcDeadline ??= Date.now() + args.timeoutMs
          const remaining = siwcDeadline - Date.now()
          if (remaining <= 0) return blockedCodexResult({ error: 'siwc_deadline_exhausted' })
          if (req._kinResponsesWs) req._kinResponsesWs.siwcTurn = true
          let feedback
          const outcome = await (ops.streamSiwcResponses || streamSiwcResponses)({
            ...args,
            timeoutMs: remaining,
            siwc,
            wsSession: useSiwcWs ? wsSession : undefined,
            liveParent,
            previousId: req._responsesWsReplay?.previous_response_id,
            persistentGroupId: groupId,
            reasoningConfig: reasoning,
            excludedSiwcOwners: overloadedOwners,
            acceptHandshakeExit(exit) {
              // Recheck the live binding if it changes during the upgrade.
              // The alternate has no further dial budget on a different route.
              const live = egressFailover ? getVm(projectRoot, vm.id) : vm
              const next = live && siwcRoute(live, exit.proxyUrl)
              if (egressFailover && (!independentExit(next, failedExits) ||
                  (handshakeRoute && (next.id !== handshakeRoute.id || next.endpoint !== handshakeRoute.endpoint)))) {
                return false
              }
              handshakeRoute = next
              return true
            },
            onDispatch(owner) {
              siwcAttemptOwner = owner
              feedback = beginSiwcFeedback(vm.id, outboundBody.model)
            },
            reserveHistoryRetry() {
              // An explicit history miss rejected the create. Charge its full replay to
              // the same request budget as account switches and transport recovery.
              if (historyRetried || attempts >= failoverBudget.maxAttempts || gone.signal.aborted) return false
              historyRetried = true
              attempts++
              return true
            },
            onUpstreamRequest(sessionHeaders, cacheKey, owner, wire) {
              siwcAttemptOwner = owner
              logBag.attempt_count += 1
              logBag.sent_model = wire?.model || null
              if (captureOutbound) logBag.outbound_body = wire
              logBag.outbound_headers = redactHeaders(sessionHeaders)
              logBag.outbound_session_id = sessionIdForLog(cacheKey)
              publishSession()
            },
          })
          if (feedback) {
            outcome.staleFeedback = !finishSiwcFeedback(feedback, outcome, siwc.inUse(vm.id, outcome.siwcRevision))
            if (outcome.cooldown) outcome.cooldownModel = outboundBody.model
          }
          return outcome
        }
        if (reasoning?.sdkSeen) {
          const translated = sdkCodexBody(args.body, reasoning, persistentMeta?.model_messages, [
            projectRoot, req.apiKeyRecord?.id || req.apiKeyKind, preCheck.owner?.userId, resolvedOriginPoolId,
            baseAcquireParams.jevDowngradePoolId, callerSession || wsChainSessionId || siwcCacheKey || '',
          ])
          args = { ...args, body: translated, envelope: { ...args.envelope, body: translated } }
          if (captureOutbound) logBag.outbound_body = translated
        }
        logBag.sent_model = args.body.model || null
        const account = readCodexAccounts(projectRoot, vm.id)[0] || {}
        nativeAccessUsed = account.access_token
        const auth = captureOpenaiAuth(projectRoot, vm.id, account)
        const result = await hop(args)
        recordOpenaiAuthResult(auth, {
          status: result?.status,
          source: 'inference',
          error: result?.body?.error?.code || result?.error_code,
          message: '模型请求认证失败，已停止分配',
          authenticated: Number(result?.status) >= 200 && Number(result?.status) < 300 && (result?.ok || hopEmitted),
        })
        hopAuth = auth
        return result
      }
      let clientFirstWriteMs = null
      const isSharedMode = ready?.mode === 'shared' && Boolean(ready?.socketPath) && Number(ready?.envGeneration) >= 1
      const effectiveSlotIdentity = {
        deviceId: ready?.deviceId || slotIdentity.deviceId || written?.installationId || null,
        clientEnvironment: ready?.clientEnvironment ?? slotIdentity.clientEnvironment ?? null,
        telemetryRuntime: ready?.telemetryRuntime ?? slotIdentity.telemetryRuntime ?? null,
      }
      const hopExec = {
        ...execFor(projectRoot, vm),
        ...(ready?.health ? { workerStatus: ready.health } : {}),
        ...(kernelLease ? { _codexInFlightTracked: true } : {}),
        ...(isSharedMode
          ? {
              mode: 'shared',
              codexShared: {
                socketPath: ready.socketPath,
                tokenPath: ready.tokenPath,
                token: ready.token,
                accountRef: ready.accountRef || vm.id,
                envGeneration: Number(ready.envGeneration),
                codexIdentity: effectiveSlotIdentity,
              },
            }
          : {}),
      }
      const upsertShared = ops.upsertSharedCodexAccount || upsertSharedCodexAccount
      const onGenerationMismatch = isSharedMode
        ? async () => {
            const synced = await upsertShared(vm, {
              projectRoot,
              routing,
              proxyUrl: slotProxyUrl,
              proxyRequired: true,
              codexIdentity: effectiveSlotIdentity,
              force: true,
            })
            if (!synced?.ok || !(Number(synced.envGeneration) >= 1)) return null
            if (hopExec.codexShared) {
              hopExec.codexShared.envGeneration = Number(synced.envGeneration)
            }
            return {
              ref: synced.ref || vm.id,
              envGeneration: Number(synced.envGeneration),
              ...(synced.deviceId ? { installationId: synced.deviceId } : {}),
              ...(synced.telemetryRuntime !== undefined ? { telemetryRuntime: synced.telemetryRuntime } : {}),
            }
          }
        : undefined
      // WS already expanded the connection history. Only pass an upstream replay hint to its owner.
      const replayOwner = !useSiwc && expanded && replayId ? await lookupResponseOwner(projectRoot, replayId) : responseOwner
      const wsReplay = !useSiwc && isResponsesWs && principal && replayOwner?.principal === principal &&
        replayOwner.keyScopeId === keyScopeId && replayOwner.vmId === vm.id ? req._responsesWsReplay : undefined
      const recordTimingAttempt = (attemptResult, startedAt) => {
        if (routing.notify?.enabled === true && routing.notify.events?.account_upstream_error_burst === true) {
          recordCodexOverloadAttempt(attemptsRepo, attemptResult, {
            requestId: res?._kinRequestId,
            attemptNo: codexTimingAttempts.length + 1,
            startedAt,
            ownerId: vm.owner_user_id || preCheck.owner?.userId,
            usageAccountId: logBag.usage_account_id,
            slotId: vm.id,
            slotLabel: vm.name || vm.slot_code,
            model: outboundBody.model,
          })
        }
        const firstTextMs = Number.isFinite(attemptResult?.firstTokenAt)
          ? Math.max(0, attemptResult.firstTokenAt - requestStartedAt)
          : (attemptResult?.ttftMs ?? null)
        const firstByteMs = Number.isFinite(attemptResult?.firstByteAt)
          ? Math.max(0, attemptResult.firstByteAt - requestStartedAt)
          : (attemptResult?.firstByteMs ?? null)
        codexTimingAttempts.push({
          kernel_request_id: attemptResult?.hopRequestId || null,
          vm_id: vm.id,
          status: attemptResult?.status ?? null,
          upstream_sent: upstreamSentOf(attemptResult) || null,
          upstream: attemptResult?.turnTiming || null,
          ...(attemptResult?.udsPacked ? { uds_packed: attemptResult.udsPacked } : {}),
          ...(attemptResult?.upstreamError ? { upstream_error: attemptResult.upstreamError } : {}),
          node: {
            first_byte_ms: firstByteMs,
            first_text_ms: firstTextMs,
            first_generated_event_type: attemptResult?.nodeTiming?.firstGeneratedEventType || null,
            first_release_type: attemptResult?.nodeTiming?.firstReleaseType || null,
            client_first_write_ms: clientFirstWriteMs,
            client_first_write_source_type: attemptResult?.nodeTiming?.clientFirstWriteSourceType || null,
          },
        })
        logBag.hop_meta = {
          ...logBag.hop_meta,
          codex_vm_timing: { attempts: codexTimingAttempts },
        }
      }
      const runHop = (recoverExpiredConnection) =>
        runCodexKernelHop({
          hop: guardedHop,
          direct: useSiwc || recoverExpiredConnection,
          onAttempt: useSiwc ? undefined : recordTimingAttempt,
          args: {
            exec: hopExec,
            ...(isSharedMode ? { mode: 'shared', codexIdentity: effectiveSlotIdentity, onGenerationMismatch } : {}),
            signal: gone.signal,
            timeoutMs: cfg?.limits?.upstream_timeout_ms ?? 600_000,
            idleTimeoutMs: resolveStreamIdleTimeoutMs(routing, cfg),
            routing,
            redactionPrincipal: req.apiKeyRecord?.id || (req.apiKeyKind === 'master' ? 'master' : ''),
            redactionSession: String(req.headers?.['x-session-id'] || inboundSession.session_id || ''),
            gatewayRequestId: res?._kinRequestId || null,
            onInterruptReady: req?._onCodexInterruptReady,
            body: outboundBody,
            reqHeaders: req.headers,
            envelope: {
              body: outboundBody,
              headers: outboundHeaders,
              stream: true,
              session,
              options: {
                ...codexKernelRequestOptions(routing, vm, { codexIdentity: effectiveSlotIdentity }),
                ...(effectiveSlotIdentity.deviceId ? { installation_id: effectiveSlotIdentity.deviceId } : {}),
                ...(wsReplay && !recoverExpiredConnection && !reasoning?.sdkSeen && { ws_replay: wsReplay }),
                ...(recoverExpiredConnection && { upstream_transport: 'http' }),
              },
            },
          },
          onReasoningFallback: ({ body: retryBody }) => {
            if (captureOutbound) logBag.outbound_body = retryBody
          },
          onEvent: async (line) => {
            hopEmitted = true
            markCommitted()
            if (conversionError) return
            const parsed = parseResponsesSseLine(line)
            const event = parsed.event ?? null
            const responseModel = reportedModel(event)
            if (responseModel) logBag.upstream_response_model = responseModel
            if (event?.type === 'response.completed' || event?.type === 'response.incomplete')
              await rememberOwner(event.response?.id)
            const tier = serviceTierFromSseLine(line, event)
            if (tier) responseServiceTier = tier
            const seen = usageFromSseLine(line, event)
            if (seen) streamedUsage = mergeUsage(streamedUsage, seen)
            const imageGen = imageGenUsageFromSseLine(line, event)
            if (imageGen) streamedImageUsage = imageGen
            if (assembler) {
              assembler.push(event)
              return
            }
            if (!res.headersSent) writeSSEHeaders(res)
            if (protocol !== 'openai.responses') {
              try {
                const mapped =
                  protocol === 'anthropic.messages'
                    ? responsesSseToAnthropicEvents(line, anthropicSse, parsed)
                    : responsesSseToChatChunk(line, 'codex', chatSse, parsed)
                if (mapped) {
                  if (useSiwc && event?.type === 'response.failed') errorEmitted = true
                  if (clientFirstWriteMs == null) clientFirstWriteMs = Math.max(0, Date.now() - requestStartedAt)
                  res.write(mapped)
                }
              } catch (error) {
                if (error.code !== 'tool_arguments_mismatch') throw error
                conversionError = { type: 'upstream_protocol_error', code: error.code, message: error.message }
                if (clientFirstWriteMs == null) clientFirstWriteMs = Math.max(0, Date.now() - requestStartedAt)
                res.write(
                  protocol === 'anthropic.messages'
                    ? `event: error\ndata: ${JSON.stringify({ type: 'error', error: conversionError })}\n\n`
                    : `data: ${JSON.stringify({ error: conversionError })}\n\ndata: [DONE]\n\n`,
                )
              }
              return
            }
            // Send a committed overload after its lease is released, so a client
            // acting on retry advice can immediately acquire a different SIWC slot.
            if (useSiwc && event?.type === 'response.failed' &&
                codexOverloadCode(event.response?.error?.status_code ?? 503, event.response?.error?.code)) {
              overloadFrame = event
              return
            }
            if (nativeResponses && event) {
              responseId = event.response?.id || responseId
              const error = event.type === 'error' ? event.error : event.response?.error
              if (error?.code === CODEX_WS_CONNECTION_LIMIT) {
                expiredConnectionFrame = responsesFailedEvent(error, responseId, event.sequence_number, event.response)
                return
              }
            }
            if (event?.type === 'error' || event?.type === 'response.failed' || event?.type === 'response.incomplete' ||
                (event?.type === 'response.done' && event.response?.status !== 'completed')) errorEmitted = true
            const named = nameSseEvent(line, event?.type || '')
            if (named) {
              if (clientFirstWriteMs == null) clientFirstWriteMs = Math.max(0, Date.now() - requestStartedAt)
              // SIWC forwards only data lines. The native transport also forwards the blank separator.
              res.write(useSiwc ? named + '\n' : named)
            }
          },
        })

      const observeAttempt = (result) => {
        if (nativeResponses && codexWebsocketExpired(result)) return null
        if (useSiwc && siwcProviderStatus(result) == null) return null
        return afterHop?.(result, { blockSessionOn400: false })
      }
      const runAttempt = async (recoverExpiredConnection = false) => {
        handshakeRoute = null
        let result = await runHop(recoverExpiredConnection)
        if (useSiwcWs && unsentSiwcHandshake(result)) {
          failedExits.push(handshakeRoute)
          firstTransportFailure ??= {
            phase: result.siwcPhase, delivery: result.siwcDelivery,
            networkError: result.siwcTransport?.networkError || 'handshake_failed',
          }
        }
        if (!useSiwc && !isSharedMode && !triedNativeRefresh && !result?.committed && !hopEmitted && !res.headersSent &&
            !gone.signal.aborted && attempts < failoverBudget.maxAttempts && classifyCodexFailure(result)?.tokenExpired) {
          triedNativeRefresh = true
          const recovered = await refreshSearchAccess(projectRoot, vm, nativeAccessUsed, {
            proxyUrl: localExit && !vmNodeId(vm) ? '' : hostProxyUrlForVm(vm),
            fetchImpl: ops.fetchImpl,
            refresh: ops.refreshCodexAccessToken || refreshCodexAccessToken,
            auth: hopAuth,
            userAgent: codexUserAgentOverride(routing) || undefined,
          })
          if (recovered?.grantDead) {
            result = { ...result, grantDead: true }
          } else if (recovered?.access && !gone.signal.aborted) {
            logBag.codex_access_rotated = true
            attempts += 1
            logBag.attempt_count += 1
            result = await runHop(recoverExpiredConnection)
          }
        }
        let policyRefusal = observeAttempt(result)
        const error = result?.body?.error
        if (
          !useSiwc &&
          !compatibleTools &&
          !policyRefusal &&
          !result?.ok &&
          Number(result?.status) === 400 &&
          error?.code === 'invalid_json_schema' &&
          /^Invalid schema for 'tools\[\d+\]\.parameters': Unsatisfiable schema:/.test(error.message || '') &&
          !result.committed &&
          !result.transportError &&
          !hopEmitted &&
          !res.headersSent &&
          !gone.signal.aborted &&
          attempts < failoverBudget.maxAttempts
        ) {
          compatibleTools = codexCompatibleFunctionTools(outboundBody.tools)
          if (compatibleTools) {
            attempts += 1
            logBag.attempt_count += 1
            outboundBody = { ...outboundBody, tools: compatibleTools }
            if (captureOutbound) logBag.outbound_body = outboundBody
            result = await runHop(recoverExpiredConnection)
            policyRefusal = observeAttempt(result)
          }
        }
        return { result, policyRefusal }
      }

      if (lastAudioRejection && res.headersSent) {
        await releaseActiveLeaseNow({ outcome: 'aborted' })
        logBag.error_code = CODEX_AUDIO_UNSUPPORTED
        logBag.final_state = 'incomplete'
        stats.errors++
        return res.end()
      }
      lastAudioRejection = false
      const sessionKey = baseAcquireParams.sessionId
      const limit = codexMaxSessions(vm, codex.quota)
      const sessionRoom = sessions?.canAccept(vm.id, sessionKey, { max: limit, idleMin: 5 })
      if (sessionRoom?.ok === false) {
        last = blockedCodexResult({ error: 'capacity_unavailable', reason: 'session_limit', retryAt: sessionRoom.detail.retry_at })
        const sw = await switchCodexNode(buildCodexFailureReport(last))
        if (sw.ok) continue
        if (sw.aborted || sw.fatalErr) return finishSwitch(sw)
        break
      }
      const sessionGeneration = sessions?.touch(vm.id, sessionKey)
      let result, policyRefusal
      try {
        ;({ result, policyRefusal } = await runAttempt())
      } finally {
        sessions?.release(vm.id, sessionKey, { gen: sessionGeneration })
      }
      if (isKernelReauthRequired(result)) {
        result = { ...result, grantDead: true, reauthRequired: true }
      }
      let sameAccountRetries = result?.transport_retried || result?.reasoning_history_retried ? 1 : 0
      while (
        !policyRefusal &&
        !liveParent &&
        !egressFailover &&
        !(useSiwc && siwcModelOverloaded(result)) &&
        attempts < failoverBudget.maxAttempts &&
        (!useSiwc || Date.now() < siwcDeadline)
      ) {
        // A fresh credential or egress invalidates the selected socket locally.
        // Re-select once, without consuming the one network reconnect.
        const reselect = result?.siwcReconnect === 'credential_rotated' || result?.siwcReconnect === 'exit_changed'
        if (reselect) {
          if (siwcReselection || upstreamSentOf(result) !== '0') break
        } else if (sameAccountRetries >= failoverBudget.maxSameAccountRetries || (result?.siwcReconnect && siwcReconnect)) break
        const recoverExpiredConnection = nativeResponses && codexWebsocketExpired(result)
        if (recoverExpiredConnection) {
          // Only the WebSocket bridge has expanded connection-local history.
          if (
            websocketRecoveryTried ||
            result.committed ||
            hopEmitted ||
            res.headersSent ||
            gone.signal.aborted ||
            prewarm ||
            outboundBody.generate === false ||
            outboundBody.previous_response_id ||
            computedUpstreamTransport(routing) !== 'prefer_websocket'
          )
            break
          websocketRecoveryTried = true
        } else if (
          !isRetryableSameCodexAccount(result, {
            headersSent: res.headersSent || hopEmitted,
            conversionError,
            signal: gone.signal,
          })
        )
          break
        if (reselect) {
          siwcReselection = { reselection: result.siwcReconnect, reselectionPhase: result.siwcPhase }
        } else if (result.siwcReconnect) {
          siwcReconnect = {
            reconnect: result.siwcReconnect,
            reconnectPhase: result.siwcPhase,
            ...(result.siwcTransport?.closeCode != null && { reconnectCloseCode: result.siwcTransport.closeCode }),
          }
        }
        if (!reselect) sameAccountRetries += 1
        attempts += 1
        if (!useSiwc) logBag.attempt_count += 1
        if (sameAccountRetries) logBag.codex_same_account_retried = sameAccountRetries
        if (!recoverExpiredConnection && !reselect) {
          hops += 1
          await delay(sameRetryDelayMs, undefined, { signal: gone.signal }).catch((error) => {
            if (!gone.signal.aborted) throw error
          })
          if (gone.signal.aborted) {
            logBag.final_state = 'cancelled'
            await releaseActiveLeaseNow({ outcome: 'aborted' })
            return
          }
        }
        hopEmitted = false
        const retried = await runAttempt(recoverExpiredConnection)
        result = retried.result
        policyRefusal = retried.policyRefusal
      }

      logBag.first_token_ms = Number.isFinite(result?.firstTokenAt)
        ? Math.max(0, result.firstTokenAt - requestStartedAt)
        : (result?.ttftMs ?? null)
      logBag.first_byte_ms = Number.isFinite(result?.firstByteAt)
        ? Math.max(0, result.firstByteAt - requestStartedAt)
        : (result?.firstByteMs ?? null)
      logBag.generation_ms = result?.generationMs ?? null
      if (conversionError) {
        result.ok = false
        result.status = 502
        result.terminalState = 'incomplete'
        result.body = { error: conversionError }
      }
      logBag.upstream_response_model ||= reportedModel(result?.body)
      const siwcOverload = useSiwc && siwcModelOverloaded(result)
      staleFeedback = useSiwc && result?.staleFeedback === true
      if (!useSiwc) {
        const hold = codexFailureHold(result)
        if (hold && codexQuotaFailure(result) === 'rate_limited') holdOpenAIAccount(vm.id, hold)
        ingestCodexHop(projectRoot, vm.id, result, codex.quota, hopAuth)
      } else if (result?.cooldown) {
        lastSiwcLimit = { ...result.cooldown, attempt: logBag.attempt_count, code: sanitizeErrorToken(result.body.error.code) }
      }
      if (result?.failureDiagnostics) logBag.failure_diagnostics = { ...result.failureDiagnostics, kernelRunId }
      if (!useSiwc && (scheduler.switchReason || isToolContinuation)) {
        logBag.failure_diagnostics = { ...logBag.failure_diagnostics, scheduler }
      }
      if (useSiwc) {
        logBag.upstream_status = siwcProviderStatus(result)
        const upstreamRequestId = sanitizeErrorToken(result?.headers?.['x-request-id'])
        if (egressFailover) {
          egressFailover.outcome = result.terminalState === 'verified' ? 'verified'
            : result.exitMismatch ? 'exit_changed' : result.terminalState || 'failed'
          if (result.siwcTransport?.networkError) egressFailover.networkError = result.siwcTransport.networkError
        }
        logBag.failure_diagnostics = {
          component: 'codex-siwc',
          scheduler,
          ...(firstTransportFailure && { firstTransportFailure }),
          ...(egressFailover && { egressFailover }),
          ...(staleFeedback && { staleFeedback }),
          ...(lastSiwcLimit && { cooldown: { ...lastSiwcLimit, switched: lastSiwcLimit.attempt < logBag.attempt_count } }),
          ...(result?.siwcPhase && { phase: result.siwcPhase, delivery: result.siwcDelivery }),
          ...(siwcReselection && { ...siwcReselection }),
          ...(siwcReconnect && { ...siwcReconnect, reconnectSucceeded: !egressFailover && result?.terminalState === 'verified' }),
          ...(historyRetried && { historyRetried }),
          ...(result?.lastHeartbeatAt && { lastHeartbeatAt: result.lastHeartbeatAt }),
          ...(result?.lastBusinessEventAt && { lastBusinessEventAt: result.lastBusinessEventAt }),
          ...(result?.timeoutReason && { timeoutReason: result.timeoutReason }),
          ...(result?.siwcReconnect && { reconnectBlocked: result.siwcReconnect }),
          ...(useSiwcWs && { clientOutputStarted: clientFirstWriteMs != null }),
          upstreamRequestId,
          upstreamHttpStatus: result?.upstreamHttpStatus ?? null,
          ...(result?.siwcTransport && { transport: { inbound: req._kinResponsesWs ? 'websocket' : 'http', ...result.siwcTransport } }),
          ...(Number.isFinite(result?.firstOutputTextAt) && { firstOutputTextMs: Math.max(0, result.firstOutputTextAt - requestStartedAt) }),
          ...(result?.responseErrorStatus && { responseErrorStatus: result.responseErrorStatus }),
          ...(Number.isInteger(result?.originalEventStatus) && { originalEventStatus: result.originalEventStatus }),
          ...(result?.upstreamErrorEventType && { upstreamErrorEventType: result.upstreamErrorEventType }),
          ...(result?.lastEventType && {
            lastEventType: sanitizeErrorToken(result.lastEventType),
            lastEventAgoMs: result.lastEventAgoMs,
          }),
          responseCommitted: result?.committed === true,
          ...(result?.upstreamSent === 'unknown' && { upstreamSent: 'unknown' }),
          reason: result?.failureReason || result?.body?.error?.code || null,
          ...(retryRoute && { retryAfterOverload: true }),
        }
        if (siwcOverload || result?.cooldown) {
          excludedNodeKeys.add(formatNodeKey('codex_vm', vm.id))
          if (siwcAttemptOwner) overloadedOwners.push(siwcAttemptOwner)
        }
        if (siwcProviderStatus(result) != null && (result.status === 429 || siwcOverload)) {
          siwcFailover = {
            result, vmId: vm.id, attemptCount: logBag.attempt_count, diagnostics: logBag.failure_diagnostics,
          }
        }
      }
      if (result?.hopRequestId) {
        logBag.hop_meta = { ...logBag.hop_meta, hop_request_id: result.hopRequestId }
      }
      if (Number(result?.status) === 400 && protocol === 'openai.responses') {
        logBag.failure_diagnostics = {
          ...logBag.failure_diagnostics,
          kernelRunId,
          responsesHistory: codexToolHistorySummary(outboundBody, req),
        }
      }
      if (nativeResponses && websocketRecoveryTried) {
        logBag.failure_diagnostics = { ...logBag.failure_diagnostics, websocketRecovery: 'http' }
      }
      if (result?.transport_retried) logBag.transport_retried = true
      if (result?.reasoning_history_retried) {
        logBag.attempt_count += 1
        logBag.reasoning_history_retried = true
      }
      last = result
      const hopUsage = result.usage || result.body?.usage || result.body?.response?.usage || null
      const preferredUsage = preferUsage(hopUsage, streamedUsage)
      const usage = mergeUsage(preferredUsage === hopUsage ? streamedUsage : hopUsage, preferredUsage)
      const delivered = !policyRefusal && !conversionError && result?.ok
      logBag.upstream_service_tier = responseServiceTier
      logBag.completed_billing_tier = result.ok && result.terminalState === 'verified'
        ? completedBillingTier(result.body?.service_tier)
        : null
      const sentTier = normalizeServiceTier(outboundBody.service_tier)
      logBag.subscription_billing_tier = usage ? normalizeOpenaiServiceTier(sentTier) ?? sentTier : null
      logBag.subscription_allowance_multiplier = usage ? subscriptionAllowanceMultiplier(outboundBody.model, sentTier) : null
      if (usage) logBag.upstream_model = outboundBody.model
      const logged = disjointOpenaiUsage(usage ? { ...usage, service_tier: sentTier } : usage)
      logBag.usage = logged
      const imageUsage =
        result.body?.tool_usage?.image_gen || result.body?.response?.tool_usage?.image_gen || streamedImageUsage
      if (imageUsage) logBag.image_usage = imageUsage
      logBag.input_tokens = logged?.input_tokens ?? null
      logBag.output_tokens = logged?.output_tokens ?? null
      logBag.cache_read_tokens = logged?.cache_read_input_tokens ?? logged?.cache_read_tokens ?? null
      logBag.cache_creation_tokens = logged?.cache_creation_input_tokens ?? logged?.cache_creation_tokens ?? null

      if (useSiwc && (gone.signal.aborted || result.terminalState === 'cancelled')) {
        logBag.final_state = 'cancelled'
        const outcome = result === siwcFailover?.result
          ? { outcome: 'error', ...buildCodexFailureReport(result) }
          : { outcome: 'aborted' }
        await releaseActiveLeaseNow(outcome)
        return
      }

      if (delivered) {
        if (groupKey && groupId) {
          persistentSessions.delete(groupKey)
          if (persistentSessions.size >= 4096) persistentSessions.delete(persistentSessions.keys().next().value)
          persistentSessions.set(groupKey, { id: groupId, until: Date.now() + 86_400_000 })
        }
        if (retryRoute && siwcOverloadRetries.get(retryKey) === retryRoute) siwcOverloadRetries.delete(retryKey)
        await rememberOwner(result.body?.response?.id || result.body?.id)
        logBag.final_state = result.terminalState || 'verified'
        logBag.stop_reason = result.body?.incomplete_details?.reason || null
        logBag.upstream_model = converted.body.model
        if (hops > 1) logBag.codex_failed_over = true

        if (activeLeaseId) {
          await (commitPromise || rt.commitLease(activeLeaseId).catch(() => {}))
        }
        const totalTokens = Number(logged?.input_tokens || 0) + Number(logged?.output_tokens || 0)
        await releaseActiveLeaseNow({
          outcome: 'ok',
          http_status: 200,
          ...(Number.isFinite(result?.ttftMs) ? { ttft_ms: Math.max(0, Math.round(result.ttftMs)) } : {}),
          ...(totalTokens > 0 ? { tokens_used: totalTokens } : {}),
        })

        if (!stream) {
          if (protocol === 'openai.responses' && result.body?.status === 'incomplete')
            return json(res, 200, result.body)
          let assembledOut
          try {
            const assembled = assembler.finish(result.body || {})
            assembledOut = assembled
            if (protocol !== 'openai.responses') {
              const message = codexBodyToAnthropicMessage(assembled, converted.body.model)
              assembledOut =
                protocol === 'openai.chat'
                  ? fromClaudeToOpenAIChat(message, converted.body.model)
                  : protocol === 'openai.completions'
                    ? fromClaudeToOpenAICompletions(message, converted.body.model)
                    : message
              if (useSiwc && protocol === 'openai.chat') assembledOut = restoreCodexChatCustomTools(assembledOut, assembled)
            }
          } catch (error) {
            if (!isToolArgumentsError(error)) throw error
            stats.errors++
            logBag.error_code = error.code
            logBag.final_state = 'incomplete'
            return json(res, 502, {
              error: { type: 'upstream_protocol_error', code: error.code, message: error.message },
            })
          }
          return json(res, 200, assembledOut)
        }
        if (!res.headersSent) writeSSEHeaders(res)
        return res.end()
      }

      if (!useSiwc && !policyRefusal && (result.grantDead || isCodexGrantDead(result)) &&
          (!hopAuth || isOpenaiCredentialCurrent(hopAuth))) {
        try {
          persistCodexCredentialState(projectRoot, vm.id, { error: 'oauth_revoked' })
          markCodexGrantDead(projectRoot, vm.id, {
            description: result?.body?.error?.message || result?.body?.error?.code || null,
            status: Number(result.status) || 0,
          })
          rt.enqueueTelemetry?.([
            {
              node_key: formatNodeKey('codex_vm', vm.id),
              schedulable: false,
              unschedulable_reason: 'oauth_revoked',
            },
          ])
        } catch {}
      }

      if (policyRefusal && policyRefusal !== 'upstream:billing_refusal') {
        if (!gone.signal.aborted) recordFinal400?.(result)
        await releaseActiveLeaseNow({ outcome: 'ok', http_status: Number(result?.status) || 400 })
        stats.errors++
        const error = upstreamRiskClientError(
          policyRefusal,
          res._kinRequestId,
          logBag._riskPolicy || null,
          logBag._riskPunishment,
          { provider: 'OpenAI' },
        )
        logBag.final_state = 'refusal_guard'
        logBag.error_code = error.body.error.code
        logBag.error_message = error.body.error.message
        logBag.final_state = 'refusal_guard'
        if (!useSiwc) logBag.upstream_status = result?.status ?? null
        if (!res.headersSent && !hopEmitted) return json(res, error.status, error.body)
        if (protocol === 'anthropic.messages') res.write(buildAnthropicSseError(error.body.error))
        else if (protocol === 'openai.responses') {
          res.write(`event: error\ndata: ${JSON.stringify({ ...error.body.error, type: 'error' })}\n\n`)
        } else res.write(`data: ${JSON.stringify(error.body)}\n\n`)
        return res.end()
      }

      if (nativeResponses && codexWebsocketExpired(result)) {
        const error = result.body.error
        await releaseActiveLeaseNow(
          gone.signal.aborted
            ? { outcome: 'aborted' }
            : {
                outcome: 'error',
                http_status: result.status,
                error_class: 'request_protocol',
                error_signature: error.code,
              },
        )
        if (gone.signal.aborted) {
          logBag.final_state = 'cancelled'
          return res.end()
        }
        stats.errors++
        logBag.error_code = error.code
        logBag.error_message = error.message
        logBag.upstream_status = result.status
        logBag.final_state = result.committed || hopEmitted ? 'incomplete' : 'rejected'
        if (!stream || !res.headersSent) return json(res, 502, { error })
        const failed = expiredConnectionFrame || responsesFailedEvent(error, responseId)
        res.write(`event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`)
        return res.end()
      }

      const audioFailure = !policyRefusal && inputAudio && !useSiwc
        ? classifyCodexFailure(result, { inputAudio }) : null
      lastAudioRejection = audioFailure?.reason === CODEX_AUDIO_UNSUPPORTED
      const failureReport = buildCodexFailureReport(result, audioFailure)
      if (useSiwc && egressFailover && !logBag.attempt_count &&
          (result.admissionBlocked || result.siwcReconnect === 'exit_changed' || result.siwcReconnect === 'credential_rotated')) {
        await releaseActiveLeaseNow({ outcome: 'aborted' })
        break
      }
      if (useSiwc && result.status === 400 && siwcProviderStatus(result) == null && !result.admissionBlocked) {
        await releaseActiveLeaseNow({ outcome: 'aborted' })
        break
      }
      // Non-streaming callers may have buffered upstream output without sending a client byte.
      const overloadBeforeDelivery = siwcOverload && !res.headersSent && clientFirstWriteMs == null
      if ((res.headersSent || hopEmitted || result.committed) && !overloadBeforeDelivery) {
        if (gone.signal.aborted || Number(result.status) === 499) {
          await releaseActiveLeaseNow({ outcome: 'aborted' })
          logBag.final_state = 'cancelled'
          return res.end()
        }
        if (!lastAudioRejection) recordFinal400?.(result)
        if (overloadFrame && !gone.signal.aborted) await adviseOverloadRetry(overloadFrame)
        await releaseActiveLeaseNow(failedLease(failureReport, 'unknown'))
        stats.errors++
        logBag.error_code = result?.body?.error?.code || 'codex_upstream'
        logBag.error_message = result?.body?.error?.message || ''
        if (!useSiwc) logBag.upstream_status = result?.status || 0
        logBag.final_state = result?.terminalState === 'cancelled' ? 'cancelled' : 'incomplete'
        if (!stream) {
          if (result.status === 503 && logBag.error_code === 'no_capacity' && !preCheck.pin) {
            return replyNoCapacity(res, json, failureReport.retry_after_sec)
          }
          return json(res, result.status >= 400 ? result.status : 502, result.body)
        }
        if (!conversionError && !errorEmitted && !gone.signal.aborted) {
          const error = result.body?.error || { type: 'api_error', code: logBag.error_code, message: logBag.error_message }
          if (useSiwc && protocol === 'openai.responses') {
            const failed = overloadFrame || responsesFailedEvent(error, result.responseId, result.nextSequence)
            res.write(`event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`)
          } else {
            res.write(protocol === 'openai.chat' || protocol === 'openai.completions'
              ? `data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`
              : `event: error\ndata: ${JSON.stringify({ type: 'error', error })}\n\n`)
          }
        }
        return res.end()
      }

      const localAdmissionChanged = ['credential_blocked', 'quota_exhausted', 'vm_stopped', 'siwc_mode_changed', 'model_effort_unavailable', 'model_persistent_unavailable', 'model_fast_unavailable', 'model_ultrafast_unavailable'].includes(
        result?.body?.error?.code,
      )
      const canSwitch = lastAudioRejection
        ? audioFailure.failoverable && !activeCommitted && !result.committed
        : localAdmissionChanged || overloadBeforeDelivery || isCodexFailoverError(result)
      if (useSiwcWs && unsentSiwcHandshake(result) && !egressFailover && !policyRefusal && !staleFeedback &&
          !activeCommitted && !hopEmitted && !res.headersSent && clientFirstWriteMs == null && !conversionError &&
          !logBag.attempt_count && !preCheck.pin && !isToolContinuation && !boundAudio && !retryRoute &&
          !effectiveIdentity?.parentSessionId && !converted.body.conversation &&
          !input.some((item) => boundFile(item) || item?.type === 'item_reference' ||
            (Array.isArray(item?.content) && item.content.some(boundFile))) &&
          switches < failoverBudget.maxSwitches && attempts < failoverBudget.maxAttempts &&
          !gone.signal.aborted && Date.now() < siwcDeadline && activePoolId) {
        excludedNodeKeys.add(formatNodeKey('codex_vm', vm.id))
        const alternates = handshakeAlternates({
          slots: scopedSpeedSlots(), projectRoot, siwc, failedExits, owner: siwcAttemptOwner,
          allowedNodeKeys: baseAcquireParams.allowedNodeKeys, excludeNodes: retryExclusions(),
          body: converted.body, speedTier, reasoning, groupId,
        })
        egressFailover = { attempted: alternates.length > 0, outcome: 'no_alternate' }
        logBag.failure_diagnostics.egressFailover = egressFailover
        if (alternates.length) {
          siwcFailover = {
            result, vmId: vm.id, attemptCount: 0, diagnostics: logBag.failure_diagnostics,
            usageAccountId: logBag.usage_account_id,
          }
          if (siwcAttemptOwner) overloadedOwners.push(siwcAttemptOwner)
          const sw = await switchCodexNode(failureReport, alternates)
          if (sw.ok) continue
          if (sw.aborted || sw.fatalErr) return finishSwitch(sw)
          break
        }
      }
      if (!policyRefusal && !result?.siwcReconnect && upstreamSentOf(result) !== 'unknown' && canSwitch) {
        const sw = await switchCodexNode(failureReport)
        if (sw.ok) continue
        if (sw.aborted || sw.fatalErr) return finishSwitch(sw)
        if (retryRoute && !logBag.attempt_count && localAdmissionChanged) return rejectUnavailableRetry()
        break
      }

      await releaseActiveLeaseNow(failedLease(failureReport))
      break
    }
  } finally {
    kernelLease?.()
    if (activeLeaseId) {
      await releaseActiveLeaseNow({
        outcome: gone.signal.aborted ? 'aborted' : activeCommitted ? 'ok' : 'error',
      })
    }
    gone.settle()
  }

  if (siwcFailover && siwcFailover.attemptCount === logBag.attempt_count) {
    last = siwcFailover.result
    logBag.vm_id = siwcFailover.vmId
    if (Object.hasOwn(siwcFailover, 'usageAccountId')) logBag.usage_account_id = siwcFailover.usageAccountId
    logBag.failure_diagnostics = siwcFailover.diagnostics
  }
  if (last && !last.ok && !gone.signal.aborted && !lastAudioRejection && (logBag.via !== 'codex-siwc' || siwcProviderStatus(last) != null)) {
    recordFinal400?.(last)
  }
  stats.errors++
  logBag.error_code = last?.body?.error?.code || 'codex_upstream'
  logBag.error_message ||= last?.body?.error?.message || ''
  logBag.final_state = last?.terminalState || 'error'
  logBag.upstream_status = logBag.via === 'codex-siwc' ? siwcProviderStatus(last) : last?.status || 0
  const retryHint = last?.headers?.['retry-after'] ?? last?.headers?.['Retry-After']
  if (retryHint != null && ((logBag.via === 'codex-siwc' && siwcProviderStatus(last) != null) ||
      (codexUpstreamOverload(last) && retryAfterSeconds(retryHint) != null))) {
    res.setHeader?.('retry-after', String(retryHint))
  }
  if (last?.status === 503 && logBag.error_code === 'no_capacity' && !preCheck.pin) {
    return replyNoCapacity(res, json, retryAfterSeconds(last.headers?.['retry-after']))
  }
  return json(res, last?.status || 502, last?.body || { error: { type: 'api_error', code: 'codex_upstream' } })
}

/** No seat was admitted and nothing ran: say which gate stopped the request. */
function rejectCodexAdmission({ res, json, stats, logBag, picked, model }) {
  stats.errors++
  const { error, code, param, message } = picked
  logBag.error_code = error || code || 'no_codex_vm'
  const persistent = code === 'persistent_catalog_unavailable' || code === 'model_persistent_unavailable'
  if (persistent || param === 'service_tier' || code === 'model_disabled' || code === 'siwc_catalog_unavailable') {
    if (!persistent) logBag.via = 'codex-siwc'
    Object.assign(logBag, { final_state: 'rejected', upstream_status: null, error_message: message })
    const unavailable = code === 'persistent_catalog_unavailable' || code === 'siwc_catalog_unavailable'
    return json(res, unavailable ? 503 : 400, { error: picked })
  }

  const reply = (status, type, code, message, fields) => json(res, status, { error: { type, code, message, ...fields } })
  switch (error) {
    case 'credential_blocked':
      return json(res, 503, blockedCodexResult().body)
    case 'siwc_refresh_pending':
      return reply(503, 'api_error', error, 'SIWC 等待可续期的时间。')
    case 'vm_stopped':
      return reply(409, 'api_error', error, '槽位已停止。')
    case 'siwc_unsupported_capability':
    case 'siwc_reauth_required': {
      const auth = error === 'siwc_reauth_required'
      return reply(auth ? 401 : 400, auth ? 'authentication_error' : 'invalid_request_error', error,
        message || '请重新绑定 SIWC，或手动切回普通 Codex。', param ? { param } : undefined)
    }
    case 'platform_mismatch':
      return reply(400, 'invalid_request_error', error, `vm '${picked.pin}' is not a GPT slot`)
    case 'key_group_mismatch':
      return reply(403, 'permission_error', error, '此密钥不能调用 openai')
    case 'vm_pool_unavailable':
      return reply(403, 'permission_error', error, message || '账号池不可用')
    case 'model_not_allowed':
      return reply(400, 'invalid_request_error', error, `model '${model || ''}' is not allowed on any GPT slot`, { param: 'model' })
    case 'response_not_portable':
      return reply(409, 'invalid_request_error', error,
        'previous_response_id 所在的 GPT 账号已不可用；该响应无法在其他账号继续，请携带完整上下文重新发起')
    case 'capacity_unavailable':
    case 'session_window_full':
    case 'pool_wait_queue_full':
    case 'pool_resting': {
      // A full queue may have no deadline. Always advertise at least one second.
      const seconds = Math.ceil((Number(picked.retryAt) - Date.now()) / 1000)
      if (!res.headersSent) res.setHeader?.('retry-after', String(Math.max(1, seconds || 1)))
      const fields = { details: { reason: error } }
      return error === 'pool_resting'
        ? reply(503, 'api_error', ErrorCode.POOL_UNAVAILABLE, CLIENT_POOL_UNAVAILABLE_MESSAGE, fields)
        : reply(429, 'rate_limit_error', 'pool_overloaded', CLIENT_POOL_BUSY_MESSAGE, fields)
    }
    case 'quota_exhausted':
      return reply(503, 'api_error', error, 'OpenAI 号池额度已耗尽')
    default:
      return reply(503, 'api_error', error || 'no_codex_vm', 'no Codex kernel VM is configured')
  }
}

// Codex web search (`web.run`) is a plain JSON POST to `{base_url}/alpha/search`. Responses-Lite
// models (gpt-6.1-sol, gpt-6-astra) have no hosted web_search tool, and the CLI fails the whole
// turn on a non-2xx answer, so a missing route breaks every turn that searches.
const CODEX_SEARCH_TIMEOUT_MS = 120000
const CODEX_SEARCH_DROP_FIELDS = Object.freeze(['prompt_cache_key', 'prompt_cache_retention', 'store'])
const CODEX_OBS_MAX_CONCURRENCY = 10_000
const CODEX_OBS_SLOT_TTL_SEC = 300

function beginCodexHopObservability(vmId) {
  const concurrency = getCacheRuntime()?.concurrency
  if (!concurrency) return () => {}
  const scope = 'codex:' + vmId
  const requestId = crypto.randomUUID()
  const acquired = concurrency.acquire(scope, requestId, CODEX_OBS_MAX_CONCURRENCY, CODEX_OBS_SLOT_TTL_SEC).catch(() => false)
  void concurrency.recordRpmObservation('codex', vmId).catch(() => {})
  return () => {
    void acquired.then((ok) => ok && concurrency.release(scope, requestId)).catch(() => {})
  }
}

const persistentSessions = new Map()
const searchRefreshes = new Map()

function searchCredentials(projectRoot, vm) {
  const first = readCodexAccounts(projectRoot, vm.id)[0] || {}
  return {
    first,
    access: String(first.access_token || vm.codex?.access_token || '').trim(),
    refresh: String(first.refresh_token || vm.codex?.refresh_token || '').trim(),
    accountId: String(first.chatgpt_account_id || vm.codex?.chatgpt_account_id || '').trim(),
  }
}

function summarizeCodexOAuthSlot(vm, projectRoot, routing) {
  const summary = summarizeVm(vm, projectRoot, routing)
  if (!isCodexVm(vm)) return summary
  const { first, access, refresh } = searchCredentials(projectRoot, vm)
  return {
    ...summary,
    has_token: !!(access || refresh),
    has_refresh: !!refresh,
    expires_at: summary.codex_access_expires_at,
    auth_block: openaiAuthBlock(vm, first),
    // Keep the SIWC slot stop gate without applying its separate credential status.
    codex_siwc: summary.codex_siwc?.enabled ? { enabled: true } : null,
  }
}

function hasCodexOAuthCredential(slot, now) {
  return slot.has_token && (slot.has_refresh || !slot.expires_at || slot.expires_at > now)
}

function refreshSearchAccess(projectRoot, vm, usedAccess, { proxyUrl, fetchImpl, refresh, auth, userAgent }) {
  if (!isOpenaiCredentialCurrent(auth)) return null
  const now = searchCredentials(projectRoot, vm)
  if (now.access && now.access !== usedAccess) return { access: now.access, auth }
  if (!now.refresh) return null
  let pending = searchRefreshes.get(vm.id)
  if (!pending) {
    pending = withCredentialRefreshLock('codex:' + vm.id, async () => {
      if (!isOpenaiCredentialCurrent(auth)) return null
      const tok = await refresh({ refreshToken: now.refresh, proxyUrl, fetchImpl, userAgent })
      if (!tok?.ok || !tok.access_token) {
        recordOpenaiAuthResult(auth, {
          status: tok?.status,
          source: 'oauth_refresh',
          error: tok?.error,
          message: 'GPT OAuth 刷新失败，请重新导入凭据',
        })
        return isCodexGrantDead({ status: tok?.status, error_code: tok?.error }) ? { grantDead: true } : null
      }
      if (!isOpenaiCredentialCurrent(auth)) return null
      upsertCodexAccount(projectRoot, vm.id, {
        access_token: tok.access_token,
        refresh_token: tok.refresh_token || now.refresh,
        id_token: tok.id_token || now.first.id_token,
        expires_at: tok.expires_at || now.first.expires_at,
      })
      return { access: tok.access_token, auth: captureOpenaiAuth(projectRoot, vm.id) }
    }).finally(() => searchRefreshes.delete(vm.id))
    searchRefreshes.set(vm.id, pending)
  }
  return pending
}

function plainHeaders(headers) {
  if (typeof headers?.entries === 'function') return Object.fromEntries(headers.entries())
  return { ...(headers || {}) }
}

async function postCodexJson({
  singleAttempt = false,
  url,
  timeoutMs,
  projectRoot,
  vm,
  body,
  turnMetadata,
  extraHeaders = {},
  fetchImpl,
  refresh = refreshCodexAccessToken,
  routing = {},
  userAgent,
}) {
  const blocked = liveCodexAdmissionBlock(projectRoot, vm.id, routing, true)
  if (blocked) {
    const result = blockedCodexResult(blocked)
    return { ...result, text: JSON.stringify(result.body), headers: {} }
  }
  const proxyUrl = hostProxyUrlForVm(vm)
  if (!fetchImpl && !proxyUrl && !isLocalEgressProxy(vm.proxy)) return { status: 0, error: 'proxy_required' }
  const doFetch = fetchImpl || makeProxyFetch(proxyUrl, timeoutMs, { maxMs: timeoutMs })
  const creds = searchCredentials(projectRoot, vm)
  // The upstream checks that originator matches the User-Agent prefix, so a panel override
  // brings its own originator/version; a User-Agent without a product token keeps the defaults.
  const custom = userAgent ? codexIdentityFromUserAgent(userAgent) : null
  let auth = captureOpenaiAuth(projectRoot, vm.id, creds.first)
  const source = url === CODEX_SEARCH_URL ? 'search' : 'images'
  const send = async (access, recovering = false) => {
    const blocked = liveCodexAdmissionBlock(projectRoot, vm.id, routing, true)
    if (blocked && !(recovering && blocked.error === 'credential_blocked')) {
      const result = blockedCodexResult(blocked)
      return { ...result, text: JSON.stringify(result.body), headers: {}, auth: auth && { ...auth } }
    }
    // Same identity as the slot's kernel; the backend wants originator, User-Agent and version to agree.
    const headers = {
      authorization: `Bearer ${access}`,
      'content-type': 'application/json',
      accept: 'application/json',
      originator: custom?.originator || CODEX_CATALOG_ORIGINATOR,
      'user-agent': userAgent || CODEX_USER_AGENT,
      version: custom?.version || CODEX_APP_VERSION,
    }
    if (creds.accountId) headers['chatgpt-account-id'] = creds.accountId
    if (turnMetadata) headers['x-codex-turn-metadata'] = turnMetadata
    Object.assign(headers, extraHeaders)
    try {
      const res = await doFetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
      const status = Number(res?.status) || 0
      if (status === 401) {
        recordOpenaiAuthResult(auth, { status, source, message: '模型请求认证失败（401），已停止分配' })
      }
      const text = await res.text()
      const payload = parseJson(text)
      if (status >= 200 && status < 300 && payload && typeof payload === 'object') {
        recordOpenaiAuthResult(auth, { status, source, authenticated: true })
      }
      return {
        status,
        text,
        headers: plainHeaders(res?.headers),
        auth: auth && { ...auth },
        accountId: creds.accountId,
      }
    } catch (e) {
      return { status: 0, error: /abort/i.test(`${e?.name} ${e?.message}`) ? 'upstream_timeout' : 'upstream_transport' }
    }
  }
  if (!creds.access && !creds.refresh) return { status: 0, error: 'no_oauth_token' }
  let out = creds.access ? await send(creds.access) : { status: 401 }
  if (singleAttempt) return out
  const failure = classifyCodexFailure({ status: out.status, body: parseJson(out.text), error: out.error })
  if ((out.status === 401 || out.status === 403) && !failure?.grantDead && !failure?.organizationDisabled && !failure?.refusal && !failure?.proxyEdgeForbidden) {
    const recovered = await refreshSearchAccess(projectRoot, vm, creds.access, { proxyUrl, fetchImpl, refresh, auth, userAgent })
    if (recovered?.grantDead) return { ...out, grantDead: true }
    if (recovered?.access && isOpenaiAuthCurrent(recovered.auth)) {
      auth = { ...recovered.auth }
      out = await send(recovered.access, true)
    }
  }
  return out
}

function postCodexSearch(args) {
  return postCodexJson({ ...args, url: CODEX_SEARCH_URL, timeoutMs: CODEX_SEARCH_TIMEOUT_MS })
}

async function trySharedCodexAccountOp({
  projectRoot,
  vm,
  op,
  body,
  headers = {},
  timeoutMs,
  routing = {},
  ops = {},
  signal,
}) {
  const hasExplicitDirectSeam = Boolean(ops.fetchImpl || ops.postCodexSearch || ops.postCodexJson || ops.refresh)
  const hasExplicitSharedSeam = Boolean(ops.callCodexAccountOp || ops.ensureCodexKernel || ops.upsertSharedCodexAccount)
  if (hasExplicitDirectSeam && !hasExplicitSharedSeam) return null
  if (!hasExplicitSharedSeam && getCodexKernelMode() !== 'shared') return null
  const localExit = isLocalEgressProxy(vm?.proxy)
  const slotProxyUrl = localExit && !vmNodeId(vm) ? '' : hostProxyUrlForVm(vm)
  if (!hasExplicitSharedSeam && !slotProxyUrl && !localExit) return null
  const codexIdentity = resolveCodexSlotIdentity(projectRoot, vm)
  const ensureFn = ops.ensureCodexKernel || ensureCodexKernel
  const ready = await ensureFn(execFor(projectRoot, vm), {
    projectRoot,
    routing,
    proxyUrl: slotProxyUrl,
    proxyRequired: !localExit || !!slotProxyUrl,
    codexIdentity,
  })
  if (!ready?.ok || ready.mode !== 'shared' || !(Number(ready.envGeneration) >= 1) || !ready.socketPath) {
    return null
  }
  if (signal?.aborted) return null
  const opFn = ops.callCodexAccountOp || callCodexAccountOp
  const target = {
    mode: 'shared',
    socketPath: ready.socketPath,
    tokenPath: ready.tokenPath,
    token: ready.token,
  }
  const ref = ready.accountRef || vm.id
  let envGeneration = Number(ready.envGeneration)
  const callOnce = (gen) =>
    opFn(target, ref, op, body, {
      env_generation: gen,
      headers,
      timeoutMs,
      signal,
    })
  let opRes = await callOnce(envGeneration)
  if (
    !opRes.ok &&
    Number(opRes.status) === 409 &&
    String(opRes.code || opRes.body?.error?.code || '') === 'account_generation_mismatch' &&
    String(opRes.upstreamSent || '') === '0' &&
    !signal?.aborted
  ) {
    const upsertFn = ops.upsertSharedCodexAccount || upsertSharedCodexAccount
    const synced = await upsertFn(vm, {
      projectRoot,
      routing,
      proxyUrl: slotProxyUrl,
      proxyRequired: !localExit || !!slotProxyUrl,
      codexIdentity,
      force: true,
    })
    if (signal?.aborted) return null
    if (synced?.ok && Number(synced.envGeneration) >= 1) {
      envGeneration = Number(synced.envGeneration)
      opRes = await callOnce(envGeneration)
    }
  }
  const creds = searchCredentials(projectRoot, vm)
  const text = Buffer.isBuffer(opRes.rawBody)
    ? opRes.rawBody.toString('utf8')
    : typeof opRes.body === 'string'
      ? opRes.body
      : opRes.body != null
        ? JSON.stringify(opRes.body)
        : ''
  const reauth =
    opRes.reauthRequired === true ||
    (Number(opRes.status) === 401 && String(opRes.code || opRes.body?.error?.code || '') === 'reauth_required')
  return {
    status: Number(opRes.status) || 0,
    text,
    headers: plainHeaders(opRes.headers),
    accountId: creds.accountId,
    ...(opRes.upstreamSent ? { upstreamSent: opRes.upstreamSent } : {}),
    ...(reauth ? { grantDead: true, error: 'oauth_revoked' } : {}),
    ...(!opRes.ok && !opRes.status ? { error: opRes.code || 'upstream_transport' } : {}),
  }
}

function isSearchFailover(out) {
  const status = Number(out?.status) || 0
  return status === 0 || status === 401 || status === 402 || status === 403 || status === 429 || status >= 500
}

export function parkCodexGrantDeadIfHit(projectRoot, vmId, last) {
  const body = last?.body || parseJson(last?.text)
  const status = Number(last?.status) || 0
  const cls = classifyCodexFailure({ ok: status < 400, status, body, error: last?.error, grantDead: last?.grantDead })
  if (last?.auth && !isOpenaiCredentialCurrent(last.auth)) return cls
  const reason = body?.error?.message || body?.error?.code || null
  if (cls?.grantDead) {
    persistCodexCredentialState(projectRoot, vmId, { error: 'oauth_revoked' })
    markCodexGrantDead(projectRoot, vmId, { description: reason, status })
  } else if (cls?.organizationDisabled) {
    markUnschedulable(projectRoot, vmId, 'organization_disabled', { message: reason, upstream: status })
  }
  return cls
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function reportedModel(payload) {
  const model = payload?.response?.model || payload?.model
  return typeof model === 'string' && model.trim() ? model.trim() : null
}

/**
 * POST /v1/alpha/search for Codex web search. Not inference: no session window, sticky bind
 * or latency report, but the call holds a seat on the slot it runs on. Auth/quota/rate-limit
 * failures move to the next GPT slot; anything else is the backend's answer, passed through.
 */
export async function handleCodexSearch({
  req,
  res,
  body,
  logBag,
  stats,
  json,
  routing = {},
  projectRoot,
  ops = {},
  keyScope = null,
  ownerScope = null,
  poolAccess = null,
  originPoolId = null,
  schedulerRuntime = null,
  recordFinal400 = null,
}) {
  logBag.via = 'codex-search'
  const reject = (status, type, code, message) => {
    stats.errors++
    logBag.error_code = code
    logBag.error_message = message
    return json(res, status, { error: { type, code, message } })
  }
  const codex = normalizeCodexRouting(routing.codex)
  if (!codex.enabled) return reject(400, 'invalid_request_error', 'codex_disabled', 'Codex routing is disabled')
  const restriction = restrictCodexClient(req.headers, body, { codex }, 'openai.search')
  if (!restriction.ok) return reject(403, 'permission_error', restriction.code, restriction.message)
  if (!body || typeof body !== 'object' || typeof body.model !== 'string' || !body.model.trim()) {
    return reject(400, 'invalid_request_error', 'model_required', 'model is required')
  }
  const preCheck = validateCodexPreconditions({
    projectRoot,
    req,
    keyScope,
    ownerScope,
    pinVmId: undefined,
    protocol: 'openai.search',
    model: body.model,
    res,
    json,
    stats,
    logBag,
  })
  if (!preCheck.ok) return preCheck.response
  if (preCheck.pin) {
    const block = liveCodexAdmissionBlock(projectRoot, preCheck.pin, routing, true)
    if (block) return rejectCodexAdmission({ res, json, stats, logBag, picked: block, model: body.model })
  }

  const rt = schedulerRuntime || req?._schedulerRuntime || null
  if (!rt) {
    return respondCodexSchedulerError({
      res,
      json,
      stats,
      logBag,
      err: new SchedulerUnavailableError('Rust scheduler runtime is unavailable for Codex search', {
        reason: 'runtime_missing',
      }),
    })
  }

  const outbound = { ...body }
  for (const key of CODEX_SEARCH_DROP_FIELDS) delete outbound[key]
  const turnMetadata = headerString(req.headers, 'x-codex-turn-metadata')
  const redactionState = await ensureRedaction(routing, { projectRoot })
  const redaction = redactionState.enabled
    ? {
        maxBodyBytes: redactionState.maxBodyBytes,
        principal: req.apiKeyRecord?.id || (req.apiKeyKind === 'master' ? 'master' : ''),
        session: String(req.headers?.['x-session-id'] || ''),
      }
    : null
  if (redaction) Object.assign(outbound, await maskJson(outbound, redaction))

  const post = ops.postCodexSearch || postCodexSearch
  const effectivePoolAccess = poolAccess || req?._poolAccess || null
  const isSearchManagedPool = Boolean(effectivePoolAccess && effectivePoolAccess.legacy === false)
  const baseAcquireParams = jsonAcquireParams({
    req, originPoolId, effectivePoolAccess, preCheck, protocol: 'openai.search', model: outbound.model,
  })
  logBag.scheduler_session_id = baseAcquireParams.sessionId

  const excludedNodeKeys = new Set(
    listVms(projectRoot)
      .filter(isCodexVm)
      .filter((item) => liveCodexAdmissionBlock(projectRoot, item.id, routing, true) ||
        !vmMatchesOwnerScope(item, preCheck.owner) || (!isSearchManagedPool && !keyAllowsVm(preCheck.scope, item)))
      .map((item) => formatNodeKey('codex_vm', item.id)),
  )
  return runCodexJson({
    req, res, json, stats, logBag, reject, projectRoot, routing, ops, codex, preCheck, rt,
    baseAcquireParams, excludedNodeKeys, recordFinal400, redaction, post, turnMetadata, outbound,
  })
}

const CODEX_IMAGES_TIMEOUT_MS = 600000
const CODEX_IMAGES_URLS = Object.freeze({
  generations: CODEX_IMAGE_GENERATIONS_URL,
  edits: CODEX_IMAGE_EDITS_URL,
})

function isFreePlanSlot(projectRoot, vm) {
  const plan = vm?.codex?.plan_type || readCodexAccounts(projectRoot, vm.id)[0]?.chatgpt_plan_type || ''
  return String(plan).trim().toLowerCase() === 'free'
}

export async function handleCodexImages({
  req,
  res,
  kind,
  body,
  logBag,
  stats,
  json,
  routing = {},
  projectRoot,
  ops = {},
  keyScope = null,
  ownerScope = null,
  poolAccess = null,
  originPoolId = null,
  schedulerRuntime = null,
  recordFinal400 = null,
}) {
  logBag.via = 'codex-images'
  const reject = (status, type, code, message) => {
    stats.errors++
    logBag.error_code = code
    return json(res, status, { error: { type, code, message } })
  }
  const codex = normalizeCodexRouting(routing.codex)
  if (!codex.enabled) return reject(400, 'invalid_request_error', 'codex_disabled', 'Codex routing is disabled')
  const restriction = restrictCodexClient(req.headers, body, { codex }, 'openai.images')
  if (!restriction.ok) return reject(403, 'permission_error', restriction.code, restriction.message)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return reject(400, 'invalid_request_error', 'invalid_request', 'Images request body must be a JSON object')
  }
  const source = typeof body.model === 'string' ? body.model.trim() : ''
  const { target: model, error } = source ? resolveImageRequest(req, source) : { target: source }
  if (error) return reject(400, error.type, error.code, error.message)
  if (model) logBag.image_model = canonicalImageToolModel(model) || model
  const preCheck = validateCodexPreconditions({
    projectRoot,
    req,
    keyScope,
    ownerScope,
    pinVmId: undefined,
    protocol: 'openai.images',
    model,
    res,
    json,
    stats,
    logBag,
  })
  if (!preCheck.ok) return preCheck.response

  const effectivePoolAccess = poolAccess || req?._poolAccess || null
  const isImageManagedPool = Boolean(effectivePoolAccess && effectivePoolAccess.legacy === false)
  const hasFallbackPool = Boolean(isImageManagedPool && effectivePoolAccess?.effectivePool?.fallback_pool_id)
  const excludedNodeKeys = new Set()
  let hasPaidSlot = false
  let hasFreeSlot = false
  for (const item of listVms(projectRoot)) {
    if (!isCodexVm(item)) continue
    if (preCheck.pin && item.id !== preCheck.pin) continue
    if (preCheck.owner && !vmMatchesOwnerScope(item, preCheck.owner)) continue
    const inOriginScope = keyAllowsVm(preCheck.scope, item)
    if (isFreePlanSlot(projectRoot, getVm(projectRoot, item.id) || item)) {
      // Exclude Free-plan slots globally across origin and any Stage 4 fallback pools.
      excludedNodeKeys.add(formatNodeKey('codex_vm', item.id))
      if (inOriginScope) hasFreeSlot = true
      continue
    }
    if (inOriginScope) hasPaidSlot = true
    const block = liveCodexAdmissionBlock(projectRoot, item.id, routing, true)
    if (!block) continue
    if (preCheck.pin) return rejectCodexAdmission({ res, json, stats, logBag, picked: block, model })
    excludedNodeKeys.add(formatNodeKey('codex_vm', item.id))
  }
  if (!hasPaidSlot && hasFreeSlot && (preCheck.pin || !hasFallbackPool)) {
    return reject(
      403,
      'permission_error',
      'image_generation_unavailable',
      'Image generation is not available on Free-plan GPT slots',
    )
  }

  const rt = schedulerRuntime || req?._schedulerRuntime || null
  if (!rt) {
    return respondCodexSchedulerError({
      res,
      json,
      stats,
      logBag,
      err: new SchedulerUnavailableError('Rust scheduler runtime is unavailable for Codex images', {
        reason: 'runtime_missing',
      }),
    })
  }

  const turnMetadata = headerString(req.headers, 'x-codex-turn-metadata')
  const imageTurnId = headerString(req.headers, 'x-codex-image-turn-id')
  const extraHeaders = imageTurnId ? { 'x-codex-image-turn-id': imageTurnId } : {}
  const redactionState = await ensureRedaction(routing, { projectRoot })
  const redaction = redactionState.enabled
    ? {
        maxBodyBytes: redactionState.maxBodyBytes,
        principal: req.apiKeyRecord?.id || (req.apiKeyKind === 'master' ? 'master' : ''),
        session: String(req.headers?.['x-session-id'] || ''),
      }
    : null
  const mappedBody = model === source ? body : { ...body, model }
  const outboundBody = redaction ? await maskJson(mappedBody, redaction) : mappedBody
  const post = ops.postCodexJson || postCodexJson

  const baseAcquireParams = jsonAcquireParams({
    req, originPoolId, effectivePoolAccess, preCheck, protocol: 'openai.images', model, imageTurnId,
  })
  logBag.scheduler_session_id = baseAcquireParams.sessionId
  return runCodexJson({
    req, res, json, stats, logBag, reject, projectRoot, routing, ops, codex, preCheck, rt,
    baseAcquireParams, excludedNodeKeys, recordFinal400, redaction, post, turnMetadata,
    outbound: outboundBody, kind, extraHeaders,
  })
}

function jsonAcquireParams({ req, originPoolId, effectivePoolAccess, preCheck, protocol, model, imageTurnId }) {
  return {
    requestId: crypto.randomUUID(),
    originPoolId:
      originPoolId ||
      effectivePoolAccess?.originPool?.id ||
      effectivePoolAccess?.effectivePool?.id ||
      preCheck.scope?.vm_pool_id ||
      VIRTUAL_POOL_IDS.codex,
    apiKeyRecord: req.apiKeyRecord || null,
    apiKeyKind: req.apiKeyKind || null,
    poolAccess: effectivePoolAccess,
    ownerScope: preCheck.owner,
    allowedNodeKeys:
      effectivePoolAccess?.legacy !== false && Array.isArray(preCheck.scope?.allowed_vms) && preCheck.scope.allowed_vms.length > 0
        ? preCheck.scope.allowed_vms.map((id) => formatNodeKey('codex_vm', id))
        : undefined,
    nodeTypes: ['codex_vm'],
    model,
    pinNodeKey: preCheck.pin ? formatNodeKey('codex_vm', preCheck.pin) : null,
    isAdminDiagnostic: Boolean(preCheck.pin),
    modelFamily: 'openai',
    protocol,
    sessionId: imageTurnId ? deterministicUuidFromSeed(`codex-image-turn:${imageTurnId}`) : crypto.randomUUID(),
    isEphemeralProbe: !imageTurnId,
    noQueue: !queueAllowedByHeaders(req.headers),
  }
}

// Search and images have separate admission rules. Once admitted, the
// scheduler transfers ownership of one lease at a time to this loop.
async function runCodexJson({
  req, res, json, stats, logBag, reject, projectRoot, routing, ops, codex, preCheck, rt,
  baseAcquireParams, excludedNodeKeys, recordFinal400, redaction, post, turnMetadata,
  outbound, kind, extraHeaders,
}) {
  const { protocol } = baseAcquireParams
  const search = protocol === 'openai.search'
  const operation = search ? 'search' : 'images'
  const timeoutMs = search ? CODEX_SEARCH_TIMEOUT_MS : CODEX_IMAGES_TIMEOUT_MS
  const op = search ? 'search' : kind === 'edits' ? 'images_edit' : 'images_generate'
  const gone = clientGoneSignal(req, res)
  let activeLeaseId = null
  let activeVmId = null
  let last = null
  let payload
  let attempts = 0
  // A pinned image diagnostic must not turn a single test into multiple charged generations.
  const maxSwitches = !search && preCheck.pin ? 0 : codexFailoverBudget(routing).maxSwitches

  const releaseActiveLeaseNow = async (payload) => {
    const lid = activeLeaseId
    activeLeaseId = null
    if (!lid) return
    try {
      await rt.releaseLease(lid, payload)
    } catch {}
  }

  const switchLease = async (failure) => {
    const prev = activeLeaseId
    activeLeaseId = null
    const next = await rt.switchNode(
      {
        release_lease_id: prev,
        failure,
        next_attempt: { ...baseAcquireParams, attemptNo: attempts + 1, excludeNodes: [...excludedNodeKeys] },
      },
      { signal: gone.signal },
    )
    activeLeaseId = next.lease_id
    activeVmId = String(next.selected_node?.node_id || '')
  }

  const cancelled = () => {
    if (!gone.signal.aborted) return false
    logBag.final_state = 'cancelled'
    return true
  }

  try {
    if (cancelled()) return
    let acquired
    try {
      acquired = await rt.acquireNode(
        { ...baseAcquireParams, attemptNo: 1, excludeNodes: [...excludedNodeKeys] },
        { signal: gone.signal },
      )
    } catch (err) {
      if (isAbortErr(err, gone.signal)) {
        logBag.final_state = 'cancelled'
        return
      }
      if (search && (err.code === 'pool_exhausted' || err.code === 'pool_unavailable')) {
        return reject(503, 'api_error', 'no_codex_vm', '没有可调度的 Codex 搜索槽位，请检查普通 Codex 凭据和调度设置。')
      }
      return respondCodexSchedulerError({ res, json, stats, logBag, err })
    }
    activeLeaseId = acquired.lease_id
    activeVmId = String(acquired.selected_node?.node_id || '')

    for (;;) {
      // The scheduler can resolve after close even when it received the signal.
      // Keep the new lease owned until finally releases it.
      if (cancelled()) return
      const vm = getVm(projectRoot, activeVmId)
      excludedNodeKeys.add(formatNodeKey('codex_vm', activeVmId))
      if (!vm || !isCodexVm(vm)) {
        try {
          await switchLease({ http_status: 503, error_class: 'server5xx', error_signature: 'codex_vm_missing' })
          continue
        } catch (err) {
          if (isAbortErr(err, gone.signal)) {
            logBag.final_state = 'cancelled'
            return
          }
          if (err instanceof SchedulerUnavailableError || err?.code === 'scheduler_unavailable') {
            return respondCodexSchedulerError({ res, json, stats, logBag, err })
          }
          if (last) break
          return respondCodexSchedulerError({ res, json, stats, logBag, err })
        }
      }

      if (!attempts) {
        stats.requests++
        stats.by_route[protocol] = (stats.by_route[protocol] || 0) + 1
      }
      attempts += 1
      logBag.vm_id = vm.id
      logBag.account_id = vm.id
      logBag.attempt_count = attempts
      const releaseObservation = beginCodexHopObservability(vm.id)
      try {
        const shared = await trySharedCodexAccountOp({
          projectRoot,
          vm,
          op,
          body: outbound,
          headers: { ...(turnMetadata ? { 'x-codex-turn-metadata': turnMetadata } : {}), ...extraHeaders },
          timeoutMs,
          routing,
          ops,
          signal: gone.signal,
        })
        if (!shared && cancelled()) return
        last =
          shared ||
          (await post({
            ...(!search && {
              url: CODEX_IMAGES_URLS[kind] || CODEX_IMAGE_GENERATIONS_URL,
              singleAttempt: Boolean(preCheck.pin),
              timeoutMs,
              routing,
              extraHeaders,
            }),
            projectRoot,
            vm,
            body: outbound,
            turnMetadata,
            fetchImpl: ops.fetchImpl,
            refresh: ops.refresh,
            userAgent: codexUserAgentOverride(routing) || undefined,
          }))
      } catch (err) {
        if (cancelled()) return
        throw err
      } finally {
        releaseObservation()
      }
      logBag.usage_account_id = openaiUsageAccountId(last.accountId)
      logBag.upstream_status = last.status || null
      payload = parseJson(last.text)
      const hopResult = {
        ok: last.status >= 200 && last.status < 300,
        status: last.status,
        headers: last.headers || {},
        body: payload,
        error: last.error,
        grantDead: last.grantDead,
        ...(last.upstreamSent ? { upstreamSent: last.upstreamSent } : {}),
      }
      logBag.sent_model = outbound.model || null
      if (!search) logBag.upstream_model = logBag.sent_model
      logBag.upstream_response_model = reportedModel(payload) || (!search && reportedModel(payload?.data?.[0])) || null
      ingestCodexHop(projectRoot, vm.id, hopResult, codex.quota, last.auth)
      const hold = codexFailureHold(hopResult)
      if (hold && codexQuotaFailure(hopResult) === 'rate_limited') holdOpenAIAccount(vm.id, hold)
      parkCodexGrantDeadIfHit(projectRoot, vm.id, last)

      if (upstreamSentOf(hopResult) === 'unknown') {
        const unknownReport = buildCodexFailureReport(hopResult, {
          allow402Failover: true,
          failoverAny5xx: true,
        })
        await releaseActiveLeaseNow({
          outcome: unknownReport.error_class === 'timeout' ? 'timeout' : 'error',
          http_status: unknownReport.http_status || undefined,
          error_class: unknownReport.error_class,
          error_signature: unknownReport.error_signature,
          error_message: unknownReport.error_message,
        })
        break
      }

      if (!isSearchFailover(last)) {
        await rt.commitLease(activeLeaseId).catch(() => {})
        await releaseActiveLeaseNow({ outcome: 'ok', http_status: last.status || 200 })
        break
      }

      if (cancelled()) return
      const failureReport = buildCodexFailureReport({
        status: last.status,
        body: payload,
        headers: last.headers,
        error: last.error,
        grantDead: last.grantDead,
      })
      if (attempts > maxSwitches) {
        await releaseActiveLeaseNow(failedLease(failureReport))
        break
      }

      try {
        await switchLease(failureReport)
      } catch (switchErr) {
        if (isAbortErr(switchErr, gone.signal)) {
          logBag.final_state = 'cancelled'
          return
        }
        if (
          switchErr instanceof SchedulerUnavailableError ||
          switchErr?.code === 'scheduler_unavailable' ||
          (switchErr instanceof SchedulerApiError && (switchErr.code === 'poison_abort' || switchErr.status === 422))
        ) {
          return respondCodexSchedulerError({ res, json, stats, logBag, err: switchErr })
        }
        break
      }
    }
  } finally {
    if (activeLeaseId) {
      await releaseActiveLeaseNow({ outcome: gone.signal.aborted ? 'aborted' : 'error' })
    }
    gone.settle()
  }

  if (cancelled()) return
  if (!last || !last.status) {
    logBag.final_state = 'upstream_error'
    return reject(502, 'api_error', last?.error || 'upstream_transport', `Codex ${operation} upstream request failed`)
  }
  if (last.status === 400 && !gone.signal.aborted) {
    recordFinal400?.({
      ok: false,
      status: 400,
      upstreamStatus: 400,
      body: payload ?? last.text,
    })
  }
  if (payload === undefined) {
    logBag.final_state = 'upstream_error'
    return reject(
      502,
      'api_error',
      'upstream_invalid_body',
      `Codex ${operation} upstream answered ${last.status} without JSON`,
    )
  }
  logBag.final_state = last.status < 300 ? 'verified' : 'upstream_error'
  if (last.status >= 400) {
    stats.errors++
    logBag.error_code = payload?.error?.code || `upstream_${last.status}`
  } else if (!search && payload?.usage && typeof payload.usage === 'object') {
    logBag.image_usage = payload.usage
  }
  const responseBody = redaction ? await restoreJsonValue(payload, redaction) : payload
  if (last.status === 503 && !preCheck.pin) {
    const retry = retryAfterSeconds(last.headers?.['retry-after']) || 1
    res.setHeader?.('retry-after', String(retry))
    return json(res, 429, responseBody)
  }
  return json(res, last.status, responseBody)
}

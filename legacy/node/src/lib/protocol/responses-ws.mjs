/**
 * Inbound OpenAI Responses WebSocket (`GET /v1/responses` Upgrade).
 * Terminal / cluster upgrades stay on their own handlers.
 *
 * Each `response.create` goes through handleProtocol (auth, scope, schedule,
 * billing, logs). Downstream sees JSON frames, never SSE.
 */
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { Readable } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { inferenceWebsocketEnabled } from './codex-route.mjs'
import { createUtf8ChunkDecoder, createUtf8LineReader } from './sse-framing.mjs'
import { codexTextInput, mergeCompletedResponseItems, recordCompletedResponseItem } from './codex-convert.mjs'
import { SiwcResponsesSocket } from '../transport/siwc-websocket.mjs'
import { codexReasoning } from './codex-persistent.mjs'
import { DEFAULT_MAX_REQUEST_BYTES, inboundBodyLimit } from '../core/config.mjs'
import { keyScopeFromRequest, resolvePoolAccessForKey } from '../admin/key-scope.mjs'
import { isDbOpen } from '../db/database.mjs'
import { ownerScopeFromRequest } from '../admin/resource-owner.mjs'
import { isOfficialClaudeCodeTraffic } from '../identity/crs-persona.mjs'
import {
  CALLER_SESSION_BODY_KEYS,
  CALLER_SESSION_HEADER_KEYS,
  CLIENT_METADATA_SESSION_KEYS,
  CODEX_WINDOW_HEADER_KEY,
} from '../identity/identity-rewrite.mjs'
import { resolveInferenceBackend } from '../pool/api-protocol.mjs'
import { isPoolZeroInjectMode, requestedPoolIdFromHeaders } from './pool-prompt-policy.mjs'
import { detectInboundPlatform } from './platform-detect.mjs'
import {
  clientBlockErrorOf,
  projectCandidateAccounts,
  resolveRiskReposAsync,
  runUnifiedPreDispatch,
} from './unified-pre-dispatch.mjs'
import { CLIENT_OVERLOAD_429_MESSAGE, ErrorType } from '../core/errors.mjs'
import { SchedulerApiError, SchedulerUnavailableError } from '../scheduler/scheduler-runtime.mjs'

export const RESPONSES_WS_QUEUE_LIMIT = 32
export const RESPONSES_WS_REPLAY_MAX_ITEMS = 32
export const RESPONSES_WS_REPLAY_MAX_BYTES = 8 * 1024 * 1024
const LIVE_DEFAULTS_MAX_BYTES = 1024 * 1024

export function isResponsesWsPath(pathname) {
  return pathname === '/v1/responses' || pathname === '/responses'
}

export function isProtocolWarmup(body = {}) {
  return body?.generate === false && body?.store !== true
}

export function responsesWsErrorFrame({
  status = 400,
  type = 'invalid_request_error',
  code,
  message,
  param,
  details,
  requestId,
} = {}) {
  const error = { type, code, message }
  if (param) error.param = param
  if (details && typeof details === 'object' && Object.keys(details).length) {
    error.details = details
  }
  const event = { type: 'error', status, error }
  if (requestId) {
    event.request_id = requestId
    event.headers = { 'x-request-id': requestId, 'x-gateway-request-id': requestId }
  }
  return event
}

const INVALID_FRAME_JSON = Symbol('invalid frame JSON')

function parseFrame(payload) {
  try {
    return JSON.parse(payload)
  } catch {
    return INVALID_FRAME_JSON
  }
}

function frameError(value, type) {
  if (value === INVALID_FRAME_JSON) {
    return responsesWsErrorFrame({ code: 'invalid_json', message: type + ' frame must be valid JSON' })
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return responsesWsErrorFrame({
      code: 'invalid_value',
      message: type + ' frame must be a JSON object',
      param: 'type',
    })
  }
  if (value.type !== type) {
    return responsesWsErrorFrame({
      code: 'invalid_value',
      message: 'unsupported Responses WebSocket message type',
      param: 'type',
    })
  }
  return null
}

export function decodeResponseCreate(payload) {
  return decodeCreateFrame(parseFrame(payload))
}

function decodeCreateFrame(value) {
  const error = frameError(value, 'response.create')
  if (error) return { ok: false, error }
  if (Object.prototype.hasOwnProperty.call(value, 'stream') && value.stream !== true) {
    return {
      ok: false,
      error: responsesWsErrorFrame({
        code: 'invalid_value',
        message: 'Responses WebSocket requests require stream=true',
        param: 'stream',
      }),
    }
  }
  const { type: _type, ...body } = value
  body.stream = true
  return { ok: true, body }
}

export function interruptTargetResponseId(value = {}) {
  const previousId = typeof value.previous_response_id === 'string' ? value.previous_response_id.trim() : ''
  const responseId = typeof value.response_id === 'string' ? value.response_id.trim() : ''
  return previousId || responseId || ''
}

export function decodeResponseInterrupt(payload) {
  const value = typeof payload === 'string' ? parseFrame(payload) : payload
  const error = frameError(value, 'response.interrupt')
  return error ? { ok: false, error } : { ok: true, value }
}

export function parseResponsesWsClientMessage(raw) {
  const value = parseFrame(raw)
  return value?.type === 'response.interrupt' ? { kind: 'interrupt', value } : { kind: 'queue' }
}

export function responseInterruptAcceptedFrame(value = {}) {
  const frame = { type: 'response.interrupt.accepted' }
  const previousId = typeof value.previous_response_id === 'string' ? value.previous_response_id.trim() : ''
  const responseId = typeof value.response_id === 'string' ? value.response_id.trim() : ''
  if (previousId) frame.previous_response_id = previousId
  else if (responseId) frame.response_id = responseId
  if (typeof value.mode === 'string' && value.mode) frame.mode = value.mode
  return frame
}

function cloneJson(value) {
  if (value == null) return value
  return JSON.parse(JSON.stringify(value))
}

const UPGRADE_SCOPED_SESSION_HEADERS = Object.freeze([
  ...CALLER_SESSION_HEADER_KEYS,
  CODEX_WINDOW_HEADER_KEY,
  'x-codex-turn-state',
  'x-codex-turn-metadata',
  'x-codex-parent-thread-id',
])

const INHERITED_RESPONSE_CONFIG_KEYS = Object.freeze(['instructions', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning'])

function selectedFields(source, keys, normalize) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null
  let fields = null
  for (const key of keys) {
    const value = normalize ? normalize(source[key]) : source[key]
    if (value !== undefined) (fields ??= {})[key] = value
  }
  return fields
}

function sessionText(raw) {
  if (typeof raw === 'string') return raw.trim() || undefined
}

function frameBodySessionFields(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const fields = selectedFields(body, CALLER_SESSION_BODY_KEYS, sessionText)
  const meta = selectedFields(body?.client_metadata, CLIENT_METADATA_SESSION_KEYS, sessionText)
  return meta ? { ...fields, client_metadata: meta } : fields
}

function frameBodySessionId(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return ''
  for (const key of CALLER_SESSION_BODY_KEYS) {
    const id = sessionText(body[key])
    if (id) return id
  }
  const meta = body.client_metadata
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    for (const key of CLIENT_METADATA_SESSION_KEYS) {
      const id = sessionText(meta[key])
      if (id) return id
    }
  }
  return ''
}

function upgradeHeaderSessionId(headers = {}) {
  for (const key of CALLER_SESSION_HEADER_KEYS) {
    const raw = headers[key]
    const text = Array.isArray(raw) ? raw[0] : raw
    if (typeof text === 'string' && text.trim()) return text.trim()
  }
  const win = headers[CODEX_WINDOW_HEADER_KEY]
  const winText = Array.isArray(win) ? win[0] : win
  return typeof winText === 'string' ? winText.trim() : ''
}

export function normalizeResponsesInput(input) {
  return responseInputItems(input, cloneJson)
}

function responseInputItems(input, copy) {
  if (typeof input === 'string') {
    return input ? codexTextInput(input) : []
  }
  if (Array.isArray(input)) return copy(input)
  return []
}

export function expandPreviousResponse(body, snapshot) {
  return expandReplay(body, snapshot, cloneJson)
}

function expandReplay(body, snapshot, copy) {
  const next = { ...body }
  delete next.previous_response_id
  if (snapshot.prewarm) {
    next.model ??= copy(snapshot.prewarm.model)
    next.instructions ??= copy(snapshot.prewarm.instructions)
  }
  if (!frameBodySessionId(next) && snapshot?.sessionFields && typeof snapshot.sessionFields === 'object') {
    for (const key of CALLER_SESSION_BODY_KEYS) {
      if (next[key] == null && typeof snapshot.sessionFields[key] === 'string' && snapshot.sessionFields[key]) {
        next[key] = snapshot.sessionFields[key]
      }
    }
    if (
      !frameBodySessionId(next) &&
      snapshot.sessionFields.client_metadata &&
      typeof snapshot.sessionFields.client_metadata === 'object'
    ) {
      const existingMeta =
        next.client_metadata && typeof next.client_metadata === 'object' && !Array.isArray(next.client_metadata)
          ? next.client_metadata
          : {}
      next.client_metadata = { ...copy(snapshot.sessionFields.client_metadata), ...existingMeta }
    }
  }
  if (snapshot?.requestDefaults && typeof snapshot.requestDefaults === 'object') {
    for (const key of INHERITED_RESPONSE_CONFIG_KEYS) {
      if (next[key] === undefined && snapshot.requestDefaults[key] !== undefined) {
        next[key] = copy(snapshot.requestDefaults[key])
      }
    }
  }
  next.input = [
    ...responseInputItems(snapshot.input, copy),
    ...(Array.isArray(snapshot.output) ? copy(snapshot.output) : []),
    ...responseInputItems(body.input, copy),
  ]
  return next
}

export function createConnectionReplay({
  maxItems = RESPONSES_WS_REPLAY_MAX_ITEMS,
  maxBytes = RESPONSES_WS_REPLAY_MAX_BYTES,
} = {}) {
  const items = new Map()
  let bytes = 0

  function forget(id) {
    const prev = items.get(id)
    if (!prev) return
    items.delete(id)
    bytes -= prev.size
  }

  return {
    remember(id, snapshot) {
      if (typeof id !== 'string' || !id || !snapshot || maxItems < 1) return false
      const input = snapshot.input
      // Each UTF-16 code unit costs at least one byte in its JSON string.
      if (id.length + (typeof input === 'string' ? input.length : 0) > maxBytes) return false
      // The exact UTF-8 envelope charged to this connection is its private replay copy.
      const json = JSON.stringify({
        id,
        input,
        output: Array.isArray(snapshot.output) ? snapshot.output : [],
        sessionFields: snapshot.sessionFields || undefined,
        requestDefaults: snapshot.requestDefaults || undefined,
        wsChainSessionId: snapshot.wsChainSessionId || undefined,
        prewarm: snapshot.prewarm || undefined,
        persistentProfile: snapshot.persistentProfile || undefined,
      })
      if (json.length > maxBytes) return false
      const size = Buffer.byteLength(json)
      if (size > maxBytes) return false
      // ASCII text fits its wire charge directly. Dense Unicode fits even
      // at two bytes per UTF-16 unit. Store other mixtures as exact UTF-8 bytes.
      const data = size === json.length || size >= 2 * json.length ? json : Buffer.from(json)
      forget(id)
      items.set(id, { data, size })
      bytes += size
      while (items.size > maxItems || bytes > maxBytes) forget(items.keys().next().value)
      return true
    },
    resolve(previousId) {
      if (!previousId) return { ok: true, known: false }
      const stored = items.get(previousId)
      if (!stored) {
        return {
          ok: false,
          error: responsesWsErrorFrame({
            code: 'previous_response_not_found',
            message:
              'previous_response_id is not from this WebSocket connection; resend the full input history without it',
          }),
        }
      }
      const { id, ...snapshot } = JSON.parse(stored.data)
      return { ok: true, known: true, snapshot: { input: undefined, ...snapshot } }
    },
  }
}

function rememberResponse(replay, id, body, output, wsChainSessionId, prewarm, persistentProfile) {
  return replay.remember(id, {
    input: body.input,
    output,
    wsChainSessionId,
    prewarm,
    persistentProfile,
    sessionFields: frameBodySessionFields(body),
    requestDefaults: selectedFields(body, INHERITED_RESPONSE_CONFIG_KEYS),
  })
}

// Keep defaults separately from the transcript only when the last verified
// SIWC turn did not fit. Never persist an incomplete transcript as a snapshot.
function rememberLiveDefaults(parent, body, wsChainSessionId, persistentProfile) {
  const requestDefaults = selectedFields(body, INHERITED_RESPONSE_CONFIG_KEYS) || {}
  const { update } = codexReasoning(body)
  if (update) {
    const reasoning = { ...requestDefaults.reasoning, effort: update }
    if (reasoning.experimental?.persistent) {
      const { persistent, ...rest } = reasoning.experimental
      reasoning.experimental = rest
    }
    requestDefaults.reasoning = reasoning
  }
  const json = JSON.stringify({
    sessionFields: frameBodySessionFields(body), wsChainSessionId, requestDefaults, persistentProfile,
  })
  if (Buffer.byteLength(json) <= LIVE_DEFAULTS_MAX_BYTES) parent.defaults = json
}

let lastMissReport = 0
let replayMisses = 0
function reportReplayMiss() {
  replayMisses++
  const now = Date.now()
  if (now - lastMissReport < 30_000) return
  console.warn('[responses-ws] previous_response_not_found before dispatch, count=%d', replayMisses)
  lastMissReport = now
  replayMisses = 0
}

function prepareLocalPrewarm(replay, body, model, wsChainSessionId, profile) {
  const id = 'resp_prewarm_' + randomUUID()
  const prewarm = { model: body.model || model, instructions: body.instructions }
  if (!rememberResponse(replay, id, body, [], wsChainSessionId, prewarm, profile)) return null
  const response = {
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    model,
    background: false,
    output: [],
    error: null,
  }
  return [
    { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress' } },
    {
      type: 'response.completed',
      sequence_number: 1,
      response: {
        ...response,
        status: 'completed',
        usage: {
          input_tokens: 0,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 0,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 0,
        },
      },
    },
  ]
}

function headerMap(headers = {}) {
  const out = {}
  for (const [key, value] of Object.entries(headers)) {
    const name = String(key).toLowerCase()
    if (name === 'connection' || name === 'upgrade' || name.startsWith('sec-websocket-')) continue
    out[name] = value
  }
  return out
}

function setResponseHeader(name, value) {
  const key = String(name).toLowerCase()
  this._headers[key] = value
}

function writeResponseHead(status, headers) {
  this.statusCode = status
  for (const [name, value] of Object.entries(headers || {})) this.setHeader(name, value)
  this.headersSent = true
}

export function createSseJsonBridge() {
  const lines = createUtf8LineReader({ eventStream: true })
  const dataLines = []
  const frames = []
  let terminal = null
  let responseId = null
  let output = null
  let incompleteReason = null
  const completedItems = new Map()

  function ingestParsed(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const type = parsed.type
    const id = parsed.response?.id
    if (typeof id === 'string' && id) responseId = id
    if (Array.isArray(parsed.response?.output)) output = parsed.response.output
    recordCompletedResponseItem(completedItems, parsed)
    if (type === 'response.completed') terminal = 'completed'
    else if (type === 'response.failed') terminal = 'failed'
    else if (type === 'response.incomplete') {
      terminal = 'incomplete'
      incompleteReason = parsed.response?.incomplete_details?.reason || null
    } else if (type === 'error') terminal = 'error'
    frames.push(parsed)
  }

  function flushEvent() {
    if (!dataLines.length) return
    const data = dataLines.length === 1 ? dataLines[0] : dataLines.join('\n')
    dataLines.length = 0
    if (data === '[DONE]') return
    try {
      ingestParsed(JSON.parse(data))
    } catch {
      // Kernel / hop garbage is not turned into a successful completed frame.
    }
  }

  function pushLine(raw) {
    if (raw === '' || raw.startsWith('event:')) flushEvent()
    else if (raw.startsWith('data:')) dataLines.push(raw.slice(raw.charCodeAt(5) === 32 ? 6 : 5))
  }

  return {
    push(chunk) {
      const input = ArrayBuffer.isView(chunk) || chunk instanceof ArrayBuffer ? chunk : String(chunk ?? '')
      for (const line of lines.push(input)) pushLine(line)
    },
    finish() {
      const last = lines.finish()
      if (last) pushLine(last)
      flushEvent()
    },
    get frames() {
      return frames
    },
    get terminal() {
      return terminal
    },
    get responseId() {
      return responseId
    },
    canReplay(siwcTurn) {
      return terminal === 'completed' || (!siwcTurn && terminal === 'incomplete' && incompleteReason === 'interrupted')
    },
    snapshot() {
      if (!responseId) return null
      return { id: responseId, output: mergeCompletedResponseItems(output, completedItems), incompleteReason }
    },
  }
}

function createProtocolReq(upgradeReq, body) {
  const payload = Buffer.from(JSON.stringify(body))
  const req = Readable.from([payload])
  req.method = 'POST'
  req.url = '/v1/responses'
  req.httpVersion = '1.1'
  req.socket = upgradeReq.socket
  req.connection = upgradeReq.socket
  req.complete = false
  req.aborted = false
  const headers = {
    ...headerMap(upgradeReq.headers),
    'content-type': 'application/json',
    'content-length': String(payload.length),
  }
  // Never inherit an upgrade-level client request id across individual WS turns.
  delete headers['x-request-id']
  delete headers['x-client-request-id']
  // If a pooled/multiplexed WS frame carries a session key that differs from
  // the upgrade handshake's session header, drop upgrade-scoped session and
  // turn-state headers so per-frame routing and stickiness stay isolated.
  const bodySid = frameBodySessionId(body)
  const upgradeSid = upgradeHeaderSessionId(headers)
  if (bodySid && upgradeSid && bodySid !== upgradeSid) {
    for (const name of UPGRADE_SCOPED_SESSION_HEADERS) delete headers[name]
  }
  req.headers = headers
  req.apiKeyKind = upgradeReq.apiKeyKind
  req.apiKeyRecord = upgradeReq.apiKeyRecord
  req.presentedApiKey = upgradeReq.presentedApiKey
  req.panelUser = upgradeReq.panelUser
  req.panelRole = upgradeReq.panelRole
  req.panelUserId = upgradeReq.panelUserId
  req.panelVmCreateQuota = upgradeReq.panelVmCreateQuota
  req.abort = () => {
    if (req.aborted) return
    req.aborted = true
    req.emit('aborted')
  }
  return req
}

function createProtocolRes() {
  const res = new EventEmitter()
  res.statusCode = 200
  res.headersSent = false
  res.writableEnded = false
  res.destroyed = false
  res.closed = false
  res._headers = {}
  res.setHeader = setResponseHeader
  res.writeHead = writeResponseHead
  res.write = function write(chunk, encoding, cb) {
    this.emit('chunk', chunk)
    const done = typeof encoding === 'function' ? encoding : cb
    if (typeof done === 'function') done()
    return true
  }
  res.end = function end(chunk, encoding, cb) {
    if (chunk && typeof chunk !== 'function') this.emit('chunk', chunk)
    this.writableEnded = true
    this.closed = true
    this.emit('finish')
    this.emit('close')
    const done = typeof chunk === 'function' ? chunk : typeof encoding === 'function' ? encoding : cb
    if (typeof done === 'function') done()
  }
  res.destroy = function destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.closed = true
    this.emit('close')
  }
  return res
}

function sendFrame(ws, event) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false
  ws.send(JSON.stringify(event))
  return true
}

function httpErrorToFrame(status, raw) {
  let parsed = raw
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = null
    }
  }
  const err = parsed?.error || parsed
  if (err && typeof err === 'object' && (err.code || err.message || err.type)) {
    return responsesWsErrorFrame({
      status: status || 400,
      type: err.type || 'invalid_request_error',
      code: err.code || 'invalid_request_error',
      message: err.message || 'request failed',
      param: err.param,
      details: err.details,
    })
  }
  return responsesWsErrorFrame({
    status: status || 502,
    type: 'api_error',
    code: 'upstream_error',
    message: 'Upstream request failed',
  })
}

function writeHttpSocket(socket, status, body) {
  const payload = JSON.stringify(body)
  const reason = http.STATUS_CODES[status] || 'Error'
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      'Connection: close\r\n' +
      `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
      `\r\n${payload}`,
  )
  socket.destroy()
}

export function createResponsesWsHandler({
  handleProtocol,
  requireAuth,
  requireAuthAsync,
  json,
  getRouting,
  maxBodyBytes = DEFAULT_MAX_REQUEST_BYTES,
  cfg = null,
  settings = null,
  refusalGuards = null,
  refusalDevices = null,
  refusalSessions = null,
  accountQuota = null,
  apiKeyStore = null,
  preDispatch = null,
  schedulerRuntime = null,
  getSchedulerRuntime = null,
  healthMonitor = null,
  getHealthMonitor = null,
  poolsRepo = null,
} = {}) {
  const resolveSchedulerRuntime = () =>
    (typeof getSchedulerRuntime === 'function' ? getSchedulerRuntime() : schedulerRuntime) || null
  const resolveHealthMonitor = () =>
    (typeof getHealthMonitor === 'function' ? getHealthMonitor() : healthMonitor) || null
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxBodyBytes })

  function handshakeRes(socket) {
    return {
      statusCode: 200,
      headersSent: false,
      _headers: {},
      setHeader: setResponseHeader,
      writeHead: writeResponseHead,
      end(data) {
        const payload = data == null ? '' : Buffer.isBuffer(data) ? data.toString('utf8') : String(data)
        const status = this.statusCode || 500
        const reason = http.STATUS_CODES[status] || 'Error'
        const headers = { connection: 'close', ...(this._headers || {}) }
        if (!headers['content-length'] && payload) headers['content-length'] = String(Buffer.byteLength(payload))
        let out = `HTTP/1.1 ${status} ${reason}\r\n`
        for (const [key, value] of Object.entries(headers)) out += `${key}: ${value}\r\n`
        out += `\r\n${payload}`
        try {
          socket.write(out)
        } catch {}
        socket.destroy()
      },
    }
  }

  function disabledFrame() {
    return responsesWsErrorFrame({
      status: 403, type: 'permission_error', code: 'websocket_disabled', message: 'Responses WebSocket is disabled',
    })
  }

  function rejectNewWs(socket, routing) {
    if (inferenceWebsocketEnabled(routing)) return false
    const body = { error: disabledFrame().error }
    if (typeof json === 'function') json(handshakeRes(socket), 403, body)
    else writeHttpSocket(socket, 403, body)
    return true
  }

  function attach(ws, upgradeReq) {
    const replay = createConnectionReplay()
    const siwcSocket = new SiwcResponsesSocket()
    const queue = []
    let connectionSessionId = ''
    let queuedBytes = 0
    let busy = false
    let closed = false
    let currentReq = null
    let currentRes = null
    let activeResponseId = null
    let activeHopCompleted = false
    let liveInterrupt = null

    const abortCurrent = () => {
      try {
        currentReq?.abort?.()
      } catch {}
      try {
        currentRes?.destroy?.()
      } catch {}
    }

    async function forwardInterrupt(handle, request, responseId, frame) {
      let outcome
      try {
        outcome = await handle.interrupt(responseId)
      } catch {
        // A transport failure falls back to local cancellation of this request.
      }
      if (closed) return
      const forwarded = outcome?.accepted === true ||
        (outcome?.ok && outcome?.accepted !== false && outcome?.status !== 409)
      if (forwarded) return
      const targetActive = currentReq === request && !activeHopCompleted
      if (outcome?.status !== 409) {
        if (targetActive) abortCurrent()
        sendFrame(ws, responseInterruptAcceptedFrame(frame))
      } else if (targetActive) {
        const previous = frame.previous_response_id
        sendFrame(ws, {
          type: 'response.interrupt.failed',
          ...(previous ? { previous_response_id: previous } : { response_id: responseId }),
          error: {
            type: 'invalid_request_error',
            code: 'interrupt_unavailable',
            message: 'Active upstream WebSocket cannot forward interrupt',
          },
        })
      }
    }

    const pump = async () => {
      busy = true
      try {
        while (!closed && queue.length) {
          const entry = queue.shift()
          queuedBytes -= entry.bytes
          const decoded = entry.decoded ?? decodeResponseCreate(entry.raw)
          if (!decoded.ok) {
            sendFrame(ws, decoded.error)
            continue
          }
          const routing = typeof getRouting === 'function' ? getRouting() || {} : {}
          if (!inferenceWebsocketEnabled(routing)) {
            sendFrame(ws, disabledFrame())
            continue
          }
          let hopBody = decoded.body
          let wsChainSessionId = ''
          let persistentProfile
          let liveParent = null
          const previousId = typeof hopBody.previous_response_id === 'string' ? hopBody.previous_response_id.trim() : ''
          if (previousId) {
            const resolved = replay.resolve(previousId)
            if (!resolved.ok) {
              const parent = siwcSocket.previous
              if (!parent?.defaults || parent.id !== previousId || hopBody.generate === false ||
                  hopBody.stream_id !== parent.streamId) {
                reportReplayMiss()
                sendFrame(ws, resolved.error)
                continue
              }
              liveParent = parent
              resolved.snapshot = JSON.parse(parent.defaults)
              const sid = frameBodySessionId(hopBody)
              const prior = frameBodySessionId(resolved.snapshot.sessionFields)
              if (sid && sid !== prior) {
                reportReplayMiss()
                sendFrame(ws, resolved.error)
                continue
              }
            }
            wsChainSessionId = resolved.snapshot?.wsChainSessionId || ''
            persistentProfile = resolved.snapshot?.persistentProfile
            hopBody = expandReplay(hopBody, resolved.snapshot, (value) => value)
          }
          if (!wsChainSessionId && !frameBodySessionId(hopBody) && !upgradeHeaderSessionId(upgradeReq.headers)) {
            if (!connectionSessionId) connectionSessionId = randomUUID()
            wsChainSessionId = connectionSessionId
          }
          activeResponseId = null
          activeHopCompleted = false
          liveInterrupt = null
          const req = createProtocolReq(upgradeReq, hopBody)
          let localPrewarm = false
          req._kinResponsesWs = {
            siwcSocket,
            replayExpanded: !!previousId && !liveParent,
            liveParent,
            persistentProfile,
            prewarm: isProtocolWarmup(decoded.body)
              ? (model) => {
                  const events = prepareLocalPrewarm(replay, hopBody, model, wsChainSessionId, req._kinResponsesWs.persistentProfile)
                  localPrewarm = !!events
                  return events
                }
              : null,
          }
          req._responsesWsReplay = previousId ? { previous_response_id: previousId } : {}
          if (wsChainSessionId) req._responsesWsChainSessionId = wsChainSessionId
          req._onCodexInterruptReady = (info) => {
            if (currentReq === req && !activeHopCompleted) liveInterrupt = info
          }
          const activeRt = resolveSchedulerRuntime()
          if (activeRt) req._schedulerRuntime = activeRt
          currentReq = req

          const activeHealthMonitor = resolveHealthMonitor()
          const activeHpCfg = activeHealthMonitor?.getConfig?.()
          const panelDiagnostics =
            req?.apiKeyKind === 'master' && Boolean(req?.headers?.['x-kin-pin-vm'] || req?.headers?.['x-kin-vm-id'])
          const official = isOfficialClaudeCodeTraffic(req.headers, hopBody)
          const healthProbeBypass =
            activeHpCfg?.cache_default?.enabled === true &&
            !panelDiagnostics &&
            activeHealthMonitor?.decide?.(req.headers, hopBody, 'openai.responses', { officialTraffic: official })
              ?.action === 'cache'

          if (!healthProbeBypass) {
            // Frame-level pre-dispatch JEV gate: every `response.create` frame
            // must clear JEV BEFORE handleProtocol/slot admission. Blocked frames
            // receive a standardized WS error frame while the socket stays alive.
            const detected = detectInboundPlatform(hopBody?.model)
            const framePlatform = detected?.ok ? detected.platform : ''
            const rawBackend = resolveInferenceBackend(req)
            const frameBackend = rawBackend === 'api' ? 'api' : 'oauth'
            const frameKeyScope = keyScopeFromRequest(req)
            const frameOwnerScope = ownerScopeFromRequest(req, apiKeyStore?.users)
            const frameCandidates =
              frameBackend === 'api' || !cfg?.paths?.project
                ? null
                : projectCandidateAccounts({
                    projectRoot: cfg.paths.project,
                    keyScope: frameKeyScope,
                    ownerScope: frameOwnerScope,
                    platform: framePlatform,
                    accountQuota,
                  })
            const frameChannel =
              framePlatform === 'gemini' ? 'gemini' : framePlatform === 'openai' ? 'openai' : 'anthropic'
            let frameEffectivePool = req._poolAccess?.effectivePool || null
            if (!frameEffectivePool && (poolsRepo || isDbOpen())) {
              try {
                const access = resolvePoolAccessForKey({
                  key: req.apiKeyRecord || null,
                  apiKeyKind: req.apiKeyKind || null,
                  requestedPoolId: requestedPoolIdFromHeaders(req.headers),
                  model: hopBody?.model || null,
                  poolsRepo,
                  ownerScope: frameOwnerScope,
                })
                if (access?.ok) frameEffectivePool = access.effectivePool || null
              } catch {}
            }
            const zeroInject = isPoolZeroInjectMode(frameEffectivePool, routing, {
              nodeProvider: framePlatform || frameChannel,
            })
            const riskState = await resolveRiskReposAsync({ settings, refusalGuards, refusalDevices, refusalSessions })
            const preDispatchInput = {
              req,
              inbound: hopBody,
              body: hopBody,
              headers: req.headers,
              official,
              zeroInject,
              distillRules: cfg?.distill,
              policy: riskState.policy,
              settings,
              repo: riskState.repo,
              devices: riskState.devices,
              sessions: riskState.sessions,
              candidateAccounts: frameCandidates,
              poolJevProfile:
                frameEffectivePool?.jev_profile || req.poolJevProfile || req.apiKeyRecord?.jev_profile || null,
              channel: frameChannel,
              backend: frameBackend,
              openaiPlatform: framePlatform === 'openai',
            }
            let frameDecision = null
            try {
              frameDecision =
                typeof preDispatch === 'function'
                  ? await preDispatch(preDispatchInput)
                  : await runUnifiedPreDispatch(preDispatchInput)
            } catch (error) {
              console.warn('[responses-ws] pre-dispatch gate error', error?.code || error?.name || 'unknown_error')
              currentReq = null
              sendFrame(
                ws,
                responsesWsErrorFrame({
                  status: panelDiagnostics ? 503 : 429,
                  type: ErrorType.OVERLOADED,
                  code: 'policy_gate_error',
                  message: panelDiagnostics ? 'Pre-dispatch policy check failed' : CLIENT_OVERLOAD_429_MESSAGE,
                  ...(!panelDiagnostics ? { details: { retry_after_sec: 1 } } : {}),
                }),
              )
              continue
            }
            if (closed) return
            if (frameDecision?.action === 'block') {
              currentReq = null
              const clientErr = clientBlockErrorOf(frameDecision)
              sendFrame(
                ws,
                responsesWsErrorFrame({
                  status: clientErr.status,
                  type: clientErr.type,
                  code: clientErr.code,
                  message: clientErr.message,
                  details: clientErr.details,
                  requestId: clientErr.requestId,
                }),
              )
              continue
            }
            if (frameDecision) req._preDispatchDecision = frameDecision
          }

          let hopClientAborted = false
          const res = createProtocolRes()
          currentRes = res
          const bridge = createSseJsonBridge()
          let jsonBody = ''
          let jsonDecoder
          let lastType
          let lastTypeIsJson = false
          const isJson = () => {
            const type = res._headers['content-type'] || res._headers['Content-Type']
            if (typeof type !== 'string') return String(type || '').toLowerCase().includes('application/json')
            if (type !== lastType) {
              lastType = type
              lastTypeIsJson = type.toLowerCase().includes('application/json')
            }
            return lastTypeIsJson
          }
          const flushBridge = () => {
            for (const frame of bridge.frames) sendFrame(ws, frame)
            bridge.frames.length = 0
            if (bridge.responseId) activeResponseId = bridge.responseId
            if (bridge.terminal === 'completed') activeHopCompleted = true
          }
          req.once('aborted', () => {
            if (bridge.terminal === 'completed' || activeHopCompleted) return
            hopClientAborted = true
          })
          res.on('chunk', (chunk) => {
            if (isJson()) {
              jsonBody += (jsonDecoder ??= createUtf8ChunkDecoder()).write(chunk)
              return
            }
            bridge.push(chunk)
            if (bridge.frames.length) flushBridge()
          })
          try {
            await handleProtocol(req, res, 'openai.responses', '/v1/responses')
          } catch (error) {
            console.warn('[responses-ws] request failed', error?.code || error?.name || 'unknown_error')
            if (!res.writableEnded) res.end()
            const wsPanelDiag =
              req?.apiKeyKind === 'master' && Boolean(req?.headers?.['x-kin-pin-vm'] || req?.headers?.['x-kin-vm-id'])
            if (error instanceof SchedulerUnavailableError || error?.code === 'scheduler_unavailable') {
              sendFrame(
                ws,
                responsesWsErrorFrame({
                  status: wsPanelDiag ? 503 : 429,
                  type: wsPanelDiag ? 'api_error' : ErrorType.OVERLOADED,
                  code: 'scheduler_unavailable',
                  message: wsPanelDiag
                    ? error?.message || 'Rust scheduler sidecar is unavailable'
                    : CLIENT_OVERLOAD_429_MESSAGE,
                  details: { retry_after_sec: 1 },
                }),
              )
            } else if (error instanceof SchedulerApiError) {
              const rawStatus = error.status || 503
              const status = !wsPanelDiag && rawStatus === 503 ? 429 : rawStatus
              sendFrame(
                ws,
                responsesWsErrorFrame({
                  status,
                  type:
                    !wsPanelDiag && rawStatus === 503
                      ? ErrorType.OVERLOADED
                      : status === 429
                        ? 'rate_limit_error'
                        : status === 403
                          ? 'permission_error'
                          : status === 422
                            ? 'invalid_request_error'
                            : 'api_error',
                  code: error.code || 'scheduler_error',
                  message:
                    !wsPanelDiag && rawStatus === 503
                      ? CLIENT_OVERLOAD_429_MESSAGE
                      : error.message || 'scheduler request rejected',
                  ...(error.retryAfterSec
                    ? { details: { retry_after_sec: error.retryAfterSec } }
                    : !wsPanelDiag && rawStatus === 503
                      ? { details: { retry_after_sec: 1 } }
                      : {}),
                }),
              )
            } else {
              sendFrame(
                ws,
                responsesWsErrorFrame({
                  status: 500,
                  type: 'api_error',
                  code: 'api_error',
                  message: 'Responses request failed',
                }),
              )
            }
            continue
          } finally {
            currentReq = null
            currentRes = null
            liveInterrupt = null
          }
          if (closed) return
          bridge.finish()
          flushBridge()
          const interruptedId = !bridge.terminal && req._kinResponsesWs.interruptedSiwcId
          if (hopClientAborted && !interruptedId && bridge.terminal !== 'completed') continue
          if (isJson()) {
            sendFrame(ws, httpErrorToFrame(res.statusCode, jsonBody + (jsonDecoder?.end() || '')))
            continue
          }
          // Only a local SIWC interruption can resume from the original input alone.
          if (interruptedId) {
            if (!liveParent) rememberResponse(replay, interruptedId, hopBody, [], wsChainSessionId, undefined, req._kinResponsesWs.persistentProfile)
            sendFrame(ws, {
              type: 'response.incomplete',
              response: { id: interruptedId, status: 'incomplete', incomplete_details: { reason: 'interrupted' }, output: [] },
            })
            continue
          }
          if (bridge.canReplay(req._kinResponsesWs.siwcTurn)) {
            // Local prewarm already registered its replay prefix.
            const snap = !localPrewarm && bridge.snapshot()
            if (snap) {
              const profile = req._kinResponsesWs.persistentProfile
              const stored = !liveParent && rememberResponse(replay, snap.id, hopBody, snap.output, wsChainSessionId, undefined, profile)
              const parent = siwcSocket.previous
              if (!stored && req._kinResponsesWs.siwcTurn && parent?.owner && parent.contextDigest && parent.id === snap.id) {
                rememberLiveDefaults(parent, hopBody, wsChainSessionId, profile)
              }
            }
            continue
          }
          if (bridge.terminal === 'error' || bridge.terminal === 'failed' || bridge.terminal === 'incomplete') continue
          sendFrame(
            ws,
            responsesWsErrorFrame({
              status: res.statusCode && res.statusCode >= 400 ? res.statusCode : 502,
              type: 'upstream_error',
              code: 'incomplete_response',
              message: 'Assistant hop ended without a terminal Responses event',
            }),
          )
        }
      } finally {
        busy = false
        currentReq = null
      }
    }

    ws.on('message', (data, isBinary) => {
      if (closed) return
      if (isBinary) {
        closed = true
        try {
          ws.close(1003, 'Responses WebSocket accepts text frames only')
        } catch {}
        abortCurrent()
        return
      }
      const raw = String(data)
      const frame = parseFrame(raw)
      if (frame?.type === 'response.interrupt') {
        const routing = typeof getRouting === 'function' ? getRouting() || {} : {}
        if (!inferenceWebsocketEnabled(routing)) {
          sendFrame(ws, disabledFrame())
          return
        }
        const targetId = interruptTargetResponseId(frame)
        const shouldAbort =
          currentReq && !activeHopCompleted && (!targetId || (activeResponseId && targetId === activeResponseId))
        if (shouldAbort && liveInterrupt && activeResponseId) {
          void forwardInterrupt(liveInterrupt, currentReq, activeResponseId, frame)
          return
        }
        if (shouldAbort) {
          if (currentReq._kinResponsesWs.siwcTurn) currentReq._kinResponsesWs.interruptedSiwcId = activeResponseId
          abortCurrent()
        }
        sendFrame(ws, responseInterruptAcceptedFrame(frame))
        return
      }
      const routing = typeof getRouting === 'function' ? getRouting() || {} : {}
      const bytes = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(raw)
      if (bytes + queuedBytes > inboundBodyLimit(routing, maxBodyBytes)) {
        closed = true
        ws.close(1009, 'Responses WebSocket receive buffer exceeds request body limit')
        abortCurrent()
        return
      }
      if (queue.length >= RESPONSES_WS_QUEUE_LIMIT) {
        sendFrame(
          ws,
          responsesWsErrorFrame({
            code: 'websocket_queue_full',
            message: 'Responses WebSocket receive queue is full',
          }),
        )
        closed = true
        try {
          ws.close(1008, 'Responses WebSocket receive queue is full')
        } catch {}
        abortCurrent()
        return
      }
      // Reuse the parse for immediate dispatch. Waiting frames retain only wire text.
      queue.push(busy || queue.length ? { bytes, raw } : { bytes, decoded: decodeCreateFrame(frame) })
      queuedBytes += bytes
      if (busy) return
      pump().catch((error) => {
        console.warn('[responses-ws] connection failed', error?.code || error?.name || 'unknown_error')
        sendFrame(
          ws,
          responsesWsErrorFrame({
            status: 500,
            type: 'api_error',
            code: 'api_error',
            message: 'Responses connection failed',
          }),
        )
      })
    })
    ws.on('close', () => {
      closed = true
      queue.length = 0
      queuedBytes = 0
      abortCurrent()
      siwcSocket.close()
    })
    ws.on('error', () => {
      closed = true
      abortCurrent()
      siwcSocket.close()
    })
  }

  function handleUpgrade(req, socket, head) {
    let pathname = '/v1/responses'
    try {
      pathname = new URL(req.url || '/', 'http://local').pathname
    } catch {
      return false
    }
    if (!isResponsesWsPath(pathname)) return false
    const routing = typeof getRouting === 'function' ? getRouting() || {} : {}
    if (rejectNewWs(socket, routing)) return true
    const res = handshakeRes(socket)
    const authFn = typeof requireAuthAsync === 'function' ? requireAuthAsync : requireAuth
    if (typeof authFn === 'function') {
      const destroySocket = () => {
        try {
          socket.destroy()
        } catch {}
      }
      let authResult
      try {
        authResult = authFn(req, res)
      } catch {
        destroySocket()
        return true
      }
      if (authResult && typeof authResult.then === 'function') {
        socket.on('error', destroySocket)
        socket.pause?.()
        Promise.resolve(authResult).then(
          (ok) => {
            socket.removeListener('error', destroySocket)
            if (!ok || socket.destroyed || !socket.writable) return
            const latestRouting = typeof getRouting === 'function' ? getRouting() || {} : {}
            if (rejectNewWs(socket, latestRouting)) return
            socket.resume?.()
            wss.handleUpgrade(req, socket, head, (ws) => attach(ws, req))
          },
          () => {
            socket.removeListener('error', destroySocket)
            destroySocket()
          },
        )
        return true
      }
      if (!authResult) return true
    }
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, req))
    return true
  }

  return { handleUpgrade, wss }
}

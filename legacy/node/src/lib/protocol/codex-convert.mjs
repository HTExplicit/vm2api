/**
 * Convert OpenAI Chat/Completions (and optional Anthropic) bodies to Codex Responses.
 * Native openai.responses bodies pass through after identity strip.
 * Request/usage shapes follow codex-proxy-rs (system→developer, extract_usage).
 */
import { isDeepStrictEqual } from 'node:util'
import { extractOpenaiUsage, openaiAnthropicUsageFromExtract, openaiChatUsageFromExtract } from './openai-usage.mjs'
import { resolveGptSpeedAlias } from './gpt-model-policy.mjs'
import { buildAnthropicSseError } from './stream-truncation.mjs'
import { claudeStopReasonToOpenAIFinish } from './convert.mjs'
import { CODEX_EFFORTS, codexReasoning } from './codex-persistent.mjs'
import { firstNonEmptyEffort } from './log-fields.mjs'

const IDENTITY_KEYS = [
  'base_url',
  'custom_base_url',
  'endpoint',
  'hostname',
  'api_key',
  'authorization',
  'client_metadata',
]

export function stripCodexIdentity(body = {}) {
  if (!body || typeof body !== 'object') return {}
  const next = { ...body }
  for (const key of IDENTITY_KEYS) delete next[key]
  if (next.metadata && typeof next.metadata === 'object') {
    const metadata = { ...next.metadata }
    delete metadata.user_id
    delete metadata.device_id
    delete metadata.installation_id
    next.metadata = metadata
  }
  return next
}

function normalizeSpeedAliasBody(body = {}, alias = resolveGptSpeedAlias(body?.model)) {
  if (!body || typeof body !== 'object') return { ok: true, body }
  if (alias.kind === 'unavailable') {
    return { ok: false, code: alias.reason === 'base_disabled' ? 'model_disabled' : alias.errorCode }
  }
  if (alias.kind !== 'tier') return { ok: true, body }
  const model = String(body.model || '').trim()
  const parts = model.split('/').filter(Boolean)
  if (parts.length) parts[parts.length - 1] = alias.base
  return { ok: true, body: { ...body, model: parts.join('/'), service_tier: alias.service_tier } }
}

function textParts(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content?.text || ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text') return part.text || ''
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function imageUrlOf(part) {
  if (typeof part?.image_url === 'string') return part.image_url
  if (typeof part?.image_url?.url === 'string') return part.image_url.url
  if (typeof part?.url === 'string') return part.url
  const source = part?.source
  if (source && typeof source === 'object') {
    if (source.type === 'base64' && typeof source.data === 'string' && typeof source.media_type === 'string') {
      return `data:${source.media_type};base64,${source.data}`
    }
    if (source.type === 'url' && typeof source.url === 'string') return source.url
  }
  return ''
}

/** Responses accepts inline audio as `input_audio` with base64 `data` + `wav`/`mp3` `format`. */
export const CODEX_AUDIO_FORMATS = Object.freeze(['wav', 'mp3'])

/**
 * Chat `input_audio` → Responses `input_audio`. Chat carries `{ data, format }`;
 * some clients send a `data:audio/wav;base64,…` URL, whose MIME names the format.
 */
function audioPartOf(part) {
  const audio = part?.input_audio && typeof part.input_audio === 'object' ? part.input_audio : part
  const raw = typeof audio?.data === 'string' ? audio.data.trim() : ''
  if (!raw) return null
  let data = raw
  let format = typeof audio?.format === 'string' ? audio.format.trim().toLowerCase() : ''
  const dataUrl = /^data:audio\/([a-z0-9.+-]+);base64,(.*)$/is.exec(raw)
  if (dataUrl) {
    if (!format) format = dataUrl[1].toLowerCase()
    data = dataUrl[2].trim()
  }
  if (format.startsWith('audio/')) format = format.slice('audio/'.length)
  if (format === 'mpeg' || format === 'mpga') format = 'mp3'
  if (format === 'x-wav' || format === 'wave') format = 'wav'
  if (!data) return null
  return { type: 'input_audio', input_audio: { data, format: format || 'wav' } }
}

function userContentParts(content) {
  if (typeof content === 'string') return content ? [{ type: 'input_text', text: content }] : []
  if (!Array.isArray(content)) {
    const text = content?.text || ''
    return text ? [{ type: 'input_text', text }] : []
  }
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) parts.push({ type: 'input_text', text: part })
      continue
    }
    if (!part || typeof part !== 'object') continue
    if (part.type === 'image_url' || part.type === 'image' || part.type === 'input_image') {
      const url = imageUrlOf(part)
      if (url) parts.push({ type: 'input_image', image_url: url })
      continue
    }
    if (part.type === 'input_audio' || part.type === 'audio') {
      // Keep the audio in conversation order; validation happens in `codexAudioRejection`.
      const audio = audioPartOf(part)
      if (audio) parts.push(audio)
      continue
    }
    const text = part.text || ''
    if (text) parts.push({ type: 'input_text', text })
  }
  return parts
}

/**
 * Audio that cannot be forwarded must fail loudly instead of being dropped.
 * Returns the rejection code for the first offending inbound Chat audio part, or ''.
 */
export function codexAudioRejection(body = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue
    for (const part of message.content) {
      if (!part || typeof part !== 'object') continue
      if (part.type !== 'input_audio' && part.type !== 'audio') continue
      const audio = audioPartOf(part)
      if (!audio) return 'invalid_audio_input'
      if (!CODEX_AUDIO_FORMATS.includes(audio.input_audio.format)) return 'unsupported_audio_format'
    }
  }
  return ''
}

function toolArguments(call) {
  const raw = call?.function?.arguments ?? call?.arguments ?? '{}'
  return typeof raw === 'string' ? raw : JSON.stringify(raw ?? {})
}

/**
 * Chat message → Responses items. Tool-only assistant turns stay function_call items, not empty text.
 *
 * Two consumers: the Codex path (`chatToCodexResponses` below) and the
 * api-endpoints path (`claudeToOpenAIResponsesRequest` in ../pool/api-openai.mjs,
 * which reaches here after claude→chat normalization). Changes to the
 * `call_id` fallbacks or the empty-content drop affect both.
 */
export function chatMessageToItems(message, customCalls = new Set()) {
  if (!message || typeof message !== 'object') return []
  if (message.role === 'tool') {
    const output = typeof message.content === 'string' ? message.content : textParts(message.content)
    const callId = message.tool_call_id || message.id || 'call_unknown'
    return [
      {
        type: customCalls.has(callId) ? 'custom_tool_call_output' : 'function_call_output',
        call_id: callId,
        output: output || '',
      },
    ]
  }
  if (message.role === 'assistant') {
    const items = []
    const text = textParts(message.content)
    if (text) {
      items.push({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text }],
      })
    }
    for (const call of message.tool_calls || []) {
      if (call?.type === 'custom' && call.custom?.name) {
        const callId = call.id || call.call_id || 'call_' + call.custom.name
        customCalls.add(callId)
        items.push({
          type: 'custom_tool_call',
          call_id: callId,
          name: call.custom.name,
          input: call.custom.input || '',
        })
        continue
      }
      const name = call?.function?.name || call?.name
      if (!name) continue
      items.push({
        type: 'function_call',
        call_id: call.id || call.call_id || `call_${name}`,
        name,
        arguments: toolArguments(call),
      })
    }
    return items
  }
  const role = message.role === 'system' || message.role === 'developer' ? 'developer' : 'user'
  const parts = userContentParts(message.content)
  if (!parts.length) return []
  return [{ type: 'message', role, content: parts }]
}

const RESPONSES_CHOICE_MODES = new Set(['none', 'auto', 'required'])

/** Responses requires tool_choice.name at the top level. Chat nests it under function.name. */
export function responsesToolChoice(choice) {
  if (choice == null || choice === false || choice === '') return undefined
  if (typeof choice === 'string') {
    const mode = choice.trim().toLowerCase()
    if (mode === 'any') return 'required'
    if (RESPONSES_CHOICE_MODES.has(mode)) return mode
    return undefined
  }
  if (typeof choice !== 'object' || Array.isArray(choice)) return undefined

  const type = String(choice.type || '').toLowerCase()
  const name = String(choice.name || choice.function?.name || choice.custom?.name || '').trim()

  if (type === 'none' || type === 'auto' || type === 'required') return type
  if (type === 'any') return 'required'

  if (type === 'allowed_tools') {
    const allowed = choice.allowed_tools || choice
    const tools = (Array.isArray(allowed.tools) ? allowed.tools : [])
      .map((tool) => {
        if (!tool || typeof tool !== 'object') return null
        const toolName = String(tool.name || tool.function?.name || '').trim()
        if (tool.type === 'function' || tool.function) {
          return toolName
            ? { type: 'function', name: toolName, ...(tool.namespace ? { namespace: tool.namespace } : {}) }
            : null
        }
        if (tool.type === 'custom' && tool.custom?.name) return { type: 'custom', name: tool.custom.name }
        return tool
      })
      .filter(Boolean)
    const mode = String(allowed.mode || 'auto').toLowerCase() === 'required' ? 'required' : 'auto'
    return tools.length ? { type: 'allowed_tools', mode, tools } : mode
  }

  if (type === 'function' || type === 'tool' || type === 'custom') {
    if (!name) return type === 'custom' ? undefined : 'required'
    return {
      type: type === 'tool' ? 'function' : type,
      name,
      ...(choice.namespace ? { namespace: choice.namespace } : {}),
    }
  }

  if (type === 'mcp') {
    if (!choice.server_label) return name ? { type: 'function', name } : undefined
    const out = { type: 'mcp', server_label: choice.server_label }
    if (name) out.name = name
    return out
  }

  if (name && !choice.name) return { type: type || 'function', name }
  return choice
}

function toolsToCodex(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined
  return tools.map((tool) => {
    if (tool?.type === 'function' && tool.function) {
      return {
        type: 'function',
        name: tool.function.name,
        description: tool.function.description || '',
        parameters: tool.function.parameters || { type: 'object', properties: {} },
        ...(typeof tool.function.strict === 'boolean' && { strict: tool.function.strict }),
      }
    }
    if (tool?.type === 'custom') {
      if (!tool.custom) return tool
      const { format, ...definition } = tool.custom
      const shape = format?.type === 'grammar' ? { type: 'grammar', ...format.grammar } : format
      return { type: 'custom', ...definition, ...(shape ? { format: shape } : {}) }
    }
    if (tool?.name) {
      return {
        type: 'function',
        name: tool.name,
        description: tool.description || '',
        parameters: tool.input_schema || tool.parameters || { type: 'object', properties: {} },
        ...(typeof tool.strict === 'boolean' && { strict: tool.strict }),
      }
    }
    return tool
  })
}

export function codexCompatibleFunctionTools(tools) {
  if (!Array.isArray(tools)) return null
  let changed = false
  const compatible = tools.map((tool) => {
    if (tool?.type !== 'function' || tool.strict !== undefined) return tool
    const { function: nested, ...flat } = tool
    const definition = nested || tool
    if (definition.strict !== undefined || typeof definition.name !== 'string' || !definition.parameters) return tool
    changed = true
    // Codex honors strict only on the flat Responses function definition.
    return { ...flat, ...nested, type: 'function', strict: false }
  })
  return changed ? compatible : null
}

export function chatToCodexResponses(body = {}) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const customCalls = new Set()
  const input = messages.flatMap((message) => chatMessageToItems(message, customCalls))
  const out = {
    model: body.model,
    input,
    stream: body.stream !== false,
    store: false,
  }
  const tools = toolsToCodex(body.tools)
  if (tools) out.tools = tools
  const choice = responsesToolChoice(body.tool_choice)
  if (choice) out.tool_choice = choice
  if (body.reasoning) out.reasoning = body.reasoning
  if (body.reasoning_effort) out.reasoning_effort = body.reasoning_effort
  if (body.max_tokens || body.max_completion_tokens) {
    out.max_output_tokens = body.max_tokens || body.max_completion_tokens
  }
  if (body.prompt_cache_key) out.prompt_cache_key = body.prompt_cache_key
  if (body.service_tier != null) out.service_tier = body.service_tier
  return out
}

export function completionsToCodexResponses(body = {}) {
  const prompt = Array.isArray(body.prompt) ? body.prompt.join('\n') : String(body.prompt || '')
  const out = {
    model: body.model,
    input: codexTextInput(prompt),
    stream: body.stream !== false,
    store: false,
  }
  if (body.reasoning) out.reasoning = body.reasoning
  if (body.reasoning_effort) out.reasoning_effort = body.reasoning_effort
  if (body.prompt_cache_key) out.prompt_cache_key = body.prompt_cache_key
  if (body.service_tier != null) out.service_tier = body.service_tier
  return out
}

/** Official Codex Responses user turn. ChatGPT Codex rejects string `input`. */
export function codexTextInput(text) {
  return [
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: String(text || '') }],
    },
  ]
}

export const CODEX_REASONING_EFFORTS = CODEX_EFFORTS
export const DEFAULT_CODEX_REASONING_EFFORT = 'medium'

export function normalizeCodexReasoningEffort(raw) {
  const effort = String(raw || '')
    .trim()
    .toLowerCase()
  if (!effort || effort === 'none' || effort === 'off') return ''
  if (CODEX_REASONING_EFFORTS.includes(effort)) return effort
  return DEFAULT_CODEX_REASONING_EFFORT
}

/**
 * Official Codex sends the persistent tier as `reasoning.effort: "disabled"`.
 * It is a wire level, not an omission: unlike `none` / `off` the field stays on
 * the request, so native Responses must pass it through instead of clamping it
 * to the default. Only the native dialect qualifies; converted dialects have no
 * persistent tier to preserve.
 */
export const CODEX_PERSISTENT_REASONING_EFFORT = 'disabled'

export function isCodexPersistentEffort(raw) {
  return typeof raw === 'string' && raw.trim().toLowerCase() === CODEX_PERSISTENT_REASONING_EFFORT
}

function stripUnsupportedCodexFields(body = {}, nativeResponses = false) {
  const next = { ...body }
  // Official Codex wire uses `priority`. Public API alias `fast` is rejected upstream.
  if (typeof next.service_tier === 'string' && next.service_tier.trim().toLowerCase() === 'fast') {
    next.service_tier = 'priority'
  }
  delete next.max_output_tokens
  delete next.max_completion_tokens
  delete next.max_tokens
  delete next.temperature
  delete next.prompt_cache_retention
  // Only `reasoning.effort` carries the persistent tier, matching the Rust Responses parser.
  const effort =
    nativeResponses && isCodexPersistentEffort(next.reasoning?.effort)
      ? CODEX_PERSISTENT_REASONING_EFFORT
      : normalizeCodexReasoningEffort(firstNonEmptyEffort(next.reasoning?.effort, next.reasoning_effort))
  delete next.reasoning_effort
  if (effort) {
    next.reasoning = {
      ...(next.reasoning && typeof next.reasoning === 'object' ? next.reasoning : {}),
      effort,
    }
  } else if (nativeResponses && next.reasoning && typeof next.reasoning === 'object') {
    const { effort: _effort, ...rest } = next.reasoning
    if (Object.keys(rest).length) next.reasoning = rest
    else delete next.reasoning
  } else {
    delete next.reasoning
  }
  if (next.tool_choice != null) {
    const choice = responsesToolChoice(next.tool_choice)
    if (choice) next.tool_choice = choice
    else delete next.tool_choice
  }
  if (Array.isArray(next.input)) {
    next.input = next.input.map((item) => {
      if (item && typeof item === 'object' && item.type === 'message' && item.role === 'system') {
        return { ...item, role: 'developer' }
      }
      return item
    })
  }
  return next
}

export function normalizeCodexResponsesInput(body = {}) {
  const next = { ...body }
  if (typeof next.input === 'string') next.input = codexTextInput(next.input)
  else if (!Array.isArray(next.input) && Array.isArray(next.messages)) {
    return stripUnsupportedCodexFields(chatToCodexResponses(next))
  }
  return stripUnsupportedCodexFields(next, true)
}

function anthropicMessageToChat(message) {
  if (!Array.isArray(message?.content)) return [message]
  const messages = []
  let content = []
  // Flush at each tool boundary so mixed text and parallel tool results keep their order.
  const flush = () => {
    if (content.length) messages.push({ ...message, content })
    content = []
  }
  for (const block of message.content) {
    if (message.role === 'assistant' && block?.type === 'tool_use') {
      flush()
      messages.push({
        role: 'assistant',
        tool_calls: [
          {
            id: block.id,
            type: 'function',
            function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
          },
        ],
      })
      continue
    }
    if (message.role === 'user' && block?.type === 'tool_result') {
      flush()
      messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: block.content })
      continue
    }
    content.push(block)
  }
  flush()
  return messages
}

export function anthropicToCodexResponses(body = {}) {
  const messages = Array.isArray(body.messages) ? body.messages.flatMap(anthropicMessageToChat) : []
  const system = body.system == null || body.system === '' ? [] : [{ role: 'system', content: body.system }]
  return chatToCodexResponses({
    model: body.model,
    messages: [...system, ...messages],
    tools: body.tools,
    tool_choice: body.tool_choice,
    stream: body.stream,
    max_tokens: body.max_tokens,
  })
}

export function toCodexResponses(protocol, body, convert = {}, alias) {
  const stripped = stripCodexIdentity(body)
  const fast = normalizeSpeedAliasBody(stripped, alias)
  if (!fast.ok) return fast
  const normalized = fast.body
  if (protocol === 'openai.responses') {
    const reasoning = codexReasoning(normalized)
    if (reasoning.sdkError) return {
      ok: false, code: 'invalid_persistent_request', param: reasoning.sdkError,
      message: '持续推理需要完整输入、24h 截止设置和托管 clock 工具，不能同时指定推理档位。',
    }
    if (reasoning.invalid) return {
      ok: false, code: 'invalid_reasoning_effort', param: reasoning.invalid, message: '无效的推理档位。',
    }
    return {
      ok: true,
      reasoning,
      body: normalizeCodexResponsesInput(normalized),
      converted: typeof normalized.input === 'string',
    }
  }
  if (protocol === 'openai.chat' && convert.chat_to_codex !== false) {
    // Unforwardable audio is a locatable 400, never a silently truncated 200.
    const audioReject = codexAudioRejection(normalized)
    if (audioReject) {
      return {
        ok: false,
        code: audioReject,
        message:
          audioReject === 'unsupported_audio_format'
            ? `input_audio.format must be one of ${CODEX_AUDIO_FORMATS.join(', ')}`
            : 'input_audio requires base64 data',
      }
    }
    return { ok: true, body: stripUnsupportedCodexFields(chatToCodexResponses(normalized)), converted: true }
  }
  if (protocol === 'openai.completions' && convert.completions_to_codex !== false) {
    return { ok: true, body: stripUnsupportedCodexFields(completionsToCodexResponses(normalized)), converted: true }
  }
  if (protocol === 'anthropic.messages' && convert.anthropic_to_codex === true) {
    return { ok: true, body: stripUnsupportedCodexFields(anthropicToCodexResponses(normalized)), converted: true }
  }
  return { ok: false, code: 'protocol_not_allowed' }
}

export function createChatSseState(id = 'codex') {
  return { id, seq: 0, tools: new Map(), sawTool: false, finished: false }
}

function chatChunk(id, delta, finish, extra = {}) {
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...extra,
  })}\n\n`
}

// A terminal snapshot may include leading items not numbered by the live tool
// stream. Prefer an explicit ID; a position alone may only fill missing identity.
function bindTool(state, type, index, envelopeId, item) {
  const toolKey = (field, id) => (id != null && id !== '' ? type + ':' + field + ':' + id : undefined)
  const itemId = item?.id || envelopeId
  const callId = item?.call_id
  const itemKey = toolKey('item', itemId)
  const outerKey = toolKey('item', envelopeId)
  const callKey = toolKey('call', callId)
  const position = toolKey('index', index)
  const aliases = state.tools
  let slot = aliases.get(callKey) || aliases.get(itemKey) || aliases.get(outerKey)
  if (!slot) {
    // Older streams can use one ID for both roles when only one was supplied.
    const compatible = (candidate) =>
      candidate &&
      (!callId || !candidate.callId || candidate.callId === callId) &&
      (!itemId || !candidate.itemId || candidate.itemId === itemId)
    const legacy =
      (!callId && aliases.get(toolKey('call', itemId))) || (!itemId && aliases.get(toolKey('item', callId)))
    const positional = aliases.get(position)
    if (compatible(legacy)) slot = legacy
    else if (compatible(positional)) slot = positional
  }
  slot ??= { index: state.seq++, type, id: '', name: '', args: '', header: false }
  if (callId) slot.callId = callId
  if (itemId) slot.itemId = itemId
  slot.id = slot.callId || slot.itemId || ''
  if (Number.isInteger(index)) slot.outputIndex = index
  if (item?.namespace !== undefined) slot.namespace = item.namespace
  for (const key of [callKey, itemKey, outerKey, position]) if (key !== undefined) aliases.set(key, slot)
  state.sawTool = true
  return slot
}

function applyToolEvent(state, event) {
  const action = event.type
  const item = action === 'response.output_item.added' || action === 'response.output_item.done' ? event.item : null
  let type
  if (isResponseTool(item)) type = item.type
  else if (action === 'response.function_call_arguments.delta' || action === 'response.function_call_arguments.done')
    type = 'function_call'
  else if (action === 'response.custom_tool_call_input.delta' || action === 'response.custom_tool_call_input.done')
    type = 'custom_tool_call'
  else return null
  const slot = bindTool(state, type, event.output_index, event.item_id, item)
  const source = item || event
  if (source.name) slot.name = source.name
  let piece = ''
  if (action.endsWith('.delta')) {
    if (typeof event.delta === 'string') piece = event.delta
    slot.args += piece
  } else {
    const full = source.arguments ?? source.input
    if (typeof full === 'string' && full !== slot.args) {
      if (!full.startsWith(slot.args))
        throw Object.assign(new Error('Upstream tool arguments disagree with the streamed prefix'), {
          code: 'tool_arguments_mismatch',
        })
      piece = full.slice(slot.args.length)
      slot.args = full
    }
  }
  const start = !slot.header
  slot.header = true
  return { slot, start, piece, done: action.endsWith('.done') }
}

function finishTools(state, output, emit) {
  for (const [output_index, item] of (output || []).entries()) {
    const tool = applyToolEvent(state, { type: 'response.output_item.done', output_index, item })
    if (tool) emit(tool)
  }
}

function chatToolDeltas({ slot, start, piece }, nativeCustom) {
  const type = nativeCustom && slot.type === 'custom_tool_call' ? 'custom' : 'function'
  const field = type === 'custom' ? 'input' : 'arguments'
  const calls = []
  if (start) calls.push({ index: slot.index, id: slot.id, type, [type]: { name: slot.name, [field]: '' } })
  if (piece) calls.push({ index: slot.index, [type]: { [field]: piece } })
  return calls
}

function incompleteStopReason(response) {
  if (response?.status !== 'incomplete') return null
  const reason = response.incomplete_details?.reason
  if (reason === 'max_output_tokens') return 'max_tokens'
  if (reason === 'content_filter') return 'refusal'
  return null
}

function responsesSseError(event) {
  if (
    event.type !== 'response.failed' &&
    event.type !== 'response.error' &&
    event.type !== 'error' &&
    !(event.type === 'response.done' && event.response?.status !== 'completed') &&
    !(event.type === 'response.incomplete' && event.response?.status !== 'incomplete')
  )
    return null
  return (
    event.error || event.response?.error || { type: 'upstream_error', message: 'Upstream returned a Responses error' }
  )
}

export function responsesSseToChatChunk(line, id = 'codex', state = null, parsed) {
  const session = state || createChatSseState(id)
  if (session.finished) return null
  parsed ??= parseResponsesSseLine(line)
  if (parsed.skip) return null
  if (parsed.done) {
    session.finished = true
    return 'data: [DONE]\n\n'
  }
  const event = parsed.event || {}
  const type = event.type || ''
  const error = responsesSseError(event)
  if (error) {
    session.finished = true
    return `data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`
  }
  const tool = applyToolEvent(session, event)
  if (tool) {
    const calls = chatToolDeltas(tool, session.nativeCustomTools)
    return calls.length ? chatChunk(session.id, { tool_calls: calls }) : null
  }
  if (type.startsWith('response.reasoning_') && typeof event.delta === 'string' && event.delta) {
    return chatChunk(session.id, { reasoning_content: event.delta })
  }
  if (
    type === 'response.output_text.delta' ||
    (typeof event.delta === 'string' && event.delta && type !== 'response.completed' && type !== 'response.done')
  ) {
    return chatChunk(session.id, { content: event.delta || event.text || '' })
  }
  if (type === 'response.completed' || type === 'response.done' || type === 'response.incomplete') {
    const calls = []
    finishTools(session, event.response?.output, (tool) =>
      calls.push(...chatToolDeltas(tool, session.nativeCustomTools)),
    )
    const usage = openaiChatUsageFromExtract(extractOpenaiUsage(event.response?.usage || event.usage))
    const repaired = calls.length ? chatChunk(session.id, { tool_calls: calls }) : ''
    const stop = incompleteStopReason(event.response)
    const finish = stop ? claudeStopReasonToOpenAIFinish(stop) : session.sawTool ? 'tool_calls' : 'stop'
    session.finished = true
    return `${repaired}${chatChunk(session.id, {}, finish, usage ? { usage } : {})}data: [DONE]\n\n`
  }
  return null
}

export function parseResponsesSseLine(line) {
  const trimmed = String(line || '').trim()
  if (!trimmed.startsWith('data:')) return { skip: true }
  const data = trimmed.slice(5).trim()
  if (!data) return { skip: true }
  if (data === '[DONE]') return { done: true }
  try {
    return { event: JSON.parse(data) }
  } catch {
    return { skip: true }
  }
}

/**
 * kin-codex-kernel labels every Responses SSE frame `event: response`. OpenAI names each
 * frame after its payload (`event: response.created`, `event: response.output_text.delta`,
 * ...), and relays such as claude-code-hub classify frames by that name, so a kernel stream
 * reads to them as one with no content and no completion. Returns a per-stream mapper from
 * one raw kernel line to the text to write: the kernel's event line is held and re-emitted
 * as `event: <data.type>` in front of its data line ('' while held).
 */
export function createResponsesSseEventNamer() {
  let held = null
  return (line, eventType) => {
    const raw = String(line ?? '')
    if (raw.startsWith('event:')) {
      held = raw
      return ''
    }
    if (!raw.startsWith('data:')) return `${raw}\n`
    const type = typeof eventType === 'string' ? eventType : parseResponsesSseLine(raw).event?.type
    const name = typeof type === 'string' && type ? `event: ${type}` : held
    held = null
    return name ? `${name}\n${raw}\n` : `${raw}\n`
  }
}

export function responsesFailedEvent(error, responseId, sequenceNumber, response) {
  return {
    type: 'response.failed',
    ...(sequenceNumber != null && { sequence_number: sequenceNumber }),
    response: { object: 'response', ...(responseId && { id: responseId }), ...response, status: 'failed', error },
  }
}

function outputTextFromCodex(body = {}) {
  const resp = body.response && typeof body.response === 'object' ? body.response : body
  const chunks = []
  const walk = (node) => {
    if (!node) return
    if (typeof node === 'string') {
      chunks.push(node)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (typeof node !== 'object') return
    if (typeof node.text === 'string') chunks.push(node.text)
    if (typeof node.output_text === 'string') chunks.push(node.output_text)
    walk(node.content)
    walk(node.output)
  }
  walk(resp.output)
  if (!chunks.length && typeof resp.output_text === 'string') chunks.push(resp.output_text)
  return chunks.join('')
}

export function createAnthropicSseState() {
  return { ...createChatSseState('msg_codex'), started: false, model: '', text: '', textIndex: null }
}

function anthropicEvent(type, payload) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`
}

export function responsesSseToAnthropicEvents(
  line,
  state = createAnthropicSseState(),
  parsed = parseResponsesSseLine(line),
) {
  if (parsed.skip || state.finished) return null
  const event = parsed.event || {}
  const type = event.type || ''
  const error = responsesSseError(event)
  if (error) {
    state.finished = true
    return buildAnthropicSseError(error)
  }
  if (event.response?.id) state.id = event.response.id
  if (event.response?.model) state.model = event.response.model
  const frames = []
  const ensureStart = () => {
    if (state.started) return
    state.started = true
    frames.push(
      anthropicEvent('message_start', {
        message: {
          id: state.id,
          type: 'message',
          role: 'assistant',
          model: state.model || 'gpt',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }),
    )
  }
  const toolInput = (index, partial_json) =>
    frames.push(anthropicEvent('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json } }))
  const closeTool = (slot) => {
    if (slot.closed) return
    if (slot.type === 'custom_tool_call') toolInput(slot.index, '"}')
    frames.push(anthropicEvent('content_block_stop', { index: slot.index }))
    slot.closed = true
  }
  const emitTool = ({ slot, start, piece, done }) => {
    ensureStart()
    const custom = slot.type === 'custom_tool_call'
    if (start) {
      frames.push(
        anthropicEvent('content_block_start', {
          index: slot.index,
          content_block: { type: 'tool_use', id: slot.id, name: slot.name, input: {} },
        }),
      )
      if (custom) toolInput(slot.index, '{"input":"')
    }
    if (piece) toolInput(slot.index, custom ? JSON.stringify(piece).slice(1, -1) : piece)
    if (done) closeTool(slot)
  }
  const tool = applyToolEvent(state, event)
  if (tool) {
    emitTool(tool)
    return frames.join('') || null
  }
  if (type === 'response.output_text.delta' || (type.startsWith('response.reasoning_') && event.delta)) {
    const content = event.delta || event.text || ''
    if (!content) return null
    ensureStart()
    if (state.textIndex == null) {
      state.textIndex = state.seq++
      frames.push(
        anthropicEvent('content_block_start', { index: state.textIndex, content_block: { type: 'text', text: '' } }),
      )
    }
    state.text += content
    frames.push(
      anthropicEvent('content_block_delta', { index: state.textIndex, delta: { type: 'text_delta', text: content } }),
    )
    return frames.join('')
  }
  if (type === 'response.completed' || type === 'response.done' || type === 'response.incomplete' || parsed.done) {
    ensureStart()
    finishTools(state, event.response?.output, emitTool)
    for (const slot of new Set(state.tools.values())) closeTool(slot)
    if (state.textIndex != null) frames.push(anthropicEvent('content_block_stop', { index: state.textIndex }))
    frames.push(
      anthropicEvent('message_delta', {
        delta: { stop_reason: incompleteStopReason(event.response) || (state.sawTool ? 'tool_use' : 'end_turn') },
        usage: openaiAnthropicUsageFromExtract(extractOpenaiUsage(event.response?.usage || event.usage)),
      }),
    )
    frames.push(anthropicEvent('message_stop', {}))
    state.finished = true
    return frames.join('')
  }
  return null
}

export function recordCompletedResponseItem(items, event) {
  if (event.type === 'response.output_item.done' && Number.isInteger(event.output_index) && event.item)
    items.set(event.output_index, event.item)
}

// Lite terminal frames can omit items delivered earlier in response.output_item.done.
export function mergeCompletedResponseItems(output, completedItems, relativeToolIndices = false) {
  const terminal = Array.isArray(output) ? output : []
  // Maps and arrays can be scanned twice. A generator may reuse its pair on every yield.
  let entries = completedItems
  if (!(entries instanceof Map) && !Array.isArray(entries))
    entries = Array.from(entries, ([index, item]) => [index, item])
  let last = -Infinity
  let matched = true
  for (const [index, item] of entries) {
    if (!Number.isInteger(index) || index < last) {
      entries = [...entries].sort(([a], [b]) => a - b)
      matched = false
      break
    }
    last = index
    if (!matched) continue
    const final = index >= 0 && index < terminal.length ? terminal[index] : undefined
    matched =
      (item?.id && item.id === final?.id) ||
      (item?.call_id && item.type === final?.type && item.call_id === final?.call_id)
  }
  if (matched) return terminal.slice()

  // Some streams number only tools after a terminal-only message prefix.
  const relative =
    relativeToolIndices &&
    !isResponseTool(terminal[0]) &&
    Iterator.from(entries).every(([index, item], i) => index === i && isResponseTool(item))
  const first = relative ? terminal.findIndex(isResponseTool) : 0
  const offset = first < 0 ? terminal.length : first

  const ids = new Set()
  // Keep the type and call ID as separate keys. Both can contain colons.
  const calls = new Map()
  function accept(item, initial = false) {
    const id = item?.id
    const call = item?.call_id
    const group = call && calls.get(item.type)
    // A discarded call must not reserve its item ID, and vice versa.
    if (!initial && group && group.has(call)) return false
    const size = ids.size
    if (id) ids.add(id)
    if (!initial && id && ids.size === size) return false
    if (group) group.add(call)
    else if (call) calls.set(item.type, new Set([call]))
    return true
  }
  for (const item of terminal) accept(item, true)

  // The untouched tail stays in input order until the gap needs to move.
  const prefix = []
  let suffix = terminal
  function move(from, to) {
    if (from.length - 1 in from) to.push(from.pop())
    else {
      from.length--
      to.length++ // Preserve a hole as distinct from an explicit undefined.
    }
  }
  for (const [position, item] of entries) {
    if (!accept(item)) continue
    const index = offset ? position + offset : position
    if (index !== prefix.length && suffix === terminal) suffix = terminal.slice().reverse()
    const n = Math.trunc(index) || 0
    const length = prefix.length + suffix.length
    const cut = n < 0 ? Math.max(0, length + n) : n
    while (prefix.length > cut) move(prefix, suffix)
    while (prefix.length < cut && suffix.length) move(suffix, prefix)
    if (!item?.id && !item?.call_id) {
      const head = suffix === terminal ? terminal[0] : suffix.at(-1)
      const atIndex = n >= 0 && (index === n || String(index) === String(n))
      const current = atIndex ? head : index === 'length' ? length : prefix[index]
      if (isDeepStrictEqual(current, item)) continue
    }
    prefix.push(item)
  }
  if (!suffix.length) return prefix
  return prefix.concat(suffix === terminal ? terminal : suffix.reverse())
}

export function assembleCodexBodyFromSse(chunks = [], fallback = {}) {
  return assembleCodexBodyFromEvents(
    Iterator.from(chunks).map((line) => parseResponsesSseLine(line).event),
    fallback,
  )
}

// A lite stream may finalize a message without repeating all its text parts.
// Overlay deltas only on missing text. An explicit terminal message remains authoritative.
function responseHasMessage(items) {
  return items.some((item) => item?.type === 'message' || item?.content?.length)
}

function isResponseTool(item) {
  return item?.type === 'function_call' || item?.type === 'custom_tool_call'
}

function recoverMissingMessageParts(completed, deltas, terminal) {
  const messages = [...completed].filter(([, item]) => item?.type === 'message')
  const terminalHasMessage = responseHasMessage(terminal)
  if (!messages.length) return terminalHasMessage ? '' : deltas.map((event) => event.delta || '').join('')
  const terminalIds = new Set(terminal.map((item) => item?.id).filter(Boolean))
  const byId = new Map(messages.filter(([, item]) => item.id).map(([index, item]) => [item.id, index]))
  const soleIndex = messages.length === 1 ? messages[0][0] : undefined
  const repairs = new Map()
  const unattributed = []
  for (const event of deltas) {
    if (!event.delta) continue
    const index = Number.isInteger(event.output_index)
      ? event.output_index
      : event.item_id
        ? byId.get(event.item_id)
        : soleIndex
    const item = completed.get(index)
    if (terminalIds.size && terminalIds.has(item?.id || event.item_id)) continue
    if (terminalHasMessage && !item?.id && !event.item_id && terminal[index]?.type === 'message') continue
    if (index === undefined || (item && item.type !== 'message')) {
      if (!terminalHasMessage) unattributed.push(event.delta)
      continue
    }
    const part = Number.isInteger(event.content_index) && event.content_index >= 0 ? event.content_index : 0
    let repair = repairs.get(index)
    const block = repair?.parts.get(part)
    if (block) {
      block.text += event.delta
      continue
    }
    if (item?.content?.[part]?.type === 'output_text' && item.content[part].text) continue
    if (!repair) {
      const message = item || { type: 'message', role: 'assistant', ...(event.item_id && { id: event.item_id }) }
      repair = { item: message, parts: new Map() }
      repairs.set(index, repair)
    }
    repair.parts.set(part, { type: 'output_text', text: String(event.delta) })
  }
  for (const [index, { item, parts }] of repairs) {
    // Empty placeholders own their original index and annotations. Insertions
    // use wire positions in the growing output and must never overwrite a shifted part.
    const original = Array.isArray(item.content) ? item.content : []
    const content = []
    let cursor = 0
    for (const part of [...parts.keys()].sort((a, b) => a - b)) {
      const block = parts.get(part)
      if (original[part]?.type === 'output_text') {
        while (cursor < part) content.push(original[cursor++])
        content.push({ ...original[cursor++], text: block.text })
      } else {
        while (content.length < part && cursor < original.length) content.push(original[cursor++])
        content.push(block)
      }
    }
    while (cursor < original.length) content.push(original[cursor++])
    completed.set(index, { ...item, content })
  }
  const remainder = unattributed.join('')
  if (remainder) {
    const ordered = messages.sort(([a], [b]) => a - b).map(([index]) => completed.get(index))
    if (outputTextFromCodex({ output: ordered }) === remainder) return ''
  }
  return remainder
}

export function assembleCodexBodyFromEvents(events, fallback = {}) {
  const assembler = createCodexResponseAssembler()
  for (const event of events) if (!assembler.push(event)) break
  return assembler.finish(fallback)
}

// Streaming callers can discard each decoded event as soon as it is observed.
// Some kernel transports provide the fallback response only after the stream ends.
export function createCodexResponseAssembler() {
  const observed = Object.create(null)
  const state = createChatSseState()
  const deltas = []
  const received = new Map()
  let observedUsage, observedOutput, failure

  function push(event) {
    if (failure) return false
    if (!event) return true
    if (event.response) Object.assign(observed, event.response)
    if (event.response?.usage || event.usage) observedUsage = event.response?.usage || event.usage
    if (event.response?.output) observedOutput = event.response.output
    if (event.type === 'response.output_text.delta') {
      // A decoder may reuse its event. Retain only the text and its routing fields.
      const { output_index, item_id, content_index, delta } = event
      const last = deltas[deltas.length - 1]
      if (
        last &&
        last.output_index === output_index &&
        last.item_id === item_id &&
        last.content_index === content_index &&
        typeof delta === 'string' &&
        typeof last.delta === 'string'
      ) {
        last.delta += delta
      } else {
        deltas.push({ output_index, item_id, content_index, delta })
      }
      return true
    }
    recordCompletedResponseItem(received, event)
    try {
      applyToolEvent(state, event)
      return true
    } catch (error) {
      // Continue draining the transport: an explicit upstream failure still takes precedence.
      failure = error
      return false
    }
  }

  function finish(fallback = {}) {
    if (failure) throw failure
    const base = fallback.response || fallback
    const response = { ...base, ...observed }
    const usage = observedUsage || base.usage || {}
    let output = observedOutput || base.output || []
    const completed = state.sawTool || deltas.length ? new Map(received) : received
    const unindexed = []
    if (state.sawTool) {
      const supplied = { function_call: new Map(), custom_tool_call: new Map() }
      for (const item of output) {
        if (isResponseTool(item)) supplied[item.type].set(item.call_id || item.id, item)
      }
      for (const slot of new Set(state.tools.values())) {
        const done = completed.get(slot.outputIndex)
        const authoritative = supplied[slot.type].get(slot.id || slot.itemId)
        const tool = authoritative || {
          type: slot.type,
          ...(slot.itemId ? { id: slot.itemId } : {}),
          ...(slot.namespace !== undefined ? { namespace: slot.namespace } : {}),
          call_id: slot.id,
          name: slot.name,
          [slot.type === 'custom_tool_call' ? 'input' : 'arguments']: slot.args,
        }
        if (slot.outputIndex !== undefined && (!done || done.type === slot.type))
          completed.set(slot.outputIndex, done && !authoritative ? { ...tool, ...done } : tool)
        else if (!authoritative) unindexed.push(tool)
      }
    }
    const missingText = deltas.length ? recoverMissingMessageParts(completed, deltas, output) : ''
    output = completed.size ? mergeCompletedResponseItems(output, completed, true) : [...output]
    for (const item of unindexed) output.push(item)
    if (missingText || !responseHasMessage(output)) {
      const text = missingText || (!deltas.length ? outputTextFromCodex(response) : '')
      if (text || !output.length)
        output.unshift({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
    }
    return { ...response, output, usage }
  }

  return { push, finish }
}

/** Conversion errors a client should see as a structured 502, not a crash. */
export function isToolArgumentsError(error) {
  return error?.code === 'tool_arguments_mismatch' || error?.code === 'tool_arguments_invalid'
}

function toolUseInput(item) {
  if (item.type === 'custom_tool_call') return { input: item.input || '' }
  const args = item.arguments
  if (args && typeof args === 'object' && !Array.isArray(args)) return args
  let parsed = null
  try {
    parsed = JSON.parse(args || '{}')
  } catch {}
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  const error = new Error(`Codex tool ${item.name || item.call_id || ''} arguments are not a JSON object`)
  error.code = 'tool_arguments_invalid'
  throw error
}

export function restoreCodexChatCustomTools(chat, response) {
  const message = chat.choices?.[0]?.message
  if (!message?.tool_calls?.length) return chat
  const custom = new Map(
    (response.output || [])
      .filter((item) => item.type === 'custom_tool_call')
      .map((item) => [item.call_id || item.id, item]),
  )
  message.tool_calls = message.tool_calls.map((call) => {
    const item = custom.get(call.id)
    return item ? { id: call.id, type: 'custom', custom: { name: item.name, input: item.input } } : call
  })
  return chat
}

export function codexBodyToAnthropicMessage(body = {}, model = '') {
  const resp = body?.response && typeof body.response === 'object' ? body.response : body
  const content = []
  for (const item of resp.output || []) {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      content.push({ type: 'tool_use', id: item.call_id || item.id, name: item.name, input: toolUseInput(item) })
    } else {
      for (const block of item.content || []) {
        if (block.type === 'output_text' || block.type === 'text')
          content.push({ type: 'text', text: block.text || '' })
      }
    }
  }
  if (!content.length) content.push({ type: 'text', text: outputTextFromCodex(resp) })
  return {
    id: resp?.id || 'msg_codex',
    type: 'message',
    role: 'assistant',
    model: resp?.model || model || 'gpt',
    content,
    stop_reason:
      incompleteStopReason(resp) || (content.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn'),
    usage: openaiAnthropicUsageFromExtract(extractOpenaiUsage(resp?.usage || body?.usage || {})),
  }
}

import { createHash } from 'node:crypto'
import { modelSlug, catalogModel } from './gpt-ids.mjs'

export const CODEX_EFFORTS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])

// Persistent is a native Responses mode. Validate before conversion can replace
// an unknown level with a default. Only the last change governs this turn.
export function codexReasoning(body) {
  let effort = ''
  let update
  let param = 'reasoning.effort'
  let invalid
  let unsupported
  function apply(value, field) {
    if (value == null || (typeof value === 'string' && !value.trim())) return
    const level = typeof value === 'string' ? value.trim().toLowerCase() : ''
    const persistent = level === 'disabled' && field !== 'reasoning_effort'
    if (!CODEX_EFFORTS.includes(level) && !persistent && level !== 'off') {
      invalid ??= field
      if (!level) return
    }
    effort = level === 'off' ? 'none' : level
    param = field
  }
  // The legacy alias can select an ordinary level only. A nonempty native
  // setting takes precedence, matching the outbound Responses conversion.
  apply(body?.reasoning_effort, 'reasoning_effort')
  apply(body?.reasoning?.effort, 'reasoning.effort')
  if (body?.reasoning != null && (typeof body.reasoning !== 'object' || Array.isArray(body.reasoning))) invalid = 'reasoning'
  const input = body?.input
  if (Array.isArray(input)) {
    for (const [i, item] of input.entries()) {
      if (item?.type !== 'configuration_update') continue
      const prefix = 'input[' + i + ']'
      const reasoning = item.reasoning
      if (reasoning != null && (typeof reasoning !== 'object' || Array.isArray(reasoning))) {
        invalid ??= prefix + '.reasoning'
      }
      apply(reasoning?.effort, prefix + '.reasoning.effort')
      if (param.startsWith('input[')) update = effort
      // SIWC cannot express configuration items on the wire. Never drop a
      // second setting while folding an effort update.
      if (item.text?.format != null) unsupported ??= prefix + '.text.format'
      const extra = Object.keys(reasoning || {}).find((k) => k !== 'effort' && reasoning[k] != null)
      if (extra) unsupported ??= prefix + '.reasoning.' + extra
      const field = Object.keys(item).find((k) => !['type', 'id', 'status', 'reasoning'].includes(k) && item[k] != null)
      if (field) unsupported ??= prefix + '.' + field
    }
  }
  const persistent = effort === 'disabled'
  return { effort, update, param, invalid, unsupported, persistent, requested: persistent ? 'persistent' : effort }
}

export function effectiveCodexEffort(body) {
  return codexReasoning(body).effort
}

export function effortDenied(models, model, config) {
  if (!config?.effort || config.persistent || config.effort === 'none') return null
  const levels = catalogModel(models, modelSlug(model))?.catalog?.supported_reasoning_levels
  if (!levels?.length || levels.includes(config.effort)) return null
  return { type: 'invalid_request_error', code: 'model_effort_unavailable',
    param: config.param, message: '该账号的模型目录没有开放当前推理档位。' }
}

export function persistentCapability(meta) {
  const messages = persistentMessages(meta?.model_messages)
  if (!messages) return null
  const budget = messages.persistent_turn_budget
  const clock = meta.experimental_supported_tools?.includes('clock') === true
  const signature = JSON.stringify([
    messages.persistent_instructions, budget.instructions, budget.deadline_template, budget.budget_seconds,
    budget.refresh_interval_seconds ?? null, clock, meta.supports_reasoning_effort_updates === true,
  ])
  return { id: createHash('sha256').update(signature).digest('hex'), clock }
}

export function supportsPersistentClient(version) {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?$/i.exec(String(version || '').trim())
  return !!parts && (Number(parts[1]) > 0 || Number(parts[2]) >= 177)
}

function validText(value) {
  return typeof value === 'string' && !!value.trim() && Buffer.byteLength(value) <= 64 * 1024
}

function seconds(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff
}

// Only the two model-owned sections needed by the client. Preserve their templates literally.
export function persistentMessages(messages) {
  const instructions = messages?.persistent_instructions
  const budget = messages?.persistent_turn_budget
  if (!validText(instructions) || !validText(budget?.instructions) || !validText(budget.deadline_template) ||
      !seconds(budget.budget_seconds) || !budget.budget_seconds ||
      (budget.refresh_interval_seconds != null && !seconds(budget.refresh_interval_seconds))) return null
  return {
    persistent_instructions: instructions,
    persistent_turn_budget: {
      instructions: budget.instructions,
      deadline_template: budget.deadline_template,
      budget_seconds: budget.budget_seconds,
      ...(budget.refresh_interval_seconds != null && { refresh_interval_seconds: budget.refresh_interval_seconds }),
    },
  }
}

export function persistentCatalogEntry(models, model, indexes) {
  if (!models?.length) return null
  const id = modelSlug(model)
  const entry = catalogModel(models, id, indexes)
  const meta = entry?.catalog
  return entry?.visible && meta?.supported_in_api === true &&
    meta.supported_reasoning_levels?.includes('persistent') && persistentMessages(meta.model_messages) ? meta : null
}

export function persistentError(unknown = false) {
  return unknown
    ? { type: 'api_error', code: 'persistent_catalog_unavailable', message: '暂时无法确认账号的持续推理能力。' }
    : { type: 'invalid_request_error', code: 'model_persistent_unavailable', param: 'reasoning.effort',
        message: '当前可访问的账号未为该模型和服务档位开放持续推理。' }
}

import { modelSlug, catalogModel } from './gpt-ids.mjs'

// Persistent is a client work mode. Only native Responses uses "disabled" as its wire effort.
export function codexEffortUpdate(input) {
  if (!Array.isArray(input)) return undefined
  const update = input.findLast((item) =>
    item?.type === 'configuration_update' && typeof item.reasoning?.effort === 'string' && item.reasoning.effort.trim(),
  )
  return update?.reasoning.effort.trim().toLowerCase()
}

export function effectiveCodexEffort(body) {
  return codexEffortUpdate(body?.input) ?? String(body?.reasoning?.effort || '').trim().toLowerCase()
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

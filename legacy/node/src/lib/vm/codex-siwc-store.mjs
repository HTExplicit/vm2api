import path from 'node:path'
import { decodeJwtPayload } from '../oauth/openai-jwt.mjs'
import { modelSlug, catalogModel, codexSpeedTier } from '../protocol/gpt-ids.mjs'
import { atomicWriteJson, readJsonCached } from './vm-file.mjs'

export const SIWC_CREDENTIAL_FILE = 'codex-siwc.json'
const REFRESH_LEAD_MS = 5 * 60_000

export function codexSiwcPath(projectRoot, vmId) {
  return path.join(projectRoot, 'vms', vmId, SIWC_CREDENTIAL_FILE)
}

export function readCodexSiwc(projectRoot, vmId) {
  if (!projectRoot || !vmId) return null
  return readJsonCached(codexSiwcPath(projectRoot, vmId))
}

export function writeCodexSiwc(projectRoot, vmId, record) {
  atomicWriteJson(codexSiwcPath(projectRoot, vmId), record, { mode: 0o600, durable: true })
  return record
}

export function codexSiwcOwner(account = {}) {
  const id = decodeJwtPayload(account.id_token)
  const access = decodeJwtPayload(account.access_token)
  const workspace =
    access?.['https://api.openai.com/auth']?.chatgpt_account_id ||
    id?.['https://api.openai.com/auth']?.chatgpt_account_id ||
    account.chatgpt_account_id
  return {
    subject: id?.sub || access?.sub || '',
    workspace: typeof workspace === 'string' && !workspace.startsWith('user-') ? workspace : '',
  }
}

export function sameSiwcOwner(left, right) {
  return !!left?.subject && left.subject === right?.subject && left.workspace === right.workspace
}

export function siwcModelAvailable(models, model, indexes) {
  if (!models || !model) return true
  const id = modelSlug(model)
  return indexes ? !!catalogModel(models, id, indexes) : models.some((entry) => entry.id === id)
}

// null means a legacy or missing catalog still needs its first successful refresh.
export function siwcCatalogSupportsTier(binding, model, tier, indexes) {
  if (!binding || binding.bound === false) return false
  const entry = catalogModel(binding.models, modelSlug(model), indexes)
  const catalog = entry?.catalog
  if (binding.models_fetched_at == null && (!Array.isArray(catalog?.service_tiers) || catalog.supported_in_api == null)) {
    return null
  }
  if (!entry?.visible || catalog?.supported_in_api !== true) return false
  return catalog.service_tiers?.some((item) => codexSpeedTier(item.id) === tier) === true
}

export function siwcSpeedError(model, tier) {
  const speed = tier === 'priority' ? 'Fast' : 'Ultrafast'
  return {
    type: 'invalid_request_error',
    code: 'model_' + speed.toLowerCase() + '_unavailable',
    param: 'service_tier',
    message: `可访问的账号目录没有为 ${model} 开放 ${speed}。`,
  }
}

export function siwcRefreshDue(record) {
  const accessDue =
    record.access_rejected || !record.access_token ? 0 : Math.max(0, (record.expires_at || 0) - REFRESH_LEAD_MS)
  return Math.max(accessDue, record.earliest_refresh_at || 0, record.retry_at || 0)
}

export function siwcCanRenew(record) {
  return !!(record?.client_id && record.refresh_token && ['ready', 'refresh_pending', 'save_pending'].includes(record.state))
}

export function siwcHasAccess(record, now) {
  return (
    !!record?.access_token && !record.access_rejected && record.expires_at > now && record.state !== 'reauth_required'
  )
}

export function summarizeCodexSiwc(record, owner, now = Date.now()) {
  if (!record) return null
  const ownerMatches = sameSiwcOwner(record.owner, owner)
  const bound = ownerMatches && !!record.client_id && record.state !== 'unbound'
  const access = bound && siwcHasAccess(record, now)
  const renewable = bound && siwcCanRenew(record)
  const due = renewable ? siwcRefreshDue(record) : null
  const canWait = renewable && due <= now
  const dispatch = access || canWait
  let status = bound ? record.state : 'unbound'
  if (status === 'ready' && renewable && record.retry_at > now) status = 'refresh_backoff'
  if (status === 'ready' && !access && renewable && !canWait) status = 'waiting_refresh'
  if (record.enabled && (!bound || (!access && !renewable))) status = 'reauth_required'
  const failure = record.last_refresh_error
  const unknown = record.state === 'refresh_outcome_unknown'
  return {
    enabled: record.enabled === true,
    bound,
    status,
    expires_at:
      bound && Number.isFinite(record.expires_at) && record.expires_at > 0 && record.expires_at <= 8.64e15
        ? record.expires_at
        : null,
    next_refresh_at: due,
    access_valid: access,
    renewable,
    dispatch_ready: dispatch,
    renewal_verified: bound && Number.isFinite(record.last_refresh_success_at),
    last_refresh_success_at: bound ? record.last_refresh_success_at ?? null : null,
    recovery_state: unknown ? 'refresh_outcome_unknown' : status,
    has_token: access || renewable,
    has_refresh: renewable,
    ...(ownerMatches && (failure || unknown) && {
      last_refresh_error: {
        at: failure?.at,
        stage: failure?.stage,
        code: failure?.code,
        duration_ms: failure?.duration_ms,
        http_status: failure?.http_status,
        ...(unknown && { outcome_unknown: true }),
      },
    }),
    models: bound ? record.models || null : null,
    models_fetched_at: bound ? record.models_fetched_at ?? null : null,
  }
}

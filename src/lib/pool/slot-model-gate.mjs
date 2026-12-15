import { inferClaudeTier } from './claude-tier.mjs'
import { isFableModel } from './upstream-error-policy.mjs'
import { getModelEntry, getPolicyCatalogIds, resolvePolicyModelId } from '../protocol/model-policy.mjs'
import { getGptPolicyCatalogIds, listImageToolModels, resolveGptSpeedAlias } from '../protocol/gpt-model-policy.mjs'
import { canonicalizePoolModelId, sameClaudeFamilyVersion } from '../protocol/pool-model-policy.mjs'
import { isCodexCatalogModel } from '../protocol/models.mjs'
import { isCodexVm } from '../vm/vm-kind.mjs'
import { siwcCatalogSupportsTier, siwcSpeedError } from '../vm/codex-siwc-store.mjs'

export function normalizeAllowedModels(raw) {
  if (raw == null) return null
  if (!Array.isArray(raw)) return null
  const ids = [...new Set(raw.map((item) => String(item || '').trim()).filter(Boolean))]
  return ids.length ? ids : null
}

function modelKeys(model, indexes) {
  const raw = String(model || '').trim()
  if (!raw) return []
  const cached = indexes?.keys.get(raw)
  if (cached) return cached
  const resolved = resolvePolicyModelId(raw) || raw
  const entry = getModelEntry(raw)
  const aliases = (entry?.aliases || []).map((alias) => String(alias).toLowerCase())
  const names = [raw.toLowerCase(), resolved.toLowerCase(), String(entry?.id || '').toLowerCase(), ...aliases]
  const keys = [...new Set(names.filter(Boolean))].map((value) => ({
    value,
    canonical: canonicalizePoolModelId(value),
    prefix: value + '-',
  }))
  indexes?.keys.set(raw, keys)
  return keys
}

function keysIntersect(left, right) {
  for (const a of left) {
    for (const b of right) {
      if (a.canonical === b.canonical) return true
      if (
        (a.value.startsWith(b.prefix) || b.value.startsWith(a.prefix)) &&
        sameClaudeFamilyVersion(a.value, b.value) !== false
      )
        return true
    }
  }
  return false
}

export function modelMatchesAllowlist(model, allowed, indexes) {
  if (!Array.isArray(allowed) || !allowed.length) return true
  const cached = indexes?.allowlists.get(allowed)
  if (cached) return keysIntersect(modelKeys(model, indexes), cached)
  const list = normalizeAllowedModels(allowed)
  if (!list) return true
  const request = modelKeys(model, indexes)
  if (!request.length) return false
  if (!indexes) return list.some((item) => keysIntersect(request, modelKeys(item)))
  // The list permits any of its keys. Keep the family/version check on each pair.
  const keys = list.flatMap((item) => modelKeys(item, indexes))
  indexes.allowlists.set(allowed, keys)
  return keysIntersect(request, keys)
}

export function parseAllowedModelsPatch(raw, opts = {}) {
  if (raw == null) return { ok: true, value: null }
  if (!Array.isArray(raw)) return { ok: false, error: 'allowed_models must be an array' }
  const gpt = opts.platform === 'openai' || opts.platform === 'gpt' || opts.platform === 'codex' || isCodexVm(opts.vm)
  const catalog = new Set(
    (gpt
      ? [
          ...getGptPolicyCatalogIds({ enabledOnly: false }),
          ...listImageToolModels().flatMap((model) => [model.id, ...(model.snapshots || [])]),
        ]
      : getPolicyCatalogIds({ enabledOnly: false })
    ).map((id) => id.toLowerCase()),
  )
  const ids = []
  for (const item of raw) {
    const value = String(item || '').trim()
    if (!value) continue
    if (gpt) {
      const known = catalog.has(value.toLowerCase())
      if (!known) return { ok: false, error: `unknown model: ${value}` }
      ids.push(value)
      continue
    }
    const resolved = resolvePolicyModelId(value) || value
    const entry = getModelEntry(value)
    const known =
      catalog.has(resolved.toLowerCase()) ||
      catalog.has(value.toLowerCase()) ||
      catalog.has(String(entry?.id || '').toLowerCase()) ||
      (entry?.aliases || []).some((alias) => String(alias).toLowerCase() === value.toLowerCase())
    if (!known) return { ok: false, error: `unknown model: ${value}` }
    ids.push(entry?.id || resolved)
  }
  return { ok: true, value: normalizeAllowedModels(ids) }
}

function quotaView(vm, account) {
  const unified = account?.unified && typeof account.unified === 'object' ? account.unified : {}
  const fable = unified.fable || vm?.claude?.fable || vm?.fable || {}
  return {
    fable,
    utilization_7d_oi: unified.utilization_7d_oi ?? unified['7d_oi']?.utilization ?? vm?.utilization_7d_oi,
    reset_7d_oi: unified.reset_7d_oi || unified['7d_oi']?.reset || vm?.reset_7d_oi,
    status_7d_oi: unified.status_7d_oi || unified['7d_oi']?.status || vm?.status_7d_oi,
    '7d_oi': unified['7d_oi'],
    account_tier: unified.account_tier || vm?.claude?.account_tier || vm?.account_tier,
    account_tier_source: unified.account_tier
      ? unified.account_tier_source
      : vm?.claude?.account_tier
        ? vm.claude.account_tier_source
        : vm?.account_tier_source,
    rate_limit_tier: vm?.claude?.rate_limit_tier || vm?.rate_limit_tier || unified.rate_limit_tier || null,
    usage_has_fable: unified.usage_has_fable ?? vm?.usage_has_fable ?? null,
  }
}

export function resolveSlotTier(vm, account = null) {
  const vmPlan = vm?.claude?.account_tier ? vm.claude : vm
  if (vmPlan?.account_tier_source === 'profile' && ['pro', 'max'].includes(vmPlan.account_tier))
    return vmPlan.account_tier
  const quota = quotaView(vm, account)
  if (quota.account_tier_source === 'profile' && ['pro', 'max'].includes(quota.account_tier)) return quota.account_tier
  // An explicit Pro classification must veto stale Max usage evidence. The
  // latter can survive a credential change or a Fable entitlement rejection.
  if (
    String(vm?.claude?.account_tier || vm?.account_tier || '').toLowerCase() === 'pro' ||
    String(account?.unified?.account_tier || '').toLowerCase() === 'pro'
  ) {
    return 'pro'
  }
  return inferClaudeTier(
    {
      has_token: true,
      account_tier: quota.account_tier,
      rate_limit_tier: quota.rate_limit_tier,
      fable: quota.fable,
      utilization_7d_oi: quota.utilization_7d_oi,
      reset_7d_oi: quota.reset_7d_oi,
      status_7d_oi: quota.status_7d_oi,
      usage_has_fable: quota.usage_has_fable,
    },
    quota,
  ).key
}

/** `routing.pool.fable_requires_max`, read the same way by dispatch and the panel. */
export function fableRequiresMaxEnabled(routing) {
  return routing?.pool?.fable_requires_max === true
}

/**
 * The one `fable_requires_max` predicate: with the switch on, a Claude slot
 * whose plan is not Max never receives a Fable model. Dispatch
 * (`slotAllowsModel`) and the panel's per-slot badge both call this, so the
 * badge cannot drift from what the scheduler does.
 */
export function slotDeniesFableForPlan({ vm, account = null, fableRequiresMax = false } = {}) {
  if (!fableRequiresMax || !vm || isCodexVm(vm)) return false
  return resolveSlotTier(vm, account) !== 'max'
}

export function slotAllowsModel({ vm, account = null, model, fableRequiresMax = false } = {}) {
  const requestedModel = String(model || '').trim()
  const binding = vm?.codex_siwc
  const alias = resolveGptSpeedAlias(requestedModel, { allowSiwc: binding?.enabled === true })
  if (alias.kind === 'unavailable') return { ok: false, reason: alias.errorCode }
  const modelKey = alias.kind === 'tier' ? alias.base : requestedModel
  if (!modelKey) return { ok: true }
  if (isCodexVm(vm)) {
    if (!isCodexCatalogModel(modelKey)) return { ok: false, reason: 'codex_model_required' }
    if (binding?.enabled && alias.kind === 'tier' && !siwcCatalogSupportsTier(binding, modelKey, alias.service_tier)) {
      return { ok: false, reason: siwcSpeedError(modelKey, alias.service_tier).code }
    }
  } else if (isCodexCatalogModel(modelKey)) {
    return { ok: false, reason: 'claude_model_required' }
  }
  const canonical = resolvePolicyModelId(modelKey) || modelKey
  // Before the per-account denial: a Pro slot is out for the plan, which is
  // what the caller should hear, whatever else was recorded on it.
  if (isFableModel(modelKey) && slotDeniesFableForPlan({ vm, account, fableRequiresMax })) {
    return { ok: false, reason: 'fable_requires_max' }
  }
  const deniedUntil = Number(account?.unified?.model_denied_until?.[canonical]) || 0
  if (deniedUntil > Date.now()) return { ok: false, reason: 'model_not_supported' }
  const allowed = normalizeAllowedModels(vm?.policy?.allowed_models)
  if (allowed && !modelMatchesAllowlist(modelKey, allowed)) {
    return { ok: false, reason: 'model_not_allowed' }
  }
  return { ok: true }
}

import { modelMatchesAllowlist } from '../pool/slot-model-gate.mjs'
import { codexSlotAllowsModel, isCodexSlotReady } from '../pool/codex-slot-pool.mjs'
import { catalogModel, codexSpeedTier, isAstraUltrafast, isGptSeriesId, modelSlug } from './gpt-ids.mjs'
import { nativePersistentModels, persistentGroup, withPersistentCatalogs } from './codex-persistent-catalog.mjs'
import { effortDenied } from './codex-persistent.mjs'

// A native account's own snapshot is authoritative. The global model menu can
// include tiers contributed by a different account in a completely different pool.
export function nativeTierSupport(models, model, tier) {
  const row = catalogModel(models, modelSlug(model))
  if (!row || !Array.isArray(row.catalog?.service_tiers)) return null
  return row.visible === true && row.catalog.supported_in_api === true &&
    row.catalog.service_tiers.some((entry) => codexSpeedTier(entry.id) === tier)
}

function offers(vm, model, tier) {
  if (vm.persistentUnknown || !codexSlotAllowsModel(vm, model, tier)) return false
  if (vm.codex_siwc?.enabled) return true
  return nativeTierSupport(vm.nativePersistentModels, model, tier) === true
}

// Resolve the model class once, before applying transient exclusions. A busy
// Ultrafast account should cause a downgrade, never change the key's preference.
export async function keySpeedPlan({ key, model, slots, projectRoot, siwc, version }) {
  const policy = key?.openai_speed_policy
  if (!policy || key.key_mode === 'image_only' || key.category === 'api' ||
      key.group_type === 'openai_apikey' || !isGptSeriesId(modelSlug(model))) return null
  const scoped = slots().filter((vm) => modelMatchesAllowlist(model, vm.allowed_models ?? vm.policy?.allowed_models))
  const ready = scoped.filter((vm) => isCodexSlotReady(vm) && !vm.unschedulable)
  const rows = await withPersistentCatalogs(ready, projectRoot, siwc, version, true)
  const ids = new Set(ready.map((vm) => vm.id))
  const known = rows.concat(scoped.filter((vm) => !ids.has(vm.id)).map((vm) =>
    vm.codex_siwc?.enabled ? vm : { ...vm, nativePersistentModels: nativePersistentModels(projectRoot, vm.id, true, true) }))
  const ultra = known.some((vm) => offers(vm, model, 'ultrafast'))
  const fast = known.some((vm) => offers(vm, model, 'priority'))
  const target = codexSpeedTier(ultra ? policy.ultrafast_capable : fast ? policy.fast_only : null)
  if (!target || (target === 'priority' && !fast)) return null
  return { model, rows, target, tiers: target === 'ultrafast' ? ['ultrafast', 'priority', null] : ['priority', null] }
}

export function speedChoices(plan, { excludeNodes, siwcOnly, reasoning, clock, groupId }) {
  const excluded = new Set(excludeNodes)
  const { model, rows, tiers } = plan
  const result = []
  for (const tier of tiers) {
    const only = Boolean(siwcOnly || isAstraUltrafast(model, tier))
    let candidates = rows.filter((vm) => !excluded.has('codex_vm:' + vm.id) &&
      (!only || vm.codex_siwc?.enabled) &&
      (tier ? offers(vm, model, tier) : codexSlotAllowsModel(vm, model, null)) &&
      !effortDenied(vm.codex_siwc?.enabled ? vm.codex_siwc.models : vm.nativePersistentModels, model, reasoning))
    let group
    if (reasoning?.persistent) {
      if (clock) candidates = candidates.filter((slot) => {
        const models = slot.codex_siwc?.enabled ? slot.codex_siwc.models : slot.nativePersistentModels
        return catalogModel(models, modelSlug(model))?.catalog?.experimental_supported_tools?.includes('clock')
      })
      group = persistentGroup(candidates, model, null, groupId)
      candidates = group?.slots || []
    }
    // Empty allowed-node lists mean unrestricted access in the scheduler.
    if (candidates.length) result.push({ tier, only, slots: candidates, groupId: group?.id })
  }
  return result
}

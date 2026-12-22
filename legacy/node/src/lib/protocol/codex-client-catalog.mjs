import { CODEX_EFFORTS, supportsPersistentClient } from './codex-persistent.mjs'
import { nativeTierSupport } from './codex-key-speed.mjs'
import { persistentGroup } from './codex-persistent-catalog.mjs'
import { keyAllowsVm } from '../admin/key-scope.mjs'
import { vmMatchesOwnerScope } from '../admin/resource-owner.mjs'
import { isCodexVm } from '../vm/vm-kind.mjs'
import { codexSlotAllowsModel, isCodexSlotReady } from '../pool/codex-slot-pool.mjs'
import { getGptModelPolicy, resolveGptSpeedAlias } from './gpt-model-policy.mjs'
import { catalogIndexes, catalogModel, codexSpeedTier, isAstraUltrafast } from './gpt-ids.mjs'

// Pool admission has already limited the public model list. Include authorized fallback
// slots when deciding which tools a client can use on any route for that model.
export function codexScopedSlots(vms, { keyScope, ownerScope, poolAccess, snapshot, pin }) {
  let members
  if (poolAccess && !poolAccess.legacy) {
    members = new Set(poolAccess.allowedCodexVmIds)
    let pool = poolAccess.effectivePool
    const visited = new Set([pool.id])
    const promptMode = (p) =>
      p.system_prompt_mode === 'inherit_global'
        ? snapshot?.global_prompt_policy?.mode || 'official'
        : p.system_prompt_mode
    while (!poolAccess.isDowngraded && pool.fallback_pool_id && visited.size < 3) {
      const next = snapshot?.pools?.find((entry) => entry.id === pool.fallback_pool_id)
      if (!next?.enabled || visited.has(next.id)) break
      if (poolAccess.mode === 'strict_pool' && !poolAccess.allowedPoolIds.includes(next.id)) break
      if (
        !pool.allow_cross_prompt_fallback &&
        ['anthropic', 'mixed', 'api'].includes(pool.provider_scope) &&
        promptMode(pool) !== promptMode(next)
      )
        break
      for (const member of next.members) {
        if (!member.enabled) continue
        if (member.node_type === 'codex_vm') members.add(member.node_id)
        else if (member.node_key?.startsWith('codex_vm:')) members.add(member.node_key.slice('codex_vm:'.length))
      }
      visited.add(next.id)
      pool = next
    }
  }
  return vms.filter(
    (vm) =>
      isCodexVm(vm) &&
      (!pin || vm.id === pin) &&
      vmMatchesOwnerScope(vm, ownerScope) &&
      (members ? members.has(vm.id) : keyAllowsVm(keyScope, vm)),
  )
}

export function codexCatalogSlots(vms, scope) {
  return codexScopedSlots(vms, scope).filter((vm) => isCodexSlotReady(vm) && !vm.unschedulable)
}

function catalogRoute(row, apiModelIds, indexes) {
  const astra = isAstraUltrafast(row.alias_of || row.id, row.service_tier)
  const id = astra ? 'gpt-6.2-astra' : row.alias_of || row.id
  const tier = astra ? 'ultrafast' : row.alias_of ? codexSpeedTier(row.service_tier) : null
  const codex = astra || row.family === 'codex' || row.family === 'gpt-image'
  const siwcOnly = astra || (tier && resolveGptSpeedAlias(row.id, { allowSiwc: true, indexes }).siwcOnly)
  const allows = (vm) => (!siwcOnly || vm.codex_siwc?.enabled) && codexSlotAllowsModel(vm, id, tier, null, indexes)
  return { id, tier, codex, allows, apiRoute: !astra && apiModelIds.has(row.id) }
}

export function filterCodexTierAliases(catalog, slots, apiModelIds) {
  const indexes = catalog.data.length > 1 ? catalogIndexes() : null
  const data = catalog.data.filter((row) => {
    if (!row.alias_of && !isAstraUltrafast(row.id, row.service_tier)) return true
    const { tier, codex, allows, apiRoute } = catalogRoute(row, apiModelIds, indexes)
    return !tier || apiRoute || (codex && slots.some(allows))
  })
  return { ...catalog, data }
}

// Omitted lists are wildcards. Each explicit list must offer an ordinary
// key, even if an earlier list offered it more than once. Speed tiers only
// need one eligible route. Map preserves first position and last metadata.
function routeTiers(routes, id, allowsSpeed) {
  const tiers = new Map()
  const matchedLists = new Map()
  let listCount = 0
  for (const { service_tiers: list } of routes) {
    if (!list) continue
    for (const tier of list) {
      const key = tier.id
      const speed = codexSpeedTier(key)
      if (!speed) {
        // Stamp with the list number. Repeats cannot compensate for a gap.
        if (Number.isNaN(key) || (matchedLists.get(key) ?? 0) < listCount) continue
        matchedLists.set(key, listCount + 1)
      }
      tiers.set(speed || key, tier)
    }
    listCount++
  }
  for (const [key, tier] of tiers) {
    if (matchedLists.has(key)) {
      if (matchedLists.get(key) !== listCount) tiers.delete(key)
    } else if (isAstraUltrafast(id, key) && !allowsSpeed(key)) tiers.delete(key)
    else tiers.set(key, { ...tier, id: key })
  }
  return tiers
}

const REASONING_LEVELS = CODEX_EFFORTS

export function codexClientCatalog(catalog, { clientVersion = '', slots = [], apiModelIds = new Set() } = {}) {
  const policy = getGptModelPolicy().models
  const version = /^v?0\.(\d+)\./i.exec(clientVersion)
  const allowedEfforts = version && Number(version[1]) < 144 ? REASONING_LEVELS.slice(0, -2) : REASONING_LEVELS
  const indexes = catalog.data.length > 1 ? catalogIndexes() : null
  const entries = catalog.data.map((row) => {
    const { id, tier, codex, apiRoute, allows } = catalogRoute(row, apiModelIds, indexes)
    return { row, id, tier, codex, apiRoute, candidates: codex ? slots.filter(allows) : [] }
  })
  const supportsPersistent = supportsPersistentClient(clientVersion)
  const advertised = new Map()
  for (const { row, id, tier, candidates, apiRoute } of entries) {
    if (!row.alias_of || !tier || (!candidates.length && !apiRoute)) continue
    if (!advertised.has(id)) advertised.set(id, new Set())
    advertised.get(id).add(tier)
  }
  const models = []
  for (const { row, id, codex, tier: aliasTier, apiRoute, candidates } of entries) {
    if (codex && !candidates.length && !apiRoute) continue
    const base = codex ? policy[id]?.catalog || {} : {}
    // The client may send an update on any subsequent turn, including ordinary
    // efforts. Check every eligible binding before collapsing native routes.
    const supportsUpdates = codex && !apiRoute && candidates.length > 0 && candidates.every((vm) => {
      const binding = vm.codex_siwc
      if (binding?.enabled && binding.bound === false) return false
      const models = binding?.enabled ? binding.models : vm.nativePersistentModels
      const entry = catalogModel(models, id, indexes)
      return entry?.visible === true && entry.catalog?.supported_in_api === true &&
        entry.catalog.supports_reasoning_effort_updates === true
    })
    const hasSiwc = candidates.some((vm) => vm.codex_siwc?.enabled)
    const allowsSpeed = (speed) => candidates.some((vm) => codexSlotAllowsModel(vm, id, speed, null, indexes))
    // Native routes share the policy catalog. Only collapse an all-native
    // list: a later native tier can overwrite SIWC metadata in a mixed list.
    const sources = hasSiwc ? candidates : candidates.slice(0, 1)
    const routes = sources.map((vm) => {
      if (!vm.codex_siwc?.enabled) return base
      const entry = catalogModel(vm.codex_siwc.models, id, indexes)
      return {
        ...base,
        ...(entry && { visibility: entry.visible ? 'list' : 'hide' }),
        ...entry?.catalog,
        service_tiers: (entry?.catalog?.service_tiers || []).filter((tier) =>
          codexSlotAllowsModel(vm, id, tier.id, null, indexes),
        ),
      }
    })
    if (!routes.length || apiRoute) routes.push(row.catalog || {})
    // Never spread one account's instructions into another route or an older client.
    const { model_messages: _messages, ...meta } = routes[0]
    const persistentCandidates = aliasTier ? candidates.filter((slot) =>
      slot.codex_siwc?.enabled || nativeTierSupport(slot.nativePersistentModels, id, aliasTier) !== false) : candidates
    const group = supportsPersistent ? persistentGroup(persistentCandidates, id, indexes) : null
    const persistent = group?.meta
    const efforts = (meta.supported_reasoning_levels || persistent?.supported_reasoning_levels || []).filter(
      (level) =>
        allowedEfforts.includes(level) &&
        routes.every((r) => !r.supported_reasoning_levels || r.supported_reasoning_levels.includes(level)),
    )
    if (persistent) efforts.push('persistent')
    const normal = efforts.filter((level) => level !== 'ultra' && level !== 'persistent')
    const defaultInputs = codex ? ['text', 'image'] : ['text']
    const input = ['text', 'image', 'audio'].filter(
      (m) => (m !== 'audio' || !hasSiwc) && routes.every((r) => (r.input_modalities || defaultInputs).includes(m)),
    )
    const tools = (meta.experimental_supported_tools || []).filter(
      (tool) =>
        (!hasSiwc || (tool !== 'tool_search' && tool !== 'image_generation')) &&
        routes.every((r) => r.experimental_supported_tools?.includes(tool)),
    )
    // Restricted speeds are scheduled only on entitled accounts. A different account's
    // shorter catalog cannot hide a speed available through an eligible route.
    if (group?.clock && !tools.includes('clock')) {
      tools.push('clock')
    }
    const tiers = routeTiers(routes, id, allowsSpeed)
    for (const speed of advertised.get(id) || []) {
      if (!tiers.has(speed) && (!row.alias_of || allowsSpeed(speed))) {
        tiers.set(speed, { id: speed, name: speed === 'priority' ? 'Fast' : 'Ultrafast' })
      }
    }
    models.push({
      ...meta,
      slug: row.id,
      display_name: row.display_name || row.id,
      description: meta.description || row.display_name || row.id,
      base_instructions: 'You are Codex, a coding agent. You and the user share one workspace.',
      shell_type: meta.shell_type || 'shell_command',
      visibility: routes.some((r) => !r.visibility || r.visibility === 'list') ? 'list' : meta.visibility,
      priority: meta.priority ?? models.length,
      supported_in_api: meta.supported_in_api ?? true,
      supported_reasoning_levels: efforts.map((effort) => ({ effort, description: effort })),
      ...(efforts.includes('persistent') && { model_messages: persistent.model_messages }),
      default_reasoning_level: normal.includes(meta.default_reasoning_level)
        ? meta.default_reasoning_level
        : (normal[0] ?? null),
      ...(codex && { supports_reasoning_effort_updates: supportsUpdates }),
      support_verbosity: routes.every((r) => r.support_verbosity === true),
      apply_patch_tool_type: codex && routes.every((r) => r.apply_patch_tool_type !== null) ? 'freeform' : null,
      truncation_policy: meta.truncation_policy || { mode: 'tokens', limit: 10000 },
      input_modalities: input,
      supports_search_tool: !hasSiwc && routes.every((r) => r.supports_search_tool === true),
      web_search_tool_type: routes.every((r) => r.web_search_tool_type === 'text_and_image')
        ? 'text_and_image'
        : 'text',
      web_search_provider: routes.every((r) => r.web_search_provider === meta.web_search_provider)
        ? meta.web_search_provider
        : undefined,
      service_tiers: [...tiers.values()]
        .filter((tier) => !hasSiwc || !aliasTier || tier.id === aliasTier)
        .map((tier) => ({ ...tier, description: tier.description || tier.name })),
      supports_parallel_tool_calls: routes.every((r) => r.supports_parallel_tool_calls === true),
      experimental_supported_tools: tools,
    })
  }
  return { models }
}

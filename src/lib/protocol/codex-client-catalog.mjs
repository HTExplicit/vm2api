import { supportsPersistentClient } from './codex-persistent.mjs'
import { slotPersistentCatalog } from './codex-persistent-catalog.mjs'
import { keyAllowsVm } from '../admin/key-scope.mjs'
import { vmMatchesOwnerScope } from '../admin/resource-owner.mjs'
import { isCodexVm } from '../vm/vm-kind.mjs'
import { codexSlotAllowsModel, isCodexSlotReady } from '../pool/codex-slot-pool.mjs'
import { getGptModelPolicy, resolveGptSpeedAlias } from './gpt-model-policy.mjs'
import { codexSpeedTier, isAstraUltrafast } from './gpt-ids.mjs'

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

function catalogRoutes(row, slots, apiModelIds) {
  const astra = isAstraUltrafast(row.alias_of || row.id, row.service_tier)
  const id = astra ? 'gpt-6.2-astra' : row.alias_of || row.id
  const tier = astra ? 'ultrafast' : row.alias_of ? codexSpeedTier(row.service_tier) : null
  const codex = astra || row.family === 'codex' || row.family === 'gpt-image'
  const siwcOnly = astra || (tier && resolveGptSpeedAlias(row.id, { allowSiwc: true }).siwcOnly)
  const candidates = codex
    ? slots.filter((vm) => (!siwcOnly || vm.codex_siwc?.enabled) && codexSlotAllowsModel(vm, id, tier))
    : []
  return { id, tier, codex, candidates, apiRoute: !astra && apiModelIds.has(row.id) }
}

export function filterCodexTierAliases(catalog, slots, apiModelIds) {
  const data = catalog.data.filter((row) => {
    if (!row.alias_of && !isAstraUltrafast(row.id, row.service_tier)) return true
    const { tier, candidates, apiRoute } = catalogRoutes(row, slots, apiModelIds)
    return !tier || apiRoute || candidates.length > 0
  })
  return { ...catalog, data }
}

const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

export function codexClientCatalog(catalog, { clientVersion = '', slots = [], apiModelIds = new Set() } = {}) {
  const policy = getGptModelPolicy().models
  const version = /^v?0\.(\d+)\./i.exec(clientVersion)
  const allowedEfforts = version && Number(version[1]) < 144 ? REASONING_LEVELS.slice(0, -2) : REASONING_LEVELS
  const entries = catalog.data.map((row) => ({ row, ...catalogRoutes(row, slots, apiModelIds) }))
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
    const hasSiwc = candidates.some((vm) => vm.codex_siwc?.enabled)
    const routes = candidates.map((vm) => {
      if (!vm.codex_siwc?.enabled) return base
      const entry = vm.codex_siwc.models?.find((model) => model.id === id)
      return {
        ...base,
        ...(entry && { visibility: entry.visible ? 'list' : 'hide' }),
        ...entry?.catalog,
        service_tiers: (entry?.catalog?.service_tiers || []).filter((tier) => codexSlotAllowsModel(vm, id, tier.id)),
      }
    })
    if (!routes.length || apiRoute) routes.push(row.catalog || {})
    // Never spread one account's instructions into another route or an older client.
    const { model_messages: _messages, ...meta } = routes[0]
    const persistent = supportsPersistentClient(clientVersion)
      ? candidates.map((vm) => slotPersistentCatalog(vm, id)).find(Boolean)
      : null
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
    if (efforts.includes('persistent') && persistent.experimental_supported_tools?.includes('clock') && !tools.includes('clock')) {
      tools.push('clock')
    }
    const tiers = new Map()
    for (const route of routes) {
      for (const tier of route.service_tiers || []) {
        const speed = codexSpeedTier(tier.id)
        if (isAstraUltrafast(id, speed) && !candidates.some((vm) => codexSlotAllowsModel(vm, id, speed))) continue
        if (speed || routes.every((r) => !r.service_tiers || r.service_tiers.some((t) => t.id === tier.id))) {
          tiers.set(speed || tier.id, speed ? { ...tier, id: speed } : tier)
        }
      }
    }
    for (const speed of advertised.get(id) || []) {
      if (!tiers.has(speed) && (!row.alias_of || candidates.some((vm) => codexSlotAllowsModel(vm, id, speed)))) {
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

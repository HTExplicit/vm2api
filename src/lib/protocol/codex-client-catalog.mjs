import { keyAllowsVm } from '../admin/key-scope.mjs'
import { vmMatchesOwnerScope } from '../admin/resource-owner.mjs'
import { isCodexVm } from '../vm/vm-kind.mjs'
import { codexSlotAllowsModel, siwcUltrafastModel, isCodexSlotReady } from '../pool/codex-slot-pool.mjs'
import { getGptModelPolicy } from './gpt-model-policy.mjs'
import { isAstraUltrafast } from './gpt-ids.mjs'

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

export function filterCodexTierAliases(catalog, slots, apiModelIds) {
  const data = catalog.data.filter((row) => {
    const restricted = siwcUltrafastModel(row.alias_of || row.id, row.service_tier)
    return !restricted || (restricted !== 'gpt-6.2-astra' && apiModelIds.has(row.id)) ||
      slots.some((vm) => codexSlotAllowsModel(vm, restricted, 'ultrafast'))
  })
  return { ...catalog, data }
}

const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

export function codexClientCatalog(catalog, { clientVersion = '', slots = [], apiModelIds = new Set() } = {}) {
  const policy = getGptModelPolicy().models
  const version = /^v?0\.(\d+)\./i.exec(clientVersion)
  const allowedEfforts = version && Number(version[1]) < 144 ? REASONING_LEVELS.slice(0, -2) : REASONING_LEVELS
  const exposedUltrafast = new Set(catalog.data.map((row) =>
    siwcUltrafastModel(row.alias_of || row.id, row.service_tier)).filter(Boolean))
  const models = []
  for (const row of catalog.data) {
    const restricted = siwcUltrafastModel(row.alias_of || row.id, row.service_tier)
    const id = restricted || row.alias_of || row.id
    const codex = !!restricted || row.family === 'codex' || row.family === 'gpt-image'
    const apiRoute = restricted !== 'gpt-6.2-astra' && apiModelIds.has(row.id)
    const candidates = codex ? slots.filter((vm) => codexSlotAllowsModel(vm, id, restricted ? 'ultrafast' : row.service_tier)) : []
    if (codex && !candidates.length && !apiRoute) continue
    const base = codex ? policy[id]?.catalog || {} : {}
    const hasSiwc = candidates.some((vm) => vm.codex_siwc?.enabled)
    const routes = candidates.map((vm) => {
      if (!vm.codex_siwc?.enabled) return base
      const entry = vm.codex_siwc.models?.find((model) => model.id === id)
      return { ...base, ...(entry && { visibility: entry.visible ? 'list' : 'hide' }), ...entry?.catalog }
    })
    if (!routes.length || apiRoute) routes.push(row.catalog || {})
    const meta = routes[0]
    const efforts = (meta.supported_reasoning_levels || []).filter(
      (level) =>
        allowedEfforts.includes(level) &&
        routes.every((r) => !r.supported_reasoning_levels || r.supported_reasoning_levels.includes(level)),
    )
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
    const tiers = new Map((meta.service_tiers || []).map((tier) => [tier.id, tier]))
    for (const route of routes) {
      for (const tier of route.service_tiers || []) {
        if (siwcUltrafastModel(id, tier.id)) tiers.set(tier.id, tier)
      }
    }
    if (exposedUltrafast.has(id) && !tiers.has('ultrafast')) {
      tiers.set('ultrafast', { id: 'ultrafast', name: 'Ultrafast' })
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
      default_reasoning_level: efforts.includes(meta.default_reasoning_level)
        ? meta.default_reasoning_level
        : (efforts[0] ?? null),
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
      service_tiers: [...tiers.values()].filter((tier) => siwcUltrafastModel(id, tier.id)
        ? (apiRoute && !isAstraUltrafast(id, tier.id)) || candidates.some((vm) => codexSlotAllowsModel(vm, id, tier.id))
        : routes.every((r) => !r.service_tiers || r.service_tiers.some((t) => t.id === tier.id)))
        .map((tier) => ({ ...tier, description: tier.description || tier.name })),
      supports_parallel_tool_calls: routes.every((r) => r.supports_parallel_tool_calls === true),
      experimental_supported_tools: tools,
    })
  }
  return { models }
}

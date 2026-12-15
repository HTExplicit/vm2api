import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codexCatalogSlots, codexClientCatalog, filterCodexTierAliases } from '../../src/lib/protocol/codex-client-catalog.mjs'
import { getGptModelPolicy, saveGptModelPolicy, syncGptIdsIntoPolicy, resetGptModelPolicy } from '../../src/lib/protocol/gpt-model-policy.mjs'
import { gatewayModelCatalog } from '../../src/lib/protocol/models.mjs'
import { filterModelCatalogForKey } from '../../src/lib/admin/key-models.mjs'

const base = 'gpt-6.2-sol'
const alias = base + '-ultrafast'
const list = { data: [{ id: alias, family: 'codex', alias_of: base, service_tier: 'ultrafast', display_name: 'GPT Sol Ultrafast' }] }
const ordinary = { id: 'ordinary', platform: 'openai', schedulable: true, has_token: true }
const ultra = { id: 'ultrafast', name: 'Ultrafast' }
const fast = { id: 'priority', name: 'Fast' }
function entry(id, tiers, catalog = {}) {
  return { id, visible: true, catalog: { supported_in_api: true, service_tiers: tiers, ...catalog } }
}
const siwc = { ...ordinary, id: 'siwc', plan_type: 'pro', codex_siwc: { enabled: true, models: [entry(base, [ultra])] } }

test('versioned model aliases inherit account facts and publish the capabilities common to their routes', (t) => {
  t.after(resetGptModelPolicy)
  syncGptIdsIntoPolicy([
    {
      id: base,
      catalog: {
        supports_search_tool: true,
        web_search_tool_type: 'text_and_image',
        web_search_provider: 'standalone',
        input_modalities: ['text', 'image', 'audio'],
        supported_reasoning_levels: ['medium', 'xhigh', 'ultra'],
        default_reasoning_level: 'xhigh',
        context_window: 272000,
        experimental_supported_tools: ['tool_search', 'image_generation', 'clock'],
      },
    },
  ])
  saveGptModelPolicy({ models: { [base]: { ...getGptModelPolicy().models[base], enabled: true, expose_ultrafast: true } } })
  const format = (slots, clientVersion = '0.169.0') => codexClientCatalog(list, { slots, clientVersion }).models[0]
  const oauth = format([ordinary])
  assert.equal(oauth.supports_search_tool, true)
  assert.equal(oauth.slug, alias)
  assert.deepEqual(oauth.input_modalities, ['text', 'image', 'audio'])
  for (const routes of [[siwc], [siwc, ordinary], [ordinary, siwc]]) {
    const row = format(routes)
    assert.equal(row.supports_search_tool, false)
    assert.equal(row.web_search_tool_type, 'text_and_image')
    assert.equal(row.web_search_provider, 'standalone')
    assert.deepEqual(row.input_modalities, ['text', 'image'])
    assert.deepEqual(row.experimental_supported_tools, ['clock'])
    assert.equal(row.context_window, 272000)
    assert.equal(row.default_reasoning_level, 'xhigh')
  }
  const textOnly = {
    ...siwc,
    codex_siwc: {
      enabled: true,
      models: [entry(base, [ultra], { input_modalities: ['text'], web_search_tool_type: 'text' })],
    },
  }
  assert.deepEqual(format([ordinary, textOnly]).input_modalities, ['text'])
  assert.equal(format([ordinary, textOnly]).web_search_tool_type, 'text')
  assert.deepEqual(
    format([siwc], '0.143.0').supported_reasoning_levels.map((row) => row.effort),
    ['medium', 'xhigh'],
  )
  assert.equal(format([{ ...siwc, codex_siwc: { enabled: true, models: [{ id: 'another-model' }] } }]), undefined)
})

test('plain and Codex catalogs expose Astra Ultrafast only on eligible visible routes', (t) => {
  const astra = 'gpt-6.2-astra'
  const ultra = { id: astra + '-ultrafast', family: 'codex', alias_of: astra, service_tier: 'ultrafast' }
  const catalog = { data: [{ id: astra, family: 'codex' }, ultra] }
  const slot = (plan_type, tiers = []) => ({ ...siwc, plan_type, codex_siwc: { enabled: true, models: [entry(astra, tiers)] } })
  t.after(resetGptModelPolicy)
  syncGptIdsIntoPolicy([{ id: astra, catalog: { service_tiers: [{ id: 'ultrafast', name: 'Ultrafast' }] } }])
  for (const [slots, apiModelIds, allowed] of [
    [[slot('pro'), slot(null)], new Set(), false],
    [[slot('promax'), slot('pro', [{ id: 'ultrafast' }])], new Set(), true],
    [[slot('pro')], new Set([ultra.id]), false],
    [[ordinary, { ...ordinary, plan_type: 'promax' }], new Set(), false],
    [[{ ...slot('promax'), codex_siwc: { enabled: false } }], new Set([astra, ultra.id]), false],
    [[ordinary, slot('unknown', [{ id: 'ultrafast' }])], new Set(), true],
  ]) {
    const ids = filterCodexTierAliases(catalog, slots, apiModelIds).data.map((row) => row.id)
    assert.equal(ids.includes(ultra.id), allowed)
    assert.ok(ids.includes(astra))
    const clients = codexClientCatalog(catalog, { slots, apiModelIds }).models
    assert.equal(clients.some((row) => row.slug === ultra.id), allowed)
    if (!allowed) assert.deepEqual(clients.find((row) => row.slug === astra).service_tiers, [])
  }
  const endpointRows = { data: [{ id: astra }, { id: 'vendor/' + ultra.id }] }
  const endpointIds = new Set(endpointRows.data.map((row) => row.id))
  assert.deepEqual(filterCodexTierAliases(endpointRows, [], endpointIds).data.map((row) => row.id), [astra])
  assert.deepEqual(codexClientCatalog(endpointRows, { apiModelIds: endpointIds }).models.map((row) => row.slug), [astra])
})

test('Sol Ultrafast uses the account’s own Sol entry for every plan in both catalogs', (t) => {
  t.after(resetGptModelPolicy)
  const ultra = { id: 'ultrafast', name: 'Ultrafast' }
  syncGptIdsIntoPolicy([{ id: base, catalog: { service_tiers: [ultra] } }])
  const catalog = { data: [{ id: base, family: 'codex' }, ...list.data] }
  const slot = (plan_type, solTiers) => ({
    ...siwc, plan_type, codex_siwc: { enabled: true, models: [
      entry(base, solTiers), entry('gpt-6.2-astra', [ultra]),
    ] },
  })
  for (const [plan, solTiers, allowed] of [
    ['pro', [], false], ['chatgptpro', [], false], ['promax', [], false],
    ['prolite', [ultra], true], ['plus', [ultra], true], [null, [ultra], true],
    ['team', [ultra], true], ['self_serve_business_usage_based', [ultra], true],
    ['enterprise', [ultra], true], ['enterprise', [], false], ['business', [ultra], true],
    ['edu', [ultra], true], ['edu_pro', undefined, false], ['unknown', [ultra], true],
  ]) {
    const slots = [slot(plan, solTiers)]
    assert.equal(filterCodexTierAliases(catalog, slots, new Set()).data.some((r) => r.id === alias), allowed, plan)
    const clients = codexClientCatalog(catalog, { slots }).models
    assert.equal(clients.some((r) => r.slug === alias), allowed, plan)
    assert.equal(clients.find((r) => r.slug === base).service_tiers.some((tier) => tier.id === 'ultrafast'), allowed, plan)
  }
  const pro100 = slot('prolite', [])
  const enterprise = slot('enterprise', [ultra])
  for (const slots of [[pro100, enterprise], [enterprise, pro100]]) {
    const row = codexClientCatalog(catalog, { slots }).models.find((r) => r.slug === base)
    assert.deepEqual(row.service_tiers.map((tier) => tier.id), ['ultrafast'])
  }
})

test('both model lists automatically offer the accessible SIWC speeds with the native switches off', (t) => {
  t.after(resetGptModelPolicy)
  const id = 'gpt-6.1-sol'
  saveGptModelPolicy({ models: { [id]: { id, enabled: true, expose_fast: false, expose_ultrafast: false } } })
  const slot = (tiers, extra = {}) => ({ ...siwc, codex_siwc: { enabled: true, models: [entry(id, tiers, extra)] } })
  const a = slot([fast]), b = slot([ultra])
  const listFor = (slots, mappingKeys = []) => filterCodexTierAliases(
    gatewayModelCatalog({ groupType: 'openai', siwcSlots: slots, mappingKeys }), slots, new Set())
  const speeds = (catalog) => catalog.data.filter((row) => row.alias_of === id).map((row) => row.id)
  const both = listFor([a, b])
  assert.deepEqual(speeds(both), [id + '-fast', id + '-ultrafast'])
  const clients = codexClientCatalog(both, { slots: [a, b] }).models
  assert.deepEqual(clients.find((m) => m.slug === id).service_tiers.map((tier) => tier.id), ['priority', 'ultrafast'])
  assert.deepEqual(speeds(listFor([a, ordinary])), [id + '-fast'])
  assert.deepEqual(speeds(listFor([ordinary, slot([ultra], { supported_in_api: false })])), [])
  const hidden = slot([fast])
  hidden.codex_siwc.models[0].visible = false
  assert.deepEqual(speeds(listFor([hidden])), [])
  assert.deepEqual(speeds(listFor([{ ...b, allowed_models: ['gpt-6-luna'] }])), [])
  assert.deepEqual(speeds(listFor([a, b], [id + '-ultrafast'])), [id + '-fast'])
  const key = { apiKeyKind: 'managed', apiKeyRecord: { allowed_models: [id + '-fast'] } }
  assert.deepEqual(filterModelCatalogForKey(both, key).data.map((row) => row.id), [id + '-fast'])
  saveGptModelPolicy({ models: { [id]: { enabled: false } } })
  assert.deepEqual(speeds(listFor([a, b])), [])
})

test('catalog route capabilities respect owner, pin, managed pool and authorized fallback membership', () => {
  const vms = [ordinary, siwc, { ...siwc, id: 'another-tenant', owner_user_id: 'other' }]
  const members = (id) => [{ enabled: true, node_type: 'codex_vm', node_id: id }]
  const main = {
    id: 'main',
    provider_scope: 'openai',
    fallback_pool_id: 'backup',
    enabled: true,
    members: members(ordinary.id),
  }
  const backup = { id: 'backup', provider_scope: 'openai', enabled: true, members: members(siwc.id) }
  const options = {
    keyScope: { group_type: 'all' },
    ownerScope: { type: 'platform' },
    snapshot: { pools: [main, backup] },
    poolAccess: {
      mode: 'strict_pool',
      effectivePool: main,
      allowedCodexVmIds: [ordinary.id],
      allowedPoolIds: ['main'],
    },
  }
  assert.deepEqual(codexCatalogSlots(vms, options), [ordinary])
  options.poolAccess.allowedPoolIds.push('backup')
  assert.deepEqual(codexCatalogSlots(vms, options), [ordinary, siwc])
  assert.deepEqual(codexCatalogSlots(vms, { ...options, pin: ordinary.id }), [ordinary])
  assert.deepEqual(
    codexCatalogSlots(vms, {
      ...options,
      poolAccess: { legacy: true },
      keyScope: { group_type: 'openai', allowed_vms: [siwc.id, 'another-tenant'] },
    }),
    [siwc],
  )
})

test('Persistent capability signature matches the native Rust admission profile', async () => {
  const { persistentCapability } = await import('../../src/lib/protocol/codex-persistent.mjs')
  const profile = persistentCapability({
    experimental_supported_tools: ['clock'],
    model_messages: {
      persistent_instructions: 'Continue',
      persistent_turn_budget: { instructions: 'Timer', deadline_template: '{{deadline}}', budget_seconds: 900 },
    },
  })
  assert.equal(profile.id, '9d8b793e0e869277d649273617bd402a788e95852fd77ab3c5674d9b223382f3')
})

test('Persistent is a version-gated mode with account-scoped instructions and a real turn budget', async () => {
  const { sanitizeCodexCatalogMetadata } = await import('../../src/lib/protocol/codex-models.mjs')
  const messages = {
    persistent_instructions: 'Keep working.',
    persistent_turn_budget: { instructions: 'Time limit', deadline_template: '{{ deadline }}', budget_seconds: 2300, refresh_interval_seconds: 0 },
  }
  const raw = {
    supported_reasoning_levels: [{ effort: 'ultra' }, { effort: 'persistent' }, { effort: 'high' }],
    default_reasoning_level: 'persistent', supported_in_api: true, visibility: 'list',
    model_messages: { ...messages, unrelated: 'not public' }, experimental_supported_tools: ['clock'],
  }
  const make = (row) => ({ ...siwc, codex_siwc: { enabled: true, models: [entry(base, [ultra], sanitizeCodexCatalogMetadata(row))] } })
  const format = (slots, clientVersion = '0.177.0') =>
    codexClientCatalog({ data: [{ id: base, family: 'codex' }] }, { slots, clientVersion }).models[0]
  const capable = make(raw)
  const other = make({ ...raw, supported_reasoning_levels: [{ effort: 'high' }], experimental_supported_tools: [] })
  for (const slots of [[capable], [other, capable], [capable, other]]) {
    const row = format(slots)
    assert.ok(row.supported_reasoning_levels.some((r) => r.effort === 'persistent'))
    assert.equal(row.default_reasoning_level, 'high')
    assert.deepEqual(row.model_messages, messages)
    assert.ok(row.experimental_supported_tools.includes('clock'))
  }
  for (const version of ['0.143.0', '0.169.0-alpha.11.1', '0.176.9', 'invalid']) {
    const row = format([capable], version)
    assert.ok(!row.supported_reasoning_levels.some((r) => r.effort === 'persistent'))
    assert.equal(row.model_messages, undefined)
  }
  for (const bad of [{}, { ...messages, persistent_instructions: '  ' },
    { ...messages, persistent_turn_budget: { ...messages.persistent_turn_budget, budget_seconds: 0 } },
    { ...messages, persistent_turn_budget: { budget_seconds: 86400 } }]) {
    const row = format([make({ ...raw, model_messages: bad })])
    assert.equal(row.model_messages, undefined)
    assert.ok(!row.supported_reasoning_levels.some((r) => r.effort === 'persistent'))
  }
  assert.equal(format([other]).model_messages, undefined)
})

test('effort updates require explicit support from every eligible binding, including aliases', async (t) => {
  const { sanitizeCodexCatalogMetadata } = await import('../../src/lib/protocol/codex-models.mjs')
  t.after(resetGptModelPolicy)
  const flag = 'supports_reasoning_effort_updates'
  const native = (value) => ({ ...ordinary, nativePersistentModels: [entry(base, [ultra], { [flag]: value })] })
  const bound = (value) => ({
    ...siwc,
    codex_siwc: { enabled: true, models: [entry(base, [ultra], sanitizeCodexCatalogMetadata({ [flag]: value }, { siwc: true }))] },
  })
  syncGptIdsIntoPolicy([{ id: base, catalog: { [flag]: true, service_tiers: [ultra] } }])
  const menu = { data: [{ id: base, family: 'codex' }, ...list.data] }
  const render = (slots, apiModelIds) => codexClientCatalog(menu, { slots, apiModelIds, clientVersion: '0.177.3' }).models
  for (const value of [true, false, 'true', 1, null, undefined]) {
    const clean = sanitizeCodexCatalogMetadata({ [flag]: value })
    assert.deepEqual(clean, typeof value === 'boolean' ? { [flag]: value } : {})
    assert.equal(render([bound(value)])[0][flag], value === true)
  }
  assert.deepEqual(render([native(true), bound(true)]).map((row) => row[flag]), [true, true])
  assert.deepEqual(render([bound(true)], new Set([base])).map((row) => row[flag]), [false, true])
  for (const slots of [[native(true), native(false)], [bound(true), native(false)], [native(true), bound(null)]]) {
    assert.equal(render(slots)[0][flag], false)
    assert.equal(render(slots.reverse())[0][flag], false)
  }
  const limited = bound(false)
  limited.codex_siwc.models[0].catalog.service_tiers = []
  assert.deepEqual(render([limited, bound(true)]).map((row) => row[flag]), [false, true])
  assert.equal(render([ordinary])[0][flag], false)
  assert.equal(render([bound(true)])[0].supported_reasoning_levels.some((l) => l.effort === 'persistent'), false)
})

test('large catalogs omit duplicated upstream instruction templates while preserving Persistent budgets', async () => {
  const { sanitizeCodexCatalogMetadata } = await import('../../src/lib/protocol/codex-models.mjs')
  const template = 'abc '.repeat(8192)
  const messages = {
    persistent_instructions: 'continue',
    persistent_turn_budget: { budget_seconds: 86400, deadline_template: '{{ deadline }}', instructions: 'clock' },
  }
  const raw = {
    base_instructions: template, model_messages: { ...messages, instructions_template: template },
    default_reasoning_level: 'persistent', supports_reasoning_effort_updates: true,
    supported_reasoning_levels: ['persistent', 'ultra', 'high'].map((effort) => ({ effort })),
  }
  const data = Array.from({ length: 32 }, (_, i) => ({ id: 'gpt-6.' + i + '-astra', family: 'codex' }))
  const models = data.map(({ id }) => entry(id, [], sanitizeCodexCatalogMetadata(raw)))
  const slot = { ...siwc, codex_siwc: { enabled: true, models } }
  assert.ok(Buffer.byteLength(JSON.stringify(data.map(() => raw))) > 1024 * 1024)
  const payload = codexClientCatalog({ data }, { slots: [slot], clientVersion: '0.177.0' })
  assert.equal(payload.models.length, data.length)
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) < 1024 * 1024)
  for (const row of payload.models) {
    assert.equal(row.default_reasoning_level, 'high')
    assert.deepEqual(row.model_messages, messages)
    assert.equal(row.supports_reasoning_effort_updates, true)
  }
})

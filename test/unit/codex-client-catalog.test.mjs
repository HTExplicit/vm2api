import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codexCatalogSlots, codexClientCatalog, filterCodexTierAliases } from '../../src/lib/protocol/codex-client-catalog.mjs'
import { syncGptIdsIntoPolicy, resetGptModelPolicy } from '../../src/lib/protocol/gpt-model-policy.mjs'

const base = 'gpt-6.2-sol'
const alias = base + '-ultrafast'
const list = { data: [{ id: alias, family: 'codex', alias_of: base, service_tier: 'ultrafast', display_name: 'GPT Sol Ultrafast' }] }
const ordinary = { id: 'ordinary', platform: 'openai', schedulable: true, has_token: true }
const siwc = { ...ordinary, id: 'siwc', plan_type: 'pro', codex_siwc: { enabled: true, models: [{ id: base, visible: true }] } }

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
      models: [{ id: base, visible: true, catalog: { input_modalities: ['text'], web_search_tool_type: 'text' } }],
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
  const slot = (plan_type) => ({ ...siwc, plan_type, codex_siwc: { enabled: true, models: [{ id: astra }] } })
  t.after(resetGptModelPolicy)
  syncGptIdsIntoPolicy([{ id: astra, catalog: { service_tiers: [{ id: 'ultrafast', name: 'Ultrafast' }] } }])
  for (const [slots, apiModelIds, allowed] of [
    [[slot('pro'), slot(null)], new Set(), false],
    [[slot('pro'), slot('chatgptpromax')], new Set(), true],
    [[slot('pro')], new Set([ultra.id]), false],
    [[ordinary, { ...ordinary, plan_type: 'promax' }], new Set(), false],
    [[{ ...slot('promax'), codex_siwc: { enabled: false } }], new Set([astra, ultra.id]), false],
    [[ordinary, slot('promax')], new Set(), true],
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

test('Sol Ultrafast follows the personal plan or the workspace’s own Sol entry in both catalogs', (t) => {
  t.after(resetGptModelPolicy)
  const ultra = { id: 'ultrafast', name: 'Ultrafast' }
  syncGptIdsIntoPolicy([{ id: base, catalog: { service_tiers: [ultra] } }])
  const catalog = { data: [{ id: base, family: 'codex' }, ...list.data] }
  const slot = (plan_type, solTiers) => ({
    ...siwc, plan_type, codex_siwc: { enabled: true, models: [
      { id: base, catalog: { service_tiers: solTiers } },
      { id: 'gpt-6.2-astra', catalog: { service_tiers: [ultra] } },
    ] },
  })
  for (const [plan, solTiers, allowed] of [
    ['pro', [], true], ['chatgptpro', [], true], ['promax', [], true],
    ['prolite', [ultra], false], ['plus', [ultra], false], [null, [ultra], false],
    ['team', [ultra], false], ['self_serve_business_usage_based', [ultra], false],
    ['enterprise', [ultra], true], ['enterprise', [], false], ['business', [ultra], true],
    ['edu', [ultra], true], ['edu_pro', undefined, false], ['unknown', [ultra], false],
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

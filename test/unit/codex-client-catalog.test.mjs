import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codexCatalogSlots, codexClientCatalog } from '../../src/lib/protocol/codex-client-catalog.mjs'
import { syncGptIdsIntoPolicy, resetGptModelPolicy } from '../../src/lib/protocol/gpt-model-policy.mjs'

const base = 'gpt-6.2-sol'
const alias = base + '-ultrafast'
const list = { data: [{ id: alias, family: 'codex', alias_of: base, display_name: 'GPT Sol Ultrafast' }] }
const ordinary = { id: 'ordinary', platform: 'openai', schedulable: true, has_token: true }
const siwc = { ...ordinary, id: 'siwc', codex_siwc: { enabled: true, models: [{ id: base, visible: true }] } }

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

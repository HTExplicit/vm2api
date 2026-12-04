import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDatabase } from '../../src/lib/db/database.mjs'
import { SettingsRepo } from '../../src/lib/db/repos/settings-repo.mjs'
import { seedGptPolicy } from '../../src/lib/protocol/gpt-model-policy.mjs'
import { writeCodexSiwc } from '../../src/lib/vm/codex-siwc-store.mjs'
import { writeCodexAccounts } from '../../src/lib/vm/codex-slot.mjs'
import { startGateway, seedVm, api } from '../harness.mjs'

test('harness /health 200 and honest capabilities', async () => {
  const gw = await startGateway()
  try {
    const r = await api(gw, 'GET', '/health')
    assert.equal(r.status, 200)
    assert.equal(r.json.status, 'ok')
    assert.equal(r.json.capabilities.workspace_default, 'client')
    assert.equal(r.json.capabilities.client_tools, true)
    assert.equal(r.json.capabilities.multi_turn_native, true)
    assert.equal(r.json.capabilities.worker, 'go-slot-worker')
    assert.equal(r.json.capabilities.forward_default, 'relay')
    assert.match(r.json.limitations.forward, /Rust kernel uses slot egress/i)
    assert.match(r.json.limitations.oauth, /sole refresh (owner|manager)/i)
    assert.equal(r.json.active_vm, 'vm-sim-01')
  } finally {
    await gw.stop()
  }
})

test('GET /v1/models is harvested from mock catalog strings', async () => {
  const gw = await startGateway()
  try {
    const r = await api(gw, 'GET', '/v1/models')
    assert.equal(r.status, 200)
    const ids = (r.json.data || r.json.models || []).map((m) => m.id || m)
    assert.ok(ids.includes('claude-haiku-4-5-20251001'), JSON.stringify(ids))
    for (const endpoint of ['/models', '/v1/models']) {
      const versioned = await api(gw, 'GET', endpoint + '?client_version=0.169.0')
      assert.equal(versioned.status, 200)
      assert.ok(versioned.json.models.some((entry) => entry.slug === 'claude-haiku-4-5-20251001'))
      assert.equal(versioned.json.data, undefined)
    }
  } finally {
    await gw.stop()
  }
})

test('missing API key → 401', async () => {
  const gw = await startGateway()
  try {
    const res = await fetch(gw.baseUrl + '/v1/models')
    assert.equal(res.status, 401)
  } finally {
    await gw.stop()
  }
})

test('GET /v1/models advertises the SIWC speed alias to Codex on both public paths', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'vm2api-versioned-models-'))
  let gw
  try {
    seedVm({ project, oauth: false })
    const base = 'gpt-6.2-sol'
    const policy = seedGptPolicy()
    policy.models[base].expose_ultrafast = true
    policy.models[base].catalog = { supports_search_tool: true, input_modalities: ['text', 'image'] }
    const db = createDatabase({ dataDir: path.join(project, 'data') })
    try {
      new SettingsRepo(db).set('gpt_model_policy', policy)
    } finally {
      db.close()
    }

    for (const [id, plan] of [['vm-catalog-siwc', 'pro'], ['vm-catalog-pro100', 'prolite'], ['vm-catalog-oauth', 'plus']]) {
      const dir = path.join(project, 'vms')
      fs.mkdirSync(path.join(dir, id))
      fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id, platform: 'openai', status: 'running' }))
      const claims = Buffer.from(JSON.stringify({ sub: id })).toString('base64url')
      writeCodexAccounts(project, id, [{
        id_token: 'e30.' + claims + '.mock', access_token: 'ordinary-fixture', chatgpt_account_id: 'catalog-fixture',
        chatgpt_plan_type: plan,
      }])
      if (id !== 'vm-catalog-oauth') {
        writeCodexSiwc(project, id, {
          enabled: true, state: 'ready', client_id: 'fixture-client', owner: { subject: id, workspace: 'catalog-fixture' },
          access_token: 'catalog-fixture', expires_at: Date.now() + 3600000,
          models_fetched_at: Date.now(),
          models: [{
            id: base, name: 'GPT Sol', visible: true,
            catalog: {
              supported_in_api: true,
              service_tiers: plan === 'pro' ? [{ id: 'ultrafast', name: 'Ultrafast' }] : [],
            },
          }],
        })
      }
    }
    gw = await startGateway({ project, oauth: false })
    const pro100 = { headers: { 'x-kin-vm': 'vm-catalog-pro100' } }
    for (const [endpoint, field] of [['/v1/models', 'data'], ['/models?client_version=0.169.0', 'models']]) {
      const reply = await api(gw, 'GET', endpoint, pro100)
      assert.equal(reply.status, 200)
      const ids = reply.json[field].map((row) => row.id || row.slug)
      assert.ok(ids.includes(base))
      assert.ok(!ids.includes(base + '-ultrafast'))
    }
    for (const [endpoint, pin, supportsSearch] of [
      ['/v1/models', null, false], ['/models', 'vm-catalog-siwc', false], ['/models', 'vm-catalog-oauth', true],
    ]) {
      const reply = await api(gw, 'GET', endpoint + '?client_version=0.169.0', { headers: pin ? { 'x-kin-vm': pin } : {} })
      assert.equal(reply.status, 200)
      const alias = reply.json.models.find((m) => m.slug === base + '-ultrafast')
      assert.equal(alias.supports_search_tool, supportsSearch)
      assert.deepEqual(alias.input_modalities, ['text', 'image'])
    }
  } finally {
    if (gw) await gw.stop()
    fs.rmSync(project, { recursive: true })
  }
})

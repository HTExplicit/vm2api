import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { api, startGateway } from '../harness.mjs'

test('fork 49e07cf9e: lists and individual model reads use the current managed key permissions', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-key-e2e-'))
  let gw
  t.after(async () => {
    if (gw && gw.child.exitCode === null && gw.child.signalCode === null) {
      const exited = once(gw.child, 'exit')
      await gw.stop()
      await exited
    }
    fs.rmSync(project, { recursive: true })
  })
  gw = await startGateway({ project, readyMs: 60000 })
  const models = ['gemini-4-fixture-one', 'gemini-4-fixture-two', 'gemini-4-fixture-three']
  const stored = await api(gw, 'POST', '/api/panel/api-endpoints', {
    body: {
      kind: 'custom',
      name: 'catalog-fixture',
      protocol: 'gemini',
      base_url: 'http://127.0.0.1:1',
      models: models.map((name) => ({ name })),
      api_key_entries: [{ api_key: 'catalog-fixture-key' }],
    },
  })
  assert.equal(stored.status, 201, JSON.stringify(stored.json?.error))
  for (const [category, scope] of [
    ['api', { group_type: 'all' }],
    ['oauth', { group_type: 'anthropic', allowed_vms: ['vm-sim-01'] }],
    ['all', { group_type: 'gemini' }],
  ]) {
    const saved = await api(gw, 'POST', '/api/panel/api-keys', {
      body: { name: 'read-models-' + category, category, ...scope },
    })
    assert.equal(saved.status, 201, JSON.stringify(saved.json?.error))
    const key = saved.json.item
    const headers = { authorization: 'Bearer ' + key.key }
    const read = async (route) => {
      const result = await api(gw, 'GET', route, { headers })
      assert.equal(result.status, 200, route)
      return result.json
    }
    const initial = (await read('/v1/models')).data.map((row) => row.id)
    assert.ok(initial.includes(category === 'oauth' ? 'claude-haiku-4-5-20251001' : models[0]), category)
    const candidate = fc.constantFrom(...initial.slice(0, 8), 'absent-fixture')
    await fc.assert(
      fc.asyncProperty(fc.array(candidate, { maxLength: 5 }), fc.boolean(), async (ids, upper) => {
        const names = upper ? ids.map((id) => id.toUpperCase()) : ids
        const patched = await api(gw, 'PATCH', '/api/panel/api-keys/' + key.id, { body: { allowed_models: names } })
        assert.equal(patched.status, 200)
        const expected = ids.length ? initial.filter((id) => ids.includes(id)) : initial
        const catalog = await read('/v1/models')
        assert.deepEqual(
          catalog.data.map((row) => row.id),
          expected,
        )
        assert.deepEqual(await read('/models'), catalog)
        const clientList = await read('/v1/models?client_version=0.150.0')
        assert.deepEqual(
          clientList.models.map((row) => row.slug),
          expected,
        )
        for (const version of category === 'oauth' ? ['v1'] : ['v1', 'v1beta']) {
          const route = '/' + version + '/models'
          const rows = version === 'v1' ? catalog.data : (await read(route + '?client_version=0.150.0')).models
          if (version === 'v1beta')
            assert.deepEqual(
              rows.map((row) => row.baseModelId),
              expected,
            )
          if (rows.length) {
            const query = encodeURIComponent('models/' + expected[0].toUpperCase())
            assert.deepEqual(await read(route + '/' + query + '?client_version=0.150.0'), rows[0])
          }
          const hidden = initial.find((id) => !expected.includes(id)) || 'absent-fixture'
          const missing = await api(gw, 'GET', route + '/' + encodeURIComponent(hidden), { headers })
          assert.equal(missing.status, 404)
          assert.deepEqual(missing.json, {
            error: {
              type: 'not_found_error',
              code: 'model_not_found',
              message: 'Model not found: ' + hidden,
            },
          })
        }
      }),
      {
        seed: 1250203,
        numRuns: 8,
        examples: [
          [['absent-fixture'], false],
          [[initial[0]], true],
          [[], false],
        ],
      },
    )
  }

  const other = await api(gw, 'POST', '/api/panel/api-endpoints', {
    body: {
      kind: 'custom',
      name: 'other-fixture',
      protocol: 'gemini',
      base_url: 'http://127.0.0.1:2',
      models: [{ name: 'gemini-4-outside' }],
      api_key_entries: [{ api_key: 'other-fixture-key' }],
    },
  })
  assert.equal(other.status, 201)
  const pool = await api(gw, 'POST', '/api/panel/pools', { body: { name: 'catalog-only', provider_scope: 'api' } })
  assert.equal(pool.status, 201, JSON.stringify(pool.json?.error))
  const poolId = pool.json.data.pool.id
  const members = await api(gw, 'PUT', '/api/panel/pools/' + poolId + '/members', {
    body: { members: [{ node_type: 'api_endpoint', node_id: stored.json.item.id }] },
  })
  assert.equal(members.status, 200, JSON.stringify(members.json?.error))
  for (const category of ['api', 'all']) {
    const saved = await api(gw, 'POST', '/api/panel/api-keys', {
      body: {
        name: 'pool-' + category,
        category,
        group_type: category === 'api' ? 'all' : 'gemini',
        permission_tier: 'resource',
        pool_binding_mode: 'strict_pool',
        default_pool_id: poolId,
      },
    })
    assert.equal(saved.status, 201, JSON.stringify(saved.json?.error))
    const headers = { authorization: 'Bearer ' + saved.json.item.key }
    for (const allowed of [[], [other.json.item.id], [stored.json.item.id, other.json.item.id]]) {
      const updated = await api(gw, 'PATCH', '/api/panel/api-keys/' + saved.json.item.id, {
        body: { allowed_endpoints: allowed, default_pool_id: poolId, pool_binding_mode: 'strict_pool' },
      })
      assert.equal(updated.status, 200, JSON.stringify(updated.json?.error))
      const expected = !allowed.length || allowed.includes(stored.json.item.id) ? models : []
      for (const version of ['v1', 'v1beta']) {
        const page = await api(gw, 'GET', '/' + version + '/models', { headers })
        assert.equal(page.status, 200, JSON.stringify(page.json?.error))
        assert.deepEqual(
          version === 'v1' ? page.json.data.map((r) => r.id) : page.json.models.map((r) => r.baseModelId),
          expected,
        )
      }
    }
    for (const version of ['v1', 'v1beta']) {
      const denied = await api(gw, 'GET', '/' + version + '/models', {
        headers: { ...headers, 'x-vm2api-pool': 'other-pool' },
      })
      assert.equal(denied.status, 403)
      if (version === 'v1beta') {
        assert.equal(denied.json.error.status, 'PERMISSION_DENIED')
        assert.equal(denied.json.error.details[0].reason, 'pool_forbidden')
      } else {
        assert.equal(denied.json.error.code, 'pool_forbidden')
      }
    }
  }
})

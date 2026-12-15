import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { handleCodexSearch } from '../../src/lib/protocol/handle-codex.mjs'

test('fork f7a5f8ca2: search keeps owner and availability exclusions in both legacy and managed pools', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'search-scope-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  const dir = path.join(root, 'vms')
  fs.mkdirSync(dir)
  const records = [
    { id: 'public', owner: null, ready: true },
    { id: 'a1', owner: 'a', ready: true },
    { id: 'a2', owner: 'a', ready: true },
    { id: 'b1', owner: 'b', ready: true },
    { id: 'paused', owner: 'a', ready: false },
  ]
  for (const { id, owner, ready } of records) {
    fs.writeFileSync(
      path.join(dir, id + '.json'),
      JSON.stringify({
        id,
        platform: 'openai',
        family: 'codex',
        owner_user_id: owner,
        schedulable: ready,
        schedule_off: !ready,
        status: 'running',
        codex: { access_token: 'offline-fixture' },
      }),
    )
  }
  const key = (id) => 'codex_vm:' + id
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(null, 'a', 'b'),
      fc.subarray(
        records.map((row) => row.id),
        { minLength: 1 },
      ),
      fc.boolean(),
      async (owner, selected, managed) => {
        const ownerScope = owner ? { type: 'user', userId: owner } : { type: 'platform' }
        const poolAccess = { legacy: !managed, effectivePool: { id: 'test-pool' } }
        let captured
        const result = await handleCodexSearch({
          projectRoot: root,
          req: { headers: { 'user-agent': 'codex_exec/0.160.1' }, apiKeyKind: 'managed' },
          res: { setHeader() {} },
          body: { model: 'gpt-6.1-sol', commands: { search_query: [{ q: 'fixture' }] } },
          stats: { errors: 0, requests: 0, by_route: {} },
          logBag: {},
          keyScope: { group_type: 'openai', allowed_vms: selected },
          ownerScope,
          poolAccess,
          json: (_res, status) => status,
          schedulerRuntime: {
            async acquireNode(input) {
              captured = input
              throw Object.assign(new Error('end of fixture'), { code: 'pool_exhausted' })
            },
          },
          ops: { postCodexSearch: () => assert.fail('fixture must never dispatch') },
        })
        assert.equal(result, 503)
        assert.deepEqual(captured.ownerScope, ownerScope)
        assert.deepEqual(captured.poolAccess, poolAccess)
        assert.equal(captured.originPoolId, 'test-pool')
        assert.deepEqual(captured.allowedNodeKeys, managed ? undefined : selected.map(key))
        const excluded = records.filter(
          (row) => !row.ready || row.owner !== owner || (!managed && !selected.includes(row.id)),
        )
        assert.deepEqual(new Set(captured.excludeNodes), new Set(excluded.map((row) => key(row.id))))
      },
    ),
    {
      seed: 18316,
      numRuns: 48,
      examples: [
        ['a', ['a1'], true],
        ['a', ['a1'], false],
        [null, ['a1'], true],
        ['a', ['paused'], true],
      ],
    },
  )
})

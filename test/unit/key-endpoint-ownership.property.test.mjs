import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { ApiEndpointStore } from '../../src/lib/admin/api-endpoints.mjs'
import { assertKeyResourceOwnership } from '../../src/lib/admin/key-scope.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

function decision(policy, ownerScope, endpoints) {
  try {
    assertKeyResourceOwnership({ policy, ownerScope, endpoints })
    return 'accepted'
  } catch (error) {
    assert.ok(['scope_owner_mismatch', 'api_endpoint_unavailable'].includes(error.code))
    return [error.status, error.code, error.message]
  }
}

async function checkOwnership(db, read) {
  const fixtures = new Map([
    ['platform', null],
    ['team', ' team '],
    ['comma,quote"', 'other'],
    ['{x}\\y', 'team'],
    ['日本語', 'team'],
  ])
  if (db.engine !== 'postgres') fixtures.set('legacy\0id', 'owner\0suffix')
  const insert = db.prepare('INSERT INTO api_endpoints (id, name, base_url, owner_user_id) VALUES (?, ?, ?, ?)')
  for (const [id, owner] of fixtures) insert.run(id, 'fixture', 'http://localhost', owner)
  const full = [...fixtures].map(([id, owner_user_id]) => ({ id, owner_user_id }))
  const id = fc.constantFrom(...fixtures.keys(), 'deleted', 'team\0suffix', '\ud800')
  const allowlist = fc.oneof(fc.array(id, { maxLength: 10 }), fc.constantFrom(undefined, null, false, 0, ''))
  const owner = fc.constantFrom(null, 'team', 'other', 'owner\0suffix')
  await fc.assert(
    fc.asyncProperty(allowlist, fc.option(id, { nil: null }), owner, async (allowed, direct, userId) => {
      const policy = { allowed_endpoints: allowed, api_endpoint_id: direct }
      const requested = [...(allowed || [])]
      if (direct) requested.push(direct)
      const scope = userId ? { type: 'user', userId } : { type: 'platform' }
      const expected = full.filter((row) => requested.includes(row.id))
      for (const fetchRows of read) {
        const rows = await fetchRows(requested)
        assert.equal(rows.length, expected.length)
        for (const row of rows) {
          assert.deepEqual(Object.keys(row).sort(), ['id', 'owner_user_id'])
        }
        assert.deepEqual(
          new Map(rows.map((row) => [row.id, row.owner_user_id])),
          new Map(expected.map((row) => [row.id, row.owner_user_id])),
        )
        assert.deepEqual(decision(policy, scope, rows), decision(policy, scope, full))
      }
    }),
    {
      seed: 1262501,
      numRuns: 100,
      examples: [
        [[], null, null],
        [[], 'team', null],
        [false, 'team', 'team'],
        [['deleted', 'team'], null, null],
        [['team', 'deleted'], null, null],
        [['team', 'team'], '日本語', 'team'],
        [['team\0suffix', '\ud800', 'team'], null, 'team'],
      ],
    },
  )

  db.prepare('UPDATE api_endpoints SET owner_user_id = ? WHERE id = ?').run('changed', 'team')
  for (const fetchRows of read) {
    const rows = await fetchRows(['team'])
    assert.equal(rows[0].owner_user_id, 'changed')
  }
}

test('endpoint ownership reads preserve decisions and only return named rows on both PostgreSQL paths', async (t) => {
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'key_endpoint_ownership' })
  t.after(close)
  const store = new ApiEndpointStore({ db, pgPool })
  await checkOwnership(db, [
    (ids) => store.listRaw({ ownershipFor: ids }),
    (ids) => store.listRawAsync({ ownershipFor: ids }),
  ])

  const key = db.prepare('INSERT INTO api_endpoint_keys (id, endpoint_id, api_key, created_at) VALUES (?, ?, ?, ?)')
  const model = db.prepare(
    'INSERT INTO api_endpoint_models (id, endpoint_id, sort, upstream_name, alias) VALUES (?, ?, ?, ?, ?)',
  )
  for (const [i, parent] of ['team', 'platform', 'team', 'team'].entries()) {
    key.run('key-' + i, parent, 'fixture-' + i, '2026-01-0' + (4 - i))
    model.run('model-' + i, parent, 4 - i, 'fixture', 'alias-' + i)
  }
  const ordered = db.prepare('SELECT id FROM api_endpoints ORDER BY priority DESC, created_at, id').all()
  const full = ordered.map(({ id }) => store.getRaw(id))
  assert.deepEqual(store.listRaw(), full)
  assert.deepEqual(await store.listRawAsync(), full)
})

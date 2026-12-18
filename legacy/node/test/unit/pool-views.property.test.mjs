import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { ApiKeyStore } from '../../src/lib/admin/api-keys.mjs'
import { enrichApiKeyViewsWithPools } from '../../src/lib/admin/scheduler-pools-routes.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { VmPoolsRepo } from '../../src/lib/db/repos/vm-pools-repo.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

async function open(t) {
  const { db, pgPool, writer: other } = await openTestConnections(t, 'pool_views', { withWriter: true })
  return { db, pgPool, repo: new VmPoolsRepo(db, { pgPool }), competitor: new VmPoolsRepo(other) }
}

const members = ['first', 'two', '中文', 'a,b', 'quote"', 'a\\b', 'foo?', '{x}', 'NULL', 'x-y', '🙂', '\ue000']
const ordered = (ids) => [...ids].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))

test('pool readers keep the metadata and the roster from one statement under a racing commit', async (t) => {
  const { db, repo, competitor } = await open(t)
  const { id } = repo.insert({ name: 'before', vmIds: ['old'] })
  const rpc = db._rpc.bind(db)
  let inject = false
  let calls = 0
  t.mock.method(db, '_rpc', (op, sql, args) => {
    const result = rpc(op, sql, args)
    if (inject && /FROM vm_pool/.test(sql) && ++calls === 1) {
      competitor.update(id, { name: 'after', enabled: false, vmIds: ['new'] })
    }
    return result
  })
  for (const list of [false, true]) {
    const before = competitor.update(id, { name: 'before', enabled: true, vmIds: ['old'] })
    calls = 0
    inject = true
    const observed = list ? repo.list()[0] : repo.get(id)
    inject = false
    assert.deepEqual(observed, before)
    assert.equal(calls, 1)
    assert.deepEqual(repo.get(id).vm_ids, ['new'])
  }
})

test('async list and get use one snapshot even when the next SQL call would see a new version', async (t) => {
  const { db, pgPool, repo, competitor } = await open(t)
  const { id } = repo.insert({ name: 'start' })
  for (const list of [true, false]) {
    const before = competitor.update(id, { name: 'before', vmIds: ['a'] })
    let calls = 0
    let chain = Promise.resolve()
    const reader = new VmPoolsRepo(db, {
      pgPool: {
        query(sql, params) {
          chain = chain.then(async () => {
            const result = await pgPool.query(sql, params)
            if (++calls === 1) competitor.update(id, { name: 'after', vmIds: ['b'] })
            return result
          })
          return chain
        },
      },
    })
    assert.deepEqual(list ? (await reader.listAsync())[0] : await reader.getAsync(id), before)
    assert.equal(calls, 1)
    assert.deepEqual((await repo.getAsync(id)).vm_ids, ['b'])
  }
})

test('a sync mutation returns its own committed view even if another writer commits before control returns', async (t) => {
  const { db, repo, competitor } = await open(t)
  const rpc = db._rpc.bind(db)
  let armed = false
  t.mock.method(db, '_rpc', (op, sql, args) => {
    const out = rpc(op, sql, args)
    if (armed && op === 'commit') {
      armed = false
      const [{ id }] = competitor.list()
      competitor.update(id, { name: 'later', enabled: false, vmIds: ['racing'] })
    }
    return out
  })
  armed = true
  const created = repo.insert({ name: 'original', vmIds: ['original'] })
  assert.equal(created.name, 'original')
  assert.deepEqual(created.vm_ids, ['original'])
  assert.deepEqual(repo.get(created.id).vm_ids, ['racing'])
  armed = true
  const updated = repo.update(created.id, { name: 'updated', enabled: true, vmIds: ['second'] })
  assert.equal(updated.name, 'updated')
  assert.equal(updated.enabled, true)
  assert.deepEqual(updated.vm_ids, ['second'])
  assert.deepEqual(repo.get(created.id).vm_ids, ['racing'])
})

test('pool snapshots preserve empty groups, duplicate elimination, exact IDs, database order and lookup misses', async (t) => {
  const { repo } = await open(t)
  const sqlite = createFrozenSqliteDatabase(':memory:')
  t.after(() => sqlite.close())
  for (const reader of [repo, new VmPoolsRepo(sqlite)]) {
    const a = reader.insert({ name: 'a', enabled: false })
    const b = reader.insert({ name: 'b' })
    assert.equal(reader.get('absent'), null)
    assert.equal(await reader.getAsync('absent'), null)
    await fc.assert(
      fc.asyncProperty(fc.subarray(members), async (ids) => {
        const expected = ordered(ids)
        const row = reader.setMembers(a.id, [...ids, ...ids])
        assert.deepEqual(row.vm_ids, expected)
        assert.deepEqual(reader.get(a.id), row)
        assert.deepEqual(await reader.getAsync(a.id), row)
        const list = reader.list()
        assert.deepEqual(await reader.listAsync(), list)
        assert.deepEqual(
          list.find((p) => p.id === a.id),
          row,
        )
        assert.deepEqual(
          list.find((p) => p.id === b.id),
          b,
        )
      }),
      { seed: 18332, numRuns: 15, examples: [[[]], [members]] },
    )
  }
})

test('key list labels never read membership tables, and lookup keeps the requested database', async (t) => {
  const { db, repo, pgPool } = await open(t)
  const { id } = repo.insert({ name: 'legacy', vmIds: members })
  const store = new ApiKeyStore({ db, pgPool })
  t.after(() => store.close())
  const raw = [
    { id: 'key-1', name: 'visible', vm_pool_id: id },
    { id: 'key-2', name: 'missing', vm_pool_id: id === 'pool_00000000' ? 'pool_ffffffff' : 'pool_00000000' },
  ]
  t.mock.method(store.repo, 'list', () => raw)
  t.mock.method(store.repo, 'listAsync', async () => raw)
  const sql = []
  const rpc = db._rpc.bind(db)
  const query = pgPool.query.bind(pgPool)
  t.mock.method(db, '_rpc', (op, text, params) => {
    sql.push(text)
    return rpc(op, text, params)
  })
  t.mock.method(pgPool, 'query', (text, params) => {
    sql.push(text)
    return query(text, params)
  })
  const sync = store.list()
  const asyncRows = await store.listAsync()
  for (const rows of [sync, asyncRows])
    assert.deepEqual(
      rows.map((r) => r.vm_pool_name),
      ['legacy', null],
    )
  assert.equal(
    sql.some((q) => /vm_pool_members/.test(q)),
    false,
  )
  assert.equal(sql.filter((q) => /FROM vm_pools/.test(q)).length, 2)
})

test('pool labels and bindings are scoped to displayed keys without materializing scheduler members', async (t) => {
  const { db, pgPool } = await open(t)
  const poolIds = ['p-a', 'p-b', 'p-c']
  for (const id of poolIds) {
    await pgPool.query(
      "INSERT INTO scheduler_pools (id,slug,name,created_at,updated_at) VALUES ($1,$1,$1,'now','now')",
      [id],
    )
  }
  await pgPool.query(
    'INSERT INTO api_key_pool_bindings (api_key_id,pool_id,is_default,created_at) VALUES ' +
      "('visible','p-b',1,'now'),('visible','p-a',0,'now'),('other','p-c',1,'now')",
  )
  const calls = []
  const rpc = db._rpc.bind(db)
  t.mock.method(db, '_rpc', (op, sql, args) => {
    const out = rpc(op, sql, args)
    calls.push({ sql, out })
    return out
  })
  const input = [{ id: 'visible', vm_pool_id: 'p-a', vm_pool_name: 'legacy' }]
  fc.assert(
    fc.property(fc.constantFrom(null, 'p-a', 'p-b', 'p-c', 'missing'), fc.boolean(), (explicit, strict) => {
      calls.length = 0
      const raw = { default_pool_id: explicit, pool_binding_mode: strict ? 'strict_pool' : 'legacy_scope' }
      const [item] = enrichApiKeyViewsWithPools(db, input, new Map([['visible', raw]]))
      const primary = explicit || 'p-b'
      assert.deepEqual(item.allowed_pool_ids, [
        ...(primary === 'p-c' || primary === 'missing' ? [primary] : []),
        'p-b',
        'p-a',
      ])
      assert.equal(item.default_pool_id, primary)
      assert.equal(item.default_pool_name, poolIds.includes(primary) ? primary : 'legacy')
      assert.equal(item.vm_pool_name, 'legacy')
      assert.equal(item.pool_binding_mode, raw.pool_binding_mode)
      assert.equal(
        calls.some(({ sql }) => /scheduler_pool_members/.test(sql)),
        false,
      )
      const bindings = calls.find(({ sql }) => /FROM api_key_pool_bindings/.test(sql))
      assert.ok(bindings)
      assert.equal(calls.length, 1)
      assert.ok(bindings.out.every((row) => row.api_key_id == null || row.api_key_id === 'visible'))
      assert.ok(bindings.out.every((row) => row.pool_id !== 'p-c' || explicit === 'p-c'))
    }),
    { seed: 18333, numRuns: 14 },
  )
})

test('changing a single field returns ordered members with one statement and publishes only committed changes', async (t) => {
  const { db, repo, pgPool } = await open(t)
  const target = repo.insert({ name: 'before', vmIds: members })
  repo.insert({ name: 'occupied' })
  const notifications = []
  db.setMutationHook((tables) => notifications.push(tables))
  const calls = t.mock.method(db, '_rpc')
  const queries = t.mock.method(pgPool, 'query')
  for (const [op, val] of [
    ['rename', 'new'],
    ['setEnabled', false],
    ['renameAsync', 'another'],
    ['setEnabledAsync', true],
  ]) {
    calls.mock.resetCalls()
    queries.mock.resetCalls()
    const result = await repo[op](target.id, val)
    assert.equal(calls.mock.callCount() + queries.mock.callCount(), 1)
    assert.deepEqual(result.vm_ids, ordered(members))
    assert.deepEqual(result, repo.get(target.id))
    assert.equal(await repo[op]('missing', val), null)
  }
  assert.deepEqual(notifications, [['vm_pools'], ['vm_pools']])
  assert.throws(() => repo.rename(target.id, 'occupied'), { code: 'vm_pool_name_taken' })
  await assert.rejects(repo.renameAsync(target.id, 'occupied'), { code: 'vm_pool_name_taken' })
  assert.equal(repo.get(target.id).name, 'another')
  assert.equal(notifications.length, 2)
  const sqlite = createFrozenSqliteDatabase(':memory:')
  t.after(() => sqlite.close())
  const reference = new VmPoolsRepo(sqlite)
  const { id } = reference.insert({ name: 'ref', vmIds: members })
  assert.deepEqual(reference.rename(id, 'renamed').vm_ids, ordered(members))
  assert.equal((await reference.setEnabledAsync(id, false)).enabled, false)
})

test('in a sync transaction both pool readers observe their own writes and rollback discards the snapshot', async (t) => {
  const { db, repo, pgPool } = await open(t)
  const before = repo.insert({ name: 'initial', vmIds: ['old'] })
  const other = repo.insert({ name: 'other', vmIds: ['taken'] })
  const attempts = t.mock.method(pgPool, 'query')
  db.exec('BEGIN')
  try {
    const changed = repo.setMembers(before.id, ['new'])
    assert.deepEqual(await repo.getAsync(before.id), changed)
    assert.deepEqual(
      (await repo.listAsync()).find((p) => p.id === before.id),
      changed,
    )
    assert.equal(attempts.mock.callCount(), 0)
    assert.throws(() => repo.setMembers(before.id, ['taken']), { code: 'vm_in_other_pool', pool_id: other.id })
    assert.deepEqual(repo.get(before.id).vm_ids, ['new'])
  } finally {
    db.exec('ROLLBACK')
  }
  assert.deepEqual(repo.get(before.id), before)
})

test('single-member writes do not pre-read the full pool or re-read it after commit', async (t) => {
  const { db, repo } = await open(t)
  const calls = t.mock.method(db, '_rpc')
  const pool = repo.insert({ name: 'one', vmIds: ['a'] })
  assert.ok(calls.mock.callCount() <= 5, 'insert calls ' + calls.mock.callCount())
  calls.mock.resetCalls()
  const changed = repo.setMembers(pool.id, ['b'])
  assert.deepEqual(changed.vm_ids, ['b'])
  assert.ok(calls.mock.callCount() <= 6, 'replace calls ' + calls.mock.callCount())
  assert.equal(repo.update('absent', { vmIds: null }), null)
  assert.throws(() => repo.update(pool.id, { vmIds: null }), { code: 'invalid_vm_pool_members' })
  assert.deepEqual(repo.get(pool.id), changed)
})

test('native partial updates preserve omitted values and enforce rollback even without a membership patch', async (t) => {
  const { db, pgPool, repo } = await open(t)
  const before = await repo.insertAsync({ name: 'A', vmIds: ['a', 'b'] })
  const other = await repo.insertAsync({ name: 'B', vmIds: ['c'] })
  const calls = t.mock.method(pgPool, 'query')
  const sync = t.mock.method(db, '_rpc')
  const renamed = await repo.updateAsync(before.id, { name: 'renamed' })
  assert.equal(renamed.name, 'renamed')
  assert.deepEqual(renamed.vm_ids, ['a', 'b'])
  assert.equal(renamed.enabled, true)
  assert.equal(calls.mock.callCount(), 1)
  const disabled = await repo.updateAsync(before.id, { enabled: false })
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.name, 'renamed')
  assert.deepEqual(disabled.vm_ids, ['a', 'b'])
  await assert.rejects(
    repo.updateAsync(before.id, {
      enabled: true,
      async afterTx(client, snapshot) {
        assert.equal(snapshot.enabled, true)
        assert.equal((await client.query('SELECT enabled FROM vm_pools WHERE id = $1', [before.id])).rows[0].enabled, 1)
        throw new Error('injected')
      },
    }),
    /injected/,
  )
  await assert.rejects(repo.updateAsync(before.id, { name: 'B', vmIds: ['c'] }), {
    code: 'vm_in_other_pool',
    vm_id: 'c',
    pool_id: other.id,
  })
  assert.deepEqual(await repo.getAsync(before.id), disabled)
  assert.equal(await repo.updateAsync('absent', { name: 'missing' }), null)
  assert.equal(sync.mock.callCount(), 0)
})

test('SQLite and PostgreSQL label lookup preserve unbound defaults, name fallback and key order', async (t) => {
  const { db } = await open(t)
  const sqlite = createFrozenSqliteDatabase(':memory:')
  t.after(() => sqlite.close())
  for (const handle of [db, sqlite]) {
    const pool = handle.prepare(
      "INSERT INTO scheduler_pools (id,slug,name,created_at,updated_at) VALUES (?,?,?,'now','now')",
    )
    pool.run('a', 'slug-a', 'Alpha')
    pool.run('b', 'slug-b', 'Beta')
    handle
      .prepare("INSERT INTO api_key_pool_bindings (api_key_id,pool_id,is_default,created_at) VALUES (?,?,1,'now')")
      .run('key', 'b')
    const source = [{ id: 'key' }, { id: 'legacy', vm_pool_id: 'a', vm_pool_name: 'Old' }, { id: 'plain' }]
    const views = enrichApiKeyViewsWithPools(handle, source, new Map([['key', { default_pool_id: 'a' }]]))
    assert.deepEqual(
      views.map((view) => view.id),
      ['key', 'legacy', 'plain'],
    )
    assert.deepEqual(
      views.map((view) => view.default_pool_name),
      ['Alpha', 'Alpha', null],
    )
    assert.deepEqual(
      views.map((view) => view.vm_pool_name),
      ['Alpha', 'Old', null],
    )
    assert.deepEqual(
      views.map((view) => view.allowed_pool_ids),
      [['a', 'b'], ['a'], []],
    )
    assert.equal(source[0].default_pool_id, undefined)
  }
})

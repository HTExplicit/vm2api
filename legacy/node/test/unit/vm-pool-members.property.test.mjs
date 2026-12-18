import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { VmPoolsRepo } from '../../src/lib/db/repos/vm-pools-repo.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

async function fixture(t, withWriter = false) {
  const { db, pgPool, writer } = await openTestConnections(t, 'pool_batch', { withWriter })
  const repo = new VmPoolsRepo(db, { pgPool })
  const notifications = []
  db.setMutationHook((tables) => notifications.push(tables))
  return { db, pgPool, repo, notifications, competing: writer }
}

const names = ['one', 'two', 'three', '0', 'a,b', 'null', 'NULL', 'x"y', 'x\\y', '中文', '💡', 'a?b']
const sorted = (ids) => [...ids].sort()
const normalized = (ids) => [...new Set(ids.map((id) => String(id ?? '').trim()).filter(Boolean))]

test('changing pool members preserves exact IDs, callback snapshots and rollback across both adapters', async (t) => {
  const { repo } = await fixture(t)
  const first = repo.insert({ name: 'first', vmIds: ['reserved-a'] })
  const second = repo.insert({ name: 'second', vmIds: ['reserved-b'] })
  const target = repo.insert({ name: 'target' })
  const owners = new Map([
    ['reserved-a', first.id],
    ['reserved-b', second.id],
  ])
  const item = fc.constantFrom(...names, 'reserved-a', 'reserved-b', ' one ', ' ', '', null, 0)
  await fc.assert(
    fc.asyncProperty(fc.array(item, { maxLength: 25 }), fc.boolean(), async (ids, abort) => {
      const expected = normalized(ids)
      const conflict = expected.find((id) => owners.has(id))
      for (const asyncMode of [false, true]) {
        const original = repo.get(target.id)
        const changes = []
        const callback = (snapshot) => {
          changes.push(sorted(snapshot.vm_ids))
          if (abort) throw new Error('injected rollback')
        }
        const update = { enabled: !original.enabled, vmIds: ids }
        const run = async () =>
          asyncMode
            ? repo.updateAsync(target.id, { ...update, afterTx: (_, row) => callback(row) })
            : repo.update(target.id, { ...update, syncAfterTx: callback })
        if (conflict) {
          await assert.rejects(run, { code: 'vm_in_other_pool', vm_id: conflict, pool_id: owners.get(conflict) })
        } else if (abort) await assert.rejects(run, /injected rollback/)
        else assert.deepEqual(sorted((await run()).vm_ids), sorted(expected))
        assert.deepEqual(changes, conflict ? [] : [sorted(expected)])
        const after = repo.get(target.id)
        if (abort || conflict) assert.deepEqual(after, original)
        else {
          assert.equal(after.enabled, !original.enabled)
          assert.deepEqual(sorted(after.vm_ids), sorted(expected))
        }
      }
    }),
    {
      seed: 18323,
      numRuns: 32,
      examples: [
        [['reserved-b', 'reserved-a'], false],
        [names, false],
        [[' one ', 0, '0', null], true],
        [[], false],
      ],
    },
  )
  assert.deepEqual(repo.get(first.id), first)
  assert.deepEqual(repo.get(second.id), second)
})

test('insertion and replacement use bounded synchronous round trips independent of membership size', async (t) => {
  const { repo, db } = await fixture(t)
  const calls = t.mock.method(db, '_rpc')
  for (const n of [0, 1, 2, 101, 513]) {
    const ids = Array.from({ length: n }, (_, j) => 'm-' + n + '-' + j)
    calls.mock.resetCalls()
    const pool = repo.insert({ name: 'pool-' + n, vmIds: ids })
    assert.deepEqual(sorted(pool.vm_ids), sorted(ids))
    assert.ok(calls.mock.callCount() <= 7, 'insert calls ' + calls.mock.callCount())
    calls.mock.resetCalls()
    const members = [...ids.slice(1), 'extra-' + n]
    assert.deepEqual(sorted(repo.setMembers(pool.id, members).vm_ids), sorted(members))
    assert.ok(calls.mock.callCount() <= 9, 'replace calls ' + calls.mock.callCount())
  }
})

test('prune returns exactly the removed IDs in one statement, with notifications only after commit', async (t) => {
  const { repo, db, notifications } = await fixture(t)
  const pool = repo.insert({ name: 'inventory' })
  const calls = t.mock.method(db, '_rpc')
  fc.assert(
    fc.property(fc.subarray(names), fc.boolean(), (known, rollback) => {
      repo.setMembers(pool.id, names)
      notifications.length = 0
      const stale = names.filter((id) => !known.includes(id))
      db.exec('BEGIN')
      try {
        calls.mock.resetCalls()
        assert.deepEqual(sorted(repo.pruneUnknown(new Set([...known, 'absent']))), sorted(stale))
        assert.equal(calls.mock.callCount(), 1)
        assert.deepEqual(sorted(repo.get(pool.id).vm_ids), sorted(known))
        assert.deepEqual(notifications, [])
        db.exec(rollback ? 'ROLLBACK' : 'COMMIT')
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK')
      }
      assert.deepEqual(notifications, rollback || !stale.length ? [] : [['vm_pool_members']])
      assert.deepEqual(sorted(repo.get(pool.id).vm_ids), sorted(rollback ? names : known))
      notifications.length = 0
      assert.deepEqual(repo.pruneUnknown(names), [])
      assert.deepEqual(notifications, [])
    }),
    {
      seed: 18324,
      numRuns: 18,
      examples: [
        [[], false],
        [names, false],
        [['0'], true],
      ],
    },
  )
})

test('a later row failing during prune cannot commit an earlier deletion', async (t) => {
  const { db, pgPool, repo, notifications } = await fixture(t)
  const before = repo.insert({ name: 'guard', vmIds: ['one', 'two', 'three'] })
  await pgPool.query(
    'CREATE SEQUENCE prune_attempt; CREATE FUNCTION reject_second() RETURNS trigger AS $$ ' +
      "BEGIN IF nextval('prune_attempt') = 2 THEN RAISE EXCEPTION 'injected failure'; END IF; RETURN OLD; END " +
      '$$ LANGUAGE plpgsql; CREATE TRIGGER stop_prune BEFORE DELETE ON vm_pool_members ' +
      'FOR EACH ROW EXECUTE FUNCTION reject_second()',
  )
  notifications.length = 0
  assert.throws(() => repo.pruneUnknown([]), /injected failure/)
  assert.equal(db.isTransaction, false)
  assert.deepEqual(repo.get(before.id), before)
  assert.deepEqual(notifications, [])
})

test('a concurrent claim after preflight is mapped to the true owner and rolls back the losing insert', async (t) => {
  const { db, repo, competing } = await fixture(t, true)
  const owner = repo.insert({ name: 'owner' })
  const original = db._rpc.bind(db)
  let injected = false
  t.mock.method(db, '_rpc', (operation, sql, args) => {
    if (!injected && /INSERT INTO vm_pool_members/.test(sql)) {
      injected = true
      competing
        .prepare('INSERT INTO vm_pool_members(pool_id,vm_id,created_at) VALUES (?, ?, ?)')
        .run(owner.id, 'taken', 'now')
    }
    return original(operation, sql, args)
  })
  assert.throws(() => repo.insert({ name: 'lost', vmIds: ['free', 'taken'] }), {
    code: 'vm_in_other_pool',
    vm_id: 'taken',
    pool_id: owner.id,
  })
  assert.equal(repo.list().length, 1)
  assert.deepEqual(repo.get(owner.id).vm_ids, ['taken'])
})

test('an invalid inventory never becomes an empty allowlist', async (t) => {
  const { repo } = await fixture(t)
  const original = repo.insert({ name: 'present', vmIds: names })
  for (const invalid of [{}, 0, null, undefined]) {
    assert.throws(() => repo.pruneUnknown(invalid), TypeError)
    await assert.rejects(repo.pruneUnknownAsync(invalid), TypeError)
    assert.deepEqual(repo.get(original.id), original)
  }
  assert.deepEqual(sorted(await repo.pruneUnknownAsync([])), sorted(names))
})

test('a members-only writer owns the pool row before removing the old set', async (t) => {
  const { db, repo, competing } = await fixture(t, true)
  const pool = repo.insert({ name: 'lock', vmIds: ['old'] })
  const original = db._rpc.bind(db)
  let attempted = false
  t.mock.method(db, '_rpc', (operation, sql, args) => {
    if (/DELETE FROM vm_pool_members/.test(sql)) {
      attempted = true
      assert.throws(() => competing.prepare('SELECT id FROM vm_pools WHERE id = ? FOR UPDATE NOWAIT').get(pool.id), {
        code: '55P03',
      })
    }
    return original(operation, sql, args)
  })
  assert.deepEqual(repo.setMembers(pool.id, ['new']).vm_ids, ['new'])
  assert.equal(attempted, true)
})

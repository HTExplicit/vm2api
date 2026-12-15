import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { OpenaiApiRepo } from '../../src/lib/db/repos/openai-api-repo.mjs'
import { OpenaiApiManager } from '../../src/lib/openai-api/manager.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

const now = Date.UTC(2026, 0, 1)
const age = (minutes) => new Date(now - minutes * 60_000).toISOString()
const stamp = (id) => ({ account_id: id, vm_id: id, organization_id: id, key_id: 'configured', enabled: true })

function scheduler(repo, minutes = 10) {
  const calls = { identities: [], claims: [], queued: [] }
  const task = {
    repo,
    now: () => now,
    balanceFailedAt: new Map(),
    getRouting: () => ({ openai_api: { balance_refresh_interval_minutes: minutes } }),
    credits: {
      accountForVm(vm) {
        calls.identities.push(vm)
        return { accountId: vm, record: repo.getAccount(vm) }
      },
      async refreshClaim(vm) {
        calls.claims.push(vm)
      },
    },
    enqueue({ accountId }) {
      calls.queued.push(accountId)
    },
  }
  return { calls, task, tick: () => OpenaiApiManager.prototype.tick.call(task) }
}

async function fixture(t) {
  const { db, close, pgPool } = await openTestDatabase({ prefix: 'refresh_inventory' })
  t.after(close)
  return { db, pgPool, repo: new OpenaiApiRepo(db) }
}

test('disabled and fresh inventories need one metadata read and no slot lookups, even for many accounts', async (t) => {
  const { db, pgPool, repo } = await fixture(t)
  await pgPool.query(
    'INSERT INTO openai_api_accounts (account_id, vm_id, organization_id, key_id, enabled, created_at, updated_at) ' +
      "SELECT 'id-'||i,'id-'||i,'org','configured',1,'now','now' FROM generate_series(1,256) i",
  )
  repo.upsertOrg('org', { balance_checked_at: age(1) })
  const rpc = t.mock.method(db, '_rpc')
  for (const interval of [0, 10]) {
    const { tick, calls } = scheduler(repo, interval)
    rpc.mock.resetCalls()
    await tick()
    assert.deepEqual(calls, { identities: [], claims: [], queued: [] })
    assert.equal(rpc.mock.callCount(), 1)
    const [, sql] = rpc.mock.calls[0].arguments
    assert.doesNotMatch(sql, /SELECT\s+(?:\w+\.)?\*|_json|storage_state|api_endpoint_keys/i)
  }
})

test('the inventory and the full-record reference schedule identical work over mixed organizations', async (t) => {
  const { db, repo } = await fixture(t)
  const row = fc.record({
    group: fc.constantFrom('a', 'b', 'c', ''),
    enabled: fc.boolean(),
    linked: fc.boolean(),
    pending: fc.boolean(),
    needsLogin: fc.boolean(),
    cooling: fc.boolean(),
  })
  await fc.assert(
    fc.asyncProperty(
      fc.array(row, { minLength: 1, maxLength: 10 }),
      fc.constantFrom(0, 5, 10),
      async (items, minutes) => {
        db.exec('DELETE FROM openai_api_accounts')
        const { calls, task, tick } = scheduler(repo, minutes)
        const claims = [],
          queued = [],
          selected = new Set()
        const minutesAgo = { a: 10, b: 5, c: 1 }
        for (const [org, elapsed] of Object.entries(minutesAgo))
          repo.upsertOrg(org, { balance_checked_at: age(elapsed) })
        for (const [index, item] of items.entries()) {
          const id = 'slot-' + index
          repo.upsertAccount(id, {
            ...stamp(id),
            enabled: item.enabled,
            organization_id: item.group,
            key_id: item.linked ? 'configured' : '',
            claim_status: item.pending ? 'pending' : 'unknown',
            operation_id: item.pending ? 'waiting' : null,
            setup_status: item.needsLogin ? 'needs_login' : 'ready',
          })
          if (item.cooling) task.balanceFailedAt.set(id, now)
          if (item.pending) claims.push(id)
          if (
            minutes &&
            item.enabled &&
            item.linked &&
            !item.needsLogin &&
            item.group &&
            !selected.has(item.group) &&
            minutesAgo[item.group] >= minutes &&
            !item.cooling
          ) {
            queued.push(id)
            selected.add(item.group)
          }
        }
        await tick()
        assert.deepEqual(calls.queued, queued)
        assert.deepEqual(calls.claims, claims)
        assert.equal(task.ticking, false)
      },
    ),
    { seed: 18335, numRuns: 22 },
  )
})

test('a pending observation invalidates old clocks and the prior binding before any enqueue', async (t) => {
  const { repo } = await fixture(t)
  repo.upsertAccount('a', { ...stamp('a'), claim_status: 'pending', operation_id: 'waiting' })
  repo.upsertAccount('b', stamp('b'))
  for (const change of ['rebound', 'disabled', 'stopped', 'postponed']) {
    repo.upsertAccount('a', { enabled: true })
    repo.upsertOrg('a', { balance_checked_at: age(15) })
    repo.upsertOrg('b', { balance_checked_at: age(0) })
    const { task, calls, tick } = scheduler(repo)
    const accountForVm = task.credits.accountForVm
    task.credits.refreshClaim = async () => {
      await Promise.resolve()
      repo.upsertOrg('b', { balance_checked_at: age(15) })
      if (change === 'rebound')
        task.credits.accountForVm = (id) => (id === 'a' ? { accountId: 'other' } : accountForVm(id))
      if (change === 'disabled') repo.upsertAccount('a', { enabled: false })
      if (change === 'stopped') task.stopped = true
      if (change === 'postponed') repo.upsertOrg('a', { balance_checked_at: age(0) })
    }
    await tick()
    assert.deepEqual(calls.queued, change === 'stopped' ? [] : ['b'], change)
    assert.equal(task.ticking, false)
  }
})

test('a failed enqueue leaves its organization open, dynamic cooldown and fresh clocks still apply', async (t) => {
  const { repo } = await fixture(t)
  for (const id of ['a', 'b', 'c', 'd']) repo.upsertAccount(id, { ...stamp(id), organization_id: 'shared' })
  repo.upsertOrg('shared', { balance_checked_at: age(10) })
  const { calls, task, tick } = scheduler(repo)
  task.balanceFailedAt.set('a', now)
  task.enqueue = ({ accountId }) => {
    if (accountId === 'b') throw new Error('injected')
    calls.queued.push(accountId)
  }
  await tick()
  assert.deepEqual(calls.queued, ['c'])
  assert.deepEqual(calls.identities, ['b', 'c'])
})

test('missing clocks, malformed clocks and exact boundaries remain due, even when unrelated JSON is corrupt', async (t) => {
  const { db, repo } = await fixture(t)
  for (const id of ['a', 'b', 'c', 'd', 'e']) repo.upsertAccount(id, stamp(id))
  repo.upsertOrg('b', { balance_checked_at: 'bad-date' })
  repo.upsertOrg('c', { balance_checked_at: age(10) })
  repo.upsertOrg('d', { balance_checked_at: age(9) })
  repo.upsertAccount('e', { enabled: false })
  db.prepare("UPDATE openai_api_accounts SET benefit_json = '{' WHERE account_id = ?").run('e')
  const { tick, calls } = scheduler(repo)
  await tick()
  assert.deepEqual(calls.queued, ['a', 'b', 'c'])
  assert.deepEqual(calls.identities, ['a', 'b', 'c'])
})

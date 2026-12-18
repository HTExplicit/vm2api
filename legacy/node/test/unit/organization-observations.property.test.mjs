import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import * as database from '../../src/lib/db/database.mjs'
import { OpenaiApiRepo } from '../../src/lib/db/repos/openai-api-repo.mjs'

async function repository(t) {
  if (typeof database.createDatabase === 'function') {
    const db = database.createDatabase({ dbPath: ':memory:' })
    t.after(() => db.close())
    return new OpenaiApiRepo(db)
  }
  const { openTestDatabase } = await import('../lib/pg-test-db.mjs')
  const fixture = await openTestDatabase({ prefix: 'account_observations' })
  t.after(fixture.close)
  return new OpenaiApiRepo(fixture.db)
}

test('fork 4d35f665a: partial organization updates preserve exact money, grant order and expiration observations', async (t) => {
  const repo = await repository(t)
  const digits = fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 1, maxLength: 32 }).map((a) => a.join(''))
  const decimal = fc
    .tuple(fc.boolean(), digits, digits)
    .map(([minus, whole, fraction]) => (minus ? '-' : '') + whole + '.' + fraction)
  const date = fc.integer({ min: 0, max: 2_000_000_000 }).map((seconds) => new Date(seconds * 1000).toISOString())
  const observation = fc.record({
    balance: fc.option(decimal),
    paid_balance: fc.option(decimal),
    grants: fc.array(
      fc.record({ id: fc.string(), remaining: decimal, expires_at: date }).map((grant) => ({ ...grant })),
      { maxLength: 6 },
    ),
    next_expiring_amount: fc.option(decimal),
    next_expiring_at: fc.option(date),
    balance_checked_at: date,
  })
  const historical = {
    balance: '012.3000',
    paid_balance: '123456789012345678901.2300',
    grants: [{ id: 'grant', remaining: '0.000000000000000000001', expires_at: '2099-01-01T00:00:00Z' }],
    next_expiring_amount: '0.000000000000000000001',
    next_expiring_at: '2099-01-01T00:00:00Z',
    balance_checked_at: '2030-01-01T00:00:00Z',
  }
  fc.assert(
    fc.property(observation, observation, (first, second) => {
      repo.upsertOrg('observed', first)
      const other = repo.upsertOrg('other', second)
      const patch = { balance: second.balance, balance_checked_at: second.balance_checked_at }
      const updated = repo.upsertOrg('observed', patch)
      const expected = { ...first, ...patch }
      const project = (row) => Object.fromEntries(Object.keys(expected).map((key) => [key, row[key]]))
      for (const row of [
        updated,
        repo.getOrg('observed'),
        repo.listOrgs().find((r) => r.organization_id === 'observed'),
      ]) {
        assert.deepEqual(project(row), expected)
      }
      assert.deepEqual(repo.getOrg('other'), other)
    }),
    {
      seed: 4935,
      numRuns: 128,
      examples: [[historical, { ...historical, balance: null }]],
      includeErrorInReport: true,
    },
  )
})

test('account field projections preserve JSON, enablement and unrelated fields on partial writes', async (t) => {
  const repo = await repository(t)
  const observations = fc.record({
    enabled: fc.boolean(),
    offer: fc.jsonValue(),
    benefit: fc.jsonValue(),
    delivery: fc.jsonValue(),
    destinations: fc.array(fc.string(), { maxLength: 4 }),
    call_error: fc.option(fc.jsonValue()),
    claim_status: fc.constantFrom('none', 'claimed', 'pending'),
    vm_id: fc.constantFrom('one', 'two'),
  })
  fc.assert(
    fc.property(observations, fc.jsonValue(), (initial, next) => {
      const account = repo.upsertAccount('account', initial)
      const expected = { ...account, offer: JSON.parse(JSON.stringify(next)), enabled: !initial.enabled }
      const updated = repo.upsertAccount('account', {
        offer: next,
        vm_id: undefined,
        enabled: !initial.enabled,
        ignored: 'unknown',
      })
      for (const [key, value] of Object.entries(initial))
        assert.deepEqual(account[key], JSON.parse(JSON.stringify(value)))
      for (const row of [
        updated,
        repo.getAccount('account'),
        repo.listAccounts().find((item) => item.account_id === 'account'),
      ]) {
        assert.deepEqual({ ...row, updated_at: expected.updated_at }, expected)
      }
    }),
    { seed: 976235, numRuns: 36, includeErrorInReport: true },
  )
})

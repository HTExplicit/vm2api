import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { ApiEndpointStore } from '../../src/lib/admin/api-endpoints.mjs'
import { buildOpenaiApiKeyList } from '../../src/lib/admin/openai-apikey.mjs'
import * as database from '../../src/lib/db/database.mjs'
import { OpenaiApiRepo } from '../../src/lib/db/repos/openai-api-repo.mjs'
import { SlotBrowserRepo } from '../../src/lib/db/repos/slot-browser-repo.mjs'
import { OpenaiApiCreditsService } from '../../src/lib/oauth/openai-api-credits.mjs'
import { OpenaiApiManager } from '../../src/lib/openai-api/manager.mjs'

async function open(t) {
  if (database.createDatabase) {
    const db = database.createDatabase({ dbPath: ':memory:' })
    t.after(() => db.close())
    return db
  }
  const { openTestDatabase } = await import('../lib/pg-test-db.mjs')
  const fixture = await openTestDatabase({ prefix: 'panel_list_sets' })
  t.after(fixture.close)
  return fixture.db
}

test('ordered list batches match independent slot views across sparse rows, owner changes and chunk boundaries', async (t) => {
  const db = await open(t)
  const repo = new OpenaiApiRepo(db)
  const profiles = new SlotBrowserRepo(db)
  const endpoints = new ApiEndpointStore({ db })
  const now = () => Date.UTC(2030, 0, 2)
  const stamp = new Date(now()).toISOString()
  const credits = new OpenaiApiCreditsService({ repo, now })
  const vm = (i) => ({ id: 's' + i, platform: 'openai', plan_type: 'pro' })
  const reads = []
  const groups = []
  const account = (id) => 'a' + id.slice(1)
  credits.accountForVm = (id) => {
    reads.push(id)
    if (id === 'missing') throw new Error('removed')
    return { vm: vm(id.slice(1)), accountId: account(id), account: {}, record: repo.getAccount(account(id)) }
  }
  const manager = new OpenaiApiManager({
    repo,
    credits,
    now,
    apiEndpointStore: endpoints,
    browserManager: { state: () => ({}), profileRepo: profiles },
    readListMetadata(slots, bindings) {
      groups.push(slots.length)
      return repo.listMetadata(slots, bindings)
    },
  })
  const reference = { view: (slot) => manager.view(slot) }
  const list = (vms, provider) => buildOpenaiApiKeyList(vms, provider, null, 'UTC').items
  for (const id of ['shared', 'disabled']) {
    endpoints.repo.insertEndpoint({
      id,
      name: id,
      base_url: 'https://example.test',
      disabled: id === 'disabled',
      created_at: stamp,
      updated_at: stamp,
    })
  }
  for (let i = 0; i < 7; i++) {
    const id = 'a' + i
    // Alternate proper ownership with a wrong slot, a wrong account and an absent selected key.
    endpoints.repo.insertKey({
      id: 'k' + i,
      endpoint_id: i % 2 ? 'shared' : 'disabled',
      api_key: 'fixture-secret-middle-' + i,
      source_vm_id: i === 1 ? 'other-slot' : 's' + i,
      source_account_id: i === 2 ? 'other-account' : id,
      created_at: stamp,
    })
    repo.upsertAccount(id, {
      vm_id: 's' + i,
      key_id: i === 3 ? 'missing-key' : i === 1 ? 'k0' : 'k' + i,
      organization_id: i === 4 ? 'missing-org' : 'o',
      enabled: true,
      claim_status: 'claimed',
    })
    profiles.upsert('s' + i, {
      account_id: i === 5 ? 'other' : id,
      billing_session: { organization_id: i === 6 ? 'wrong-org' : 'o', headers: { fixture: true } },
    })
  }
  // Profiles ineligible for a read must never be decoded, including an owned key with an active job.
  db.prepare("UPDATE slot_browser_profiles SET billing_session_enc = '{' WHERE vm_id IN ('s1','s2','s3','s4')").run()
  manager.jobs.set('s4', { accountId: 'a4', abort: new AbortController(), phase: 'busy' })
  for (const generation of [1, 2]) {
    repo.upsertOrg('o', { project_id: 'p' + generation, balance: '0.01230000', grants: [{ nested: { generation } }] })
    endpoints.repo.updateKey('k0', { source_account_id: generation === 1 ? 'a0' : 'replacement' })
    const check = (indices) => {
      const slots = indices.map((i) =>
        i === 7 ? { id: 'missing', platform: 'openai' } : i === 8 ? { id: 'other', platform: 'anthropic' } : vm(i),
      )
      const expected = list(slots, reference)
      groups.length = reads.length = 0
      const actual = list(slots, manager)
      assert.deepEqual(actual, expected)
      assert.deepEqual(
        reads,
        slots.filter((s) => s.platform === 'openai').map((s) => s.id),
      )
      assert.equal(groups.length, Math.ceil(slots.length / 128))
      assert.ok(groups.every((n) => n > 0 && n <= 128))
      assert.doesNotMatch(JSON.stringify(actual), /fixture-secret-middle-|billing_session_enc/)
      for (const row of actual)
        if (row.grants.length) {
          assert.equal(row.grants[0].nested.generation, generation)
          row.grants[0].nested.generation = -1
        }
    }
    fc.assert(fc.property(fc.array(fc.integer({ min: 0, max: 8 }), { maxLength: 25 }), check), {
      seed: 1262301,
      numRuns: 22,
      examples: [[[]], [[0]], [[0, 1, 2, 3, 4, 5, 6, 7, 8, 0]]],
    })
    for (const n of [127, 128, 129, 257]) check(Array.from({ length: n }, (_, i) => i % 9))
  }
  const originalRepo = credits.repo
  try {
    credits.repo = Object.create(repo)
    groups.length = 0
    assert.deepEqual(list([vm(0), vm(1)], manager), list([vm(0), vm(1)], reference))
    assert.deepEqual(groups, [])
  } finally {
    credits.repo = originalRepo
  }
})

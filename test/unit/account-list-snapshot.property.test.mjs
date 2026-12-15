import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { buildOpenaiApiKeyList } from '../../src/lib/admin/openai-apikey.mjs'
import { OpenaiApiCreditsService } from '../../src/lib/oauth/openai-api-credits.mjs'
import { OpenaiApiManager } from '../../src/lib/openai-api/manager.mjs'

const clock = () => Date.UTC(2032, 0, 1)

test('fork d6e294653 describes an unnamed manual address as bound and keeps its login fields out of the list', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 65535 }), fc.boolean(), (port, bound) => {
      const vm = {
        id: 's',
        platform: 'openai',
        proxy: bound
          ? { host: '192.0.2.7', port, username: 'fixture-private-name', password: 'fixture-private-password' }
          : null,
      }
      const manager = { view: () => ({ account_id: 'a', has_key: true, claim_status: 'claimed' }) }
      const { items } = buildOpenaiApiKeyList([vm], manager, null, 'UTC')
      assert.equal(items.length, 1)
      assert.equal(items[0].proxy.available, bound)
      assert.equal(items[0].proxy.name === '未绑定', !bound)
      assert.doesNotMatch(JSON.stringify(items[0].proxy), /fixture-private/)
    }),
    {
      seed: 1262101,
      examples: [
        [8080, true],
        [8080, false],
      ],
    },
  )
})

test('fork 952e50e3f displays a prefix only for a matching key longer than twelve characters', () => {
  fc.assert(
    fc.property(fc.integer({ min: 4, max: 40 }), fc.boolean(), fc.boolean(), (n, sameSlot, sameAccount) => {
      const vm = { id: 's', platform: 'openai', plan_type: 'pro' }
      const secret = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'.slice(0, n)
      const repo = {
        getKey: () => ({
          id: 'key',
          api_key: secret,
          source_vm_id: sameSlot ? 's' : 'other',
          source_account_id: sameAccount ? 'a' : 'other',
        }),
      }
      const credits = new OpenaiApiCreditsService({ repo, now: clock })
      credits.accountForVm = () => ({ vm, account: {}, accountId: 'a', record: { key_id: 'key' } })
      const row = credits.view(vm)
      const owned = sameSlot && sameAccount
      assert.equal(row.has_key, owned)
      assert.equal(row.key_prefix, owned && n > 12 ? secret.slice(0, 12) : null)
      assert.equal(row.key_suffix, owned ? secret.slice(-4) : null)
    }),
    {
      seed: 1262102,
      examples: [
        [12, true, true],
        [13, true, true],
        [13, false, true],
      ],
    },
  )
})

function listFixture(sharedLedger, getOrgId, getEndpointId) {
  const reads = { bindings: [], organizations: [], endpoints: [], keys: [] }
  const sources = new Map()
  let version = 0
  function ledger(label) {
    return {
      getOrg(id) {
        reads.organizations.push([label, id])
        return id.endsWith('missing')
          ? null
          : {
              balance: label + '-' + version,
              project_id: label + '-' + id,
              grants: [{ details: { version } }],
            }
      },
      getKey(id) {
        reads.keys.push([label, id])
        const row = sources.get(id)
        return row && { id, api_key: 'fixture-preview-not-used-on-a-network', ...row }
      },
    }
  }
  const repo = ledger('manager')
  const credits = new OpenaiApiCreditsService({ repo: sharedLedger ? repo : ledger('credit'), now: clock })
  credits.accountForVm = (id) => {
    reads.bindings.push(id)
    const accountId = id + '-account-' + version
    const keyId = id + '-key'
    sources.set(keyId, { source_vm_id: id, source_account_id: accountId, endpoint_id: getEndpointId(id) })
    return {
      vm: { id, platform: 'openai', plan_type: 'pro' },
      account: { email: id + '@example.test' },
      accountId,
      record: { key_id: keyId, organization_id: getOrgId(id), enabled: true, claim_status: 'claimed' },
    }
  }
  const manager = new OpenaiApiManager({
    repo,
    credits,
    now: clock,
    getRouting: () => ({}),
    browserManager: { state: () => ({}), profileRepo: { get: () => null } },
    apiEndpointStore: {
      getRaw(id, options) {
        reads.endpoints.push([id, options?.metadataOnly])
        return id.endsWith('missing') ? null : { disabled: version === 1 }
      },
    },
  })
  return {
    manager,
    reads,
    advance: () => {
      version++
    },
  }
}

test('one list reads each shared organization and endpoint once, including misses, and the next list observes new data', () => {
  const bucket = fc.constantFrom('0', '1', 'missing')
  fc.assert(
    fc.property(
      fc.array(fc.tuple(bucket, bucket), { minLength: 2, maxLength: 40 }),
      fc.boolean(),
      (ids, sharedLedger) => {
        const vms = ids.map((_, i) => ({ id: String(i), platform: 'openai' }))
        const data = listFixture(
          sharedLedger,
          (id) => 'org-' + ids[Number(id)][0],
          (id) => 'ep-' + ids[Number(id)][1],
        )
        for (let version = 0; version < 2; version++) {
          for (const events of Object.values(data.reads)) events.length = 0
          const { items } = buildOpenaiApiKeyList(vms, data.manager, null, 'UTC')
          assert.deepEqual(
            data.reads.bindings,
            vms.map((vm) => vm.id),
          )
          assert.equal(data.reads.keys.length, vms.length * (sharedLedger ? 1 : 2))
          const orgIds = new Set(ids.map(([org]) => 'org-' + org))
          const endpointIds = new Set(ids.map(([, ep]) => 'ep-' + ep))
          assert.equal(data.reads.organizations.length, orgIds.size * (sharedLedger ? 1 : 2))
          assert.equal(data.reads.endpoints.length, endpointIds.size)
          assert.deepEqual(new Set(data.reads.endpoints.map(([id]) => id)), endpointIds)
          assert.ok(data.reads.endpoints.every(([, metadataOnly]) => metadataOnly === true))
          const seenGrants = new Set()
          for (const [i, row] of items.entries()) {
            const [org, ep] = ids[i]
            assert.equal(row.account_id, i + '-account-' + version)
            assert.equal(row.project_id, org === 'missing' ? null : 'manager-org-' + org)
            assert.equal(row.balance, org === 'missing' ? null : (sharedLedger ? 'manager-' : 'credit-') + version)
            assert.equal(
              row.call_status,
              ep === 'missing' ? 'binding_error' : version === 1 ? 'upstream_disabled' : 'proxy_missing',
            )
            assert.ok(!seenGrants.has(row.grants))
            seenGrants.add(row.grants)
            if (row.grants.length) {
              assert.equal(row.grants[0].details.version, version)
              row.grants[0].details.version = -1
            }
            assert.doesNotMatch(JSON.stringify(row), /fixture-preview-not-used-on-a-network/)
          }
          data.advance()
        }
      },
    ),
    {
      seed: 1262103,
      numRuns: 80,
      examples: [
        [
          [
            ['0', '0'],
            ['0', '0'],
            ['missing', 'missing'],
            ['missing', 'missing'],
          ],
          true,
        ],
        [
          [
            ['1', '1'],
            ['1', '1'],
          ],
          false,
        ],
      ],
    },
  )
})

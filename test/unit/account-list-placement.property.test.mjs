import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { buildOpenaiApiKeyList } from '../../src/lib/admin/openai-apikey.mjs'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import * as database from '../../src/lib/db/database.mjs'
import { SlotBrowserRepo } from '../../src/lib/db/repos/slot-browser-repo.mjs'
import { OpenaiApiCreditsService } from '../../src/lib/oauth/openai-api-credits.mjs'
import { OpenaiApiManager } from '../../src/lib/openai-api/manager.mjs'
import { writeCodexAccounts } from '../../src/lib/vm/codex-slot.mjs'
import { atomicWriteJson } from '../../src/lib/vm/vm-file.mjs'
import { isCodexVm, listVms } from '../../src/lib/vm/vm-registry.mjs'

async function panel(project, manager, role, usage) {
  let response
  const handler = createPanelHandler({
    cfg: { paths: { project } },
    routingConfig: {},
    openaiApiManager: manager,
    requestLog: { repo: usage },
    requireAuth(req) {
      if (role === 'admin') req.apiKeyKind = 'master'
      else {
        req.panelUser = { id: 'reader', role }
        req.panelUserId = 'reader'
      }
      return true
    },
    json(_res, status, body) {
      response = { status, body }
      return true
    },
  })
  const url = new URL('http://localhost/api/panel/openai-apikey?timezone=UTC')
  await handler({ method: 'GET', url: url.pathname + url.search, headers: {} }, { setHeader() {} }, url)
  return response
}

function directory(t) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'account-slot-view-'))
  fs.mkdirSync(path.join(project, 'vms'))
  t.after(() => fs.rmSync(project, { recursive: true }))
  return project
}

function managerFor(project) {
  const accounts = new Map()
  const keys = new Map()
  const repo = {
    getAccount: (id) => accounts.get(id),
    getKey: (id) => keys.get(id),
    getOrg: (id) => ({ display_name: id, project_id: id, balance: '012.3000', grants: [{ remaining: '0.0100' }] }),
  }
  const credits = new OpenaiApiCreditsService({ projectRoot: project, repo })
  const manager = new OpenaiApiManager({
    cfg: { paths: { project } },
    repo,
    credits,
    apiEndpointStore: { getRaw: () => ({ disabled: false }) },
    browserManager: { state: () => ({}), profileRepo: { get: () => null } },
  })
  return { manager, accounts, keys }
}

const kinds = [
  { platform: 'openai' },
  { family: 'codex' },
  { inference_engine: 'codex' },
  { codex_kernel: true },
  { platform: 'anthropic' },
  {},
]
const modes = ['bound', 'wrong-key-owner', 'pending', 'claimable-plan', 'hidden', 'unbound']
const proxies = [
  null,
  { host: '2001:db8::1', port: 3128, password: 'fixture-private' },
  { url: 'http://user:fixture-private@proxy.example.test:8080' },
  { id: 'px-local', kind: 'local' },
]
const spec = fc.record({
  kind: fc.constantFrom(...kinds),
  mode: fc.constantFrom(...modes),
  proxy: fc.constantFrom(...proxies),
  named: fc.boolean(),
  runtime_type: fc.constantFrom('docker', 'host', 'kvm'),
})

test('the account panel preserves complete rows and reads credential files only for the current bindings', async (t) => {
  const project = directory(t)
  const dir = path.join(project, 'vms')
  const { manager, accounts, keys } = managerFor(project)
  fs.writeFileSync(path.join(dir, 'broken.json'), '{')
  atomicWriteJson(path.join(dir, 'missing-id.json'), { platform: 'openai' })
  const reads = new Map()
  for (const method of ['statSync', 'lstatSync', 'readFileSync']) {
    const original = fs[method]
    t.mock.method(fs, method, function (file, ...args) {
      if (typeof file === 'string' && path.basename(file) === 'codex-credentials.json') {
        const key = method + '/' + path.basename(path.dirname(file))
        reads.set(key, (reads.get(key) || 0) + 1)
      }
      return original.call(this, file, ...args)
    })
  }
  const usage = {
    accountApiUsage: (ids) =>
      new Map(
        ids.map((id, i) => [
          id,
          {
            today_requests: i + 1,
            today_cost: i / 2,
            last_used_at: null,
            unpriced_requests: i % 2,
          },
        ]),
      ),
  }
  const first = {
    kind: kinds[0],
    mode: 'bound',
    proxy: { host: '192.0.2.4', port: 3128, password: 'fixture-private' },
    named: true,
    runtime_type: 'host',
  }
  await fc.assert(
    fc.asyncProperty(fc.tuple(spec, spec, spec), fc.boolean(), async (others, swapOwner) => {
      for (const generation of [1, 2]) {
        const expectedIds = []
        for (const [i, row] of [first, ...others].entries()) {
          const id = 'slot-' + i
          const subject = generation === 2 && swapOwner ? id + '-replacement' : id + '-account'
          const vm = {
            id,
            ...row.kind,
            name: row.named ? 'slot name ' + i : undefined,
            timezone: 'UTC',
            runtime_type: row.runtime_type,
            status: 'stopped',
            proxy: row.proxy,
            slot_code: 'code-' + i,
          }
          atomicWriteJson(path.join(dir, id + '.json'), vm)
          const plan = row.mode === 'claimable-plan' ? 'pro' : 'plus'
          const bound = row.mode !== 'unbound'
          writeCodexAccounts(
            project,
            id,
            bound ? [{ chatgpt_account_id: subject, chatgpt_plan_type: plan, email: subject + '@example.test' }] : [],
          )
          const keyId = 'key-' + id
          const hasKey = ['bound', 'wrong-key-owner'].includes(row.mode)
          accounts.set(subject, {
            key_id: hasKey ? keyId : '',
            organization_id: 'org-' + (i % 2),
            enabled: true,
            claim_status: row.mode === 'pending' ? 'pending' : 'unknown',
          })
          keys.set(keyId, {
            id: keyId,
            source_vm_id: id,
            source_account_id: row.mode === 'wrong-key-owner' ? 'other' : subject,
            endpoint_id: 'ep-' + (i % 2),
            api_key: 'fixture-private-long-value-' + id,
          })
          if (isCodexVm(vm) && ['bound', 'pending', 'claimable-plan'].includes(row.mode)) expectedIds.push(subject)
        }
        const full = listVms(project, null, { include: isCodexVm })
        reads.clear()
        const expected = buildOpenaiApiKeyList(full, manager, usage, 'UTC')
        const bindingReads = new Map(reads)
        assert.ok(bindingReads.size > 0)
        reads.clear()
        const received = await panel(project, manager, 'admin', usage)
        assert.equal(received.status, 200)
        assert.deepEqual(received.body.data, expected)
        assert.deepEqual(received.body.data.items.map((row) => row.account_id).sort(), expectedIds.sort())
        assert.doesNotMatch(JSON.stringify(received.body), /fixture-private/)
        assert.deepEqual(reads, bindingReads)
      }
    }),
    {
      seed: 1262201,
      numRuns: 24,
      includeErrorInReport: true,
      examples: [
        [
          [
            { ...first, kind: kinds[2], mode: 'pending' },
            { ...first, kind: kinds[4] },
            { ...first, mode: 'wrong-key-owner' },
          ],
          true,
        ],
      ],
    },
  )
})

test('the account list keeps full VM summaries for ordinary view providers and denies other panel roles before selection', async (t) => {
  const project = directory(t)
  atomicWriteJson(path.join(project, 'vms/slot.json'), {
    id: 'slot',
    platform: 'openai',
    slot_code: 'code-a',
    timezone: 'UTC',
  })
  let views = 0
  const manager = {
    view(vm) {
      views++
      assert.deepEqual([vm.slot_code, vm.timezone], ['code-a', 'UTC'])
      return { account_id: 'account', claim_status: 'pending' }
    },
  }
  assert.equal((await panel(project, manager, 'admin')).body.data.items.length, 1)
  assert.equal(views, 1)
  manager.selectListSlot = () => assert.fail('denied panel role accessed the inventory')
  for (const role of ['user', 'operator']) assert.equal((await panel(project, manager, role)).status, 403)
  assert.equal(views, 1)
})

test('one unavailable exit is reported on its own row and remains unavailable for a send', async (t) => {
  const project = directory(t)
  const { manager, accounts, keys } = managerFor(project)
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('ipv6', 'node', 'invalid URL', 'invalid fields'),
      fc.integer({ min: 1, max: 65535 }),
      async (caseName, port) => {
        for (const id of ['blocked', 'usable']) {
          const bad = id === 'blocked'
          const blocked = {
            ipv6: { host: '2001:db8::1', port },
            node: { id: 'px-local', kind: 'local' },
            'invalid URL': { url: 'invalid fixture-private-address' },
            'invalid fields': { host: { value: 'fixture-private-host' }, port: { value: 'fixture-private-port' } },
          }
          const proxy = bad ? blocked[caseName] : { host: '192.0.2.1', port }
          atomicWriteJson(path.join(project, 'vms', id + '.json'), {
            id,
            platform: 'openai',
            proxy,
            node_id: bad && caseName === 'node' ? 'fixture-node' : null,
          })
          writeCodexAccounts(project, id, [{ chatgpt_account_id: id }])
          accounts.set(id, { key_id: id, claim_status: 'claimed', enabled: true })
          keys.set(id, {
            id,
            source_vm_id: id,
            source_account_id: id,
            endpoint_id: 'endpoint',
            api_key: 'fixture-long-enough',
          })
        }
        const response = await panel(project, manager, 'admin')
        assert.equal(response.status, 200)
        const rows = new Map(response.body.data.items.map((r) => [r.vm_id, r]))
        assert.equal(rows.size, 2)
        assert.equal(rows.get('blocked').call_status, 'proxy_missing')
        assert.match(
          rows.get('blocked').call_reason,
          caseName === 'ipv6' ? /IPv6/ : caseName === 'node' ? /节点/ : /代理/,
        )
        assert.doesNotMatch(JSON.stringify(response.body), /fixture-private/)
        assert.equal(rows.get('usable').call_status, 'ready')
        assert.equal(manager.resolveAccountKey(keys.get('blocked')), null)
        assert.equal(manager.resolveAccountKey(keys.get('usable'))?.accountId, 'usable')
      },
    ),
    {
      seed: 1262203,
      numRuns: 10,
      includeErrorInReport: true,
      examples: [
        ['ipv6', 1080],
        ['node', 1080],
        ['invalid URL', 1080],
        ['invalid fields', 1080],
      ],
    },
  )
})

test('billing status reads only the matching billing profile even when the stored browser state is unreadable', async (t) => {
  let db
  if (typeof database.createDatabase === 'function') {
    db = database.createDatabase({ dbPath: ':memory:' })
    t.after(() => db.close())
  } else {
    const { openTestDatabase } = await import('../lib/pg-test-db.mjs')
    const fixture = await openTestDatabase({ prefix: 'account_list_billing' })
    db = fixture.db
    t.after(fixture.close)
  }
  const profiles = new SlotBrowserRepo(db)
  const insert =
    db.prepare(`INSERT INTO slot_browser_profiles(vm_id,account_id,storage_state_enc,billing_session_enc,created_at,updated_at)
    VALUES (?,?,?,?,?,?)`)
  const stamp = '2030-01-02T03:04:05.000Z'
  let next = 0
  fc.assert(
    fc.property(fc.boolean(), fc.boolean(), fc.boolean(), fc.nat(8), (sameAccount, sameOrg, headers, n) => {
      const id = 'profile-' + next++
      const session = { organization_id: sameOrg ? 'org' : 'other', headers: headers ? { marker: n } : null }
      insert.run(id, sameAccount ? 'account' : 'other', '{unreadable fixture', JSON.stringify(session), stamp, stamp)
      const owner = { jobs: new Map(), profileRepo: profiles }
      const state = OpenaiApiManager.prototype.balanceRefreshView.call(
        owner,
        id,
        'account',
        { organization_id: 'org' },
        { has_key: true },
      )
      assert.equal(state.status, sameAccount && sameOrg && headers ? 'idle' : 'needs_login')
      assert.equal(
        db.prepare('SELECT storage_state_enc FROM slot_browser_profiles WHERE vm_id = ?').get(id).storage_state_enc,
        '{unreadable fixture',
      )
    }),
    {
      seed: 1262202,
      numRuns: 22,
      includeErrorInReport: true,
      examples: [
        [true, true, true, 0],
        [false, true, true, 1],
        [true, false, true, 0],
      ],
    },
  )
})

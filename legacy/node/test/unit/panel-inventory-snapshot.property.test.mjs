import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import {
  buildDashboard,
  buildUsage,
  buildVmList,
  findAccount,
  quotaFromAccount,
  snapshotAccountPool,
} from '../../src/lib/admin/panel-api.mjs'
import { OpenaiApiManager } from '../../src/lib/openai-api/manager.mjs'
import { accountTierKey, isNearLimit, resolveTierPolicy } from '../../src/lib/pool/quota-tiers.mjs'
import {
  codexSubscriptionAccountId,
  normalizeCodexSubscriptionPlan,
  writeCodexAccounts,
} from '../../src/lib/vm/codex-slot.mjs'
import { atomicWriteJson } from '../../src/lib/vm/vm-file.mjs'
import { getVm } from '../../src/lib/vm/vm-registry.mjs'

function fixture(t) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-inventory-'))
  t.after(() => fs.rmSync(project, { recursive: true }))
  const directory = path.join(project, 'vms')
  fs.mkdirSync(directory)
  return {
    project,
    directory,
    cfg: { paths: { project }, rewrite: {}, base_url: '' },
    accountQuota: { config: {}, snapshot: () => ({ accounts: [] }) },
    routingConfig: {},
    stats: {},
  }
}

test('fork ec7c844f0 publishes the stored plan and expiry on each visible slot kind', async (t) => {
  const f = fixture(t)
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.integer({ min: 0, max: 900 }), async (codex, days) => {
      const until = new Date(Date.UTC(2040, 0, 1 + days)).toISOString()
      const id = 'panel-sample'
      fs.mkdirSync(path.join(f.directory, id), { recursive: true })
      writeCodexAccounts(f.project, id, [
        { chatgpt_account_id: 'sample', chatgpt_plan_type: 'plus', chatgpt_subscription_active_until: until },
      ])
      atomicWriteJson(path.join(f.directory, id + '.json'), {
        id,
        platform: codex ? 'openai' : 'anthropic',
        status: 'stopped',
      })
      const [row] = (await buildVmList(f)).data.items
      assert.deepEqual(
        [row.chatgpt_plan_type, row.chatgpt_subscription_active_until],
        codex ? ['plus', until] : [null, null],
      )
    }),
    {
      seed: 1260101,
      numRuns: 12,
      examples: [
        [true, 0],
        [false, 0],
      ],
    },
  )
})

test('fork b38bd4f37 retains the credit observation time and decimal balance on a slot row', async (t) => {
  const f = fixture(t)
  await fc.assert(
    fc.asyncProperty(fc.nat(999999), fc.nat(999), async (digits, days) => {
      const balance = '12.' + String(digits).padStart(12, '0')
      const at = new Date(Date.UTC(2035, 0, 1 + days)).toISOString()
      const id = 'panel-credit'
      fs.mkdirSync(path.join(f.directory, id), { recursive: true })
      writeCodexAccounts(f.project, id, [{ chatgpt_account_id: 'sample', chatgpt_plan_type: 'plus' }])
      atomicWriteJson(path.join(f.directory, id + '.json'), {
        id,
        platform: 'openai',
        status: 'stopped',
        codex: { credits: { has_credits: true, balance }, credits_checked_at: at },
      })
      const [row] = (await buildVmList(f)).data.items
      assert.deepEqual([row.codex_credits_checked_at, row.codex_credits?.balance], [at, balance])
    }),
    { seed: 1260102, numRuns: 12 },
  )
})

test('fork 0c8d78eac distinguishes the three Pro plan labels independently of casing and padding', () => {
  const labels = [
    ['chatgptprolite', 'prolite'],
    ['chatgptpro', 'pro'],
    ['chatgptpromax', 'promax'],
  ]
  fc.assert(
    fc.property(fc.constantFrom(...labels), fc.boolean(), fc.boolean(), ([raw, normalized], upper, padded) => {
      const text = upper ? raw.toUpperCase() : raw
      assert.equal(normalizeCodexSubscriptionPlan(padded ? '  ' + text + '  ' : text), normalized)
    }),
    { seed: 1260103, numRuns: 30, examples: labels.map((label) => [label, false, false]) },
  )
})

test('unlisted plan labels that coincide with JavaScript property names remain strings', () => {
  fc.assert(
    fc.property(fc.constantFrom('constructor', '__proto__', 'toString', 'hasOwnProperty'), (label) => {
      assert.equal(normalizeCodexSubscriptionPlan(' ' + label + ' '), label)
    }),
    { seed: 1260104, examples: [['constructor'], ['__proto__']] },
  )
})

test('a credential label stays distinct from a usage plan until a matching usage source records one', async (t) => {
  const f = fixture(t)
  const id = 'panel-plan'
  fs.mkdirSync(path.join(f.directory, id), { recursive: true })
  await fc.assert(
    fc.asyncProperty(fc.constantFrom('plus', 'pro', 'team'), fc.boolean(), async (claim, hasUsagePlan) => {
      writeCodexAccounts(f.project, id, [{ chatgpt_account_id: 'sample', chatgpt_plan_type: claim }])
      atomicWriteJson(path.join(f.directory, id + '.json'), {
        id,
        platform: 'openai',
        status: 'stopped',
        codex: hasUsagePlan ? { plan_type: 'observed' } : {},
      })
      const [row] = (await buildVmList(f)).data.items
      assert.deepEqual([row.chatgpt_plan_type, row.plan_type], [claim, hasUsagePlan ? 'observed' : null])
    }),
    { seed: 1260110, numRuns: 10, examples: [['pro', false]] },
  )
})

test('fork d24c94578 accepts account identifiers and rejects user identifiers in the preferred subscription field', () => {
  const id = fc.option(fc.tuple(fc.boolean(), fc.nat(1000)).map(([user, n]) => (user ? 'user-' : 'acct-') + n))
  fc.assert(
    fc.property(id, id, (claim, saved) => {
      const payload = { 'https://api.openai.com/auth': { chatgpt_account_id: claim } }
      const token = 'h.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.s'
      const first = claim || saved || ''
      assert.equal(
        codexSubscriptionAccountId({ access_token: token, chatgpt_account_id: saved }),
        first.startsWith('user-') ? '' : first,
      )
    }),
    {
      seed: 1260105,
      numRuns: 32,
      examples: [
        ['user-1', 'acct-1'],
        [null, 'user-2'],
      ],
    },
  )
})

test('fork 28d5ab22b keeps an empty slot idle when its balance refresh job is missing, stale or cancelled', () => {
  fc.assert(
    fc.property(fc.constantFrom('missing', 'old', 'cancelled', 'current'), (kind) => {
      const jobs = new Map()
      const abort = new AbortController()
      if (kind === 'cancelled') abort.abort()
      const accountId = kind === 'current' ? 'bound' : undefined
      if (kind !== 'missing')
        jobs.set('slot', { accountId: kind === 'old' ? 'previous' : accountId, phase: 'refreshing', abort })
      const owner = { jobs, profileRepo: { get: () => null } }
      const result = OpenaiApiManager.prototype.balanceRefreshView.call(owner, 'slot', accountId, undefined, {})
      assert.equal(result.status, kind === 'current' ? 'refreshing' : 'idle')
    }),
    { seed: 1260106, examples: [['missing'], ['old'], ['cancelled'], ['current']] },
  )
})

test('an unbound refresh job cannot mark an unbound panel slot as refreshing', () => {
  for (const accountId of [undefined, null, '']) {
    const jobs = new Map([['slot', { accountId, phase: 'refreshing', abort: new AbortController() }]])
    assert.deepEqual(OpenaiApiManager.prototype.balanceRefreshView.call({ jobs }, 'slot', accountId, undefined, {}), {
      status: 'idle',
      message: null,
    })
  }
})

test('a usage response reads each visible slot once and the next response sees a new revision', (t) => {
  const f = fixture(t)
  const ids = ['one', 'two', 'broken-link']
  const files = ids.map((id) => path.join(f.directory, id + '.json'))
  function writeVersion(revision) {
    for (const [i, id] of ids.slice(0, 2).entries()) {
      atomicWriteJson(files[i], {
        id,
        email: id + '-' + revision + '@example.test',
        platform: 'anthropic',
        status: 'stopped',
      })
    }
  }
  const listed = ids.map((id) => ({ id }))
  const counts = new Map()
  function count(method) {
    const original = fs[method]
    return t.mock.method(fs, method, function (file, ...args) {
      if (files.includes(file)) counts.set(file, (counts.get(file) || 0) + 1)
      return original.call(this, file, ...args)
    })
  }
  count('statSync')
  count('readFileSync')
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom(...ids, 'retired', null), { maxLength: 28 }),
      fc.nat(999),
      (extra, revision) => {
        const order = [...ids, ...ids, ...extra]
        const accounts = order.map((vm_id, i) => ({ account_id: 'history-' + i, vm_id, requests: i }))
        const accountQuota = { nearLimit: () => false, snapshot: () => ({ accounts }) }
        for (const version of [revision, revision + 1]) {
          writeVersion(version)
          for (const id of ids) getVm(f.project, id)
          counts.clear()
          for (const id of ids) getVm(f.project, id)
          const oneReadEach = new Map(counts)
          counts.clear()
          const result = buildUsage({ cfg: f.cfg, accountQuota, listed, billing: null }).data.accounts
          assert.deepEqual(counts, oneReadEach)
          assert.deepEqual(
            result.map((r) => [r.account_id, r.email]),
            accounts
              .filter((a) => a.vm_id !== 'retired')
              .map((a) => [
                a.account_id,
                ids.slice(0, 2).includes(a.vm_id) ? a.vm_id + '-' + version + '@example.test' : null,
              ]),
          )
        }
      },
    ),
    { seed: 1260107, numRuns: 12, examples: [[['one', 'one', 'broken-link'], 0]] },
  )
})

test('usage totals and near-limit decisions follow the current tier snapshot and explicit false overrides', (t) => {
  const f = fixture(t)
  const spec = fc.record({
    tier: fc.constantFrom('max', 'pro', 'other'),
    load: fc.nat(100),
    override: fc.option(fc.boolean(), { nil: null }),
    requests: fc.nat(200),
    tokens: fc.nat(200),
  })
  fc.assert(
    fc.property(fc.array(spec, { maxLength: 28 }), fc.integer({ min: 30, max: 100 }), (specs, limit) => {
      const accounts = specs.map((s, i) => ({
        account_id: 'acc-' + i,
        account_tier: s.tier,
        requests: s.requests,
        tokens_in: s.tokens,
        unified: { '5h': { utilization: s.load / 100 } },
        override: s.override,
      }))
      for (const threshold of [limit / 100, 1]) {
        const tiers = { max: { limit_5h: threshold }, pro: { limit_5h: threshold }, default: { limit_5h: threshold } }
        const accountQuota = { snapshot: () => ({ accounts, tiers }), nearLimit: (a) => a.override }
        const report = buildUsage({ cfg: f.cfg, accountQuota, billing: null, listed: [] }).data
        const expected = accounts.map(
          (a) => a.override ?? isNearLimit(a, resolveTierPolicy({ tiers }, accountTierKey(a))),
        )
        assert.deepEqual(
          report.accounts.map((a) => a.near_limit),
          expected,
        )
        assert.equal(report.totals.near_limit, expected.filter(Boolean).length)
        assert.equal(
          report.totals.requests,
          specs.reduce((sum, s) => sum + s.requests, 0),
        )
        assert.equal(
          report.totals.tokens_in,
          specs.reduce((sum, s) => sum + s.tokens, 0),
        )
      }
    }),
    { seed: 1260108, numRuns: 40 },
  )
})

test('dashboard peak and usage summaries support more accounts than a JavaScript argument list', async (t) => {
  const f = fixture(t)
  const n = 180000
  const accounts = Array(n).fill({ requests: 2, tokens_in: 3, unified: { '5h': { utilization: 0.1 } } })
  accounts[n - 1] = { unified: { '5h': { utilization: 0.9 }, '7d': { utilization: 0.75 } } }
  const accountQuota = { config: {}, nearLimit: () => false, snapshot: () => ({ accounts }) }
  const summary = (await buildDashboard({ ...f, accountQuota })).data.summary
  assert.deepEqual(
    [summary.account_count, summary.requests, summary.tokens_in, summary.peak_5h, summary.peak_7d],
    [n, (n - 1) * 2, (n - 1) * 3, 0.9, 0.75],
  )
})

test('fallback tier normalization costs one inventory read regardless of the account count', (t) => {
  const f = fixture(t)
  function reads(n, override) {
    let count = 0
    const tiers = new Proxy(
      {},
      {
        get() {
          count++
          return { limit_5h: 0.8 }
        },
      },
    )
    const accounts = Array.from({ length: n }, (_, i) => ({
      account_id: String(i),
      account_tier: i % 2 ? 'max' : 'pro',
    }))
    const accountQuota = { snapshot: () => ({ accounts, tiers }), nearLimit: () => override }
    buildUsage({ cfg: f.cfg, accountQuota, billing: null, listed: [] })
    return count
  }
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 30 }), (n) => {
      const one = reads(1, null)
      assert.ok(one > 0)
      assert.equal(reads(n, null), one)
      assert.equal(reads(n, false), 0)
    }),
    { seed: 1260109, numRuns: 10 },
  )
})

function readWindows(cfg, accounts, listed) {
  let captured
  buildUsage({
    cfg,
    accountQuota: {},
    listed,
    snap: { accounts },
    requestLog: {
      billingStats({ accountWindows }) {
        captured = accountWindows
        return null
      },
    },
  })
  assert.ok(captured)
  return captured
}

// Generated records are either untouched seed rows or have a completed probe.
function expectedAccount(accounts, vm) {
  const uuid = vm.account_uuid || vm.claude?.account_uuid || null
  const exact = uuid ? accounts.find((row) => row.account_id === uuid) : null
  if (exact?.last_probe) return exact
  return (
    accounts.find((row) => {
      const matches = row.vm_id === vm.id || row.account_id === vm.id
      const leftover = uuid && row.account_id === vm.id && row.account_id !== uuid && !row.email
      return matches && !leftover && row.last_probe
    }) || exact
  )
}

test('billing windows preserve first-match, seed and rebound-slot precedence across snapshots', (t) => {
  const { cfg } = fixture(t)
  const id = fc.constantFrom('A', 'B', 'V', 'constructor', '__proto__', '甲', '', null)
  const rows = fc.array(fc.record({ account_id: id, vm_id: id, email: fc.boolean(), probed: fc.boolean() }), {
    maxLength: 24,
  })
  const slots = fc.array(fc.record({ id, account_uuid: id, nested: id }), { minLength: 1, maxLength: 14 })
  fc.assert(
    fc.property(rows, slots, (raw, slots) => {
      const accounts = raw.map((row, i) => ({
        account_id: row.account_id,
        vm_id: row.vm_id,
        email: row.email ? 'account@example.test' : '',
        last_probe: row.probed ? { ok: true } : null,
        unified: { '5h': { reset: new Date(Date.UTC(2030, 0, 1) + i * 1000).toISOString() } },
      }))
      const listed = slots.map((vm) => ({
        id: vm.id,
        account_uuid: vm.account_uuid,
        claude: { account_uuid: vm.nested },
      }))
      for (let order = 0; order < 2; order++) {
        if (order) accounts.reverse()
        const windows = readWindows(cfg, accounts, listed)
        const initial = accounts.map((row) => [row.account_id, row.vm_id, row.unified['5h'].reset])
        const missing = listed.filter((vm) => {
          const owners = [String(vm.account_uuid || vm.id), String(vm.account_uuid || '')]
          return !accounts.some(
            (row) => String(row.vm_id || '') === String(vm.id) && owners.includes(String(row.account_id || '')),
          )
        })
        const expected = missing.map((vm) => {
          const picked = expectedAccount(accounts, vm)
          assert.strictEqual(findAccount(null, vm, { accounts }), picked)
          return [picked?.account_id || vm.account_uuid || vm.id, vm.id, picked?.unified['5h'].reset || null]
        })
        assert.deepEqual(
          windows.map((w) => [w.account_id, w.vm_id, w.reset_5h]),
          [...initial, ...expected],
        )
      }
    }),
    { seed: 79001, numRuns: 140, includeErrorInReport: true },
  )
})

test('doubling fallback slots and accounts at most doubles account identity reads', (t) => {
  const { cfg } = fixture(t)
  function identityReads(n) {
    let reads = 0
    const accounts = Array.from({ length: n }, (_, i) => ({
      get account_id() {
        reads++
        return 'account-' + i
      },
      vm_id: 'vm-' + i,
    }))
    const listed = accounts.map((row) => ({ id: row.vm_id }))
    assert.equal(readWindows(cfg, accounts, listed).length, n * 2)
    return reads
  }
  fc.assert(
    fc.property(fc.integer({ min: 8, max: 64 }), (n) => {
      assert.ok(identityReads(n * 2) <= 2 * identityReads(n))
    }),
    { seed: 79002, numRuns: 16, includeErrorInReport: true },
  )
})

test('historical account and slot IDs cannot merge into a different billing window', (t) => {
  const { cfg } = fixture(t)
  fc.assert(
    fc.property(fc.string(), fc.string(), fc.nat(3000), (prefix, suffix, n) => {
      const historical = { account_id: prefix, vm_id: 'old-' + suffix + '\0slot-' + n }
      const live = { account_uuid: prefix + '\0old-' + suffix, id: 'slot-' + n, reset_5h: '2030-01-01' }
      const windows = readWindows(cfg, [historical], [live])
      assert.deepEqual(
        windows.map((w) => [w.account_id, w.vm_id, w.reset_5h]),
        [
          [historical.account_id, historical.vm_id, null],
          [live.account_uuid, live.id, live.reset_5h],
        ],
      )
    }),
    { seed: 8810, numRuns: 32 },
  )
})

test('billing resets retain the quota source and slot fallback for current, retired and seed accounts', (t) => {
  const { cfg } = fixture(t)
  const reset = fc.constantFrom(null, '', 'not-a-date', '2035-02-01T12:00:00Z', 2_100_000_000)
  const period = fc.record({ reset, utilization: fc.constantFrom(null, 0, 0.75) })
  const windows = fc.record({ '5h': period, '7d': period, '7d_oi': period })
  const unified = fc.option(fc.record({ headers: windows, official: windows, '7d_oi': period }))
  const slot = fc.record({ reset_5h: reset, reset_7d: reset, reset_7d_oi: reset })
  fc.assert(
    fc.property(unified, slot, slot, fc.boolean(), fc.boolean(), (u, fallback, codexQuota, codex, present) => {
      const acc = { account_id: 'owner', vm_id: 'slot', unified: u }
      const vm = {
        id: 'slot',
        account_uuid: 'owner',
        platform: codex ? 'openai' : 'anthropic',
        ...fallback,
        codex_usage: { quota: codexQuota },
      }
      const [actual] = readWindows(cfg, [acc], present ? [vm] : [])
      const q = present && codex ? codexQuota : quotaFromAccount(acc)
      const expected = (field) => q[field] || (present && fallback[field]) || null
      assert.deepEqual(
        [actual.reset_5h, actual.reset_7d, actual.reset_7d_oi],
        [expected('reset_5h'), expected('reset_7d'), present && codex ? null : expected('reset_7d_oi')],
      )
    }),
    { seed: 8811, numRuns: 64 },
  )
})

test('panel lists share account matching with runtime prefetch and keep the current binding on the next request', async (t) => {
  const { cfg } = fixture(t)
  const dir = path.join(cfg.paths.project, 'vms')
  fs.mkdirSync(dir, { recursive: true })
  const slots = Array.from({ length: 24 }, (_, i) => ({
    id: 'slot-' + i,
    claude: {},
    status: 'stopped',
    account_uuid: i % 2 ? 'account-' + i : null,
  }))
  for (const slot of slots) fs.writeFileSync(path.join(dir, slot.id + '.json'), JSON.stringify(slot))
  const methods = ['list', 'dashboard', 'pool']
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(...methods), fc.integer({ min: 1, max: 99 }), async (method, version) => {
      for (const revision of [version, version + 1]) {
        let idReads = 0
        const runtimeQueries = []
        const rows = slots
          .flatMap((slot, i) => {
            const accountId = 'account-' + i
            const seed = { account_id: accountId, vm_id: slot.id }
            const observed = {
              get account_id() {
                idReads++
                return accountId
              },
              vm_id: slot.id,
              email: accountId + '-' + revision + '@example.test',
              last_probe: { ok: true },
            }
            return [observed, seed]
          })
          .reverse()
        const accountQuota = {
          config: {},
          snapshot: () => ({ accounts: rows }),
          runtimeRepo: {
            getMany(keys) {
              runtimeQueries.push(new Set(keys))
              return new Map()
            },
          },
        }
        const options = { cfg, accountQuota, routingConfig: {}, stats: {}, requestLog: { billingStats: () => null } }
        const result =
          method === 'list'
            ? (await buildVmList(options)).data.items
            : method === 'pool'
              ? (await snapshotAccountPool(options)).raw_vms
              : (await buildDashboard(options)).data.vms
        assert.equal(result.length, slots.length)
        for (const vm of result) {
          assert.equal(vm.email, vm.id.replace('slot-', 'account-') + '-' + revision + '@example.test')
        }
        assert.deepEqual(runtimeQueries, [new Set(slots.flatMap((slot, i) => [slot.id, 'account-' + i]))])
        assert.ok(idReads <= slots.length * 18, 'account identity reads: ' + idReads)
      }
    }),
    { seed: 8805, numRuns: 6, examples: methods.map((method) => [method, 7]), includeErrorInReport: true },
  )
})

test('reading two visible slots with early confirmed UUIDs leaves the remaining account identities unread', async (t) => {
  const { cfg } = fixture(t)
  const slots = ['one', 'two'].map((id) => ({ id, account_uuid: 'account-' + id, status: 'stopped', claude: {} }))
  const dir = path.join(cfg.paths.project, 'vms')
  fs.mkdirSync(dir, { recursive: true })
  for (const vm of slots) fs.writeFileSync(path.join(dir, vm.id + '.json'), JSON.stringify(vm))
  let tailReads = 0
  const rows = slots.map((vm) => ({ account_id: vm.account_uuid, vm_id: vm.id, last_probe: { ok: true } }))
  rows.push({
    get account_id() {
      tailReads++
      return 'unused'
    },
    vm_id: 'another-slot',
  })
  const accountQuota = { config: {}, snapshot: () => ({ accounts: rows }) }
  const result = await buildVmList({ cfg, accountQuota, routingConfig: {} })
  assert.equal(result.data.items.length, 2)
  assert.equal(tailReads, 0)
})

import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { migrateCodexSlotToHost } from '../../src/lib/vm/codex-slot.mjs'
import { resolveSlotOAuthProxy } from '../../src/lib/vm/proxy-resolve.mjs'
import { OFFICIAL_CLI_VERSION, officialClaudeCliUa } from '../../src/lib/identity/vm-identity.mjs'
import { runBoundedShutdownPhase } from '../../src/lib/http/graceful-shutdown.mjs'

test('legacy profile reset clears only retired browser state and is idempotent on a frozen schema', () => {
  const sql = fs.readFileSync(new URL('../../../../test/fixtures/legacy-slot-browser-056.sql', import.meta.url), 'utf8')
  const row = fc.record({
    label: fc.string({ maxLength: 40 }),
    active: fc.boolean(),
    orphan: fc.boolean(),
    attached: fc.boolean(),
    state: fc.option(fc.string({ maxLength: 64 })),
    receipt: fc.option(fc.uuid()),
  })
  const check = fc.property(fc.array(row, { maxLength: 9 }), (rows) => {
    const db = createFrozenSqliteDatabase(':memory:')
    try {
      const account = db.prepare(
        'INSERT INTO openai_api_accounts (account_id, vm_id, enabled, operation_id, fingerprint_json, storage_state_enc, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      const profile = db.prepare(
        'INSERT INTO slot_browser_profiles (vm_id, account_id, fingerprint_json, storage_state_enc, billing_session_enc, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      const slot = db.prepare('INSERT INTO vms (id, name, schedulable, vm_json) VALUES (?, ?, ?, ?)')
      for (const [i, r] of rows.entries()) {
        const id = 's' + i,
          owner = 'a' + i
        const data = JSON.stringify({ label: r.label, active: r.active, owner })
        if (!r.orphan) slot.run(id, r.label, Number(r.active), data)
        account.run(owner, id, Number(r.active), r.receipt, data, r.state, 'c' + i, 'u' + i)
        if (r.attached) profile.run(id, owner, data, r.state, r.receipt, 'c' + i, 'u' + i)
      }
      const table = (name) =>
        db
          .prepare('SELECT * FROM ' + name + ' ORDER BY 1')
          .all()
          .map((row) => ({ ...row }))
      const vms = table('vms')
      const reset = (row) => ({ ...row, fingerprint_json: null, storage_state_enc: null })
      const accounts = table('openai_api_accounts').map(reset)
      const profiles = table('slot_browser_profiles').map((row) => ({ ...reset(row), billing_session_enc: null }))
      for (let pass = 0; pass < 2; pass++) {
        db.exec(sql)
        assert.deepEqual(table('vms'), vms)
        assert.deepEqual(table('openai_api_accounts'), accounts)
        assert.deepEqual(table('slot_browser_profiles'), profiles)
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
      }
    } finally {
      db.close()
    }
  })
  fc.assert(check, { seed: 8902151, numRuns: 48, examples: [[[]]] })
})

test('309559952 host migration stops and removes once, short-circuits on failure and preserves the installation', async () => {
  const check = fc.asyncProperty(
    fc.uuid({ version: 4 }),
    fc.nat(999),
    fc.constantFrom('stop', 'destroy', 'success'),
    fc.boolean(),
    async (installation, index, mode, removed) => {
      const id = 'fixture-' + index
      const slot = {
        id,
        family: 'codex',
        platform: 'openai',
        runtime: { type: 'docker', container: 'old-' + id },
        device_id: installation,
        codex: { installation_id: installation, has_access: true },
      }
      const original = structuredClone(slot)
      const calls = []
      const deps = {
        stopCodexKernel(key) {
          calls.push(['kernel', key])
        },
        stopContainer(vm) {
          calls.push(['stop', vm.id])
          return { ok: mode !== 'stop' }
        },
        destroyContainer(vm) {
          calls.push(['destroy', vm.id])
          return { ok: mode !== 'destroy', removed }
        },
        createIdentity(args) {
          calls.push(['identity', args.envId])
          assert.equal(args.preserveInstallationId, installation)
          return { profile: { device: { installation_id: installation } } }
        },
        persistVm(key, update) {
          calls.push(['persist', key])
          return update({ ...slot, name: 'newest' })
        },
      }
      const migrated = await migrateCodexSlotToHost(slot, deps)
      assert.deepEqual(slot, original)
      const expected =
        mode === 'stop'
          ? ['kernel', 'stop']
          : mode === 'destroy'
            ? ['kernel', 'stop', 'destroy']
            : ['kernel', 'stop', 'destroy', 'identity', 'persist']
      assert.deepEqual(
        calls,
        expected.map((name) => [name, id]),
      )
      if (mode !== 'success') {
        assert.equal(migrated.ok, false)
        assert.equal(migrated.code, 'legacy_container_' + mode + '_failed')
        return
      }
      assert.equal(migrated.ok, true)
      assert.equal(migrated.vm.name, 'newest')
      assert.equal(migrated.vm.runtime.type, 'host')
      assert.equal(migrated.container_removed, removed)
      assert.equal(migrated.installation_id_preserved, true)
      const again = await migrateCodexSlotToHost(migrated.vm, deps)
      assert.equal(again.already_host, true)
      assert.equal(again.migrated, false)
      assert.equal(again.installation_id, installation)
      assert.deepEqual(
        calls,
        expected.map((name) => [name, id]),
      )
    },
  )
  await fc.assert(check, { seed: 8902152, numRuns: 72 })
})

test('4ba5e3263 the current slot binding takes priority over an old snapshot and honors unavailability', () => {
  const port = fc.integer({ min: 1024, max: 64000 })
  fc.assert(
    fc.property(port, fc.boolean(), fc.constantFrom('ok', 'unknown', 'dead', 'fail'), (n, enabled, status) => {
      const vm = { id: 'fixture', proxy: { id: 'binding', url: 'socks5h://192.0.2.1:8080' } }
      const live = { id: 'binding', url: 'socks5://192.0.2.2:' + n, enabled, status }
      const lookups = []
      const pool = {
        getConfig: () => ({ ipv6_enabled: false }),
        getById: (id) => {
          assert.equal(id, vm.proxy.id)
          return live
        },
        getProxyForVm: (id) => {
          lookups.push(id)
          return live
        },
      }
      if (!enabled || status === 'dead' || status === 'fail') {
        assert.throws(() => resolveSlotOAuthProxy(vm, pool), { code: 'proxy_unavailable' })
        assert.deepEqual(lookups, [])
      } else {
        assert.equal(resolveSlotOAuthProxy(vm, pool), 'socks5h://192.0.2.2:' + n)
        assert.deepEqual(lookups, [vm.id])
      }
    }),
    { seed: 8902157, numRuns: 52 },
  )
})

test('af4fb7c09 a1d3b173c the CLI profile follows the published spec and distinguishes SDK calls', () => {
  const spec = JSON.parse(fs.readFileSync(new URL('../../../../config/claude-code-spec.json', import.meta.url), 'utf8'))
  assert.equal(OFFICIAL_CLI_VERSION, spec.claude_version)
  const version = fc.tuple(fc.nat(8), fc.nat(300), fc.nat(999)).map((parts) => parts.join('.'))
  fc.assert(
    fc.property(fc.option(version), fc.constantFrom('cli', 'sdk-cli', 'sdk'), (v, entry) => {
      const requested = v === null ? 'unversioned' : 'build-v' + v + '-local'
      assert.equal(
        officialClaudeCliUa(requested, entry),
        'claude-cli/' + (v ?? spec.claude_version) + ' (external, ' + (entry === 'cli' ? 'cli' : 'sdk-cli') + ')',
      )
    }),
    {
      seed: 8902158,
      numRuns: 60,
      examples: [
        [null, 'cli'],
        [null, 'sdk-cli'],
      ],
    },
  )
})

test('f7b743cce a rejected cleanup never prevents the terminal drain or independent shutdown tasks', async () => {
  const source = fs.readFileSync(new URL('../../src/server.mjs', import.meta.url), 'utf8')
  const close = source.indexOf('geminiTerminalDrain = geminiTerminal.close()')
  const drain = source.indexOf("name: 'gemini-terminal'", close)
  assert.ok(close > 0 && drain > close && drain < source.indexOf('await runBoundedShutdownPhase(phase1Tasks,', drain))
  const names = ['gemini-terminal', 'oauth', 'browser', 'account-api', 'browser-runtime']
  const check = fc.asyncProperty(
    fc.shuffledSubarray(names, { minLength: names.length }),
    fc.subarray(names),
    async (order, failing) => {
      const calls = []
      const tasks = order.map((name) => ({
        name,
        fn: async () => {
          calls.push(name)
          if (failing.includes(name)) throw new Error('test failure')
        },
      }))
      const results = await runBoundedShutdownPhase(tasks, { logger: { warn() {} } })
      assert.deepEqual(calls.sort(), names.slice().sort())
      assert.deepEqual(
        results.map((x) => [x.name, x.status]),
        order.map((n) => [n, failing.includes(n) ? 'error' : 'ok']),
      )
    },
  )
  await fc.assert(check, {
    seed: 8902159,
    numRuns: 32,
    examples: [
      [names, names],
      [names, []],
    ],
  })
})

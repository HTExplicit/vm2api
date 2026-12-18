import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { preflightVmRename } from '../../src/lib/vm/vm-rename.mjs'
import { SlotBrowserRepo } from '../../src/lib/db/repos/slot-browser-repo.mjs'
import { encryptString } from '../../src/lib/db/secure.mjs'
import { ProxyPool } from '../../src/lib/vm/proxy-pool.mjs'
import { workerPaths } from '../../src/lib/transport/go-worker-client.mjs'
import { codexKernelPaths } from '../../src/lib/transport/codex-kernel-client.mjs'
import { rustKernelPaths } from '../../src/lib/transport/rust-kernel-client.mjs'
import { slotExecContainer } from '../../src/lib/vm/slot-exec.mjs'
import { slotContainerName } from '../../src/lib/transport/rust-kernel-supervisor.mjs'
import { runtimePatch } from '../../src/lib/vm/vm-runtime.mjs'
import {
  activateCragLicense,
  activateCragSubscriptionBinding,
  cragLicenseDirectory,
  cragUniversalDirectory,
  getCragLicense,
  prepareCragSubscriptionBinding,
} from '../../src/lib/vm/crag-license.mjs'
import { cragSubscriptionPublicDirectory } from '../../src/lib/vm/crag-subscription-paths.mjs'
import {
  activateFixture,
  issueHostEntitlement,
  issueSlotPermit,
  issueUniversalCode,
  seedEncryptedPackage,
} from '../../../../test/fixtures/crag-license.mjs'
import { closeDatabase, getDb, openDatabase } from '../../src/lib/db/database.mjs'
import { getCacheRuntime } from '../../src/lib/cache/index.mjs'
import { AccountRuntimeRepo } from '../../src/lib/db/repos/account-runtime-repo.mjs'
import { AccountsRepo } from '../../src/lib/db/repos/accounts-repo.mjs'
import { ApiKeysRepo } from '../../src/lib/db/repos/api-keys-repo.mjs'
import { CodexRuntimeRepo } from '../../src/lib/db/repos/codex-runtime-repo.mjs'
import { ProxiesRepo } from '../../src/lib/db/repos/proxies-repo.mjs'
import { SchedulerPoolsRepo } from '../../src/lib/db/repos/scheduler-pools-repo.mjs'
import { SettingsRepo } from '../../src/lib/db/repos/settings-repo.mjs'
import { StickyRepo } from '../../src/lib/db/repos/sticky-repo.mjs'
import { VmPoolsRepo } from '../../src/lib/db/repos/vm-pools-repo.mjs'
import { VmsRepo } from '../../src/lib/db/repos/vms-repo.mjs'
import { flushVmDbSyncAsync } from '../../src/lib/vm/vm-db-sync.mjs'
import { renameVmId, renameVmIdAsync, retargetVmId } from '../../src/lib/vm/vm-rename.mjs'
import { discardSlotContainer } from '../../src/lib/vm/vm-runtime.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

function seed(root, id, extra = {}) {
  const dir = path.join(root, 'vms', id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'marker.txt'), id)
  const vm = { id, name: '槽', status: 'stopped', ...extra }
  fs.writeFileSync(path.join(root, 'vms', `${id}.json`), JSON.stringify(vm))
  return vm
}

test('renameVmId moves the record and slot directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-rename-'))
  try {
    seed(root, 'slot-a')
    fs.writeFileSync(path.join(root, 'vms', 'active.json'), JSON.stringify({ active_vm: 'slot-a' }))
    const renamed = renameVmId(root, 'slot-a', 'slot-b')
    assert.equal(renamed.ok, true)
    assert.equal(renamed.id, 'slot-b')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'slot-a.json')), false)
    assert.equal(fs.readFileSync(path.join(root, 'vms', 'slot-b', 'marker.txt'), 'utf8'), 'slot-a')
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'slot-b.json'), 'utf8'))
    assert.equal(saved.id, 'slot-b')
    assert.equal(saved.name, '槽')
    const active = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'active.json'), 'utf8'))
    assert.equal(active.active_vm, 'slot-b')
  } finally {
    fs.rmSync(root, { recursive: true })
  }
})

test('renameVmId refuses a running, remote, or taken slot', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-rename-'))
  try {
    seed(root, 'slot-a', { status: 'running' })
    assert.equal(renameVmId(root, 'slot-a', 'slot-c').code, 'vm_running')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'slot-a.json')), true)

    const stopped = {
      ...JSON.parse(fs.readFileSync(path.join(root, 'vms', 'slot-a.json'), 'utf8')),
      status: 'stopped',
    }
    fs.writeFileSync(path.join(root, 'vms', 'slot-a.json'), JSON.stringify(stopped))
    seed(root, 'slot-b')
    assert.equal(renameVmId(root, 'slot-a', 'slot-b').code, 'vm_id_taken')

    fs.writeFileSync(path.join(root, 'vms', 'slot-a.json'), JSON.stringify({ ...stopped, node_id: 'node-1' }))
    assert.equal(renameVmId(root, 'slot-a', 'slot-d').code, 'remote_vm')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'slot-a.json')), true)
  } finally {
    fs.rmSync(root, { recursive: true })
  }
})

test('renameVmId refuses an invalid id without writing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-rename-'))
  try {
    seed(root, 'slot-a')
    assert.equal(renameVmId(root, 'slot-a', '../slot').code, 'invalid_id')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'slot-a.json')), true)
  } finally {
    fs.rmSync(root, { recursive: true })
  }
})

async function bindingFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-rename-bindings-'))
  const { db, close } = await openTestDatabase({ prefix: 'rename_binding' })
  const proxyPool = new ProxyPool({ db })
  t.after(async () => {
    proxyPool.stopScheduler()
    await close()
    fs.rmSync(root, { recursive: true })
  })
  proxyPool.importLines('socks5://user:password@192.0.2.10:1080\nhttp://other:secret@192.0.2.20:8080')
  const [single, shared] = proxyPool.state.proxies
  seed(root, 'slot-a', {
    proxy_id: single.id,
    oauth: { access_token: 'slot-token', refresh_token: 'slot-refresh' },
    schedule_enabled: false,
  })
  seed(root, 'slot-shared', { proxy_id: shared.id })
  assert.equal(proxyPool.bind(single.id, 'slot-a').ok, true)
  assert.equal(proxyPool.bind(shared.id, 'slot-shared').ok, true)
  assert.equal(proxyPool.bind(shared.id, 'slot-other').ok, true)
  // Persisted credentials move as opaque encrypted bytes, without re-authentication.
  const cookieBytes = encryptString(
    JSON.stringify({ cookies: [{ name: 'session', value: 'cookie-secret' }] }),
    'fixture-key',
  )
  const billingBytes = encryptString(JSON.stringify({ token: 'billing-secret' }), 'fixture-key')
  db.prepare(`INSERT INTO slot_browser_profiles
    (vm_id, account_id, storage_state_enc, billing_session_enc, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run('slot-a', 'account-a', cookieBytes, billingBytes, 'created', 'updated')
  return { root, db, proxyPool, single, shared, cookieBytes, billingBytes }
}

test('rename keeps encrypted browser state and single/shared proxy bindings through a later pool save', async (t) => {
  const { root, db, proxyPool, single, shared, cookieBytes, billingBytes } = await bindingFixture(t)
  db.prepare('INSERT INTO accounts (id, vm_id, credentials, proxy_id) VALUES (?, ?, ?, ?)').run(
    'account-a',
    'slot-a',
    '{"refresh_token":"account-refresh"}',
    single.id,
  )
  db.prepare('INSERT INTO account_runtime (account_id, vm_id, updated_at) VALUES (?, ?, ?)').run(
    'account-a',
    'slot-a',
    'updated',
  )
  db.prepare('INSERT INTO sticky_sessions (key, account_id, vm_id) VALUES (?, ?, ?)').run(
    'sticky-key',
    'account-a',
    'slot-a',
  )
  db.prepare('INSERT INTO api_keys (id, key, allowed_vms) VALUES (?, ?, ?)').run(
    'api-key',
    'key-secret',
    '["slot-a","slot-other"]',
  )
  db.prepare('INSERT INTO vm_pools (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
    'pool-a',
    'pool-a',
    'created',
    'updated',
  )
  db.prepare('INSERT INTO vm_pool_members (pool_id, vm_id, created_at) VALUES (?, ?, ?)').run(
    'pool-a',
    'slot-a',
    'created',
  )
  db.prepare('INSERT INTO usage_logs (id, vm_id, created_at) VALUES (?, ?, ?)').run('history-a', 'slot-a', 'created')
  const before = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'slot-a.json'), 'utf8'))
  const workingSet = proxyPool.state.proxies
  shared.latency_ms = 17 // Keep a pending probe observation and its existing object.
  const result = renameVmId(root, 'slot-a', 'slot-b', { proxyPool, discardContainer: () => ({ ok: true }) })
  assert.equal(result.ok, true)
  const renamedShared = renameVmId(root, 'slot-shared', 'slot-shared-new', { proxyPool })
  assert.equal(renamedShared.ok, true)
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'slot-b.json'), 'utf8'))
  assert.deepEqual(saved.oauth, before.oauth)
  assert.equal(saved.proxy_id, before.proxy_id)
  assert.equal(saved.schedule_enabled, false)
  const profile = db.prepare('SELECT * FROM slot_browser_profiles WHERE vm_id = ?').get('slot-b')
  assert.equal(profile.storage_state_enc, cookieBytes)
  assert.equal(profile.billing_session_enc, billingBytes)
  assert.equal(profile.account_id, 'account-a')
  assert.equal(profile.created_at, 'created')
  assert.equal(profile.updated_at, 'updated')
  assert.equal(new SlotBrowserRepo(db).get('slot-a'), null)
  assert.equal(db.prepare('SELECT vm_id FROM accounts WHERE id = ?').get('account-a').vm_id, 'slot-b')
  assert.equal(
    db.prepare('SELECT credentials FROM accounts WHERE id = ?').get('account-a').credentials,
    '{"refresh_token":"account-refresh"}',
  )
  assert.equal(db.prepare('SELECT vm_id FROM account_runtime').get().vm_id, 'slot-b')
  assert.equal(db.prepare('SELECT vm_id FROM sticky_sessions').get().vm_id, 'slot-b')
  assert.equal(db.prepare('SELECT vm_id FROM vm_pool_members').get().vm_id, 'slot-b')
  assert.deepEqual(JSON.parse(db.prepare('SELECT allowed_vms FROM api_keys').get().allowed_vms), [
    'slot-b',
    'slot-other',
  ])
  assert.equal(db.prepare('SELECT vm_id FROM usage_logs').get().vm_id, 'slot-a')
  assert.equal(proxyPool.state.proxies, workingSet)
  assert.deepEqual(single.bound_vm_ids, ['slot-b'])
  assert.deepEqual(shared.bound_vm_ids, ['slot-shared-new', 'slot-other'])
  assert.equal(shared.latency_ms, 17)
  assert.equal(db.prepare('SELECT bound_vm_id FROM proxies WHERE id = ?').get(single.id).bound_vm_id, 'slot-b')
  assert.deepEqual(JSON.parse(db.prepare('SELECT bound_vm_id FROM proxies WHERE id = ?').get(shared.id).bound_vm_id), [
    'slot-shared-new',
    'slot-other',
  ])
  proxyPool.save()
  const reopened = new ProxyPool({ db })
  assert.deepEqual(reopened.state.proxies.find((p) => p.id === single.id).bound_vm_ids, ['slot-b'])
  assert.deepEqual(reopened.state.proxies.find((p) => p.id === shared.id).bound_vm_ids, [
    'slot-shared-new',
    'slot-other',
  ])
  assert.equal(reopened.state.proxies.find((p) => p.id === single.id).password, 'password')
})

test('preflight refuses occupied browser state before container or file changes', async (t) => {
  const { root, db, proxyPool } = await bindingFixture(t)
  db.prepare('INSERT INTO slot_browser_profiles (vm_id, created_at, updated_at) VALUES (?, ?, ?)').run(
    'slot-b',
    'created',
    'updated',
  )
  const before = fs.readFileSync(path.join(root, 'vms', 'slot-a.json'), 'utf8')
  let discarded = 0
  assert.equal(preflightVmRename(root, 'slot-a', 'slot-b', { proxyPool }).code, 'vm_id_taken')
  assert.equal(
    renameVmId(root, 'slot-a', 'slot-b', {
      proxyPool,
      discardContainer: () => {
        discarded++
        return { ok: true }
      },
    }).code,
    'vm_id_taken',
  )
  assert.equal(discarded, 0)
  assert.equal(fs.readFileSync(path.join(root, 'vms', 'slot-a.json'), 'utf8'), before)
  assert.equal(fs.existsSync(path.join(root, 'vms', 'slot-b')), false)
  assert.equal(
    db.prepare('SELECT vm_id FROM slot_browser_profiles WHERE account_id = ?').get('account-a').vm_id,
    'slot-a',
  )
})

test('container inspection failure leaves slot files, credentials and proxy bindings untouched', async (t) => {
  const { root, db, proxyPool, single, cookieBytes } = await bindingFixture(t)
  fs.writeFileSync(path.join(root, 'vms', 'active.json'), JSON.stringify({ active_vm: 'slot-a' }))
  assert.equal(preflightVmRename(root, 'slot-a', 'slot-b', { proxyPool }).ok, true)
  const result = renameVmId(root, 'slot-a', 'slot-b', {
    proxyPool,
    discardContainer: () => ({ ok: false, code: 'docker_inspect_failed', error: 'daemon unavailable' }),
  })
  assert.equal(result.code, 'docker_inspect_failed')
  assert.equal(fs.existsSync(path.join(root, 'vms', 'slot-a', 'marker.txt')), true)
  assert.equal(fs.existsSync(path.join(root, 'vms', 'slot-b.json')), false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'vms', 'active.json'), 'utf8')).active_vm, 'slot-a')
  assert.equal(
    db.prepare('SELECT storage_state_enc FROM slot_browser_profiles WHERE vm_id = ?').get('slot-a').storage_state_enc,
    cookieBytes,
  )
  assert.deepEqual(single.bound_vm_ids, ['slot-a'])
  assert.equal(db.prepare('SELECT bound_vm_id FROM proxies WHERE id = ?').get(single.id).bound_vm_id, 'slot-a')
})

test('a reference transaction failure rolls back persisted bindings before changing the in-memory pool', async (t) => {
  const { db, proxyPool, single } = await bindingFixture(t)
  db.exec(`
    CREATE FUNCTION reject_slot_rename() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture rejects retarget'; END; $$;
    CREATE TRIGGER reject_rename BEFORE UPDATE OF bound_vm_id ON proxies
      FOR EACH ROW EXECUTE FUNCTION reject_slot_rename()
  `)
  assert.throws(() => retargetVmId('slot-a', 'slot-b', { proxyPool }), /fixture rejects retarget/)
  assert.equal(db.prepare('SELECT vm_id FROM slot_browser_profiles').get().vm_id, 'slot-a')
  assert.equal(db.prepare('SELECT bound_vm_id FROM proxies WHERE id = ?').get(single.id).bound_vm_id, 'slot-a')
  assert.deepEqual(single.bound_vm_ids, ['slot-a'])
})

test('rename clears only discarded runtime addresses so local and external run roots derive the new id', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-rename-runtime-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  for (const [fromId, toId, runRoot] of [
    ['vm-local', 'vm-local-next', ''],
    ['vm-external', 'vm-external-next', path.join(root, 'external-run')],
  ]) {
    const vm = seed(root, fromId, { platform: 'openai', family: 'codex' })
    const oldRun = runRoot ? path.join(runRoot, fromId) : path.join(root, 'vms', fromId, 'run')
    runtimePatch(
      vm,
      { name: `kin-${fromId.slice(3)}`, running: false, hostname: fromId.slice(3) },
      {
        worker_run_dir: oldRun,
        worker_socket: path.join(oldRun, 'worker.sock'),
        worker_token_file: path.join(oldRun, 'internal.token'),
        kernel_socket: path.join(oldRun, 'kernel.sock'),
        codex_kernel_socket: path.join(oldRun, 'codex-kernel.sock'),
      },
    )
    vm.runtime.identity_collected_at = '2026-11-16T00:00:00Z'
    vm.runtime.guest_machine_id = 'preserved-guest-identity'
    fs.writeFileSync(path.join(root, 'vms', `${fromId}.json`), JSON.stringify(vm))
    const renamed = renameVmId(root, fromId, toId, { discardContainer: () => ({ ok: true }) })
    assert.equal(renamed.ok, true)
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', `${toId}.json`)))
    assert.equal(saved.runtime.stopped, true)
    assert.equal(saved.runtime.type, vm.runtime.type)
    assert.equal(saved.runtime.guest_machine_id, vm.runtime.guest_machine_id)
    assert.equal(saved.runtime.identity_collected_at, vm.runtime.identity_collected_at)
    const exec = { vmId: toId, vm: saved, homeDir: path.join(root, 'vms', toId, 'cli-home'), runRoot }
    const expectedRun = runRoot ? path.join(runRoot, toId) : path.join(root, 'vms', toId, 'run')
    assert.deepEqual(workerPaths(exec), {
      runDir: expectedRun,
      socketPath: path.join(expectedRun, 'worker.sock'),
      tokenPath: path.join(expectedRun, 'internal.token'),
    })
    assert.equal(codexKernelPaths(exec).configPath, path.join(expectedRun, 'codex-kernel.json'))
    assert.equal(codexKernelPaths(exec).socketPath, path.join(expectedRun, 'codex-kernel.sock'))
    assert.equal(rustKernelPaths(exec).socketPath, path.join(expectedRun, 'kernel.sock'))
    assert.equal(slotExecContainer(saved), `kin-${toId.slice(3)}`)
    assert.equal(slotContainerName(exec), `kin-${toId.slice(3)}`)
    for (const key of [
      'container',
      'hostname',
      'pid',
      'ip',
      'started_at',
      'user',
      'worker_run_dir',
      'worker_socket',
      'worker_token_file',
      'kernel_socket',
      'codex_kernel_socket',
    ]) {
      assert.equal(Object.hasOwn(saved.runtime, key), false, key)
    }
  }
})

function cragRenameFixture(t, { externalRunRoot = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-rename-crag-'))
  const previous = Object.fromEntries(
    ['KIN_SLOT_RUN_ROOT', 'KIN_CRAG_V2_ROOT', 'KIN_DATA_DIR'].map((key) => [key, process.env[key]]),
  )
  for (const key of Object.keys(previous)) delete process.env[key]
  if (externalRunRoot) process.env.KIN_SLOT_RUN_ROOT = path.join(root, 'external-run')
  process.env.KIN_DATA_DIR = path.join(root, 'data')
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true })
  })
  const vm = seed(root, 'vm-license', { dataplane: 'crag', runtime: { type: 'docker', stopped: true } })
  seedEncryptedPackage(root)
  return { root, vm }
}

for (const kind of ['device', 'subscription']) {
  test(`rename refuses an existing signed CRAG ${kind} binding before any mutation`, {
    skip: process.platform !== 'linux',
  }, (t) => {
    const { root, vm } = cragRenameFixture(t, { externalRunRoot: kind === 'subscription' })
    if (kind === 'device') {
      assert.equal(activateFixture(root, vm).license.valid, true)
    } else {
      fs.writeFileSync(path.join(root, 'vms', vm.id, 'machine-id'), crypto.randomBytes(16).toString('hex') + '\n')
      const machineCode = prepareCragSubscriptionBinding(root, vm)
      const hostId = crypto.randomBytes(32).toString('hex')
      const publicDir = cragSubscriptionPublicDirectory(root)
      fs.mkdirSync(publicDir, { recursive: true, mode: 0o755 })
      fs.writeFileSync(path.join(publicDir, 'host_id'), `${hostId}\n`, { mode: 0o644 })
      fs.writeFileSync(path.join(publicDir, 'entitlement.code'), `${issueHostEntitlement(root, hostId).code}\n`, {
        mode: 0o644,
      })
      const permit = issueSlotPermit(root, machineCode, hostId)
      assert.equal(activateCragSubscriptionBinding(root, vm, permit.code).license.valid, true)
    }
    const licenseDir = cragLicenseDirectory(root, vm)
    const files = [
      path.join(root, 'vms', `${vm.id}.json`),
      path.join(licenseDir, 'device.json'),
      path.join(licenseDir, 'registration.code'),
    ]
    const before = files.map((file) => fs.readFileSync(file))
    assert.match(before[2].toString(), kind === 'device' ? /^CRAGL1\./ : /^CRAGS1\./)
    assert.equal(preflightVmRename(root, vm.id, 'vm-next').code, 'vm_rename_crag_bound')
    const result = renameVmId(root, vm.id, 'vm-next', {
      discardContainer: () => assert.fail('a bound license must be rejected before container removal'),
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 409)
    assert.equal(result.code, 'vm_rename_crag_bound')
    files.forEach((file, index) => assert.deepEqual(fs.readFileSync(file), before[index]))
    // Either bound artifact is enough: a missing peer file must not turn rename into an implicit rebind.
    for (const file of files.slice(1)) {
      const retained = `${file}.retained-fixture`
      fs.renameSync(file, retained)
      try {
        assert.equal(preflightVmRename(root, vm.id, 'vm-next').code, 'vm_rename_crag_bound')
      } finally {
        fs.renameSync(retained, file)
      }
    }
    files.forEach((file, index) => assert.deepEqual(fs.readFileSync(file), before[index]))
    assert.equal(fs.existsSync(path.join(root, 'vms/vm-next.json')), false)
    assert.equal(fs.existsSync(path.join(root, 'vms/vm-next')), false)
  })
}

test('rename permits a CRAGU1 installation grant and its slot projection without a device binding', {
  skip: process.platform !== 'linux',
}, (t) => {
  const { root, vm } = cragRenameFixture(t)
  const universal = issueUniversalCode(root).code
  assert.equal(activateCragLicense(root, vm, universal).license.valid, true)
  const oldDir = cragLicenseDirectory(root, vm)
  assert.equal(fs.existsSync(path.join(oldDir, 'device.json')), false)
  const grant = fs.readFileSync(path.join(cragUniversalDirectory(root), 'registration.code'))
  const projection = fs.readFileSync(path.join(oldDir, 'registration.code'))
  assert.match(projection.toString(), /^CRAGU1\./)
  assert.equal(preflightVmRename(root, vm.id, 'vm-next').ok, true)
  const result = renameVmId(root, vm.id, 'vm-next', { discardContainer: () => ({ ok: true }) })
  assert.equal(result.ok, true)
  assert.equal(getCragLicense(root, result.vm).license.valid, true)
  assert.deepEqual(fs.readFileSync(path.join(cragUniversalDirectory(root), 'registration.code')), grant)
  assert.deepEqual(fs.readFileSync(path.join(cragLicenseDirectory(root, result.vm), 'registration.code')), projection)
  assert.equal(fs.existsSync(path.join(cragLicenseDirectory(root, result.vm), 'device.json')), false)
})

test('renameVmId and retargetVmId update PostgreSQL 18 and unified scheduler tables atomically', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-rename-db-'))
  const now = new Date().toISOString()
  const nowMs = Date.now()
  const ctx = await openTestDatabase({ global: true, prefix: 'vm2api_vm_rename_sync' })
  try {
    const { db, pgPool } = ctx
    const vmsRepo = new VmsRepo(db, { pgPool })
    const settingsRepo = new SettingsRepo(db, { pgPool })
    vmsRepo.upsertFromVmJson({ id: 'slot-a', name: 'Slot A', status: 'stopped', created_at: now })
    settingsRepo.set('active_vm', 'slot-a')
    new AccountsRepo(db).insert({ account_id: 'acc-1', vm_id: 'slot-a', created_at: now, updated_at: now })
    new AccountRuntimeRepo(db).upsert({ account_id: 'acc-1', vm_id: 'slot-a', status: 'ready', updated_at: now })
    new CodexRuntimeRepo(db).upsert({ vm_id: 'slot-a', plan_type: 'pro', updated_at: now })
    new StickyRepo(db).upsert('sess:rename', { account_id: 'acc-1', vm_id: 'slot-a', bound_at: 1750000000000 })
    new ProxiesRepo(db).replaceAll([
      {
        id: 'px-1',
        scheme: 'socks5',
        host: '198.51.100.20',
        port: 1080,
        bound_vm_id: 'slot-a',
        created_at: now,
        updated_at: now,
      },
    ])
    const vmPools = new VmPoolsRepo(db)
    const legacyPool = vmPools.insert({ name: 'Rename Legacy Pool' })
    vmPools.setMembers(legacyPool.id, ['slot-a'])

    const schedPools = new SchedulerPoolsRepo(db)
    const schedPool = schedPools.insert({
      id: 'sched-rename-1',
      slug: 'sched-rename-1',
      name: 'Sched Rename Pool',
      provider_scope: 'anthropic',
    })
    const seededPool = schedPools.setMembers(schedPool.id, [
      { node_type: 'claude_vm', node_id: 'slot-a', enabled: true },
    ])
    const initialVersion = seededPool.config_version
    schedPools.upsertStickyBinding({
      scope_kind: 'session',
      pool_id: schedPool.id,
      model_family: 'claude',
      identity_id: 'sess-1',
      node_type: 'claude_vm',
      node_id: 'slot-a',
      machine_id: 'mach-1',
      bound_at_ms: nowMs,
      last_seen_ms: nowMs,
      expires_at_ms: nowMs + 60_000,
    })
    schedPools.upsertNodePenalty({
      node_type: 'claude_vm',
      node_id: 'slot-a',
      model_scope: '*',
      reason: 'rate_limit',
      cooldown_until_ms: nowMs + 30_000,
      ladder_step: 1,
    })

    await pgPool.query(
      `INSERT INTO vm_daily_session_creations (platform, account_key, day_key, session_id, vm_id, created_at)
       VALUES ('claude', 'acct-key-1', '2026-12-07', 'sess-1', 'slot-a', $1)`,
      [nowMs],
    )
    await pgPool.query(
      `INSERT INTO vm_daily_session_reservations (lease_token, platform, account_key, session_id, vm_id, reserved_at, expires_at)
       VALUES ('lease-1', 'claude', 'acct-key-1', 'sess-2', 'slot-a', $1, $2)`,
      [nowMs, nowMs + 60_000],
    )
    await pgPool.query(
      `INSERT INTO crag_shop_orders (
         order_id, owner, request_id, sku, payment_method, status, reserved_at,
         activation_vm_id, activation_fingerprint, dispatch_state
       ) VALUES ($1, $2, $3, $4, 'wxpay', 'reserved', $5, 'slot-a', $6, 'unsent')`,
      ['ord-rename-1', 'owner-1', 'req-rename-1', 'standard', nowMs, 'a'.repeat(64)],
    )

    new ApiKeysRepo(db).insert({
      id: 'k-1',
      name: 'Key 1',
      key: 'sk-rename-1',
      key_hash: 'hash-rename-1',
      key_prefix: 'sk-rename',
      status: 'active',
      allowed_vms: JSON.stringify(['slot-a', 'slot-keep']),
      created_at: now,
      updated_at: now,
    })

    seed(root, 'slot-a')
    fs.writeFileSync(path.join(root, 'vms', 'active.json'), JSON.stringify({ active_vm: 'slot-a' }))
    const renamed = renameVmId(root, 'slot-a', 'slot-b')
    assert.equal(renamed.ok, true, `renameVmId failed: ${JSON.stringify(renamed)}`)
    assert.equal(renamed.id, 'slot-b')

    assert.equal(vmsRepo.get('slot-a'), null)
    assert.equal(vmsRepo.get('slot-b')?.id, 'slot-b')
    assert.equal(settingsRepo.get('active_vm'), 'slot-b')
    assert.equal(new AccountsRepo(db).get('acc-1').vm_id, 'slot-b')
    assert.equal(new AccountRuntimeRepo(db).get('acc-1').vm_id, 'slot-b')
    assert.equal(new CodexRuntimeRepo(db).get('slot-a'), null)
    assert.equal(new CodexRuntimeRepo(db).get('slot-b')?.plan_type, 'pro')
    assert.equal(new StickyRepo(db).get('sess:rename').vm_id, 'slot-b')
    assert.equal(new ProxiesRepo(db).loadAll()[0].bound_vm_id, 'slot-b')
    assert.deepEqual(vmPools.get(legacyPool.id).vm_ids, ['slot-b'])
    assert.deepEqual(JSON.parse(new ApiKeysRepo(db).getById('k-1').allowed_vms), ['slot-b', 'slot-keep'])

    const updatedPool = schedPools.get(schedPool.id)
    assert.deepEqual(
      updatedPool.members.map((m) => `${m.node_type}:${m.node_id}`),
      ['claude_vm:slot-b'],
    )
    assert.equal(updatedPool.config_version, initialVersion + 1)
    assert.deepEqual(
      schedPools.listLiveStickyBindings(nowMs).map((s) => s.node_id),
      ['slot-b'],
    )
    assert.deepEqual(
      schedPools.listActiveNodePenalties(nowMs).map((p) => p.node_id),
      ['slot-b'],
    )

    const dailyCreation = await pgPool.query('SELECT vm_id FROM vm_daily_session_creations WHERE session_id = $1', [
      'sess-1',
    ])
    assert.equal(dailyCreation.rows[0]?.vm_id, 'slot-b')
    const dailyRes = await pgPool.query('SELECT vm_id FROM vm_daily_session_reservations WHERE lease_token = $1', [
      'lease-1',
    ])
    assert.equal(dailyRes.rows[0]?.vm_id, 'slot-b')
    const shopOrder = await pgPool.query('SELECT activation_vm_id FROM crag_shop_orders WHERE order_id = $1', [
      'ord-rename-1',
    ])
    assert.equal(shopOrder.rows[0]?.activation_vm_id, 'slot-b')

    retargetVmId('slot-b', 'slot-c')
    assert.equal(new AccountsRepo(db).get('acc-1').vm_id, 'slot-c')
    assert.deepEqual(
      schedPools.get(schedPool.id).members.map((m) => m.node_id),
      ['slot-c'],
    )
  } finally {
    await flushVmDbSyncAsync().catch(() => {})
    await ctx.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('renameVmIdAsync retargets scheduler pools, resolves stale target conflicts, and invalidates ApiKeyCache', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-rename-async-'))
  const now = new Date().toISOString()
  const nowMs = Date.now()
  const ctx = await openTestDatabase({ global: true, prefix: 'vm2api_vm_rename_async' })
  try {
    const { db, pgPool } = ctx
    const vmsRepo = new VmsRepo(db, { pgPool })
    const settingsRepo = new SettingsRepo(db, { pgPool })
    const apiKeysRepo = new ApiKeysRepo(db, { pgPool })
    const schedPools = new SchedulerPoolsRepo(db)

    await vmsRepo.upsertFromVmJsonAsync({ id: 'slot-a', name: 'Codex Slot A', status: 'stopped', created_at: now })
    await settingsRepo.setAsync('active_vm', 'slot-a')

    const pool = schedPools.insert({
      id: 'sched-codex-1',
      slug: 'sched-codex-1',
      name: 'Codex Rename Pool',
      provider_scope: 'openai',
    })
    // Include a leftover stale row for `slot-b` alongside `slot-a` to verify conflict-free retargeting.
    const seeded = schedPools.setMembers(pool.id, [
      { node_type: 'codex_vm', node_id: 'slot-a', enabled: true },
      { node_type: 'codex_vm', node_id: 'slot-b', enabled: false },
    ])
    const beforeVer = seeded.config_version
    new CodexRuntimeRepo(db).upsert({ vm_id: 'slot-a', plan_type: 'pro', updated_at: now })
    new CodexRuntimeRepo(db).upsert({ vm_id: 'slot-b', plan_type: 'plus', updated_at: now })
    schedPools.upsertStickyBinding({
      scope_kind: 'machine',
      pool_id: pool.id,
      model_family: 'gpt',
      identity_id: 'mach-codex-1',
      node_type: 'codex_vm',
      node_id: 'slot-a',
      bound_at_ms: nowMs,
      last_seen_ms: nowMs,
      expires_at_ms: nowMs + 60_000,
    })
    schedPools.upsertNodePenalty({
      node_type: 'codex_vm',
      node_id: 'slot-a',
      model_scope: 'gpt-5.4',
      reason: 'quota',
      cooldown_until_ms: nowMs + 45_000,
      ladder_step: 2,
    })
    schedPools.upsertNodePenalty({
      node_type: 'codex_vm',
      node_id: 'slot-b',
      model_scope: 'gpt-5.4',
      reason: 'stale',
      cooldown_until_ms: nowMs + 5_000,
      ladder_step: 1,
    })

    await apiKeysRepo.insertAsync({
      id: 'k-async-1',
      name: 'Async Key 1',
      key: 'sk-rename-async-1',
      key_hash: 'hash-rename-async-1',
      key_prefix: 'sk-rename',
      status: 'active',
      group_type: 'custom',
      allowed_vms: JSON.stringify(['slot-a']),
      created_at: now,
      updated_at: now,
    })

    // Warm ApiKeyCache L1 before rename so stale allowed_vms=['slot-a'] would linger without invalidation.
    const cacheRt = getCacheRuntime()
    const warmed = await cacheRt.apiKeys.get('hash-rename-async-1', () =>
      apiKeysRepo.getByHashAsync('hash-rename-async-1'),
    )
    assert.deepEqual(JSON.parse(warmed.allowed_vms), ['slot-a'])
    assert.equal(cacheRt.apiKeys.getSync('hash-rename-async-1').hit, true)

    seed(root, 'slot-a')
    fs.writeFileSync(path.join(root, 'vms', 'active.json'), JSON.stringify({ active_vm: 'slot-a' }))
    const renamed = await renameVmIdAsync(root, 'slot-a', 'slot-b', { db, pgPool })
    assert.equal(renamed.ok, true, `renameVmIdAsync failed: ${JSON.stringify(renamed)}`)
    assert.equal(renamed.id, 'slot-b')

    assert.equal(await vmsRepo.getAsync('slot-a'), null)
    assert.equal((await vmsRepo.getAsync('slot-b'))?.id, 'slot-b')
    assert.equal(await settingsRepo.getAsync('active_vm'), 'slot-b')
    assert.equal(new CodexRuntimeRepo(db).get('slot-a'), null)
    assert.equal(new CodexRuntimeRepo(db).get('slot-b')?.plan_type, 'pro')

    const afterPool = schedPools.get(pool.id)
    assert.deepEqual(
      afterPool.members.map((m) => `${m.node_type}:${m.node_id}:${m.enabled}`),
      ['codex_vm:slot-b:true'],
    )
    assert.equal(afterPool.config_version, beforeVer + 1)
    assert.deepEqual(
      schedPools.listLiveStickyBindings(nowMs).map((s) => s.node_id),
      ['slot-b'],
    )
    const penalties = schedPools.listActiveNodePenalties(nowMs)
    assert.equal(penalties.length, 1)
    assert.equal(penalties[0].node_id, 'slot-b')
    assert.equal(penalties[0].reason, 'quota')

    assert.equal(cacheRt.apiKeys.getSync('hash-rename-async-1').hit, false)
    const refreshedKey = await cacheRt.apiKeys.get('hash-rename-async-1', () =>
      apiKeysRepo.getByHashAsync('hash-rename-async-1'),
    )
    assert.deepEqual(JSON.parse(refreshedKey.allowed_vms), ['slot-b'])
  } finally {
    await flushVmDbSyncAsync().catch(() => {})
    await ctx.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('renameVmId handles legacy stopped slots with stale runtime.stopped=false safely via live container check', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-rename-stale-'))
  try {
    seed(root, 'slot-stale', {
      status: 'stopped',
      runtime: { type: 'docker', container: 'kin-slot-stale', stopped: false, pid: 1234, ip: '10.0.0.5' },
    })

    // Without live container confirmation, fail closed on stale runtime.stopped=false
    assert.equal(renameVmId(root, 'slot-stale', 'slot-next').code, 'vm_running')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'slot-stale.json')), true)

    // With live container check reporting still running, still refuse without modifying files
    const liveRunning = renameVmId(root, 'slot-stale', 'slot-next', {
      discardContainer: () => ({ ok: false, code: 'vm_running', error: '容器仍在运行，不能改编号' }),
    })
    assert.equal(liveRunning.ok, false)
    assert.equal(liveRunning.code, 'vm_running')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'slot-stale.json')), true)

    // With live container check confirming container is stopped/removed, rename succeeds and heals runtime
    let discardCalledWith = null
    const healed = renameVmId(root, 'slot-stale', 'slot-next', {
      discardContainer: (id) => {
        discardCalledWith = id
        return { ok: true, removed: true }
      },
    })
    assert.equal(healed.ok, true, `expected stale stopped slot to rename, got: ${JSON.stringify(healed)}`)
    assert.equal(discardCalledWith, 'slot-stale')
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'slot-next.json'), 'utf8'))
    assert.equal(saved.id, 'slot-next')
    assert.equal(saved.runtime?.stopped, true)
    assert.equal(saved.runtime?.pid, undefined)
    assert.equal(saved.runtime?.ip, undefined)

    // Non-stopped status (e.g. error) with runtime.stopped=false must still be refused before touching container
    seed(root, 'slot-err', {
      status: 'error',
      runtime: { type: 'docker', stopped: false, pid: 5555 },
    })
    let errDiscardCalled = false
    const errRes = renameVmId(root, 'slot-err', 'slot-err-2', {
      discardContainer: () => {
        errDiscardCalled = true
        return { ok: true, removed: true }
      },
    })
    assert.equal(errRes.ok, false)
    assert.equal(errRes.code, 'vm_running')
    assert.equal(errDiscardCalled, false)

    // Running status with runtime.stopped=true must still be refused before touching container
    seed(root, 'slot-run', {
      status: 'running',
      runtime: { type: 'docker', stopped: true },
    })
    let runDiscardCalled = false
    const runRes = renameVmId(root, 'slot-run', 'slot-run-2', {
      discardContainer: () => {
        runDiscardCalled = true
        return { ok: true, removed: true }
      },
    })
    assert.equal(runRes.ok, false)
    assert.equal(runRes.code, 'vm_running')
    assert.equal(runDiscardCalled, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('discardSlotContainer and renameVmId fail closed when docker inspect errors on legacy stale records', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-rename-inspect-err-'))
  try {
    seed(root, 'slot-stale', {
      status: 'stopped',
      runtime: { type: 'docker', container: 'kin-slot-stale', stopped: false, pid: 1234, ip: '10.0.0.5' },
    })

    // Docker daemon unreachable -> fail closed, do not rename
    const daemonDownRun = () => ({
      ok: false,
      stdout: '',
      stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
      code: 1,
    })
    const downDiscard = discardSlotContainer('slot-stale', { run: daemonDownRun })
    assert.equal(downDiscard.ok, false)
    assert.equal(downDiscard.code, 'container_inspect_failed')

    const downRename = renameVmId(root, 'slot-stale', 'slot-next', {
      discardContainer: (id) => discardSlotContainer(id, { run: daemonDownRun }),
    })
    assert.equal(downRename.ok, false)
    assert.equal(downRename.code, 'container_inspect_failed')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'slot-stale.json')), true)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'slot-next.json')), false)

    // Docker socket permission denied -> fail closed, do not rename
    const permDeniedRun = () => ({
      ok: false,
      stdout: '',
      stderr: 'permission denied while trying to connect to the Docker daemon socket',
      code: 1,
    })
    const permRename = renameVmId(root, 'slot-stale', 'slot-next', {
      discardContainer: (id) => discardSlotContainer(id, { run: permDeniedRun }),
    })
    assert.equal(permRename.ok, false)
    assert.equal(permRename.code, 'container_inspect_failed')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'slot-stale.json')), true)

    // Docker explicitly reports container missing -> safe to rename and heal runtime
    const missingRun = () => ({
      ok: false,
      stdout: '',
      stderr: 'Error: No such object: kin-slot-stale',
      code: 1,
    })
    const okRename = renameVmId(root, 'slot-stale', 'slot-next', {
      discardContainer: (id) => discardSlotContainer(id, { run: missingRun }),
    })
    assert.equal(okRename.ok, true, `expected missing container to allow rename, got: ${JSON.stringify(okRename)}`)
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'vms', 'slot-next.json'), 'utf8'))
    assert.equal(saved.runtime?.stopped, true)
    assert.equal(saved.runtime?.pid, undefined)
    assert.equal(saved.runtime?.ip, undefined)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('renameVmIdAsync and renameVmId purge cross-pool stale target memberships and roll back atomically on vms mirror failure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-vm-rename-cross-pool-'))
  const now = new Date().toISOString()
  const ctx = await openTestDatabase({ global: true, prefix: 'vm2api_vm_rename_cross_pool' })
  try {
    const { db, pgPool } = ctx
    const vmsRepo = new VmsRepo(db, { pgPool })
    const vmPools = new VmPoolsRepo(db)
    const schedPools = new SchedulerPoolsRepo(db)

    await vmsRepo.upsertFromVmJsonAsync({ id: 'vm-1', name: 'VM 1', status: 'stopped', created_at: now })

    const poolA = vmPools.insert({ name: 'Cross Pool A' })
    const poolB = vmPools.insert({ name: 'Cross Pool B' })
    vmPools.setMembers(poolA.id, ['vm-1'])
    // Stale orphan row for deleted `vm-9` in a DIFFERENT pool (`idx_vm_pool_members_vm` is unique on `vm_id`).
    vmPools.setMembers(poolB.id, ['vm-9'])

    const schedA = schedPools.insert({
      id: 'sched-cross-a',
      slug: 'sched-cross-a',
      name: 'Sched Cross A',
      provider_scope: 'anthropic',
    })
    const schedB = schedPools.insert({
      id: 'sched-cross-b',
      slug: 'sched-cross-b',
      name: 'Sched Cross B',
      provider_scope: 'anthropic',
    })
    const seededA = schedPools.setMembers(schedA.id, [{ node_type: 'claude_vm', node_id: 'vm-1', enabled: true }])
    const seededB = schedPools.setMembers(schedB.id, [{ node_type: 'claude_vm', node_id: 'vm-9', enabled: false }])
    const verA0 = seededA.config_version
    const verB0 = seededB.config_version

    seed(root, 'vm-1')

    // 1. Force `vms` mirror write to fail inside the transaction; reference migrations and deleted stale rows must roll back atomically.
    await pgPool.query(`
      CREATE OR REPLACE FUNCTION fail_vms_mirror_for_vm9() RETURNS trigger AS $$
      BEGIN
        IF NEW.id = 'vm-9' THEN
          RAISE EXCEPTION 'simulated vms mirror failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_vms_mirror_vm9
        BEFORE INSERT OR UPDATE ON vms
        FOR EACH ROW EXECUTE FUNCTION fail_vms_mirror_for_vm9();
    `)

    const failed = await renameVmIdAsync(root, 'vm-1', 'vm-9', { db, pgPool })
    assert.equal(failed.ok, false)
    assert.equal(failed.status, 500)
    assert.equal(failed.code, 'vm_rename_failed')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-1.json')), true)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-9.json')), false)
    assert.equal(fs.readFileSync(path.join(root, 'vms', 'vm-1', 'marker.txt'), 'utf8'), 'vm-1')
    assert.equal((await vmsRepo.getAsync('vm-1'))?.id, 'vm-1')
    assert.equal(await vmsRepo.getAsync('vm-9'), null)
    assert.deepEqual(vmPools.get(poolA.id).vm_ids, ['vm-1'])
    assert.deepEqual(vmPools.get(poolB.id).vm_ids, ['vm-9'])
    assert.deepEqual(
      schedPools.get(schedA.id).members.map((m) => m.node_id),
      ['vm-1'],
    )
    assert.deepEqual(
      schedPools.get(schedB.id).members.map((m) => m.node_id),
      ['vm-9'],
    )

    // 2. Remove the failure trigger; rename `vm-1 -> vm-9` now purges `poolB` stale membership and succeeds cleanly.
    await pgPool.query('DROP TRIGGER trg_fail_vms_mirror_vm9 ON vms; DROP FUNCTION fail_vms_mirror_for_vm9();')
    const okAsync = await renameVmIdAsync(root, 'vm-1', 'vm-9', { db, pgPool })
    assert.equal(okAsync.ok, true, `renameVmIdAsync failed: ${JSON.stringify(okAsync)}`)
    assert.equal(await vmsRepo.getAsync('vm-1'), null)
    assert.equal((await vmsRepo.getAsync('vm-9'))?.id, 'vm-9')
    assert.deepEqual(vmPools.get(poolA.id).vm_ids, ['vm-9'])
    assert.deepEqual(vmPools.get(poolB.id).vm_ids, [])
    const afterSchedA = schedPools.get(schedA.id)
    const afterSchedB = schedPools.get(schedB.id)
    assert.deepEqual(
      afterSchedA.members.map((m) => m.node_id),
      ['vm-9'],
    )
    assert.deepEqual(afterSchedB.members, [])
    assert.equal(afterSchedA.config_version, verA0 + 1)
    assert.equal(afterSchedB.config_version, verB0 + 1)

    // 3. Verify sync `renameVmId` path also handles cross-pool stale `vm_pool_members` cleanly.
    vmPools.setMembers(poolB.id, ['vm-10'])
    const okSync = renameVmId(root, 'vm-9', 'vm-10')
    assert.equal(okSync.ok, true, `renameVmId failed: ${JSON.stringify(okSync)}`)
    assert.equal(vmsRepo.get('vm-9'), null)
    assert.equal(vmsRepo.get('vm-10')?.id, 'vm-10')
    assert.deepEqual(vmPools.get(poolA.id).vm_ids, ['vm-10'])
    assert.deepEqual(vmPools.get(poolB.id).vm_ids, [])
  } finally {
    await flushVmDbSyncAsync().catch(() => {})
    await ctx.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

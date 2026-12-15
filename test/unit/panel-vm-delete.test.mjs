import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { openTestDatabase } from '../lib/pg-test-db.mjs'
import {
  flushVmDbSyncAsync,
  initVmDbSync,
  reconcileVms,
  resetVmDbSyncState,
  stopVmWatch,
} from '../../src/lib/vm/vm-db-sync.mjs'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { bindPlacement, unbindPlacement } from '../../src/lib/cluster/placement.mjs'
import { ClusterError } from '../../src/lib/cluster/ssh-link.mjs'
import { reloadActiveVm } from '../../src/lib/core/config.mjs'
import { getVm } from '../../src/lib/vm/vm-registry.mjs'
import { readCodexAccounts, writeCodexAccounts } from '../../src/lib/vm/codex-slot.mjs'
import { destroySlot } from '../../src/lib/vm/slot-runtime.mjs'
import { invalidateReadCache, setVmWriteHook } from '../../src/lib/vm/vm-file.mjs'
import { destroyVmRuntime } from '../../src/lib/vm/vm-runtime.mjs'

function seed(root, id, { active = false, ...extra } = {}) {
  const dir = path.join(root, 'vms')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({ id, name: id, status: 'stopped', schedulable: false, policy: { maxConcurrency: 2 }, ...extra }),
  )
  if (active) fs.writeFileSync(path.join(dir, 'active.json'), JSON.stringify({ active_vm: id }))
}

function handler(project, { role = 'admin', ...extra } = {}) {
  const response = {}
  const cfg = { paths: { project }, vm: { id: 'stale' } }
  const handlePanel = createPanelHandler({
    cfg,
    requireAuth(req) {
      if (role === 'admin') req.apiKeyKind = 'master'
      else req.panelUser = 'operator'
      req.panelRole = role
      return true
    },
    json(_res, status, payload) {
      response.status = status
      response.body = payload
      return true
    },
    readBody: async () => ({}),
    proxyPool: { unbindVm() {} },
    destroySlot: () => ({ ok: true, action: 'absent' }),
    ...extra,
  })
  return { handlePanel, response, cfg }
}

test('failed container destruction preserves slot files, database and proxy binding', async (context) => {
  const database = await openTestDatabase({ global: true })
  context.after(() => database.close())
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-failed-'))
  try {
    seed(root, 'vm-01')
    const record = path.join(root, 'vms', 'vm-01.json')
    fs.mkdirSync(path.join(root, 'vms', 'vm-01'), { recursive: true })
    writeCodexAccounts(root, 'vm-01', [{ access_token: 'fixture-secret' }])
    const credentials = path.join(root, 'vms', 'vm-01', 'codex-credentials.json')
    initVmDbSync(root, { watch: false })
    const recordBefore = fs.readFileSync(record)
    const credentialsBefore = fs.readFileSync(credentials)
    await flushVmDbSyncAsync()
    const readRow = () => database.db.prepare('SELECT * FROM vms WHERE id = ?').get('vm-01')
    const rowBefore = readRow()
    assert.ok(rowBefore)
    const bound = new Set(['vm-01'])
    const { handlePanel, response } = handler(root, {
      destroySlot: (vm) =>
        destroyVmRuntime(vm, {
          run: () => ({ ok: false, stderr: 'Cannot connect to the Docker daemon' }),
        }),
      proxyPool: {
        unbindVm(id) {
          bound.delete(id)
        },
      },
    })
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-01'))
    assert.equal(response.status, 409)
    assert.equal(response.body?.error?.code, 'slot_destroy_failed')
    assert.deepEqual(fs.readFileSync(record), recordBefore)
    assert.deepEqual(fs.readFileSync(credentials), credentialsBefore)
    await flushVmDbSyncAsync()
    assert.deepEqual(readRow(), rowBefore)
    assert.equal(bound.has('vm-01'), true)
  } finally {
    stopVmWatch()
    setVmWriteHook(null)
    resetVmDbSyncState()
    fs.rmSync(root, { recursive: true })
  }
})

async function openVmMirror() {
  const { db, close } = await openTestDatabase({ prefix: 'vm_delete', global: true })
  async function closeMirror() {
    stopVmWatch()
    setVmWriteHook(null)
    try {
      await flushVmDbSyncAsync()
    } finally {
      resetVmDbSyncState()
      await close()
    }
  }
  return { db, close: closeMirror }
}

test('fork adbfe6a45: unconfirmed container removal preserves the slot, its files, database row and binding', async () => {
  const phases = fc.constantFrom('inspect failed', 'still present', 'confirmation failed')
  const errors = fc.constantFrom(
    'Cannot connect to the Docker daemon',
    'permission denied',
    'context deadline exceeded',
  )
  const check = fc.asyncProperty(phases, errors, fc.uint8Array({ maxLength: 128 }), async (stage, error, bytes) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-failed-'))
    let mirror
    try {
      mirror = await openVmMirror()
      const { db } = mirror
      seed(root, 'vm-01')
      const dir = path.join(root, 'vms', 'vm-01')
      fs.mkdirSync(dir, { recursive: true })
      writeCodexAccounts(root, 'vm-01', [{ access_token: 'fixture-secret' }])
      const note = path.join(dir, 'operator-note.bin')
      fs.writeFileSync(note, bytes)
      initVmDbSync(root, { watch: false })
      await flushVmDbSyncAsync()
      const record = path.join(root, 'vms', 'vm-01.json')
      const credentials = path.join(dir, 'codex-credentials.json')
      const recordBefore = fs.readFileSync(record)
      const credentialsBefore = fs.readFileSync(credentials)
      const row = db.prepare('SELECT * FROM vms WHERE id = ?')
      const rowBefore = row.get('vm-01')
      assert.ok(rowBefore, 'the slot must exist in the database before the failed removal')
      const bound = new Set(['vm-01'])
      const found = { ok: true, stdout: 'true|12345|bridge||||||false' }
      const failed = { ok: false, stderr: error }
      const replies =
        stage === 'inspect failed' ? [failed] : [found, failed, stage === 'still present' ? found : failed]
      const { handlePanel, response } = handler(root, {
        destroySlot: (vm) =>
          destroyVmRuntime(vm, {
            run: () => {
              assert.ok(replies.length, 'unexpected additional Docker command')
              return replies.shift()
            },
          }),
        proxyPool: { unbindVm: (id) => bound.delete(id) },
      })
      await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-01'))
      await flushVmDbSyncAsync()
      assert.equal(response.status, 409)
      assert.equal(response.body?.error?.code, 'slot_destroy_failed')
      assert.equal(replies.length, 0)
      assert.deepEqual(fs.readFileSync(note), Buffer.from(bytes))
      assert.deepEqual(fs.readFileSync(record), recordBefore)
      assert.deepEqual(fs.readFileSync(credentials), credentialsBefore)
      assert.deepEqual(row.get('vm-01'), rowBefore)
      assert.equal(bound.has('vm-01'), true)
    } finally {
      try {
        await mirror?.close()
      } finally {
        fs.rmSync(root, { recursive: true })
      }
    }
  })
  await fc.assert(check, {
    seed: 1250106,
    numRuns: 18,
    examples: [
      ['inspect failed', 'Cannot connect to the Docker daemon', new Uint8Array()],
      ['still present', 'permission denied', Uint8Array.of(0, 255)],
      ['confirmation failed', 'context deadline exceeded', Uint8Array.of(7)],
    ],
  })
})

test('fresh deploy can delete its only active VM', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-only-'))
  try {
    seed(root, 'vm-01', { active: true })
    const { handlePanel, response, cfg } = handler(root)
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-01'))
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(response.body?.data?.deleted, 'vm-01')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-01.json')), false)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'active.json')), false)
    reloadActiveVm(cfg)
    assert.equal(cfg.vm.id, null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('active VM stays when another slot exists', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-active-'))
  try {
    seed(root, 'vm-01', { active: true })
    seed(root, 'vm-02')
    const { handlePanel, response } = handler(root)
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-01'))
    assert.equal(response.status, 409)
    assert.match(response.body?.error?.message, /switch active first/)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-01.json')), true)
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'vms', 'active.json'), 'utf8')).active_vm, 'vm-01')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('non-active VM deletes while the active pointer stays', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-other-'))
  try {
    seed(root, 'vm-01', { active: true })
    seed(root, 'vm-02')
    const { handlePanel, response } = handler(root)
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-02'))
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-02.json')), false)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-01.json')), true)
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'vms', 'active.json'), 'utf8')).active_vm, 'vm-01')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('startup reconcile does not resurrect a deleted sole active VM', async (t) => {
  const { close } = await openVmMirror()
  t.after(close)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-db-'))
  try {
    seed(root, 'vm-01', { active: true })
    initVmDbSync(root, { watch: false })
    await flushVmDbSyncAsync()
    const { handlePanel, response } = handler(root)
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-01'))
    assert.equal(response.status, 200, JSON.stringify(response.body))
    await flushVmDbSyncAsync()
    const again = reconcileVms(root)
    assert.equal(again.rebuilt, 0)
    assert.equal(again.active, null)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-01.json')), false)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'active.json')), false)
  } finally {
    fs.rmSync(root, { recursive: true })
  }
})

test('deleting a slot removes its account-pool membership', async (t) => {
  const { db, close } = await openVmMirror()
  t.after(close)
  const { VmPoolsRepo } = await import('../../src/lib/db/repos/vm-pools-repo.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-pool-'))
  try {
    seed(root, 'vm-01')
    seed(root, 'vm-02')
    initVmDbSync(root, { watch: false })
    await flushVmDbSyncAsync()
    const pools = new VmPoolsRepo(db)
    const pool = pools.insert({ name: 'shared' })
    pools.setMembers(pool.id, ['vm-01', 'vm-02'])
    const { handlePanel, response } = handler(root)
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-01'))
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.deepEqual(pools.get(pool.id).vm_ids, ['vm-02'])
  } finally {
    fs.rmSync(root, { recursive: true })
  }
})

test('deleting a slot drops cached record and credential entries', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-cache-'))
  try {
    seed(root, 'vm-02')
    fs.mkdirSync(path.join(root, 'vms', 'vm-02'), { recursive: true })
    writeCodexAccounts(root, 'vm-02', [{ access_token: 'stay-secret' }])
    const recPath = path.join(root, 'vms', 'vm-02.json')
    const credPath = path.join(root, 'vms', 'vm-02', 'codex-credentials.json')
    assert.equal(getVm(root, 'vm-02').id, 'vm-02')
    assert.equal(readCodexAccounts(root, 'vm-02')[0].access_token, 'stay-secret')
    const { handlePanel, response } = handler(root)
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-02'))
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(invalidateReadCache(recPath), false)
    assert.equal(invalidateReadCache(credPath), false)
    assert.equal(getVm(root, 'vm-02'), null)
    assert.deepEqual(readCodexAccounts(root, 'vm-02'), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('subscription teardown receives the project root and confirmed destroy options before slot cleanup', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-subscription-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  seed(root, 'vm-01')
  const events = []
  const { handlePanel, response } = handler(root, {
    codexBrowserLogin: {
      async cancel() {
        events.push('oauth')
      },
    },
    openaiApiManager: {
      async cancel() {
        events.push('platform')
      },
    },
    slotBrowserManager: {
      async close() {
        events.push('browser')
      },
    },
    cragSubscription: {
      async teardown(vm, destroy) {
        assert.equal(vm.id, 'vm-01')
        events.push('subscription')
        const result = await destroy(true)
        assert.equal(result.teardownConfirmed, true)
        return { ...result, reclaim_pending: true }
      },
    },
    destroySlot(vm, projectRoot, options) {
      assert.equal(vm.id, 'vm-01')
      assert.equal(projectRoot, root)
      assert.deepEqual(options, { requireConfirmation: true })
      assert.equal(fs.existsSync(path.join(root, 'vms/vm-01.json')), true)
      events.push('destroy')
      return { ok: true, teardownConfirmed: true }
    },
    proxyPool: {
      unbindVm() {
        events.push('unbind')
      },
    },
  })
  await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-01'))
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.deepEqual(response.body.data, { deleted: 'vm-01', reclaim_pending: true })
  assert.deepEqual(events, ['oauth', 'platform', 'browser', 'subscription', 'destroy', 'unbind'])
  assert.equal(fs.existsSync(path.join(root, 'vms/vm-01.json')), false)
})

function goneNode({ reachable = false } = {}) {
  const calls = { checked: [], dropped: [] }
  return {
    calls,
    async confirmNodeUnreachable(id) {
      calls.checked.push(id)
      if (reachable) throw new ClusterError(409, 'node_reachable', '节点仍可连接，请用普通删除清理节点上的容器')
      return { state: 'backoff', error: 'ssh_timeout' }
    },
    async dropSlotRelays(id) {
      calls.dropped.push(id)
    },
  }
}

function seedNodeSlot(root, id) {
  seed(root, id, { node_id: 'node-a' })
  fs.mkdirSync(path.join(root, 'vms', id, 'run'), { recursive: true })
}

test('a slot on an unreachable node is force-deleted locally without touching the node', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-gone-'))
  // The bound manager is what the normal teardown dials; it must never be reached with force.
  bindPlacement({
    manager: {
      nodePlatform: () => 'linux',
      client() {
        throw new ClusterError(409, 'node_not_ready', '节点未连接（backoff）')
      },
    },
    projectRoot: root,
  })
  try {
    seed(root, 'vm-01', { active: true })
    seedNodeSlot(root, 'vm-02')
    const unbound = []
    const manager = goneNode()
    const { handlePanel, response } = handler(root, {
      clusterManager: manager,
      destroySlot,
      proxyPool: { unbindVm: (id) => unbound.push(id) },
    })
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-02'))
    assert.equal(response.status, 409, 'without force the node teardown still runs and fails')
    assert.equal(response.body?.error?.code, 'node_not_ready')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-02.json')), true)
    assert.deepEqual(manager.calls.checked, [])

    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-02?force=1'))
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(response.body?.data?.deleted, 'vm-02')
    assert.equal(response.body?.data?.remote_teardown, 'skipped')
    assert.equal(response.body?.data?.node_state, 'backoff')
    assert.deepEqual(manager.calls.checked, ['node-a'])
    assert.deepEqual(manager.calls.dropped, ['vm-02'])
    assert.deepEqual(unbound, ['vm-02'])
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-02.json')), false)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-02')), false)
    assert.equal(getVm(root, 'vm-02'), null)
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'vms', 'active.json'), 'utf8')).active_vm, 'vm-01')
  } finally {
    unbindPlacement()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('force delete is refused while the node still answers', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-alive-'))
  try {
    seedNodeSlot(root, 'vm-02')
    const unbound = []
    const manager = goneNode({ reachable: true })
    const { handlePanel, response } = handler(root, {
      clusterManager: manager,
      proxyPool: { unbindVm: (id) => unbound.push(id) },
    })
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-02?force=1'))
    assert.equal(response.status, 409)
    assert.equal(response.body?.error?.code, 'node_reachable')
    assert.deepEqual(manager.calls.checked, ['node-a'])
    assert.deepEqual(manager.calls.dropped, [])
    assert.deepEqual(unbound, [])
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-02.json')), true)
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-02', 'run')), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('force delete is only for node slots and only for admins', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-scope-'))
  try {
    seed(root, 'vm-01')
    seedNodeSlot(root, 'vm-02')
    const manager = goneNode()
    const admin = handler(root, { clusterManager: manager })
    await admin.handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-01?force=1'))
    assert.equal(admin.response.status, 400)
    assert.equal(admin.response.body?.error?.code, 'force_delete_local_slot')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-01.json')), true)
    for (const role of ['super', 'user']) {
      const other = handler(root, { role, clusterManager: manager })
      await other.handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-02?force=1'))
      assert.equal(other.response.status, 403, role)
    }
    assert.deepEqual(manager.calls.checked, [])
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-02.json')), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('force delete still releases the CRAG host-subscription permit the slot held', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-del-crag-'))
  try {
    seedNodeSlot(root, 'vm-02')
    const released = []
    const cragSubscription = {
      // Same contract as crag-subscription teardown: release only after a confirmed teardown.
      async teardown(vm, destroy) {
        const result = await destroy(true)
        if (result.teardownConfirmed !== true) throw new Error('crag_subscription_teardown_unconfirmed')
        released.push(vm.id)
        return { ...result, reclaim_pending: true }
      },
    }
    const manager = goneNode()
    const { handlePanel, response } = handler(root, { clusterManager: manager, cragSubscription })
    await handlePanel({ method: 'DELETE' }, {}, new URL('http://localhost/api/panel/vms/vm-02?force=1'))
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.deepEqual(released, ['vm-02'])
    assert.deepEqual(manager.calls.dropped, ['vm-02'])
    assert.equal(response.body?.data?.reclaim_pending, true)
    assert.equal(response.body?.data?.remote_teardown, 'skipped')
    assert.equal(fs.existsSync(path.join(root, 'vms', 'vm-02.json')), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('4d35f665a reset passes the root and mode to teardown and preserves every file on an unconfirmed stop', async (t) => {
  const dir = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(dir, 'reset-confirm-'))
  t.after(() => {
    invalidateReadCache()
    assert.equal(fs.realpathSync(root), root)
    assert.equal(path.dirname(root), dir)
    fs.rmSync(root, { recursive: true })
  })
  const id = 'slot-a'
  const home = path.join(root, 'vms', id)
  const record = path.join(root, 'vms', id + '.json')
  const note = path.join(home, 'operator-note.bin')
  fs.mkdirSync(home, { recursive: true })
  const modes = ['keep', 'traits', 'unspecified']
  const reasons = ['stop', 'subscription', 'rejected']
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...modes),
      fc.constantFrom(...reasons),
      fc.uint8Array({ maxLength: 100 }),
      async (mode, reason, bytes) => {
        const events = []
        const keep = mode === 'keep'
        seed(root, id, { proxy: { id: 'saved' }, owner_user_id: 'owner', runtime: { type: 'docker' } })
        fs.writeFileSync(note, bytes)
        const before = fs.readFileSync(record)
        const { handlePanel, response } = handler(root, {
          readBody: async () => (mode === 'unspecified' ? {} : { mode }),
          slotBrowserRepo: { remove: () => events.push('remove') },
          proxyPool: { unbindVm: () => events.push('unbind'), allocateForVm: () => events.push('allocate') },
          slotBrowserManager: { close: async (id) => events.push(['close', id]) },
          cragSubscription: {
            async teardown(vm, destroy) {
              events.push(['subscription', vm.id])
              if (reason === 'subscription') return { ok: false, code: 'permit_pending' }
              return destroy(true)
            },
          },
          destroySlot(vm, project, options) {
            events.push(['destroy', vm.id, project, options])
            if (reason === 'rejected') throw Object.assign(new Error('fixture only'), { code: 'unconfirmed' })
            return { ok: false, code: 'not_stopped' }
          },
        })
        await handlePanel(
          { method: 'POST', headers: {} },
          {},
          new URL('http://localhost/api/panel/vms/' + id + '/reset'),
        )
        const expected = [['close', id]]
        if (!keep) expected.push(['subscription', id])
        if (keep || reason !== 'subscription') expected.push(['destroy', id, root, { requireConfirmation: !keep }])
        assert.deepEqual(events, expected)
        assert.equal(response.status, 500)
        assert.equal(
          response.body.error.code,
          !keep && reason === 'subscription'
            ? 'permit_pending'
            : reason === 'rejected'
              ? 'vm_teardown_unconfirmed'
              : 'not_stopped',
        )
        assert.deepEqual(fs.readFileSync(record), before)
        assert.deepEqual(fs.readFileSync(note), Buffer.from(bytes))
        assert.deepEqual(fs.readdirSync(home), ['operator-note.bin'])
      },
    ),
    {
      seed: 842610,
      numRuns: 30,
      examples: modes.flatMap((mode) => reasons.map((reason) => [mode, reason, new Uint8Array([0, 31, 255])])),
      includeErrorInReport: true,
    },
  )
})

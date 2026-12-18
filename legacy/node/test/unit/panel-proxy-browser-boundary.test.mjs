import '../../../../test/fixtures/kin-computer-test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { makeTestProxyPool } from '../lib/proxy-pool.mjs'
import fc from 'fast-check'
import { invalidateReadCache, setVmWriteHook } from '../../src/lib/vm/vm-file.mjs'

async function fixture(t, { failClose = false } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'proxy-browser-boundary-'))
  fs.mkdirSync(path.join(root, 'vms'), { recursive: true })
  const pool = await makeTestProxyPool(t)
  pool.updateConfig({ enabled: false, follow_proxy_timezone: false })
  pool.importLines('1.2.3.4:1080\n5.6.7.8:1080')
  const [first, second] = pool.state.proxies
  pool.bind(first.id, 'vm-a')
  fs.writeFileSync(
    path.join(root, 'vms', 'vm-a.json'),
    JSON.stringify({ id: 'vm-a', status: 'stopped', proxy: pool.getProxyForVm('vm-a') }),
  )
  const events = []
  const busy = new Set()
  let active = true
  const browser = {
    async withProxyChange(ids, action) {
      for (const id of ids) busy.add(id)
      try {
        return await action()
      } finally {
        for (const id of ids) busy.delete(id)
      }
    },
    async close(id) {
      assert.equal(busy.has(id), true, 'new opens are excluded before closing begins')
      events.push(`close:${id}`)
      if (failClose) throw Object.assign(new Error('synthetic close failure'), { code: 'browser_close_failed' })
      await Promise.resolve()
      active = false
    },
  }
  const originalUpdate = pool.update.bind(pool)
  pool.update = (id, patch, options) => {
    if (
      !options?.dryRun &&
      ['scheme', 'host', 'port', 'username', 'password'].some((key) => Object.hasOwn(patch, key))
    ) {
      const candidate = originalUpdate(id, patch, { dryRun: true })
      if (candidate.ok && candidate.connection_changed) {
        assert.equal(active, false, 'connection cannot change before actual close')
        assert.equal(busy.has('vm-a'), true, 'the slot remains excluded while applying connection')
        events.push('apply')
      }
    }
    return originalUpdate(id, patch, options)
  }
  const previousMock = process.env.KIN_CRS_MOCK
  process.env.KIN_CRS_MOCK = '1'
  t.after(() => {
    if (previousMock === undefined) delete process.env.KIN_CRS_MOCK
    else process.env.KIN_CRS_MOCK = previousMock
    setVmWriteHook(null)
    invalidateReadCache()
    assert.equal(fs.realpathSync(root), root)
    fs.rmSync(root, { recursive: true })
  })
  const handler = createPanelHandler({
    cfg: { paths: { project: root } },
    routingConfig: {},
    proxyPool: pool,
    slotBrowserManager: browser,
    ensureProxyEgress: async () => ({ ok: true }),
    slotEgressFollowsProxy: () => ({ ok: true }),
    stopProxyEgress: () => ({ ok: true }),
    codexBrowserLogin: {
      async cancel(id) {
        events.push(`oauth:${id}`)
      },
    },
    openaiApiManager: {
      async cancel(id) {
        events.push(`platform:${id}`)
      },
    },
    readBody: async (req) => req.body,
    requireAuth(req) {
      req.apiKeyKind = 'master'
      return true
    },
    json(res, status, payload) {
      Object.assign(res.response, { status, body: payload })
      res.headersSent = true
      return true
    },
  })
  async function call(method, url, body = {}) {
    const response = {}
    const res = { headersSent: false, response, setHeader() {} }
    await handler({ method, headers: {}, body }, res, new URL(url, 'http://localhost'))
    return response
  }
  return { root, pool, first, second, call, events, busy, browser }
}

test('connection edit cancels both businesses and closes before applying pool and VM proxy', async (t) => {
  const f = await fixture(t)
  const result = await f.call('PUT', `/api/panel/proxies/${f.first.id}`, { port: 1081 })
  assert.equal(result.status, 200)
  assert.deepEqual(f.events, ['oauth:vm-a', 'platform:vm-a', 'close:vm-a', 'apply'])
  assert.equal(f.pool.getById(f.first.id).port, 1081)
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'vms/vm-a.json'))).proxy.port, 1081)
  assert.equal(f.busy.size, 0)
})

test('scheme edit uses the same browser transaction and updates the bound VM', async (t) => {
  const f = await fixture(t)
  const result = await f.call('PUT', `/api/panel/proxies/${f.first.id}`, { scheme: 'http' })
  assert.equal(result.status, 200)
  assert.deepEqual(f.events, ['oauth:vm-a', 'platform:vm-a', 'close:vm-a', 'apply'])
  assert.equal(f.pool.getById(f.first.id).scheme, 'http')
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'vms/vm-a.json'))).proxy.scheme, 'http')
  assert.equal(f.busy.size, 0)
})

test('label, identical connection, and invalid edits leave the browser alone', async (t) => {
  const f = await fixture(t)
  assert.equal((await f.call('PUT', `/api/panel/proxies/${f.first.id}`, { label: 'renamed' })).status, 200)
  assert.equal((await f.call('PUT', `/api/panel/proxies/${f.first.id}`, { port: 1080 })).status, 200)
  assert.equal((await f.call('PUT', `/api/panel/proxies/${f.first.id}`, { scheme: 'socks5' })).status, 200)
  assert.equal((await f.call('PUT', `/api/panel/proxies/${f.first.id}`, { scheme: 'https' })).status, 400)
  assert.equal((await f.call('PUT', `/api/panel/proxies/${f.first.id}`, { port: -1 })).status, 400)
  assert.equal((await f.call('PUT', '/api/panel/proxies/missing', { port: 1081 })).status, 404)
  assert.deepEqual(f.events, [])
})

for (const action of ['edit', 'scheme', 'bind', 'unbind', 'remove', 'disable', 'import']) {
  test(`${action} refuses mutation while the browser cannot exit`, async (t) => {
    const f = await fixture(t, { failClose: true })
    const routes = {
      edit: ['PUT', `/api/panel/proxies/${f.first.id}`, { host: 'new.proxy.test' }],
      scheme: ['PUT', `/api/panel/proxies/${f.first.id}`, { scheme: 'http' }],
      bind: ['POST', `/api/panel/proxies/${f.second.id}/bind`, { vm_id: 'vm-a' }],
      unbind: ['POST', `/api/panel/proxies/${f.first.id}/unbind`, { vm_id: 'vm-a' }],
      remove: ['DELETE', `/api/panel/proxies/${f.first.id}`, {}],
      disable: ['POST', `/api/panel/proxies/${f.first.id}/disable`, {}],
      import: ['POST', '/api/panel/proxies/import', { text: '9.8.7.6:1080', bind_vm_id: 'vm-a' }],
    }
    const result = await f.call(...routes[action])
    assert.equal(result.status, 409, JSON.stringify(result))
    assert.equal(result.body.error.code, 'browser_close_failed')
    assert.equal(f.pool.getProxyForVm('vm-a').id, f.first.id)
    assert.equal(f.pool.getById(f.first.id).host, '1.2.3.4')
    assert.equal(f.pool.getById(f.first.id).scheme, 'socks5')
    assert.equal(f.pool.getById(f.first.id).enabled, true)
    assert.equal(f.busy.size, 0)
    assert.deepEqual(f.events, ['oauth:vm-a', 'platform:vm-a', 'close:vm-a'])
  })
}

test('import default_scheme preserves explicit protocols and rejects invalid defaults before mutation', async (t) => {
  const f = await fixture(t)
  const before = f.pool.snapshot()
  const rejected = await f.call('POST', '/api/panel/proxies/import', {
    text: '9.8.7.6:8080',
    default_scheme: 'https',
  })
  assert.equal(rejected.status, 400)
  assert.equal(rejected.body.error.code, 'invalid_scheme')
  assert.deepEqual(f.pool.snapshot(), before)
  const imported = await f.call('POST', '/api/panel/proxies/import', {
    text: '9.8.7.6:8080\nsocks5://9.8.7.5:1080',
    default_scheme: 'http',
  })
  assert.equal(imported.status, 200)
  assert.deepEqual(
    imported.body.data.items.map(({ scheme }) => scheme),
    ['http', 'socks5'],
  )
  const legacy = await f.call('POST', '/api/panel/proxies/import', { text: '9.8.7.4:1080' })
  assert.equal(legacy.status, 200)
  assert.equal(legacy.body.data.items[0].scheme, 'socks5')
  assert.deepEqual(f.events, [])
})

test('invalid bind and unbinding an unrelated slot do not cancel its browser', async (t) => {
  const f = await fixture(t)
  f.pool.updateConfig({ bind_limit: 1 })
  f.pool.bind(f.second.id, 'vm-other')
  const result = await f.call('POST', `/api/panel/proxies/${f.second.id}/bind`, { vm_id: 'vm-a' })
  assert.equal(result.status, 400)
  assert.equal(result.body.error.code, 'proxy_bind_limit')
  assert.equal(f.pool.getProxyForVm('vm-a').id, f.first.id)
  const unrelated = await f.call('POST', `/api/panel/proxies/${f.second.id}/unbind`, { vm_id: 'vm-a' })
  assert.equal(unrelated.status, 200)
  assert.deepEqual(f.events, [])
  assert.equal(f.pool.getProxyForVm('vm-a').id, f.first.id)
})

test('a concurrent bind cannot join a shared proxy while its connection is changing', async (t) => {
  const f = await fixture(t)
  fs.writeFileSync(path.join(f.root, 'vms', 'vm-b.json'), JSON.stringify({ id: 'vm-b', status: 'stopped' }))
  let continueClose, entered
  const ready = new Promise((resolve) => {
    entered = resolve
  })
  const pause = new Promise((resolve) => {
    continueClose = resolve
  })
  const close = f.browser.close
  f.browser.close = async (id) => {
    entered()
    await pause
    return close(id)
  }
  const update = f.call('PUT', `/api/panel/proxies/${f.first.id}`, { port: 1082 })
  await ready
  const bind = await f.call('POST', `/api/panel/proxies/${f.first.id}/bind`, { vm_id: 'vm-b' })
  assert.equal(bind.status, 409)
  assert.equal(bind.body.error.code, 'proxy_changing')
  assert.equal(f.pool.getProxyForVm('vm-b'), null)
  continueClose()
  assert.equal((await update).status, 200)
  assert.equal(f.pool.getById(f.first.id).port, 1082)
  assert.deepEqual(f.events, ['oauth:vm-a', 'platform:vm-a', 'close:vm-a', 'apply'])
})

test('connection changes publish each slot once and only while its browser is excluded', async (t) => {
  const f = await fixture(t)
  const file = path.join(f.root, 'vms/vm-a.json')
  const observed = []
  setVmWriteHook((name, row) => {
    if (name === file) observed.push({ locked: f.busy.has('vm-a'), row: structuredClone(row) })
  })
  const actions = ['edit', 'bind', 'allocate', 'import', 'unbind']
  let serial = 0
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(...actions), fc.string(), fc.boolean(), async (action, note, off) => {
      serial++
      const id = f.first.id
      assert.ok(f.pool.bind(id, 'vm-a').ok)
      if (action === 'allocate') f.pool.unbind(id, 'vm-a')
      const proxy = f.pool.getProxyForVm('vm-a')
      fs.writeFileSync(
        file,
        JSON.stringify({
          id: 'vm-a',
          status: 'stopped',
          note,
          proxy,
          proxy_cli_enabled: !!proxy,
          schedule_off: off,
          schedule_off_reason: off ? 'manual' : null,
          schedulable: !off,
        }),
      )
      invalidateReadCache(file)
      observed.length = 0
      f.events.length = 0
      const routes = {
        edit: ['PUT', '/api/panel/proxies/' + id, { port: 4000 + serial }],
        bind: ['POST', '/api/panel/proxies/' + f.second.id + '/bind', { vm_id: 'vm-a' }],
        allocate: ['POST', '/api/panel/vms/vm-a/allocate-proxy', {}],
        import: ['POST', '/api/panel/proxies/import', { text: '192.0.2.5:' + (6000 + serial), bind_vm_id: 'vm-a' }],
        unbind: ['POST', '/api/panel/proxies/' + id + '/unbind', { vm_id: 'vm-a' }],
      }
      const result = await f.call(...routes[action])
      assert.equal(result.status, 200, JSON.stringify(result.body))
      assert.equal(f.busy.size, 0)
      assert.equal(observed.length, 1, action)
      assert.equal(observed[0].locked, true, action)
      const disk = JSON.parse(fs.readFileSync(file, 'utf8'))
      assert.deepEqual(disk, observed[0].row)
      assert.equal(disk.note, note)
      assert.equal(disk.schedule_off, off)
      assert.equal(disk.proxy_cli_enabled, action !== 'unbind')
      assert.equal(disk.proxy?.id, f.pool.getProxyForVm('vm-a')?.id)
      assert.deepEqual(f.events.slice(0, 3), ['oauth:vm-a', 'platform:vm-a', 'close:vm-a'])
      if (action === 'unbind') {
        assert.equal(disk.proxy, null)
        assert.equal(disk.unschedulable.reason, 'proxy_required')
        assert.equal(disk.schedulable, false)
      } else if (action === 'import') {
        assert.equal(result.body.data.bound.id, disk.proxy.id)
        assert.equal(Object.hasOwn(result.body.data, 'egress'), false)
      } else if (action === 'edit') {
        assert.equal(disk.proxy.port, 4000 + serial)
        assert.deepEqual(result.body.data.workers, [{ vm_id: 'vm-a', ok: true, error: null }])
      } else {
        assert.equal(result.body.data.proxy.id, disk.proxy.id)
        assert.equal(result.body.data.worker, null)
        assert.deepEqual(result.body.data.egress, { ok: true })
      }
    }),
    {
      seed: 902511,
      numRuns: 22,
      examples: actions.map((action) => [action, 'preserved', true]),
      includeErrorInReport: true,
    },
  )
})

test('a later slot rebind after browser exclusion cannot be overwritten by the prior connection reload', async (t) => {
  const f = await fixture(t)
  const file = path.join(f.root, 'vms/vm-a.json')
  const guarded = f.browser.withProxyChange
  let next
  f.browser.withProxyChange = async (ids, action) => {
    const result = await guarded(ids, action)
    assert.ok(f.pool.bind(f.second.id, 'vm-a').ok)
    next = { ...JSON.parse(fs.readFileSync(file, 'utf8')), proxy: f.pool.getProxyForVm('vm-a'), note: 'new owner' }
    fs.writeFileSync(file, JSON.stringify(next))
    return result
  }
  const response = await f.call('PUT', '/api/panel/proxies/' + f.first.id, { port: 9911 })
  assert.equal(response.status, 200)
  assert.equal(f.pool.getProxyForVm('vm-a').id, f.second.id)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), next)
})

test('removing a shared binding never exposes an unbound but still schedulable mirror', async (t) => {
  const f = await fixture(t)
  const targets = ['vm-a', 'vm-b', 'vm-c']
  f.pool.updateConfig({ bind_limit: 5 })
  for (const id of targets) {
    assert.ok(f.pool.bind(f.first.id, id).ok)
    const record = {
      id,
      status: 'stopped',
      proxy: f.pool.getProxyForVm(id),
      proxy_cli_enabled: true,
      note: id,
      schedulable: true,
    }
    fs.writeFileSync(path.join(f.root, 'vms', id + '.json'), JSON.stringify(record))
  }
  const observed = []
  setVmWriteHook((_name, vm) => observed.push({ vm: structuredClone(vm), locked: f.busy.has(vm.id) }))
  const response = await f.call('DELETE', '/api/panel/proxies/' + f.first.id)
  assert.equal(response.status, 200)
  assert.deepEqual(observed.map((row) => row.vm.id).sort(), targets)
  for (const { vm, locked } of observed) {
    assert.equal(locked, true)
    assert.equal(vm.proxy, null)
    assert.equal(vm.proxy_cli_enabled, false)
    assert.equal(vm.note, vm.id)
    assert.equal(vm.unschedulable.reason, 'proxy_required')
    assert.equal(vm.schedulable, false)
    assert.deepEqual(vm, JSON.parse(fs.readFileSync(path.join(f.root, 'vms', vm.id + '.json'), 'utf8')))
  }
})

test('a failed shared-slot publication restores the pool, exact original files and the final mirror for every written prefix', async (t) => {
  const f = await fixture(t)
  const id = f.first.id
  const names = ['vm-a', 'vm-b', 'vm-c']
  f.pool.updateConfig({ bind_limit: 5 })
  const file = (slot) => path.join(f.root, 'vms', slot + '.json')
  for (const name of names) assert.ok(f.pool.bind(id, name).ok)
  await f.pool.flush()
  const original = f.pool.snapshot()
  const bytes = new Map()
  const mirror = new Map()
  setVmWriteHook((target, value) => {
    mirror.set(target, typeof value === 'string' ? JSON.parse(value) : structuredClone(value))
  })
  let broken
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === broken) throw Object.assign(new Error('synthetic publication error'), { code: 'EIO' })
    return rename(from, to)
  })
  const commands = {
    edit: ['PUT', '/api/panel/proxies/' + id, { port: 9902 }],
    unbind: ['POST', '/api/panel/proxies/' + id + '/unbind', {}],
    remove: ['DELETE', '/api/panel/proxies/' + id],
  }
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...Object.keys(commands)),
      fc.integer({ min: 0, max: 2 }),
      fc.string(),
      async (op, index, note) => {
        for (const name of names) {
          const record = {
            id: name,
            proxy: f.pool.getProxyForVm(name),
            proxy_cli_enabled: true,
            note,
            status: 'stopped',
          }
          const body = JSON.stringify(record, null, 3) + '\r\n'
          bytes.set(name, body)
          mirror.set(file(name), record)
          fs.writeFileSync(file(name), body, { mode: 0o600 })
        }
        broken = file(names[index])
        const response = await f.call(...commands[op])
        broken = null
        assert.equal(response.status, 409)
        assert.equal(response.body.error.code, 'EIO')
        assert.deepEqual(f.pool.snapshot(), original)
        for (const name of names) {
          assert.equal(f.pool.findByVmId(name).id, id)
          assert.equal(fs.readFileSync(file(name), 'utf8'), bytes.get(name))
          assert.deepEqual(mirror.get(file(name)), JSON.parse(bytes.get(name)))
        }
        assert.equal(f.busy.size, 0)
        assert.deepEqual(
          fs.readdirSync(path.join(f.root, 'vms')).sort(),
          names.map((name) => name + '.json'),
        )
      },
    ),
    {
      seed: 8533131,
      numRuns: 18,
      examples: Object.keys(commands).flatMap((op) => [0, 1, 2].map((n) => [op, n, 'opaque'])),
      includeErrorInReport: true,
    },
  )
  await f.pool.flush()
  f.pool.reload()
  for (const name of names) assert.equal(f.pool.findByVmId(name).id, id)
  assert.equal(f.pool.getById(id).port, 1080)
  assert.equal((await f.call(...commands.edit)).status, 200)
  assert.equal(f.pool.getById(id).port, 9902)
})

test('failed moves retain the old binding and release the browser guard without changing the pool on disk', async (t) => {
  const f = await fixture(t)
  const file = path.join(f.root, 'vms/vm-a.json')
  const before = fs.readFileSync(file)
  const rename = fs.renameSync
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw Object.assign(new Error('synthetic read-only file'), { code: 'EROFS' })
    return rename(from, to)
  })
  const move = () => f.call('POST', '/api/panel/proxies/' + f.second.id + '/bind', { vm_id: 'vm-a' })
  const result = await move()
  assert.equal(result.status, 409)
  assert.equal(result.body.error.code, 'EROFS')
  assert.deepEqual(fs.readFileSync(file), before)
  assert.equal(f.pool.findByVmId('vm-a').id, f.first.id)
  assert.deepEqual(f.pool.getById(f.second.id).bound_vm_ids, [])
  await f.pool.flush()
  f.pool.reload()
  assert.equal(f.pool.findByVmId('vm-a').id, f.first.id)
  assert.equal(f.busy.size, 0)
  fault.mock.restore()
  assert.equal((await move()).status, 200)
  assert.equal(f.pool.findByVmId('vm-a').id, f.second.id)
})

test('rollback preserves an externally edited or removed predecessor and reports incomplete recovery', async (t) => {
  const f = await fixture(t)
  const id = f.first.id
  const dir = path.join(f.root, 'vms')
  const a = path.join(dir, 'vm-a.json')
  const b = path.join(dir, 'vm-b.json')
  assert.ok(f.pool.bind(id, 'vm-b').ok)
  const current = JSON.stringify({ id: 'vm-a', note: 'newer edit' })
  const old = fs.readFileSync(a)
  fs.writeFileSync(b, JSON.stringify({ id: 'vm-b', proxy: { id }, status: 'stopped' }))
  const rename = fs.renameSync
  let remove = false
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === b) {
      if (remove) fs.unlinkSync(a)
      else fs.writeFileSync(a, current)
      throw Object.assign(new Error('failed second write'), { code: 'EIO' })
    }
    return rename(from, to)
  })
  for (remove of [false, true]) {
    fs.writeFileSync(a, old)
    const result = await f.call('PUT', '/api/panel/proxies/' + id, { port: 9901 })
    assert.equal(result.status, 409)
    assert.equal(result.body.error.code, 'proxy_rollback_incomplete')
    assert.equal(f.pool.getById(id).port, 1080)
    if (remove) assert.equal(fs.existsSync(a), false)
    else assert.equal(fs.readFileSync(a, 'utf8'), current)
    assert.equal(
      fs.readdirSync(dir).some((name) => name.endsWith('.tmp')),
      false,
    )
    assert.equal(f.busy.size, 0)
  }
})

test('a slot changed while staging a binding rejects the pending operation without publishing either version', async (t) => {
  const f = await fixture(t)
  const file = path.join(f.root, 'vms/vm-a.json')
  const write = fs.writeFileSync
  const next = JSON.stringify({ id: 'vm-a', note: 'external change', proxy: f.pool.getProxyForVm('vm-a') })
  let injected = false
  t.mock.method(fs, 'writeFileSync', (to, body, ...args) => {
    const result = write(to, body, ...args)
    if (!injected && typeof body === 'string' && body.includes(f.second.id)) {
      injected = true
      write(file, next)
    }
    return result
  })
  const response = await f.call('POST', '/api/panel/proxies/' + f.second.id + '/bind', { vm_id: 'vm-a' })
  assert.equal(injected, true)
  assert.equal(response.status, 409)
  assert.equal(response.body.error.code, 'slot_changed')
  assert.equal(fs.readFileSync(file, 'utf8'), next)
  assert.equal(f.pool.findByVmId('vm-a').id, f.first.id)
})

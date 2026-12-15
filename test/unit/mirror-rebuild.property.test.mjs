import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { VmPoolsRepo } from '../../src/lib/db/repos/vm-pools-repo.mjs'
import { VmsRepo } from '../../src/lib/db/repos/vms-repo.mjs'
import {
  clearActiveVmFromDb,
  flushVmDbSyncAsync,
  initVmDbSync,
  reconcileVms,
  resetVmDbSyncState,
} from '../../src/lib/vm/vm-db-sync.mjs'
import { setVmWriteHook } from '../../src/lib/vm/vm-file.mjs'
import { clearActiveVm, setActiveVm } from '../../src/lib/vm/vm-registry.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-rebuild-'))
  const dir = path.join(root, 'vms')
  fs.mkdirSync(dir)
  const file = (id) => path.join(dir, id + '.json')
  const { db, close } = await openTestDatabase({ global: true, prefix: 'slot_recovery' })
  resetVmDbSyncState()
  t.after(async () => {
    setVmWriteHook(null)
    await flushVmDbSyncAsync()
    resetVmDbSyncState()
    await close()
    fs.rmSync(root, { recursive: true })
  })
  return { root, file, dir, repo: new VmsRepo(db) }
}

test('reconcile decodes only missing records and restores the same data on every partition', async (t) => {
  const { root, file, repo } = await fixture(t)
  const ids = Array.from({ length: 13 }, (_, i) => 'slot-' + i)
  for (const id of ids) repo.upsertFromVmJson({ id, status: 'running', note: 'data-' + id }, { mtimeMs: 1 })
  const decode = VmsRepo.prototype._decode
  const decoded = []
  t.mock.method(VmsRepo.prototype, '_decode', function (row) {
    if (row) decoded.push(row.id)
    return decode.call(this, row)
  })
  await fc.assert(
    fc.asyncProperty(fc.subarray(ids), async (missing) => {
      for (const id of ids) {
        const f = file(id)
        if (missing.includes(id)) {
          if (fs.existsSync(f)) fs.unlinkSync(f)
        } else {
          fs.writeFileSync(f, JSON.stringify({ id, status: 'running', note: 'data-' + id }))
        }
      }
      // Prime matching mtimes. The next pass changes only which files exist.
      reconcileVms(root)
      for (const id of missing) fs.unlinkSync(file(id))
      decoded.length = 0
      const result = reconcileVms(root)
      assert.equal(result.rebuilt, missing.length)
      assert.deepEqual(decoded.sort(), [...missing].sort())
      for (const id of ids) assert.equal(JSON.parse(fs.readFileSync(file(id), 'utf8')).note, 'data-' + id)
      decoded.length = 0
      assert.equal(reconcileVms(root).rebuilt, 0)
      assert.equal(decoded.length, 0)
    }),
    { seed: 959860, numRuns: 12, examples: [[[]], [ids], [ids.slice(0, 3)]] },
  )
})

test('recovery preserves malformed and mismatched local files instead of overwriting them with a mirror', async (t) => {
  const { root, file, repo } = await fixture(t)
  t.mock.method(console, 'warn', () => {})
  const originals = [
    ['bad', '{"id":"bad",'],
    ['empty', '{}'],
    ['old', JSON.stringify({ id: 'new', note: 'edited' })],
  ]
  for (const [id, bytes] of originals) {
    repo.upsertFromVmJson({ id, note: 'mirror' })
    fs.writeFileSync(file(id), bytes)
  }
  const result = reconcileVms(root)
  assert.equal(result.rebuilt, 0)
  for (const [id, bytes] of originals) assert.equal(fs.readFileSync(file(id), 'utf8'), bytes)
})

test('startup reconciles the canonical slot before any conflicting copy and preserves legacy-only records', async (t) => {
  const { root, file, repo } = await fixture(t)
  let seconds = 100
  fc.assert(
    fc.property(fc.uuid(), fc.boolean(), fc.boolean(), (name, earlier, damaged) => {
      const copy = file(earlier ? 'a-copy' : 'z-copy')
      const raw = damaged ? '{' : JSON.stringify({ id: 'home', name })
      const alias = JSON.stringify({ id: 'home', name: 'copy' })
      const previous = repo.get('home')?.vm?.name
      fs.writeFileSync(file('home'), raw)
      fs.writeFileSync(copy, alias)
      fs.writeFileSync(file('old-label'), JSON.stringify({ id: 'legacy', name }))
      for (const target of [file('home'), copy, file('old-label')]) {
        ++seconds
        fs.utimesSync(target, seconds, seconds)
      }
      try {
        assert.equal(reconcileVms(root).rebuilt, 0)
        assert.equal(repo.get('home')?.vm?.name, damaged ? previous : name)
        assert.equal(repo.get('legacy').vm.name, name)
        assert.equal(fs.readFileSync(file('home'), 'utf8'), raw)
        assert.equal(fs.readFileSync(copy, 'utf8'), alias)
        assert.equal(fs.existsSync(file('legacy')), false)
      } finally {
        fs.unlinkSync(copy)
      }
    }),
    {
      seed: 1930216,
      numRuns: 16,
      examples: [
        ['current', false, false],
        ['unreadable', true, true],
      ],
    },
  )
})

test('a competing file created during recovery is preserved without a stale mirror notification', async (t) => {
  const { root, file, repo, dir } = await fixture(t)
  repo.upsertFromVmJson({ id: 'race', note: 'old' })
  const destination = file('race')
  const write = fs.writeFileSync
  const bytes = '{"id":"race","note":"new"}'
  const notifications = []
  setVmWriteHook((file) => notifications.push(file))
  let inserted = false
  t.mock.method(fs, 'writeFileSync', (f, data, ...args) => {
    const result = write(f, data, ...args)
    if (!inserted && String(data).includes('"note": "old"')) {
      inserted = true
      write(destination, bytes)
    }
    return result
  })
  const result = reconcileVms(root)
  assert.equal(inserted, true)
  assert.equal(fs.readFileSync(destination, 'utf8'), bytes)
  assert.equal(result.rebuilt, 0)
  assert.deepEqual(notifications, [])
  assert.deepEqual(fs.readdirSync(dir), ['race.json'])
})

test('an unflushed clear prevents startup reconcile from restoring the previous active pointer', async (t) => {
  const { root, file, repo } = await fixture(t)
  fs.writeFileSync(file('one'), JSON.stringify({ id: 'one', status: 'running' }))
  setActiveVm(root, 'one')
  initVmDbSync(root, { watch: false })
  await flushVmDbSyncAsync()
  assert.equal(repo.getActiveVmId(), 'one')
  clearActiveVmFromDb()
  clearActiveVm(root)
  const result = reconcileVms(root)
  await flushVmDbSyncAsync()
  assert.equal(result.active, null)
  assert.equal(fs.existsSync(file('active')), false)
  assert.equal(repo.getActiveVmId(), null)
})

test('PostgreSQL startup writes bounded batches, preserves existing creation time and isolates a failed row', async (t) => {
  const { root, file, repo } = await fixture(t)
  const original = '2001-02-03T04:05:06.000Z'
  const rows = Array.from({ length: 207 }, (_, i) => ({
    id: 'slot-' + i,
    name: 'item-' + i,
    status: i % 2 ? 'running' : 'stopped',
    schedulable: i % 3 !== 0,
    platform: 'openai',
    family: 'codex',
    codex: { email: 'user-' + i + '@example.test', access_token: 'synthetic-only' },
    note: '测试, "quoted" / ' + i,
    created_at: '2026-01-01T00:00:00.000Z',
    prompt_mask_override: 'off',
  }))
  repo.upsertFromVmJson({ id: rows[0].id, created_at: original }, { mtimeMs: 1 })
  const mirror = (rows) => {
    for (const vm of rows) fs.writeFileSync(file(vm.id), JSON.stringify(vm))
  }
  const batches = []
  let inject = false
  const prepare = repo.db.prepare.bind(repo.db)
  t.mock.method(repo.db, 'prepare', (sql) => {
    const statement = prepare(sql)
    if (!/INSERT INTO vms\b/i.test(sql) || !/UNNEST/i.test(sql)) return statement
    return {
      run(...params) {
        batches.push(params[0].length)
        assert.ok(params.every((column) => column.length === params[0].length))
        if (inject) throw new Error('fixture batch failure')
        return statement.run(...params)
      },
    }
  })
  mirror(rows)
  assert.equal(reconcileVms(root).upserted, rows.length)
  assert.deepEqual(batches, [100, 100, 7])
  const saved = repo.list()
  assert.equal(saved.length, rows.length)
  for (const item of saved) {
    const seed = rows[Number(item.id.split('-')[1])]
    assert.equal(item.vm.note, seed.note)
    assert.equal(item.vm.codex.access_token, undefined)
    assert.equal(item.vm.codex.has_access, true)
    assert.equal(item.vm.status, seed.status)
    assert.equal(item.schedulable, seed.schedulable)
    assert.equal(item.created_at, item.id === rows[0].id ? original : seed.created_at)
    if (Object.hasOwn(item, 'prompt_mask_override')) assert.equal(item.prompt_mask_override, 'off')
  }
  inject = true
  batches.length = 0
  mirror([
    { id: 'extra-a', name: 'new' },
    { id: 'extra-b', name: 'sibling' },
    { id: 'extra-bad', name: 'fault' },
  ])
  const upsert = VmsRepo.prototype.upsertFromVmJson
  t.mock.method(VmsRepo.prototype, 'upsertFromVmJson', function (vm, ...args) {
    if (vm.id === 'extra-bad') throw new Error('fixture row failure')
    return upsert.call(this, vm, ...args)
  })
  t.mock.method(console, 'warn', () => {})
  assert.equal(reconcileVms(root).upserted, 2)
  assert.deepEqual(batches, [3])
  assert.equal(repo.get('extra-bad'), null)
  assert.equal(repo.get('extra-a').vm.name, 'new')
  assert.equal(repo.get('extra-b').vm.name, 'sibling')
})

test('unreadable file or mirror data is not evidence that a pool member disappeared', async (t) => {
  const { root, file, repo } = await fixture(t)
  const pools = new VmPoolsRepo(repo.db)
  const pool = pools.insert({ name: 'recovery' })
  t.mock.method(console, 'warn', () => {})
  const ids = ['file-only', 'mirror-only', 'missing-id', 'mismatch', 'valid']
  fs.writeFileSync(file(ids[0]), '{"unfinished":')
  repo.db.prepare('INSERT INTO vms(id, vm_json) VALUES (?, ?)').run(ids[1], '{')
  fs.writeFileSync(file(ids[2]), '{}')
  fs.writeFileSync(file(ids[3]), '{"id":"other"}')
  fs.writeFileSync(file(ids[4]), JSON.stringify({ id: ids[4] }))
  fc.assert(
    fc.property(fc.subarray(ids), (keep) => {
      pools.setMembers(pool.id, [...keep, 'gone'])
      assert.deepEqual(reconcileVms(root).pruned_pool_members, ['gone'])
      assert.deepEqual(pools.get(pool.id).vm_ids.sort(), [...keep].sort())
      assert.deepEqual(reconcileVms(root).pruned_pool_members, [])
      assert.equal(fs.readFileSync(file(ids[0]), 'utf8'), '{"unfinished":')
      assert.equal(fs.existsSync(file(ids[1])), false)
    }),
    { seed: 18325, numRuns: 12, examples: [[ids], [[]]] },
  )
})

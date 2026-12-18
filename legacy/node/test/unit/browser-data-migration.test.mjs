import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openTestConnections } from '../lib/pg-test-db.mjs'
import fc from 'fast-check'
import { SettingsRepo } from '../../src/lib/db/repos/settings-repo.mjs'
import { migrateBrowserData, SHARD_BROWSER_MIGRATION_SETTING } from '../../src/lib/browser/browser-data-migration.mjs'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-shard-migration-'))
  const projectRoot = path.join(root, 'project')
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(projectRoot)
  fs.mkdirSync(dataDir)
  const settings = new Map()
  const settingsRepo = { get: (key) => settings.get(key), set: (key, value) => settings.set(key, value) }
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep))
    fs.rmSync(root, { recursive: true })
  })
  const put = (relative, value = 'keep') => {
    const file = path.join(root, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, value)
    return file
  }
  return { root, projectRoot, dataDir, settingsRepo, put }
}

test('only known slot web profiles and the old runtime are removed, once', (t) => {
  const f = fixture(t)
  const oldProfile = f.put('project/vms/slot-a/browser-profile/Default/Cookies', 'old-web')
  const oldRuntime = f.put('data/browser-runtime/cloakbrowser/chrome', 'old-binary')
  const preserved = [
    f.put('project/vms/slot-a/codex-credentials.json', 'oauth-keep'),
    f.put('project/vms/slot-a.json', 'vm-keep'),
    f.put('project/vms/unregistered/browser-profile/Default/Cookies', 'unknown-keep'),
    f.put('data/browser-runtime/shardbrowser/chrome', 'new-binary-keep'),
    f.put('data/backups/old-profile/Default/Cookies', 'backup-keep'),
  ]
  const original = preserved.map((file) => fs.readFileSync(file))
  const input = { ...f, vmIds: ['slot-a', 'slot-empty', 'slot-a'] }
  migrateBrowserData(input)
  assert.equal(fs.existsSync(oldProfile), false)
  assert.equal(fs.existsSync(oldRuntime), false)
  assert.equal(f.settingsRepo.get(SHARD_BROWSER_MIGRATION_SETTING), true)
  preserved.forEach((file, index) => assert.deepEqual(fs.readFileSync(file), original[index]))

  const shardProfile = f.put('project/vms/slot-a/browser-profile/Default/Cookies', 'new-shard-web')
  migrateBrowserData(input)
  assert.equal(fs.readFileSync(shardProfile, 'utf8'), 'new-shard-web')
})

test('invalid slot ids are rejected before any removal', (t) => {
  const f = fixture(t)
  const profile = f.put('project/vms/slot-a/browser-profile/Cookies')
  assert.throws(() => migrateBrowserData({ ...f, vmIds: ['slot-a', '../outside'] }), {
    code: 'browser_data_migration_failed',
    status: 503,
  })
  assert.equal(fs.existsSync(profile), true)
  assert.notEqual(f.settingsRepo.get(SHARD_BROWSER_MIGRATION_SETTING), true)
})

test('a failed removal stays pending and succeeds on the next explicit attempt', (t) => {
  const f = fixture(t)
  f.put('project/vms/slot-a/browser-profile/Cookies', 'old-web')
  const oldRuntime = f.put('data/browser-runtime/cloakbrowser/chrome', 'old-binary')
  const remove = fs.rmSync
  const failure = t.mock.method(fs, 'rmSync', (target, options) => {
    if (target === path.dirname(oldRuntime))
      throw Object.assign(new Error('private path must not leak'), { code: 'EACCES' })
    return remove(target, options)
  })
  assert.throws(
    () => migrateBrowserData({ ...f, vmIds: ['slot-a'] }),
    (error) => {
      assert.equal(error.code, 'browser_data_migration_failed')
      assert.equal(error.publicMessage, error.message)
      assert.equal(error.message.includes('private path'), false)
      return true
    },
  )
  assert.notEqual(f.settingsRepo.get(SHARD_BROWSER_MIGRATION_SETTING), true)
  assert.equal(fs.existsSync(oldRuntime), true)
  failure.mock.restore()
  migrateBrowserData({ ...f, vmIds: ['slot-a'] })
  assert.equal(f.settingsRepo.get(SHARD_BROWSER_MIGRATION_SETTING), true)
  assert.equal(fs.existsSync(oldRuntime), false)
})

test('a slot parent redirected outside the project is not traversed', (t) => {
  const f = fixture(t)
  const outside = f.put('outside/browser-profile/Cookies', 'unrelated-browser')
  fs.mkdirSync(path.join(f.projectRoot, 'vms'))
  const link = path.join(f.projectRoot, 'vms', 'slot-a')
  fs.symlinkSync(path.join(f.root, 'outside'), link, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => migrateBrowserData({ ...f, vmIds: ['slot-a'] }), { code: 'browser_data_migration_failed' })
  assert.equal(fs.readFileSync(outside, 'utf8'), 'unrelated-browser')
  assert.notEqual(f.settingsRepo.get(SHARD_BROWSER_MIGRATION_SETTING), true)
})

// The old 057 SQL transition is replayed with its original schema by
// test/history/sqlite-last.property.mjs. Current hosts persist completion on PG.
test('a fresh connection observes completion without removing new profiles or unrelated state', async (t) => {
  const f = fixture(t)
  const { db, writer } = await openTestConnections(t, 'browser_migration', { withWriter: true })
  const setup = new SettingsRepo(db)
  const reader = new SettingsRepo(writer)
  const key = SHARD_BROWSER_MIGRATION_SETTING
  const file = 'project/vms/slot-a/browser-profile/Default/Cookies'
  const check = fc.property(fc.string({ maxLength: 48 }), fc.boolean(), (value, repeat) => {
    setup.set(key, false)
    setup.set('unrelated', { value })
    const old = f.put(file, 'previous')
    const kept = f.put('project/vms/slot-a/codex-credentials.json', JSON.stringify({ value }))
    const vmIds = repeat ? ['slot-a', 'slot-a'] : ['slot-a']
    migrateBrowserData({ ...f, settingsRepo: setup, vmIds })
    assert.equal(fs.existsSync(old), false)
    assert.equal(reader.get(key), true)
    const current = f.put(file, value)
    migrateBrowserData({ ...f, settingsRepo: reader, vmIds })
    assert.equal(fs.readFileSync(current, 'utf8'), value)
    assert.equal(fs.readFileSync(kept, 'utf8'), JSON.stringify({ value }))
    assert.deepEqual(reader.get('unrelated'), { value })
  })
  fc.assert(check, { seed: 1930226, numRuns: 24 })
})

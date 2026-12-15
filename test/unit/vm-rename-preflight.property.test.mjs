import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import fc from 'fast-check'
import { preflightVmRename } from '../../src/lib/vm/vm-rename.mjs'

test('fork 7d2079884 accepts orphan mirror and pool rows but preserves occupied rename targets', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-preflight-'))
  const dir = path.join(root, 'vms')
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'source.json'), JSON.stringify({ id: 'source', status: 'stopped' }))
  const db = new DatabaseSync(':memory:')
  t.after(() => {
    db.close()
    fs.rmSync(root, { recursive: true })
  })
  db.exec(
    'CREATE TABLE vms(id text); CREATE TABLE vm_pool_members(vm_id text); CREATE TABLE slot_browser_profiles(vm_id text)',
  )
  fc.assert(
    fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom('none', 'record', 'home'),
      (mirror, membership, profile, disk) => {
        db.exec('DELETE FROM vms; DELETE FROM vm_pool_members; DELETE FROM slot_browser_profiles')
        if (mirror) db.exec("INSERT INTO vms VALUES ('dest')")
        if (membership) db.exec("INSERT INTO vm_pool_members VALUES ('dest')")
        if (profile) db.exec("INSERT INTO slot_browser_profiles VALUES ('dest')")
        const target = path.join(dir, disk === 'record' ? 'dest.json' : 'dest')
        if (disk === 'record') fs.writeFileSync(target, 'existing record')
        if (disk === 'home') fs.mkdirSync(target)
        try {
          const checked = preflightVmRename(root, 'source', 'dest', { proxyPool: { db } })
          assert.equal(checked.ok, !profile && disk === 'none')
          if (!checked.ok) assert.equal(checked.code, 'vm_id_taken')
          if (disk === 'record') assert.equal(fs.readFileSync(target, 'utf8'), 'existing record')
        } finally {
          if (disk === 'record') fs.unlinkSync(target)
          if (disk === 'home') fs.rmdirSync(target)
        }
      },
    ),
    {
      seed: 1263001,
      numRuns: 32,
      examples: [
        [true, false, false, 'none'],
        [false, true, false, 'none'],
      ],
    },
  )
})

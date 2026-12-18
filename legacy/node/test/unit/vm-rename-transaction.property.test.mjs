import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { renameVmId, renameVmIdAsync } from '../../src/lib/vm/vm-rename.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

function fixture(root, active) {
  const dir = path.join(root, 'vms')
  fs.mkdirSync(path.join(dir, 'source'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'source', 'marker.txt'), 'original')
  const source =
    '{ "id": "source", "status": "stopped", "name": "local", "runtime": { "stopped": true, "hostname": "old-address", "custom": 9 } }\n'
  const pointer = active ? '{ "active_vm": "source", "note": 1 }\n' : '{ "active_vm": "other" }\n'
  fs.writeFileSync(path.join(dir, 'source.json'), source)
  fs.writeFileSync(path.join(dir, 'active.json'), pointer, { mode: 0o600 })
  return { dir, source, pointer }
}

test('rename preserves file bytes on rollback and keeps the new ID after a committed cache failure', async (t) => {
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'rename_stages' })
  t.after(close)
  await pgPool.query(`CREATE FUNCTION reject_fixture_rename() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.id = 'fail' THEN RAISE EXCEPTION 'fixture write failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_fixture BEFORE UPDATE OF allowed_vms ON api_keys FOR EACH ROW EXECUTE FUNCTION reject_fixture_rename()`)
  const scenario = fc.constantFrom('success', 'database', 'cache', 'occupied')
  const examples = ['success', 'database', 'cache', 'occupied'].flatMap((stage) =>
    [true, false].map((native) => [stage, native, true]),
  )
  await fc.assert(
    fc.asyncProperty(scenario, fc.boolean(), fc.boolean(), async (stage, native, active) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-phases-'))
      try {
        db.exec('DELETE FROM slot_browser_profiles; DELETE FROM api_keys; DELETE FROM vms')
        const { dir, source, pointer } = fixture(root, active)
        const insert = db.prepare(
          'INSERT INTO slot_browser_profiles(vm_id,storage_state_enc,created_at,updated_at) VALUES (?,?,?,?)',
        )
        insert.run('source', 'keep-me', 't', 't')
        if (stage === 'occupied') insert.run('dest', 'other-profile', 't', 't')
        db.prepare('INSERT INTO api_keys(id,key,allowed_vms) VALUES (?,?,?)').run(
          stage === 'database' ? 'fail' : 'ok',
          'local',
          '["source"]',
        )
        let discarded = 0
        let notified = 0
        const options = {
          db,
          pgPool,
          discardContainer() {
            discarded++
            return { ok: true }
          },
          proxyPool: {
            db,
            adoptRenamedVmId() {
              notified++
              if (stage === 'cache') throw new Error('injected cache failure')
            },
          },
        }
        const result = await (native ? renameVmIdAsync : renameVmId)(root, 'source', 'dest', options)
        assert.equal(result.ok, stage === 'success')
        const committed = stage === 'success' || stage === 'cache'
        assert.equal(discarded, Number(stage !== 'occupied'))
        assert.equal(notified, Number(committed))
        const expectedId = committed ? 'dest' : 'source'
        assert.equal(
          db.prepare("SELECT vm_id FROM slot_browser_profiles WHERE storage_state_enc='keep-me'").get().vm_id,
          expectedId,
        )
        assert.deepEqual(JSON.parse(db.prepare('SELECT allowed_vms FROM api_keys').get().allowed_vms), [expectedId])
        assert.equal(fs.readFileSync(path.join(dir, expectedId, 'marker.txt'), 'utf8'), 'original')
        const contents = fs.readFileSync(path.join(dir, expectedId + '.json'), 'utf8')
        assert.equal(fs.existsSync(path.join(dir, (committed ? 'source' : 'dest') + '.json')), false)
        const activeBytes = fs.readFileSync(path.join(dir, 'active.json'), 'utf8')
        if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'active.json')).mode & 0o777, 0o600)
        if (committed) {
          assert.deepEqual(JSON.parse(contents).runtime, { stopped: true, custom: 9 })
          assert.equal(JSON.parse(activeBytes).active_vm, active ? 'dest' : 'other')
          if (stage === 'cache') assert.equal(result.code, 'vm_rename_committed')
        } else {
          assert.equal(contents, source)
          assert.equal(activeBytes, pointer)
          assert.equal(result.code, stage === 'occupied' ? 'vm_id_taken' : 'vm_rename_failed')
        }
      } finally {
        fs.rmSync(root, { recursive: true })
      }
    }),
    { seed: 1263004, numRuns: 8, examples },
  )
})

test('overlapping native renames cannot reuse a target while its reference transaction is outstanding', async (t) => {
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'rename_overlap' })
  t.after(close)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-overlap-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  const { dir } = fixture(root, true)
  let arrived, proceed
  const reached = new Promise((resolve) => {
    arrived = resolve
  })
  const gate = new Promise((resolve) => {
    proceed = resolve
  })
  const pool = {
    query: (...args) => pgPool.query(...args),
    async connect() {
      const client = await pgPool.connect()
      return {
        async query(sql, params) {
          if (sql === 'COMMIT') {
            arrived()
            await gate
          }
          return client.query(sql, params)
        },
        release: (error) => client.release(error),
      }
    },
  }
  const first = renameVmIdAsync(root, 'source', 'dest', { db, pgPool: pool })
  try {
    await Promise.race([
      reached,
      first.then(() => {
        throw new Error('rename returned before reaching COMMIT')
      }),
    ])
    const competing = await renameVmIdAsync(root, 'dest', 'third', { db, pgPool })
    assert.equal(competing.code, 'vm_busy')
  } finally {
    proceed()
    await first
  }
  assert.equal((await first).ok, true)
  assert.equal(fs.readFileSync(path.join(dir, 'dest', 'marker.txt'), 'utf8'), 'original')
  assert.equal(fs.existsSync(path.join(dir, 'third.json')), false)
})

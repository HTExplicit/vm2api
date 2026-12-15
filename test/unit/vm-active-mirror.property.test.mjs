import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import pg from 'pg'
import {
  clearActiveVmFromDb,
  flushVmDbSyncAsync,
  resetVmDbSyncState,
  setVmDbSyncPgPool,
  syncVmFile,
} from '../../src/lib/vm/vm-db-sync.mjs'

function fixture(t, query) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'active-mirror-'))
  const file = path.join(root, 'active.json')
  fs.writeFileSync(file, '{}')
  resetVmDbSyncState()
  setVmDbSyncPgPool({ query })
  t.after(async () => {
    try {
      await flushVmDbSyncAsync()
    } finally {
      setVmDbSyncPgPool(null)
      resetVmDbSyncState()
      fs.rmSync(root, { recursive: true })
    }
  })
  return (id) => {
    if (id == null) assert.equal(clearActiveVmFromDb(), true)
    else assert.equal(syncVmFile(file, { active_vm: id }), true)
  }
}

const change = fc.constantFrom('a', 'b', 'c', null)

test('the last active selection wins across pending writes, clear and same-id reactivation', async (t) => {
  const writes = []
  let persisted
  const select = fixture(t, async (sql, [key, value]) => {
    assert.equal(key, 'active_vm')
    assert.match(sql, /INSERT INTO settings|DELETE FROM settings/)
    persisted = value == null ? null : JSON.parse(value)
    writes.push(persisted)
    return { rowCount: 1 }
  })
  await fc.assert(
    fc.asyncProperty(fc.array(change, { minLength: 1, maxLength: 40 }), async (actions) => {
      resetVmDbSyncState()
      select('a')
      await flushVmDbSyncAsync()
      writes.length = 0
      actions.forEach(select)
      await flushVmDbSyncAsync()
      assert.equal(persisted, actions.at(-1))
      assert.ok(writes.length <= 1)
      if (actions.at(-1) === 'a') assert.equal(writes.length, 0)
    }),
    {
      seed: 301301,
      numRuns: 140,
      examples: [[['b', 'a']], [[null, 'c']], [[null, null, null]], [['a', 'b', null, 'a']]],
    },
  )
})

test('an in-flight selection cannot erase a newer selection or clear on completion or rejection', async (t) => {
  let persisted, enter, release, fault
  const select = fixture(t, async (_sql, [, value]) => {
    const next = value == null ? null : JSON.parse(value)
    if (enter) {
      enter.resolve()
      enter = null
      await release.promise
      if (fault === 'before') throw new Error('before commit')
      persisted = next
      if (fault === 'after') throw new Error('reply lost')
    } else persisted = next
    return { rowCount: 1 }
  })
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('before', 'after', 'none'),
      fc.array(change, { minLength: 1, maxLength: 8 }),
      async (fail, actions) => {
        resetVmDbSyncState()
        select('a')
        await flushVmDbSyncAsync()
        fault = fail
        enter = Promise.withResolvers()
        const started = enter.promise
        release = Promise.withResolvers()
        select('b')
        const pending = flushVmDbSyncAsync()
        await Promise.race([started, pending.then(() => assert.fail('missing SQL'))])
        actions.forEach(select)
        release.resolve()
        if (fail === 'none') await pending
        else await assert.rejects(pending, /before commit|reply lost/)
        await flushVmDbSyncAsync()
        assert.equal(persisted, actions.at(-1))
      },
    ),
    {
      seed: 301302,
      numRuns: 85,
      examples: [
        ['none', ['a']],
        ['after', [null]],
        ['before', [null, 'b']],
        ['after', ['a']],
      ],
    },
  )
})

test('a lost clear reply is retried, and the same active id can be selected afterwards', async (t) => {
  let persisted,
    deletes = 0
  const select = fixture(t, async (_sql, [, value]) => {
    if (value == null && ++deletes === 1) throw new Error('clear interrupted')
    persisted = value == null ? null : JSON.parse(value)
  })
  select('a')
  await flushVmDbSyncAsync()
  select(null)
  await assert.rejects(flushVmDbSyncAsync(), /clear interrupted/)
  await flushVmDbSyncAsync()
  assert.equal(persisted, null)
  assert.equal(deletes, 2)
  select('a')
  await flushVmDbSyncAsync()
  assert.equal(persisted, 'a')
})

test('PostgreSQL active pointer matches the final operation over alternating bursts', {
  skip: !process.env.VM2API_TEST_PG_URL,
}, async (t) => {
  const client = new pg.Client({ connectionString: process.env.VM2API_TEST_PG_URL })
  await client.connect()
  await client.query(
    'CREATE TEMP TABLE settings (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz NOT NULL)',
  )
  let writes = 0
  const select = fixture(t, async (sql, params) => {
    writes++
    return client.query(sql, params)
  })
  t.after(() => client.end())
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.array(change, { minLength: 1, maxLength: 12 }), { minLength: 1, maxLength: 6 }),
      async (bursts) => {
        for (const actions of bursts) {
          writes = 0
          actions.forEach(select)
          await flushVmDbSyncAsync()
          const { rows } = await client.query("SELECT value FROM pg_temp.settings WHERE key = 'active_vm'")
          assert.equal(rows.length ? JSON.parse(rows[0].value) : null, actions.at(-1))
          assert.ok(writes <= 1)
        }
      },
    ),
    { seed: 301303, numRuns: 28, examples: [[[['a'], ['b', 'a']]], [[[null, 'c'], [null], ['a']]]] },
  )
})

test('active writes validate a supplied pointer without collecting unused modification times', async (t) => {
  const ids = []
  const select = fixture(t, async (_sql, [, value]) => {
    ids.push(JSON.parse(value))
    return { rowCount: 1 }
  })
  const stat = fs.statSync
  let statCount = 0
  t.mock.method(fs, 'statSync', (file, ...options) => {
    if (path.basename(file) === 'active.json') statCount++
    return stat(file, ...options)
  })
  for (let i = 0; i < 128; i++) select('slot-' + i)
  await flushVmDbSyncAsync()
  assert.deepEqual(ids, ['slot-127'])
  assert.equal(statCount, 0)
  t.mock.method(console, 'warn', () => {})
  const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'absent-active-')), 'active.json')
  t.after(() => fs.rmdirSync(path.dirname(missing)))
  assert.equal(syncVmFile(missing, { active_vm: 'missing' }), false)
  await flushVmDbSyncAsync()
  assert.deepEqual(ids, ['slot-127'])
})

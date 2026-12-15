import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setImmediate as settled } from 'node:timers/promises'
import fc from 'fast-check'
import { runBoundedShutdownPhase } from '../../src/lib/http/graceful-shutdown.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'
import {
  flushVmDbSyncAsync as flush,
  reconcileVms,
  removeVmFromDb,
  resetVmDbSyncState,
  setVmDbSyncPgPool,
  startVmWatch,
  stopVmWatch,
  syncVmFile,
} from '../../src/lib/vm/vm-db-sync.mjs'

function fixture(t, query) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-queue-'))
  const dir = path.join(root, 'vms')
  fs.mkdirSync(dir)
  const file = path.join(dir, 'slot.json')
  fs.writeFileSync(file, JSON.stringify({ id: 'slot', name: 'before' }))
  resetVmDbSyncState()
  setVmDbSyncPgPool({ query })
  t.after(() => {
    stopVmWatch()
    setVmDbSyncPgPool(null)
    resetVmDbSyncState()
    fs.rmSync(root, { recursive: true })
  })
  const put = (id, name) => assert.equal(syncVmFile(file, { id, name }), true)
  return { root, dir, file, put }
}

function watch(t, root) {
  let onFile
  t.mock.method(fs, 'watch', (_dir, callback) => {
    onFile = callback
    return { close() {} }
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.equal(startVmWatch(root), true)
  return (name = 'slot.json') => {
    onFile('change', name)
    t.mock.timers.tick(500)
  }
}

test('a lone failed upsert retries after backoff without another write or manual flush', async (t) => {
  const writes = []
  let fail = true
  const { put } = fixture(t, async (_sql, [ids]) => {
    writes.push(ids)
    if (fail) throw new Error('transient failure')
    return { rowCount: ids.length }
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  put('only', 'value')
  await assert.rejects(flush(), /transient failure/)
  fail = false
  t.mock.timers.tick(999)
  await settled()
  assert.equal(writes.length, 1)
  t.mock.timers.tick(1)
  await settled()
  assert.deepEqual(writes, [['only'], ['only']])
  t.mock.timers.tick(60_000)
  await settled()
  assert.equal(writes.length, 2)
})

test('an older watch notification cannot resurrect a removed slot or overwrite a later edit', async (t) => {
  let gate, value
  const { root, file, put } = fixture(t, async (sql, params) => {
    if (/SELECT id, file_mtime_ms/.test(sql)) {
      await gate.promise
      return { rows: [] }
    }
    if (/INSERT INTO vms/.test(sql)) {
      const row = JSON.parse(params[15][0])
      if (row.name === 'before') await gate.promise
      value = row.name
    } else if (/DELETE FROM vms/.test(sql)) value = null
    return { rowCount: 1 }
  })
  const changed = watch(t, root)
  await fc.assert(
    fc.asyncProperty(fc.option(fc.nat()), async (replacement) => {
      resetVmDbSyncState()
      gate = Promise.withResolvers()
      value = 'old'
      const snapshot = JSON.stringify({ id: 'slot', name: 'before' })
      fs.writeFileSync(file, snapshot)
      changed()
      await settled()
      const expected = replacement == null ? null : 'new-' + replacement
      if (expected == null) {
        fs.unlinkSync(file)
        assert.equal(removeVmFromDb('slot'), true)
      } else {
        fs.writeFileSync(file, JSON.stringify({ id: 'slot', name: expected }))
        put('slot', expected)
      }
      await settled()
      gate.resolve()
      await settled()
      await flush()
      assert.equal(value, expected)
    }),
    { seed: 18311, numRuns: 22, examples: [[null], [12]] },
  )
})

test('watch writes compare mtimes in the same PostgreSQL statement and respect newer database rows', async (t) => {
  const { pgPool, close } = await openTestDatabase({ prefix: 'watched_slot' })
  t.after(close)
  let calls = 0
  const { root, file } = fixture(t, (sql, args) => {
    calls++
    return pgPool.query(sql, args)
  })
  const changed = watch(t, root)
  const lookup = async () => (await pgPool.query("SELECT name FROM vms WHERE id='slot'")).rows[0].name
  for (const skew of [0, 1000, -1000]) {
    resetVmDbSyncState()
    const mtime = Math.floor(fs.statSync(file).mtimeMs)
    await pgPool.query(
      "INSERT INTO vms(id,name,vm_json,file_mtime_ms) VALUES ('slot','remote','{}',$1) " +
        'ON CONFLICT(id) DO UPDATE SET name = EXCLUDED.name, file_mtime_ms = EXCLUDED.file_mtime_ms',
      [mtime + skew],
    )
    calls = 0
    changed()
    await flush()
    assert.equal(await lookup(), skew < 0 ? 'before' : 'remote')
    assert.equal(calls, 1)
  }
})

test('a later copy cannot replace a queued canonical mirror, including on an unnamed watch event', async (t) => {
  const rows = new Map()
  const { root, dir, file } = fixture(t, async (_sql, [ids, names]) => {
    for (const [i, id] of ids.entries()) rows.set(id, names[i])
    return { rowCount: ids.length }
  })
  const changed = watch(t, root)
  const alias = path.join(dir, 'copy.json')
  const legacy = path.join(dir, 'legacy.json')
  await fc.assert(
    fc.asyncProperty(fc.uuid(), fc.constantFrom('direct', 'named', 'all'), async (name, source) => {
      resetVmDbSyncState()
      rows.clear()
      fs.writeFileSync(file, JSON.stringify({ id: 'slot', name }))
      fs.writeFileSync(alias, JSON.stringify({ id: 'slot', name: 'copy' }))
      fs.writeFileSync(legacy, JSON.stringify({ id: 'old', name: 'legacy' }))
      const later = Math.floor(fs.statSync(file).mtimeMs / 1000) + 10
      fs.utimesSync(alias, later, later)
      assert.equal(syncVmFile(file), true)
      if (source === 'direct') {
        syncVmFile(alias)
        assert.equal(syncVmFile(legacy), true)
      } else if (source === 'named') {
        changed('copy.json')
        changed('legacy.json')
      } else changed(null)
      await flush()
      assert.deepEqual(
        rows,
        new Map([
          ['slot', name],
          ['old', 'legacy'],
        ]),
      )
    }),
    {
      seed: 1930215,
      numRuns: 18,
      examples: [
        ['original', 'named'],
        ['original', 'all'],
        ['original', 'direct'],
      ],
    },
  )
})

test('a failed chunk retries only unacknowledged snapshots, including a lost reply', async (t) => {
  const database = new Map()
  const attempts = []
  let fault
  const { put } = fixture(t, async (_sql, [ids, names]) => {
    attempts.push(ids)
    if (ids.includes('slot-100') && fault === 'before') throw new Error('interrupted')
    ids.forEach((id, i) => database.set(id, names[i]))
    if (ids.includes('slot-100') && fault === 'after') throw new Error('interrupted')
    return { rowCount: ids.length }
  })
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 101, max: 228 }), fc.constantFrom('before', 'after'), async (n, mode) => {
      resetVmDbSyncState()
      attempts.length = 0
      database.clear()
      fault = mode
      for (let i = 0; i < n; i++) put('slot-' + i, 'v1')
      await assert.rejects(flush(), /interrupted/)
      fault = null
      put('slot-100', 'v2')
      await flush()
      assert.equal(database.size, n)
      assert.equal(database.get('slot-100'), 'v2')
      assert.equal(attempts.filter((ids) => ids.includes('slot-0')).length, 1)
      assert.ok(attempts.every((ids) => ids.length <= 100))
    }),
    {
      seed: 18312,
      numRuns: 10,
      examples: [
        [101, 'before'],
        [201, 'after'],
      ],
    },
  )
})

test('one rejected row does not block valid neighbors and can be superseded after repair', async (t) => {
  const { pgPool, close } = await openTestDatabase({ prefix: 'isolated_slot' })
  t.after(close)
  const { put } = fixture(t, (sql, args) => pgPool.query(sql, args))
  await pgPool.query("ALTER TABLE vms ADD CONSTRAINT fixture_names CHECK (name <> 'invalid')")
  const names = async () => (await pgPool.query('SELECT name FROM vms ORDER BY id')).rows.map((r) => r.name)
  put('a', 'one')
  put('b', 'invalid')
  put('c', 'three')
  await assert.rejects(flush(), { code: '23514' })
  assert.deepEqual(await names(), ['one', 'three'])
  put('b', 'two')
  const result = await flush()
  assert.equal(result.upserted, 1)
  assert.deepEqual(await names(), ['one', 'two', 'three'])
})

test('PostgreSQL deletes only requested keys in bounded batches and a later recreation wins', async (t) => {
  const { pgPool, close } = await openTestDatabase({ prefix: 'delete_slot' })
  t.after(close)
  const deletes = []
  const { put } = fixture(t, (sql, args) => {
    if (/DELETE FROM vms/.test(sql)) deletes.push([args[0]].flat())
    return pgPool.query(sql, args)
  })
  const ids = Array.from({ length: 205 }, (_, i) => 'slot-' + i)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: ids.length }), async (n) => {
      resetVmDbSyncState()
      deletes.length = 0
      for (const key of ids) put(key, 'old')
      await flush()
      for (const key of ids.slice(0, n)) removeVmFromDb(key)
      put(ids[0], 'restored')
      const result = await flush()
      const rows = (await pgPool.query('SELECT id, name FROM vms')).rows
      assert.deepEqual(
        new Map(rows.map(({ id, name }) => [id, name])),
        new Map([[ids[0], 'restored'], ...ids.slice(n).map((id) => [id, 'old'])]),
      )
      assert.equal(result.deleted, n - 1)
      assert.equal(deletes.length, Math.ceil((n - 1) / 100))
      assert.ok(deletes.every((keys) => keys.length <= 100))
    }),
    { seed: 18313, numRuns: 10, examples: [[1], [2], [101], [102], [205]] },
  )
})

test('queued, in-flight and failed deletions cannot be undone by a synchronous recovery pass', async (t) => {
  const { pgPool, close } = await openTestDatabase({ global: true, prefix: 'remove_recovery' })
  t.after(close)
  t.mock.method(console, 'warn', () => {})
  let gate, fail
  const { root, file } = fixture(t, async (sql, args) => {
    if (/DELETE FROM vms/.test(sql)) {
      if (gate) await gate.promise
      if (fail) throw new Error('offline')
    }
    return pgPool.query(sql, args)
  })
  fs.unlinkSync(file)
  for (const stage of ['queued', 'in-flight', 'rejected']) {
    await pgPool.query("INSERT INTO vms(id,name,vm_json) VALUES ('slot','stale',$1)", [JSON.stringify({ id: 'slot' })])
    gate = stage === 'in-flight' ? Promise.withResolvers() : null
    fail = stage === 'rejected'
    assert.equal(removeVmFromDb('slot'), true)
    const pending = flush()
    let observed
    try {
      if (gate) await settled()
      if (fail) await pending
      const result = reconcileVms(root)
      observed = [result.rebuilt, fs.existsSync(file)]
    } finally {
      gate?.resolve()
      fail = false
      await pending
      await flush()
    }
    assert.deepEqual(observed, [0, false], stage)
    assert.equal((await pgPool.query("SELECT id FROM vms WHERE id='slot'")).rowCount, 0)
  }
})

test('a later file creation is retained while an earlier deletion is being acknowledged', async (t) => {
  let row = 'old'
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const { root, file } = fixture(t, async (sql, args) => {
    if (/DELETE FROM vms/.test(sql)) {
      entered.resolve()
      await gate.promise
      row = null
    } else if (/INSERT INTO vms/.test(sql)) row = args[1][0]
    return { rowCount: 1, rows: [] }
  })
  const changed = watch(t, root)
  fs.unlinkSync(file)
  removeVmFromDb('slot')
  const pending = flush()
  await entered.promise
  fs.writeFileSync(file, JSON.stringify({ id: 'slot', name: 'recreated' }))
  changed()
  await settled()
  gate.resolve()
  await pending
  await flush()
  assert.equal(row, 'recreated')
})

test('deletion clears the old watch baseline without overwriting a protected PostgreSQL row', async (t) => {
  const { pgPool, close } = await openTestDatabase({ prefix: 'slot_recreation' })
  t.after(close)
  let entered, resume, writes, deletes
  const { root, file } = fixture(t, async (sql, args) => {
    if (/DELETE FROM vms/.test(sql)) {
      deletes++
      entered.resolve()
      if (resume) await resume.promise
    } else if (/INSERT INTO vms/.test(sql)) writes++
    return pgPool.query(sql, args)
  })
  const changed = watch(t, root)
  const stamp = 1_700_000_000
  const write = (name, time) => {
    fs.writeFileSync(file, JSON.stringify({ id: 'slot', name }))
    fs.utimesSync(file, time, time)
  }
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('queued', 'in-flight', 'completed'),
      fc.constantFrom(stamp, stamp - 1, stamp + 1, 0),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      async (stage, time, named, restart, existing) => {
        stopVmWatch()
        resetVmDbSyncState()
        await pgPool.query("DELETE FROM vms WHERE id='slot'")
        if (existing) {
          await pgPool.query("INSERT INTO vms(id,name,vm_json,file_mtime_ms) VALUES ('slot','remote','{}',$1)", [
            stamp * 1000,
          ])
        }
        write('original', stamp)
        assert.equal(startVmWatch(root), true)
        deletes = writes = 0
        entered = Promise.withResolvers()
        resume = stage === 'in-flight' ? Promise.withResolvers() : null
        fs.unlinkSync(file)
        assert.equal(removeVmFromDb('slot'), true)
        const pending = flush()
        try {
          if (resume) await Promise.race([entered.promise, pending.then(() => assert.fail('missing delete'))])
          if (stage === 'completed') await pending
          if (restart && stage === 'completed') assert.equal(startVmWatch(root), true)
          write('recreated', time)
          if (restart && stage !== 'completed') assert.equal(startVmWatch(root), true)
          changed(named ? 'slot.json' : null)
        } finally {
          resume?.resolve()
          await pending
        }
        await flush()
        // A watch can cancel a queued delete. PostgreSQL still has the last
        // word on whether the observed file supersedes a surviving row.
        const protectedRow = existing && stage === 'queued' && time <= stamp
        const rows = (await pgPool.query("SELECT name FROM vms WHERE id='slot'")).rows
        assert.deepEqual(rows, [{ name: protectedRow ? 'remote' : 'recreated' }])
        assert.equal(deletes, Number(stage !== 'queued'))
        assert.equal(writes, 1)
      },
    ),
    {
      seed: 1930312,
      numRuns: 32,
      examples: [
        ['in-flight', stamp, true, false, true],
        ['queued', stamp - 1, false, true, true],
        ['completed', 0, true, true, false],
        ['in-flight', stamp, false, true, true],
        ['queued', stamp + 1, true, false, true],
      ],
    },
  )
})

test('a statement that fails after commit does not erase intervening updates, deletions or a new ID', async (t) => {
  let gate, entered, failure
  const stored = new Map()
  const { put } = fixture(t, async (sql, [ids, names]) => {
    const intent = entered
    if (intent) {
      entered = null
      intent.resolve()
      await gate.promise
      if (failure === 'before') throw new Error('interrupted')
    }
    if (/DELETE FROM vms/.test(sql)) {
      for (const id of [ids].flat()) stored.delete(id)
    } else ids.forEach((id, i) => stored.set(id, names[i]))
    if (intent && failure === 'after') throw new Error('interrupted')
    return { rowCount: [ids].flat().length }
  })
  const change = fc.tuple(fc.constantFrom('a', 'b', 'c'), fc.option(fc.nat()))
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('before', 'after', 'none'),
      fc.array(change, { minLength: 1, maxLength: 18 }),
      async (fault, actions) => {
        resetVmDbSyncState()
        stored.clear()
        const expected = new Map([
          ['a', 'original'],
          ['b', 'original'],
        ])
        failure = fault
        gate = Promise.withResolvers()
        entered = Promise.withResolvers()
        const started = entered.promise
        put('a', 'original')
        put('b', 'original')
        const pending = flush()
        await Promise.race([started, pending.then(() => assert.fail('no write'))])
        for (const [id, value] of actions) {
          if (value === null) {
            removeVmFromDb(id)
            expected.delete(id)
          } else {
            put(id, String(value))
            expected.set(id, String(value))
          }
        }
        gate.resolve()
        if (failure === 'none') await pending
        else await assert.rejects(pending, /interrupted/)
        await flush()
        assert.deepEqual(stored, expected)
      },
    ),
    {
      seed: 18315,
      numRuns: 72,
      examples: [
        [
          'after',
          [
            ['a', null],
            ['b', 1],
            ['c', 2],
          ],
        ],
      ],
    },
  )
})

test('a rejected slot write cannot publish a dangling active pointer, even during automatic retry', async (t) => {
  const events = []
  let reject = true
  const { dir, put } = fixture(t, async (sql) => {
    if (/INSERT INTO vms/.test(sql)) {
      if (reject) throw new Error('not committed')
      events.push('slot')
    }
    if (/INSERT INTO settings/.test(sql)) events.push('select')
    return { rowCount: 1 }
  })
  const file = path.join(dir, 'active.json')
  fs.writeFileSync(file, JSON.stringify({ active_vm: 'slot' }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  put('slot', 'new')
  syncVmFile(file)
  await assert.rejects(flush(), /not committed/)
  assert.deepEqual(events, [])
  reject = false
  t.mock.timers.tick(1000)
  await settled()
  assert.deepEqual(events, ['slot', 'select'])
})

test('the bounded shutdown drain awaits pending writes even after the watch timer stops', async (t) => {
  const started = Promise.withResolvers()
  const response = Promise.withResolvers()
  let committed = false
  const { put } = fixture(t, async () => {
    started.resolve()
    await response.promise
    committed = true
    return { rowCount: 1 }
  })
  put('closing', 'last')
  stopVmWatch()
  const drain = runBoundedShutdownPhase([{ name: 'vm-db-sync', fn: flush }], { timeoutMs: 2000 })
  let finished = false
  drain.then(() => {
    finished = true
  })
  await started.promise
  await settled()
  assert.equal(finished, false)
  response.resolve()
  assert.deepEqual(await drain, [{ name: 'vm-db-sync', status: 'ok' }])
  assert.equal(committed, true)
})

test('a connection-wide failure is tried once per drain, never once per row', async (t) => {
  let error, calls
  const { put } = fixture(t, async () => {
    calls++
    if (error) throw error
    return { rowCount: 0 }
  })
  for (const reason of [
    new TypeError('transport unavailable'),
    Object.assign(new Error('offline'), { code: '08006' }),
  ]) {
    resetVmDbSyncState()
    error = reason
    calls = 0
    for (let i = 0; i < 145; i++) put('slot-' + i, 'kept')
    await assert.rejects(flush(), (err) => err === reason)
    assert.equal(calls, 1)
    error = null
    await flush()
    assert.equal(calls, 3)
  }
})

test('restarting the file watch does not strand a rejected write waiting for backoff', async (t) => {
  let attempts = 0
  const { root, put } = fixture(t, async () => {
    if (++attempts === 1) throw new Error('injected failure')
    return { rowCount: 1 }
  })
  watch(t, root)
  put('only', 'value')
  await assert.rejects(flush(), /injected failure/)
  assert.equal(startVmWatch(root), true)
  t.mock.timers.tick(1000)
  await settled()
  assert.equal(attempts, 2)
})

test('a full watch pass ignores side files and observes active changes at an identical timestamp', async (t) => {
  const events = []
  const { root, dir, file } = fixture(t, async (sql, args) => {
    if (/INSERT INTO settings/.test(sql)) events.push(JSON.parse(args[1]))
    else if (/INSERT INTO vms/.test(sql)) events.push(...args[0])
    else assert.fail('an independent watch SELECT can race the ordered writes')
    return { rowCount: 1 }
  })
  const changed = watch(t, root)
  // The initial inventory was reconciled before the watcher started.
  // A delayed creation event is a no-op. A subsequent edit is observable.
  changed(null)
  await flush()
  assert.deepEqual(events, [])
  const edited = Math.ceil(fs.statSync(file).mtimeMs) + 1000
  fs.writeFileSync(file, JSON.stringify({ id: 'slot', name: 'edited' }))
  fs.utimesSync(file, edited / 1000, edited / 1000)
  for (const side of ['.slot.json', 'slot-chat.json', 'active.json.tmp', 'import.json'])
    fs.writeFileSync(path.join(dir, side), '{"id":"ignore"}')
  const active = path.join(dir, 'active.json')
  for (const id of ['first', 'second', 'second', 'first']) {
    fs.writeFileSync(active, JSON.stringify({ active_vm: id }))
    fs.utimesSync(active, 100, 100)
    changed(null)
    await flush()
  }
  assert.deepEqual(events, ['slot', 'first', 'second', 'first'])
})

test('a local serialization error isolates its row even when a transport error of the same type would not', async (t) => {
  const saved = []
  const { file, put } = fixture(t, async (_sql, [ids]) => {
    saved.push(...ids)
    return { rowCount: ids.length }
  })
  put('a', 'valid')
  assert.equal(syncVmFile(file, { id: 'b', note: 1n }), true)
  put('c', 'valid')
  await assert.rejects(flush(), TypeError)
  assert.deepEqual(saved, ['a', 'c'])
  put('b', 'repaired')
  await flush()
  assert.deepEqual(saved, ['a', 'c', 'b'])
})

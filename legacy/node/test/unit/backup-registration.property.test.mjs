import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import fc from 'fast-check'
import { readFileDigest } from '../../src/lib/core/file-content.mjs'
import { BackupService } from '../../src/lib/admin/backup-service.mjs'

const digest = (data) => createHash('sha256').update(data).digest('hex')

function temporary(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-recovery-'))
  t.after(() => fs.rmSync(parent, { recursive: true }))
  return () => fs.mkdtempSync(path.join(parent, 'case-'))
}

function ledger(dir, mode, initial = [], observe = () => {}) {
  const service = new BackupService({ dataDir: dir, backupDir: dir })
  const known = new Set(initial)
  const rows = []
  const attempts = []
  const lookups = []
  const names = (requested) => {
    lookups.push(requested)
    return new Set(requested.filter((name) => known.has(name)))
  }
  const insert = (row) => {
    attempts.push(row)
    observe(row)
    rows.push(row)
    known.add(row.file_name)
  }
  service._repo = () =>
    mode === 'async'
      ? { archiveNamesAsync: async (list) => names(list), insertAsync: async (row) => insert(row) }
      : { archiveNames: names, insert }
  const run = (receipts) =>
    mode === 'async' ? service._registerOrphanArchivesAsync(receipts) : service._registerOrphanArchives(receipts)
  return { rows, attempts, lookups, run }
}

test('async archive registration yields to the event loop before recording each file digest', async (t) => {
  const directory = temporary(t)
  const original = fs.openSync
  let target
  let syncOpens = 0
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === target) syncOpens++
    return original(file, ...args)
  })
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 65537, max: 900000 }), fc.nat(255), async (size, byte) => {
      const dir = directory()
      target = path.join(dir, 'kin-backup-new.tar.gz')
      const data = Buffer.alloc(size, byte)
      fs.writeFileSync(target, data)
      syncOpens = 0
      let yielded = false
      const observed = []
      const db = ledger(dir, 'async', [], () => observed.push(yielded))
      const tick = turn().then(() => {
        yielded = true
      })
      await db.run([])
      await tick
      assert.deepEqual(observed, [true])
      assert.equal(syncOpens, 0)
      assert.equal(db.rows[0].sha256, digest(data))
      assert.equal(db.rows[0].size_bytes, data.length)
    }),
    { seed: 1251501, numRuns: 20 },
  )
})

test('a changing archive never receives a mixed ledger row and can be registered on the next pass', async (t) => {
  const directory = temporary(t)
  const original = fs.statSync
  let target, change
  t.mock.method(fs, 'statSync', (file, ...args) => {
    const result = original(file, ...args)
    if (file === target && change) {
      fs.appendFileSync(target, change)
      change = null
    }
    return result
  })
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('sync', 'async'),
      fc.uint8Array({ maxLength: 60 }),
      fc.uint8Array({ minLength: 1, maxLength: 24 }),
      async (mode, first, extra) => {
        const dir = directory()
        target = path.join(dir, 'kin-backup-raced.pgdump')
        fs.writeFileSync(target, first)
        fs.writeFileSync(path.join(dir, 'kin-backup-other.db.gz'), 'unrelated')
        const db = ledger(dir, mode)
        change = extra
        await db.run([])
        assert.equal(change, null)
        assert.deepEqual(
          db.attempts.map((row) => row.file_name),
          ['kin-backup-other.db.gz'],
        )
        await db.run([])
        await db.run([])
        assert.equal(db.rows.length, 2)
        const row = db.rows[1]
        assert.equal(row.file_path, target)
        assert.equal(row.sha256, digest(Buffer.concat([first, extra])))
        assert.equal(row.size_bytes, first.length + extra.length)
      },
    ),
    {
      seed: 1251502,
      numRuns: 36,
      examples: [
        ['sync', Buffer.from('a'), Buffer.from('b')],
        ['async', Buffer.alloc(0), Buffer.from('x')],
      ],
    },
  )
})

test('recovery retries unsuccessful receipts in order and never imports a committed name twice', async (t) => {
  const directory = temporary(t)
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.tuple(fc.nat(4), fc.boolean(), fc.boolean()), { maxLength: 24 }),
      fc.uniqueArray(fc.nat(4)),
      async (schedule, present) => {
        const dir = directory()
        const names = ['a.tar.gz', 'b.pgdump', 'c.db.gz', 'd.pg.ndjson.gz', 'e.tar.gz'].map((s) => 'kin-backup-' + s)
        for (const name of names) fs.writeFileSync(path.join(dir, name), name)
        fs.writeFileSync(path.join(dir, 'omitted.txt'), 'ignored')
        fs.mkdirSync(path.join(dir, 'kin-backup-directory.tar.gz'))
        const records = schedule.map(([i, exists, fail], j) =>
          Object.freeze({
            id: 'known-' + j,
            file_name: names[i],
            file_path: path.join(dir, exists ? names[i] : 'missing'),
            fail,
          }),
        )
        const initial = present.map((i) => names[i])
        const ordered = []
        const committed = new Set(initial)
        for (const [j, [i, exists, fail]] of schedule.entries()) {
          if (!exists || committed.has(names[i])) continue
          ordered.push(records[j])
          if (!fail) committed.add(names[i])
        }
        const remaining = names.filter((name) => !committed.has(name))
        for (const mode of ['sync', 'async']) {
          const db = ledger(dir, mode, initial, (row) => {
            if (row.fail) throw new Error('injected conflict')
          })
          await db.run(Object.freeze([null, {}, ...records]))
          assert.equal(db.lookups.length, 1)
          assert.deepEqual(db.attempts.slice(0, ordered.length), ordered)
          assert.ok(ordered.every((row, i) => row === db.attempts[i]))
          const imports = db.attempts.slice(ordered.length)
          assert.deepEqual(imports.map((r) => r.file_name).sort(), remaining)
          for (const row of imports) {
            assert.equal(row.kind, 'imported')
            assert.equal(row.status, 'ok')
            assert.equal(row.sha256, digest(row.file_name))
            assert.equal(row.size_bytes, Buffer.byteLength(row.file_name))
            assert.equal(row.created_at, fs.statSync(row.file_path).mtime.toISOString())
          }
          const count = db.attempts.length
          await db.run(records)
          assert.equal(db.attempts.length, count)
        }
      },
    ),
    {
      seed: 1251503,
      numRuns: 40,
      examples: [
        [
          [
            [0, true, true],
            [0, true, false],
            [0, true, false],
          ],
          [],
        ],
      ],
    },
  )
})

test('a directory failure still preserves known receipts before surfacing the listing error', async (t) => {
  const directory = temporary(t)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 9 }), async (n) => {
      const dir = directory()
      const file = path.join(dir, 'plain-file')
      fs.writeFileSync(file, 'fixture')
      const known = Array.from({ length: n }, (_, i) => ({ file_name: 'saved-' + i, file_path: file }))
      for (const mode of ['sync', 'async']) {
        const db = ledger(file, mode)
        await assert.rejects(async () => db.run(known), { code: 'ENOTDIR' })
        assert.deepEqual(db.rows, known)
        const missing = ledger(path.join(dir, 'absent'), mode)
        await missing.run(known)
        assert.deepEqual(missing.rows, known)
      }
    }),
    { seed: 1251504, numRuns: 12 },
  )
})

test('equal sizes do not make a changed archive version eligible', async (t) => {
  const directory = temporary(t)
  const original = fs.statSync
  let target, difference
  t.mock.method(fs, 'statSync', (file, ...args) => {
    const stat = original(file, ...args)
    if (file === target && difference && typeof stat.ino === 'bigint') {
      stat[difference] += 1n
      difference = null
    }
    return stat
  })
  const metadata = ['dev', 'ino', 'mtimeNs', 'ctimeNs']
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('sync', 'async'),
      fc.constantFrom(...metadata),
      fc.nat(255),
      async (mode, field, byte) => {
        const dir = directory()
        target = path.join(dir, 'kin-backup-replaced.pg.ndjson.gz')
        fs.writeFileSync(target, Buffer.alloc(1024, byte))
        const db = ledger(dir, mode)
        difference = field
        await db.run([])
        assert.equal(db.attempts.length, 0)
        await db.run([])
        assert.equal(db.rows.length, 1)
        assert.equal(db.rows[0].sha256, digest(Buffer.alloc(1024, byte)))
      },
    ),
    {
      seed: 1251505,
      numRuns: 20,
      examples: metadata.flatMap((field) => [
        ['sync', field, 0],
        ['async', field, 1],
      ]),
    },
  )
})

test('imported timestamps keep the ordinary filesystem Date at sub-millisecond boundaries', async (t) => {
  const directory = temporary(t)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 999 }), fc.integer({ min: 0, max: 999 }), async (millis, micros) => {
      const dir = directory()
      const file = path.join(dir, 'kin-backup-clock.pgdump')
      fs.writeFileSync(file, 'fixture')
      const timestamp = 1777777777 + millis / 1000 + micros / 1e6
      fs.utimesSync(file, timestamp, timestamp)
      const wanted = fs.statSync(file).mtime.toISOString()
      for (const mode of ['sync', 'async']) {
        const db = ledger(dir, mode)
        await db.run([])
        assert.equal(db.rows.length, 1)
        assert.equal(db.rows[0].created_at, wanted)
      }
    }),
    {
      seed: 1251506,
      numRuns: 20,
      examples: [
        [1, 750],
        [2, 240],
        [10, 500],
        [999, 999],
      ],
    },
  )
})

test('one burst of small recovery files yields regularly and never hashes stale buffer bytes', async (t) => {
  const directory = temporary(t)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 9, max: 36 }), fc.nat(255), async (count, byte) => {
      const dir = directory()
      const files = new Map()
      for (let i = 0; i < count; i++) {
        const file = path.join(dir, 'kin-backup-' + String(i).padStart(3, '0') + '.db.gz')
        const data = Buffer.alloc([65536, 0, 3, 4095, 1][i % 5], byte + i)
        fs.writeFileSync(file, data)
        files.set(file, digest(data))
      }
      const turns = new Map()
      let handle,
        tick = 0
      function countTurn() {
        tick++
        handle = setImmediate(countTurn)
      }
      const db = ledger(dir, 'async', [], () => turns.set(tick, 1 + (turns.get(tick) || 0)))
      handle = setImmediate(countTurn)
      try {
        await db.run([])
      } finally {
        clearImmediate(handle)
      }
      assert.ok(Math.max(...turns.values()) <= 8)
      assert.equal(db.rows.length, count)
      for (const row of db.rows) {
        assert.equal(row.sha256, files.get(row.file_path))
        files.delete(row.file_path)
      }
      assert.equal(files.size, 0)
    }),
    { seed: 1251531, numRuns: 22 },
  )
})

test('expected-size reads accept short chunks, stop on growth and always close the descriptor', (t) => {
  const pathFor = temporary(t)
  const file = path.join(pathFor(), 'data')
  const original = fs.readSync
  let limit, fd, total
  t.mock.method(fs, 'readSync', (handle, block, offset, length, pos) => {
    fd = handle
    const n = original(handle, block, offset, Math.min(length, limit), pos)
    total += n
    return n
  })
  fc.assert(
    fc.property(
      fc.uint8Array({ minLength: 2, maxLength: 800 }),
      fc.integer({ min: 1, max: 41 }),
      fc.nat(150),
      (data, chunk, delta) => {
        fs.writeFileSync(file, data)
        limit = chunk
        const scratch = Buffer.alloc(60, 0xf0)
        for (const expectedSize of [data.length, Math.max(0, data.length - delta - 1), data.length + delta + 1]) {
          total = 0
          fd = undefined
          const work = () => readFileDigest(file, { scratch, headBytes: 11, expectedSize })
          if (expectedSize === data.length) {
            const info = work()
            assert.equal(info.digest, digest(data))
            assert.deepEqual(info.head, Buffer.from(data.subarray(0, 11)))
          } else {
            assert.throws(work, /size changed/)
          }
          assert.ok(total <= expectedSize + chunk)
          assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' })
        }
      },
    ),
    { seed: 1251532, numRuns: 66, examples: [[new Uint8Array(80), 1, 21]] },
  )
})

test('a short, overlong or failed read cannot publish a digest, and a fresh pass recovers', async (t) => {
  const directory = temporary(t)
  const stat = fs.statSync
  const open = fs.promises.open
  let target, expected, fault
  t.mock.method(fs, 'statSync', (file, options) => {
    const result = stat(file, options)
    // Identical endpoint observations must not hide an unexpected EOF.
    if (file === target && fault && options?.bigint) result.size = BigInt(expected)
    return result
  })
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (file === target && fault === 'error') throw new Error('injected open failure')
    return open(file, ...args)
  })
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 65537, max: 150000 }),
      fc.nat(255),
      fc.constantFrom('short', 'long', 'error'),
      async (size, byte, issue) => {
        const dir = directory()
        target = path.join(dir, 'kin-backup-fault.pgdump')
        expected = size
        fault = issue
        const data = Buffer.alloc(size + (issue === 'short' ? -1 : issue === 'long' ? 1 : 0), byte)
        fs.writeFileSync(target, data)
        const db = ledger(dir, 'async')
        await db.run([])
        assert.equal(db.attempts.length, 0)
        fault = null
        await db.run([])
        assert.equal(db.rows.length, 1)
        assert.equal(db.rows[0].sha256, digest(data))
        assert.equal(db.rows[0].size_bytes, data.length)
      },
    ),
    {
      seed: 1251533,
      numRuns: 24,
      examples: [
        [65537, 0, 'short'],
        [65537, 1, 'long'],
        [65537, 2, 'error'],
      ],
    },
  )
})

test('interleaved archive reads survive short blocks and retire failed handles before reuse', async (t) => {
  const directory = temporary(t)
  const open = fs.promises.open
  const active = new Set()
  const owned = new Map()
  let limit, failing, openCount, closedCount
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await open(file, ...args)
    if (!String(file).endsWith('.pgdump')) return handle
    let reads = 0
    openCount++
    return {
      async read(buffer, offset, length, position) {
        assert.ok(!active.has(file), 'one pending read per file')
        assert.ok(!owned.has(buffer) || owned.get(buffer) === file)
        active.add(file)
        owned.set(buffer, file)
        try {
          await turn()
          if (++reads === 2 && file === failing) throw new Error('injected disk read error')
          return await handle.read(buffer, offset, Math.min(length, limit), position)
        } finally {
          active.delete(file)
        }
      },
      async close() {
        assert.ok(!active.has(file))
        await handle.close()
        closedCount++
      },
    }
  })
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 3500, max: 16000 }),
      fc.integer({ min: 65537, max: 190000 }),
      fc.nat(255),
      async (width, size, byte) => {
        limit = width
        openCount = closedCount = 0
        owned.clear()
        const inputs = [0, 1].map((i) => {
          const dir = directory()
          const file = path.join(dir, 'kin-backup-pair.pgdump')
          const bytes = Buffer.alloc(size - i + 1, byte + i)
          for (let j = 0; j < bytes.length; j += 1023) bytes[j] = j & 255
          fs.writeFileSync(file, bytes)
          return { db: ledger(dir, 'async'), file, hash: digest(bytes) }
        })
        failing = inputs[0].file
        await Promise.all(inputs.map((x) => x.db.run([])))
        assert.equal(openCount, 2)
        assert.equal(closedCount, 2)
        assert.equal(active.size, 0)
        assert.equal(inputs[0].db.attempts.length, 0)
        assert.equal(inputs[1].db.rows.length, 1)
        failing = null
        await Promise.all(inputs.map((x) => x.db.run([])))
        assert.equal(openCount, 3)
        assert.equal(closedCount, 3)
        for (const { db, hash } of inputs) {
          assert.equal(db.rows.length, 1)
          assert.equal(db.rows[0].sha256, hash)
        }
      },
    ),
    { seed: 1251535, numRuns: 28 },
  )
})

test('archive hashing consumes full blocks and the exact final suffix in file order', async (t) => {
  const directory = temporary(t)
  const chunk = 2 * 1024 * 1024
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 5 }),
      fc.integer({ min: -13, max: 13 }),
      fc.nat(255),
      async (blocks, tail, byte) => {
        const dir = directory()
        const data = Buffer.alloc(blocks * chunk + tail, byte)
        for (let i = 0; i < data.length; i += 8191) data[i] = (i >>> 13) & 255
        data[data.length - 1] ^= 0xff
        fs.writeFileSync(path.join(dir, 'kin-backup-parts.tar.gz'), data)
        const db = ledger(dir, 'async')
        await db.run([])
        assert.equal(db.rows.length, 1)
        assert.equal(db.rows[0].sha256, digest(data))
        assert.equal(db.rows[0].size_bytes, data.length)
      },
    ),
    {
      seed: 1251534,
      numRuns: 16,
      examples: [
        [1, -1, 63],
        [1, 0, 123],
        [2, 1, 241],
        [5, 1, 37],
      ],
    },
  )
})

test('rapidly completed reads cannot overwrite the bytes still being hashed', async (t) => {
  const directory = temporary(t)
  const open = fs.promises.open
  let target, data, width, closed
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (file !== target) return open(file, ...args)
    let offset = 0
    return {
      async read(buffer, at, length) {
        // A conforming reader can fill its destination before returning the promise.
        const n = Math.min(width, length, data.length - offset)
        data.copy(buffer, at, offset, offset + n)
        offset += n
        return { bytesRead: n, buffer }
      },
      async close() {
        closed++
      },
    }
  })
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 257, max: 4096 }), fc.nat(253), fc.nat(2048), async (chunk, byte, suffix) => {
      const dir = directory()
      target = path.join(dir, 'kin-backup-immediate.pgdump')
      width = chunk
      closed = 0
      data = Buffer.alloc(65537 + suffix, byte)
      for (let i = 0; i < data.length; i += width) data[i] = (byte + i / width) & 255
      fs.writeFileSync(target, data)
      const db = ledger(dir, 'async')
      await db.run([])
      assert.equal(closed, 1)
      assert.equal(db.rows.length, 1)
      assert.equal(db.rows[0].sha256, digest(data))
    }),
    { seed: 1251536, numRuns: 32, examples: [[257, 0, 0]] },
  )
})

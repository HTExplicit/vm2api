import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import fc from 'fast-check'
import {
  atomicWriteJson,
  readFileCached,
  setVmWriteHook,
  vmLockBusy,
  withVmLock,
  writeNewFile,
} from '../../src/lib/vm/vm-file.mjs'
import {
  migrateScheduleFields,
  migrateVmSchedule,
  repairSlotSmbios,
  repairVmProxyCliEnabled,
} from '../../src/lib/vm/vm-registry.mjs'

test('registry repairs update the listed filename once and preserve operator data and unrelated files', () => {
  const shape = fc.record({ bound: fc.boolean(), enabled: fc.boolean(), hasProfile: fc.boolean(), note: fc.string() })
  fc.assert(
    fc.property(fc.array(shape, { minLength: 1, maxLength: 6 }), (rows) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-registry-repair-'))
      const dir = path.join(root, 'vms')
      fs.mkdirSync(dir)
      try {
        fs.writeFileSync(path.join(dir, 'active.json'), '{"active_vm":"keep"}')
        fs.writeFileSync(path.join(dir, 'broken.json'), '{')
        const slots = rows.map((row, i) => {
          const id = 'current-' + i
          const file = path.join(dir, 'old-name-' + i + '.json')
          const smbios = { serial: 'serial-' + i, uuid: 'uuid-' + i }
          if (row.hasProfile) Object.assign(smbios, { manufacturer: 'M', product: 'P', family: 'F' })
          const vm = {
            id,
            note: row.note,
            machine: { memory: '4g', smbios },
            proxy: row.bound ? { host: '127.0.0.1', port: 1080 } : null,
            proxy_cli_enabled: row.enabled,
          }
          fs.writeFileSync(file, JSON.stringify(vm))
          return { row, vm, file }
        })
        assert.deepEqual(
          repairVmProxyCliEnabled(root),
          slots.filter((x) => x.row.bound !== x.row.enabled).map((x) => x.vm.id),
        )
        assert.deepEqual(
          repairSlotSmbios(root),
          slots.filter((x) => !x.row.hasProfile).map((x) => x.vm.id),
        )
        const first = slots.map(({ row, file, vm }) => {
          const bytes = fs.readFileSync(file, 'utf8')
          const updated = JSON.parse(bytes)
          assert.equal(updated.proxy_cli_enabled, row.bound)
          assert.deepEqual(
            [updated.id, updated.note, updated.proxy, updated.machine.memory],
            [vm.id, vm.note, vm.proxy, vm.machine.memory],
          )
          assert.equal(updated.machine.smbios.serial, vm.machine.smbios.serial)
          assert.equal(updated.machine.smbios.uuid, vm.machine.smbios.uuid)
          if (row.hasProfile) assert.deepEqual(updated.machine.smbios, vm.machine.smbios)
          assert.equal(fs.existsSync(path.join(dir, vm.id + '.json')), false)
          return bytes
        })
        assert.deepEqual(repairVmProxyCliEnabled(root), [])
        assert.deepEqual(repairSlotSmbios(root), [])
        assert.deepEqual(
          slots.map(({ file }) => fs.readFileSync(file, 'utf8')),
          first,
        )
        assert.equal(fs.readFileSync(path.join(dir, 'active.json'), 'utf8'), '{"active_vm":"keep"}')
        assert.equal(fs.readFileSync(path.join(dir, 'broken.json'), 'utf8'), '{')
      } finally {
        fs.rmSync(root, { recursive: true })
      }
    }),
    { seed: 1250735, numRuns: 30 },
  )
})

test('per-slot writers preserve FIFO, run independently across slots, and release the final queue entry', async (t) => {
  const keys = ['slot-queue-f0', 'slot-queue-f1', 'slot-queue-f2']
  const maps = new Set()
  const set = Map.prototype.set
  t.mock.method(Map.prototype, 'set', function (key, value) {
    if (keys.includes(key)) maps.add(this)
    return set.call(this, key, value)
  })
  const task = fc.record({ slot: fc.integer({ min: 0, max: 2 }), fails: fc.boolean() })
  await fc.assert(
    fc.asyncProperty(fc.array(task, { minLength: 1, maxLength: 24 }), async (tasks) => {
      const entered = keys.map(() => [])
      const active = new Set()
      const gate = Promise.withResolvers()
      const runs = tasks.map(({ slot, fails }, i) =>
        withVmLock(keys[slot], async () => {
          assert.ok(vmLockBusy(keys[slot]))
          assert.ok(!active.has(slot), 'two writers entered the same slot')
          active.add(slot)
          entered[slot].push(i)
          await gate.promise
          await setImmediate()
          active.delete(slot)
          if (fails) throw new Error('writer-' + i)
          return i
        }),
      )
      const finished = Promise.allSettled(runs)
      try {
        await setImmediate()
        for (const [slot, key] of keys.entries()) {
          const first = tasks.findIndex((op) => op.slot === slot)
          assert.equal(vmLockBusy(key), first >= 0)
          assert.deepEqual(entered[slot], first < 0 ? [] : [first])
        }
      } finally {
        gate.resolve()
      }
      const results = await finished
      assert.deepEqual(
        results.map((r) => (r.status === 'fulfilled' ? r.value : r.reason.message)),
        tasks.map((op, i) => (op.fails ? 'writer-' + i : i)),
      )
      for (const [slot, key] of keys.entries()) {
        assert.deepEqual(
          entered[slot],
          tasks.flatMap((op, i) => (op.slot === slot ? [i] : [])),
        )
        assert.equal(vmLockBusy(key), false)
        assert.ok(
          [...maps].every((map) => !map.has(key)),
          'drained lock remains retained: ' + key,
        )
      }
    }),
    { seed: 1250305, numRuns: 55 },
  )
})

test('an interrupted slot-file write preserves the previous bytes, cleans its staging file and can retry', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-atomic-property-'))
  t.after(() => {
    setVmWriteHook(null)
    fs.rmSync(root, { recursive: true })
  })
  const file = path.join(root, 'slot.json')
  const other = path.join(root, '.unrelated.tmp')
  fs.writeFileSync(other, 'keep')
  const write = fs.writeFileSync.bind(fs)
  const rename = fs.renameSync.bind(fs)
  let fault = null
  let notifications = 0
  setVmWriteHook(() => notifications++)
  t.mock.method(fs, 'writeFileSync', (target, bytes, options) => {
    if (fault === 'write') {
      write(target, Buffer.from(bytes).subarray(0, 3), options)
      throw Object.assign(new Error('simulated partial write'), { code: 'ENOSPC' })
    }
    return write(target, bytes, options)
  })
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (fault === 'rename' && to === file) throw Object.assign(new Error('simulated rename failure'), { code: 'EBUSY' })
    return rename(from, to)
  })
  fc.assert(
    fc.property(
      fc.string({ maxLength: 30 }),
      fc.string({ maxLength: 30 }),
      fc.constantFrom('write', 'rename'),
      fc.boolean(),
      (a, b, stage, durable) => {
        const old = JSON.stringify({ old: a }) + '\n'
        const next = { new: b }
        atomicWriteJson(file, old)
        const before = notifications
        assert.equal(readFileCached(file), old)
        fault = stage
        try {
          assert.throws(() => atomicWriteJson(file, next, { mode: 0o600, durable }), {
            code: stage === 'write' ? 'ENOSPC' : 'EBUSY',
          })
        } finally {
          fault = null
        }
        assert.equal(fs.readFileSync(file, 'utf8'), old)
        assert.equal(readFileCached(file), old)
        assert.equal(notifications, before)
        assert.deepEqual(fs.readdirSync(root).sort(), ['.unrelated.tmp', 'slot.json'])
        assert.equal(fs.readFileSync(other, 'utf8'), 'keep')
        assert.equal(atomicWriteJson(file, next, { mode: 0o600, durable }), true)
        assert.deepEqual(JSON.parse(readFileCached(file)), next)
        assert.equal(notifications, before + 1)
      },
    ),
    { seed: 1250306, numRuns: 25, examples: [['old', 'new', 'write', false]] },
  )
})

test('a replaced backup path survives failed and successful writes to the original descriptor', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-backup-owner-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  const write = fs.writeFileSync
  const fault = Object.assign(new Error('interrupted write'), { code: 'EIO' })
  let swap
  t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    const result = write(target, ...args)
    if (typeof target === 'number') swap()
    return result
  })
  fc.assert(
    fc.property(fc.uuid(), fc.boolean(), fc.boolean(), (data, fail, flush) => {
      const file = path.join(root, 'backup.json')
      const moved = file + '.moved'
      const other = 'next writer ' + data
      swap = () => {
        fs.renameSync(file, moved)
        write(file, other)
        if (fail) throw fault
      }
      try {
        assert.throws(
          () => writeNewFile(file, data, { mode: 0o600, flush }),
          fail ? (err) => err === fault : { code: 'ESTALE' },
        )
        assert.equal(fs.readFileSync(file, 'utf8'), other)
        assert.equal(fs.readFileSync(moved, 'utf8'), data)
      } finally {
        for (const f of [file, moved]) if (fs.existsSync(f)) fs.unlinkSync(f)
      }
    }),
    {
      seed: 1930221,
      numRuns: 20,
      examples: [
        ['initial', true, true],
        ['initial', false, false],
      ],
    },
  )
})

test('a replaced staging file is neither published nor cleaned up on behalf of its new owner', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-publish-owner-'))
  t.after(() => {
    setVmWriteHook(null)
    fs.rmSync(root, { recursive: true })
  })
  const link = fs.linkSync
  const fault = new Error('test guard fault')
  let notifications = 0
  let beforeCopy
  setVmWriteHook(() => notifications++)
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (!beforeCopy) return link(from, to)
    beforeCopy()
    throw Object.assign(new Error('test copy fallback'), { code: 'ENOTSUP' })
  })
  const action = fc.constantFrom('publish', 'reject', 'throw', 'fallback', 'edit')
  fc.assert(
    fc.property(fc.uuid(), action, fc.boolean(), (payload, step, exclusive) => {
      const dir = fs.mkdtempSync(path.join(root, 'item-'))
      const file = path.join(dir, 'slot.json')
      const other = 'other-' + payload
      if (step === 'fallback') exclusive = true
      if (!exclusive) fs.writeFileSync(file, 'previous')
      let staged
      function replaceStaged() {
        if (step !== 'edit') fs.renameSync(staged, staged + '.moved')
        fs.writeFileSync(staged, other)
      }
      beforeCopy = step === 'fallback' ? replaceStaged : null
      const publish = () =>
        atomicWriteJson(file, payload, {
          exclusive,
          beforePublish() {
            staged = path.join(
              dir,
              fs.readdirSync(dir).find((name) => name.endsWith('.tmp')),
            )
            if (!beforeCopy) replaceStaged()
            if (step === 'throw') throw fault
            return step !== 'reject'
          },
        })
      if (step === 'reject') assert.equal(publish(), false)
      else if (step === 'throw') assert.throws(publish, (err) => err === fault)
      else assert.throws(publish, { code: 'ESTALE' })
      assert.equal(fs.readFileSync(staged, 'utf8'), other)
      if (exclusive) assert.equal(fs.existsSync(file), false)
      else assert.equal(fs.readFileSync(file, 'utf8'), 'previous')
      assert.equal(notifications, 0)
    }),
    {
      seed: 1930222,
      numRuns: 32,
      examples: [
        ['ours', 'publish', false],
        ['ours', 'reject', true],
        ['ours', 'fallback', true],
      ],
    },
  )
})

test('a staging name collision leaves the other file intact', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-staging-collision-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  const file = path.join(root, 'slot.json')
  const temporary = path.join(root, '.slot.json.' + process.pid + '.01020304.tmp')
  fs.writeFileSync(file, 'previous')
  fs.writeFileSync(temporary, 'owned by another write')
  t.mock.method(crypto, 'randomBytes', () => Buffer.from([1, 2, 3, 4]))
  assert.equal(atomicWriteJson(file, 'updated'), true)
  assert.equal(fs.readFileSync(temporary, 'utf8'), 'owned by another write')
  assert.equal(fs.readFileSync(file, 'utf8'), 'updated')
  assert.deepEqual(fs.readdirSync(root).sort(), [path.basename(temporary), 'slot.json'])
})

test('durable writes flush file bytes before publication and notify the mirror for every published version', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-durable-property-'))
  t.after(() => {
    setVmWriteHook(null)
    fs.rmSync(root, { recursive: true })
  })
  const file = path.join(root, 'slot.json')
  const sync = fs.fsyncSync.bind(fs)
  const rename = fs.renameSync.bind(fs)
  let fault = ''
  const events = []
  t.mock.method(fs, 'fsyncSync', (fd) => {
    const step = fs.fstatSync(fd).isDirectory() ? 'directory' : 'file'
    events.push(step)
    if (fault === step) throw Object.assign(new Error(step + ' flush failed'), { code: 'EIO' })
    return sync(fd)
  })
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) events.push('publish')
    return rename(from, to)
  })
  setVmWriteHook((target, payload) => {
    assert.equal(target, file)
    events.push(['mirror', readFileCached(file), payload])
  })
  const stages = process.platform === 'win32' ? ['', 'file'] : ['', 'file', 'directory']
  fc.assert(
    fc.property(fc.string({ maxLength: 32 }), fc.constantFrom(...stages), (message, stage) => {
      const previous = 'previous\n'
      atomicWriteJson(file, previous)
      assert.equal(readFileCached(file), previous)
      events.length = 0
      fault = stage
      const next = { message }
      const write = () => atomicWriteJson(file, next, { mode: 0o600, durable: true })
      try {
        if (stage) assert.throws(write, { code: 'EIO' })
        else assert.equal(write(), true)
      } finally {
        fault = ''
      }
      if (stage === 'file') {
        assert.deepEqual(events, ['file'])
        assert.equal(readFileCached(file), previous)
      } else {
        const body = JSON.stringify(next, null, 2)
        const flushed = process.platform === 'win32' ? [] : ['directory']
        assert.deepEqual(events, ['file', 'publish', ...flushed, ['mirror', body, next]])
        assert.equal(readFileCached(file), body)
      }
      assert.deepEqual(fs.readdirSync(root), ['slot.json'])
    }),
    { seed: 1250307, numRuns: 18, examples: stages.map((stage) => ['音🙂', stage]) },
  )
})

const now = Date.parse('2026-03-01T00:00:00Z')
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-schedule-property-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  fs.mkdirSync(path.join(root, 'vms', 'slot', 'cli-home'), { recursive: true })
  return { root, file: path.join(root, 'vms', 'slot.json') }
}

test('a failed backup flush leaves the live legacy record intact and a retry makes a complete backup', (t) => {
  const { root, file } = fixture(t)
  const original = Buffer.from('{"id":"slot","schedulable":false,"schedule_manual":true,"note":"保留"}\r\n')
  fs.writeFileSync(file, original)
  const sync = t.mock.method(fs, 'fsyncSync', () => {
    throw Object.assign(new Error('backup flush failed'), { code: 'EIO' })
  })
  assert.throws(() => migrateScheduleFields(root), { code: 'EIO' })
  assert.deepEqual(fs.readFileSync(file), original)
  const backupRoot = path.join(root, 'backups')
  for (const dir of fs.readdirSync(backupRoot)) assert.deepEqual(fs.readdirSync(path.join(backupRoot, dir)), [])
  sync.mock.restore()
  assert.equal(migrateScheduleFields(root).length, 1)
  const completed = fs
    .readdirSync(backupRoot)
    .map((d) => path.join(backupRoot, d, 'slot.json'))
    .filter((f) => fs.existsSync(f))
  assert.equal(completed.length, 1)
  assert.deepEqual(fs.readFileSync(completed[0]), original)
})

test('schedule migration reads the original bytes once, backs up each run separately and leaves retries byte-identical', (t) => {
  const { root, file } = fixture(t)
  const readFile = fs.readFileSync.bind(fs)
  const publish = t.mock.method(fs, 'renameSync')
  let reads = 0
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) reads++
    return readFile(target, ...args)
  })
  t.mock.method(Date, 'now', () => now)
  const seeds = ['operator expired', 'boot failed']
  const originals = []
  for (const [i, reason] of seeds.entries()) {
    const before = Buffer.from(
      JSON.stringify(
        {
          id: 'slot',
          name: '保留 ' + i,
          status: 'running',
          schedulable: false,
          schedule_manual: i === 0,
          schedule_disabled_reason: reason,
          detail: { sequence: i },
        },
        null,
        3,
      ) + '\r\n',
    )
    originals.push(before)
    fs.writeFileSync(file, before)
    reads = 0
    assert.equal(migrateScheduleFields(root).length, 1)
    assert.equal(reads, 1, 'one read must supply both the parsed record and the backup bytes')
    const after = JSON.parse(readFile(file, 'utf8'))
    assert.equal(after.name, '保留 ' + i)
    assert.deepEqual(after.detail, { sequence: i })
    const noncanonical = JSON.stringify(after) + '\n'
    fs.writeFileSync(file, noncanonical)
    publish.mock.resetCalls()
    assert.deepEqual(migrateScheduleFields(root), [])
    assert.equal(migrateVmSchedule(root, 'slot').id, 'slot')
    assert.equal(publish.mock.callCount(), 0)
    assert.equal(readFile(file, 'utf8'), noncanonical, 'a successful retry must leave the existing file untouched')
  }
  const backups = fs
    .readdirSync(path.join(root, 'backups'))
    .map((dir) => readFile(path.join(root, 'backups', dir, 'slot.json')))
  assert.equal(backups.length, originals.length)
  for (const original of originals) assert.ok(backups.some((bytes) => bytes.equals(original)))
})

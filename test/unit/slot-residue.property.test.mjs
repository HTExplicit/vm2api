import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { findSlotResidue, slotOwnedFiles } from '../../src/lib/vm/slot-cleanup.mjs'

function project(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-inventory-'))
  t.after(() => fs.rmSync(parent, { recursive: true }))
  return () => {
    const projectRoot = fs.mkdtempSync(path.join(parent, 'case-'))
    const root = path.join(projectRoot, 'vms')
    fs.mkdirSync(root)
    const file = (name, value = 'fixture') => {
      const location = path.join(root, name)
      fs.mkdirSync(path.dirname(location), { recursive: true })
      fs.writeFileSync(location, value, { flag: 'wx' })
      return location
    }
    const audit = (data) => findSlotResidue({ projectRoot, registeredIds: [], ...data })
    return { projectRoot, root, file, audit }
  }
}

test('one audit reads the top-level directory exactly once regardless of candidate count', (t) => {
  const create = project(t)
  const list = fs.readdirSync
  let root, reads
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === root) reads++
    return list(dir, ...args)
  })
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 40 }), fc.boolean(), (n, sidecars) => {
      const f = create()
      root = f.root
      const referencedIds = Array.from({ length: n }, (_, i) => 'i-' + i)
      if (sidecars) for (const id of referencedIds) f.file(id + '-chat.json')
      reads = 0
      const result = f.audit({ referencedIds })
      assert.equal(result.candidates.length, n)
      assert.equal(reads, 1)
      assert.deepEqual(result.unresolved, [])
    }),
    {
      seed: 1251601,
      numRuns: 32,
      examples: [
        [1, false],
        [36, true],
      ],
    },
  )
})

test('one-shot container IDs preserve every unregistered warning and exclude live slots', (t) => {
  const { file, audit } = project(t)()
  const labels = ['a', 'b', 'c', 'd']
  for (const id of labels) file(id + '-chat.json')
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom(...labels), { minLength: 1, maxLength: 12 }),
      fc.subarray(labels),
      (containers, registeredIds) => {
        const result = audit({ registeredIds, containerIds: containers.values(), referencedIds: labels.values() })
        assert.deepEqual(
          result.unresolved,
          containers
            .filter((id) => !registeredIds.includes(id))
            .map((vmId) => ({ vmId, reason: 'container_without_registered_slot' })),
        )
        const excluded = new Set([...containers, ...registeredIds])
        assert.deepEqual(
          result.candidates.map((item) => item.vmId).sort(),
          labels.filter((id) => !excluded.has(id)),
        )
      },
    ),
    {
      seed: 1251602,
      numRuns: 120,
      examples: [
        [['a'], []],
        [['a', 'b', 'a'], ['b']],
      ],
    },
  )
})

test('slot audit preserves home, sidecar and exact six-character stash order without following links', (t) => {
  const create = project(t)
  const list = fs.readdirSync
  let reverse = false
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    const names = list(dir, ...args)
    return reverse ? names.reverse() : names
  })
  const marker = fc.constantFrom('credentials', 'machine', 'kernel', 'none')
  fc.assert(
    fc.property(marker, fc.boolean(), fc.integer({ min: 1, max: 4 }), fc.boolean(), (kind, side, count, descending) => {
      reverse = descending
      const { projectRoot, file, root, audit } = create()
      const id = 'a-keep-123abc'
      const names = []
      let bytes = 0
      if (kind !== 'none') names.push(path.join(root, id))
      if (kind === 'credentials') {
        file(id + '/codex-credentials.json', 'abcd')
        bytes += 4
      }
      if (kind === 'machine') {
        file(id + '/machine-id', 'tag')
        file(id + '/cli-home/nested', 'xy')
        bytes += 5
      }
      if (kind === 'kernel') {
        file(id + '/run/codex-kernel.json', 'hello')
        bytes += 5
      }
      if (side) {
        names.push(file(id + '-chat.json', 'abc'))
        bytes += 3
      }
      const stashes = []
      for (let i = 0; i < count; i++) {
        const name = '.' + id + '-keep-abCD0' + i
        file(name + '/item', 'x'.repeat(i + 1))
        bytes += i + 1
        stashes.push(name)
      }
      file(id + '.json', 'registry')
      for (const suffix of ['12345', '1234567', 'ab_cd0', 'ab.cd0']) file('.' + id + '-keep-' + suffix)
      const ordered = fs.readdirSync(root).filter((name) => stashes.includes(name))
      names.push(...ordered.map((name) => path.join(root, name)))
      const result = audit({ referencedIds: [id] })
      assert.deepEqual(result.candidates, [{ vmId: id, files: names, bytes, processes: [] }])
      assert.deepEqual(slotOwnedFiles({ projectRoot, vmId: id }), names)
      const later = file('.' + id + '-keep-QWERTY', 'new')
      assert.ok(slotOwnedFiles({ projectRoot, vmId: id }).includes(later))
      assert.ok(result.candidates[0].files.every((file) => fs.existsSync(file)))
    }),
    {
      seed: 1251603,
      numRuns: 32,
      examples: [
        ['kernel', true, 3, true],
        ['machine', false, 1, false],
      ],
    },
  )
})

test('unverified homes or processes cannot become candidates through another reference', (t) => {
  const { root, file, audit } = project(t)()
  const ids = ['dir', 'plain', 'valid', 'side', 'db', 'live', 'missing']
  fs.mkdirSync(path.join(root, 'dir'))
  file('plain')
  file('valid/run/codex-kernel.json')
  for (const id of ['dir', 'plain', 'side', 'live']) file(id + '-chat.json')
  for (const name of ['active', 'create-chat.json', 'import', 'package', 'abc-chat-chat.json', 'foreign.json'])
    file(name)
  const referencedIds = ['dir', 'plain', 'db', 'valid', 'live', '..', 'a/b', 'package']
  const problems = { dir: 'missing_slot_identity', plain: 'unrecognized_slot_path' }
  fc.assert(
    fc.property(fc.array(fc.tuple(fc.constantFrom(...ids), fc.boolean()), { maxLength: 45 }), (input) => {
      const processes = input.map(([vmId, owned], index) => Object.freeze({ vmId, owned, index }))
      const observed = audit({ registeredIds: ['live'], referencedIds, kernelProcesses: Object.freeze(processes) })
      const blocked = new Map(Object.entries(problems))
      const expected = new Set()
      for (const vmId of ['valid', 'side', 'db']) {
        const group = processes.filter((item) => item.vmId === vmId)
        if (group.every((item) => item.owned)) expected.add(vmId)
        else blocked.set(vmId, 'unverified_process_owner')
      }
      if (processes.some((p) => p.vmId === 'missing')) blocked.set('missing', 'process_without_verified_slot_files')
      assert.deepEqual(new Set(observed.candidates.map((x) => x.vmId)), expected)
      assert.equal(observed.candidates.length, expected.size)
      assert.deepEqual(new Map(observed.unresolved.map((x) => [x.vmId, x.reason])), blocked)
      assert.equal(observed.unresolved.length, blocked.size)
      for (const item of observed.candidates) {
        const group = processes.filter((p) => p.vmId === item.vmId)
        assert.deepEqual(item.processes, group)
        assert.ok(item.processes.every((p, i) => p === group[i]))
      }
    }),
    {
      seed: 1251604,
      numRuns: 100,
      examples: [
        [
          [
            ['db', false],
            ['db', true],
            ['side', true],
          ],
        ],
        [[]],
      ],
    },
  )
})

test('an observed top-level replacement aborts the audit and a fresh snapshot can recover', (t) => {
  const create = project(t)
  const stat = fs.lstatSync
  let target, difference, observations
  t.mock.method(fs, 'lstatSync', (file, options) => {
    const result = stat(file, options)
    if (file === target && options?.bigint && ++observations === 2) result[difference] += 1n
    return result
  })
  fc.assert(
    fc.property(fc.constantFrom('dev', 'ino', 'mtimeNs', 'ctimeNs'), fc.boolean(), (key, present) => {
      const { file, root, audit } = create()
      target = root
      difference = key
      observations = 0
      if (present) file('vm-chat.json', 'unchanged')
      assert.throws(() => audit({ referencedIds: ['vm'] }), { code: 'slot_cleanup_changed' })
      assert.equal(audit({ referencedIds: ['vm'] }).candidates[0].bytes, present ? 9 : 0)
    }),
    { seed: 1251605, numRuns: 16 },
  )
})

test('external and broken links contribute only their own link size and never authorize a home', (t) => {
  const create = project(t)
  fc.assert(
    fc.property(fc.boolean(), fc.nat(4096), (broken, size) => {
      const { root, projectRoot, audit } = create()
      const external = path.join(projectRoot, 'external')
      fs.mkdirSync(external)
      const marker = path.join(external, 'codex-credentials.json')
      fs.writeFileSync(marker, Buffer.alloc(size, 99))
      const side = path.join(root, 'safe-chat.json')
      const type = process.platform === 'win32' ? 'junction' : 'dir'
      fs.symlinkSync(external, path.join(root, 'suspect'), type)
      fs.symlinkSync(broken ? path.join(external, 'absent') : external, side, type)
      const result = audit({ referencedIds: ['suspect'] })
      assert.deepEqual(result.unresolved, [{ vmId: 'suspect', reason: 'unrecognized_slot_path' }])
      assert.deepEqual(result.candidates, [
        { vmId: 'safe', files: [side], bytes: fs.lstatSync(side).size, processes: [] },
      ])
      assert.deepEqual(fs.readFileSync(marker), Buffer.alloc(size, 99))
    }),
    { seed: 1251606, numRuns: 10 },
  )
})

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { stagedAssets } from '../../../../scripts/release-assets.mjs'
import { verifyCragV2Tree } from '../../src/lib/vm/crag-package.mjs'
import { inspectKernelChanges, WRAP_CLI_FILES, wrapCliHomeDir } from '../../src/lib/vm/wrap-cli-runtime.mjs'
import { seedEncryptedPackage } from '../../../../test/fixtures/crag-package.mjs'

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const pins = JSON.parse(fs.readFileSync(new URL('../../../../deploy/payload.json', import.meta.url), 'utf8'))

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-content-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  return root
}

// Model an ordinary file descriptor that can return fewer bytes than requested.
// Only descriptors selected by the test use the supplied read schedule.
function limitReads(t, limitFor) {
  const names = new Map()
  const { openSync, readSync, closeSync } = fs
  t.mock.method(fs, 'openSync', function (file, ...args) {
    const fd = openSync.call(this, file, ...args)
    if (typeof file === 'string') names.set(fd, file)
    return fd
  })
  t.mock.method(fs, 'readSync', function (fd, buffer, offset, length, position) {
    if (typeof length !== 'number' || !names.has(fd)) return readSync.apply(this, arguments)
    const cap = limitFor(names.get(fd), length)
    return readSync.call(this, fd, buffer, offset, Math.min(cap, length), position)
  })
  t.mock.method(fs, 'closeSync', function (fd) {
    names.delete(fd)
    return closeSync.call(this, fd)
  })
  return names
}

test('staged release assets keep their byte counts, digests and order under bounded reads', (t) => {
  const root = temporaryRoot(t)
  const files = pins.files.map((file) => {
    // Two image paths may intentionally have the same artifact name.
    const data = Buffer.from(file.asset.repeat(3))
    fs.writeFileSync(path.join(root, file.asset), data)
    return { ...file, size: data.length, sha256: hash(data) }
  })
  const pinned = { ...pins, files }
  const order = [...new Set(files.map((file) => file.asset)), 'kin-egress']
  const readFile = fs.readFileSync
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (typeof file === 'string' && path.dirname(file) === root)
      assert.fail('whole staged artifact read: ' + path.basename(file))
    return readFile.call(this, file, ...args)
  })
  fc.assert(
    fc.property(fc.uint8Array({ maxLength: 3000 }), (egress) => {
      fs.writeFileSync(path.join(root, 'kin-egress'), egress)
      const rows = stagedAssets(pinned, root)
      assert.deepEqual(
        rows.map((row) => row.name),
        order,
      )
      for (const row of rows) {
        const data = row.name === 'kin-egress' ? egress : Buffer.from(row.name.repeat(3))
        assert.deepEqual(row, { name: row.name, size: data.length, digest: 'sha256:' + hash(data) })
      }
    }),
    { seed: 35101, numRuns: 20, examples: [[new Uint8Array()]] },
  )
})

test('independent short reads do not mark identical installed files as changed', (t) => {
  const root = temporaryRoot(t)
  const vm = { id: 'vm-13', dataplane: 'wrap' }
  const src = path.join(root, 'share', 'wrap-cli')
  const dst = wrapCliHomeDir(root, vm.id)
  for (const dir of [src, dst]) fs.mkdirSync(dir, { recursive: true })
  for (const name of [...WRAP_CLI_FILES, 'kin-kernel.bin']) {
    for (const dir of [src, dst]) fs.writeFileSync(path.join(dir, name), name)
  }
  const name = WRAP_CLI_FILES[0]
  const left = path.join(src, name),
    right = path.join(dst, name)
  let a, b
  limitReads(t, (file, length) => (file === left ? a : file === right ? b : length))
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 31 }),
      fc.integer({ min: 1, max: 31 }),
      fc.uint8Array({ minLength: 40, maxLength: 512 }),
      fc.boolean(),
      (first, second, bytes, change) => {
        a = first
        b = second
        fs.writeFileSync(left, bytes)
        const installed = Buffer.from(bytes)
        if (change) installed[installed.length - 1] ^= 1
        fs.writeFileSync(right, installed)
        const status = inspectKernelChanges(root, [vm], { nativeCliOptions: { root: '' } }).items[0]
        assert.equal(status.ok, true, status.code)
        assert.equal(status.kernel_changed, change)
      },
    ),
    { seed: 35102, numRuns: 38, examples: [[3, 17, new Uint8Array(80), false]] },
  )
})

test('package inspection reads the complete executable header across short file reads', {
  skip: process.platform === 'win32' && 'package executables use Unix permissions',
}, (t) => {
  const root = temporaryRoot(t)
  let cap = 1,
    seq = 0
  limitReads(t, (file, length) => (['claude', 'crag-v2'].includes(path.basename(file)) ? cap : length))
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 63 }), fc.constantFrom('amd64', 'arm64'), (limit, arch) => {
      cap = limit
      const pkg = seedEncryptedPackage(path.join(root, String(++seq)), { arch, revision: 'partial-' + limit })
      const checked = verifyCragV2Tree(pkg, { expectedArch: arch })
      assert.equal(checked.ok, true, checked.error)
      assert.equal(checked.manifest.arch, arch)
    }),
    {
      seed: 35103,
      numRuns: 15,
      examples: [
        [1, 'amd64'],
        [63, 'arm64'],
      ],
    },
  )
})

test('byte comparison and SHA-256 are independent of partitioning, stale scratch bytes and prefix length', async (t) => {
  const { equalFileContents, readFileDigest } = await import('../../src/lib/core/file-content.mjs')
  const root = temporaryRoot(t)
  const left = path.join(root, 'first'),
    right = path.join(root, 'second')
  let cap = 1
  const open = limitReads(t, (file, length) => (file === left ? cap : file === right ? cap + 5 : length))
  fc.assert(
    fc.property(
      fc.uint8Array({ maxLength: 2048 }),
      fc.integer({ min: 1, max: 73 }),
      fc.integer({ min: 0, max: 128 }),
      fc.constantFrom('equal', 'shorter', 'append', 'edit'),
      (input, limit, headBytes, mode) => {
        cap = limit
        const bytes = Buffer.from(input)
        let other = Buffer.from(input)
        if (mode === 'shorter') other = other.subarray(0, Math.max(0, other.length - 1))
        if (mode === 'append') other = Buffer.concat([other, Buffer.from([7])])
        if (mode === 'edit' && other.length) other[other.length >> 1] ^= 1
        fs.writeFileSync(left, bytes)
        fs.writeFileSync(right, other)
        const scratch = Buffer.alloc(limit + 3, 0x7f)
        const got = readFileDigest(left, { headBytes, scratch })
        assert.equal(got.size, bytes.length)
        assert.equal(got.digest, hash(bytes))
        scratch.fill(0xcc)
        assert.deepEqual(got.head, bytes.subarray(0, headBytes))
        assert.equal(equalFileContents(left, right), bytes.equals(other))
        assert.equal(equalFileContents(right, left), bytes.equals(other))
        assert.equal(open.size, 0)
      },
    ),
    {
      seed: 35104,
      numRuns: 100,
      examples: [
        [new Uint8Array(), 1, 64, 'equal'],
        [new Uint8Array(63), 2, 64, 'equal'],
        [new Uint8Array(65), 1, 64, 'edit'],
        [new Uint8Array(512), 7, 0, 'shorter'],
      ],
    },
  )
  assert.throws(() => equalFileContents(left, path.join(root, 'missing')), { code: 'ENOENT' })
  assert.equal(open.size, 0)
})

test('file comparison terminates when a previously sized file stops returning bytes', async (t) => {
  const { equalFileContents } = await import('../../src/lib/core/file-content.mjs')
  const root = temporaryRoot(t)
  const left = path.join(root, 'left'),
    right = path.join(root, 'right')
  for (const file of [left, right]) fs.writeFileSync(file, Buffer.alloc(40))
  let eof = 0
  const open = limitReads(t, (file, length) => {
    if (file !== left) return length
    assert.equal(eof++, 0, 'do not repeat a read at EOF')
    return 0
  })
  assert.equal(equalFileContents(left, right), false)
  assert.equal(eof, 1)
  assert.equal(open.size, 0)
})

test('a zero stat size can describe readable bytes on one or both descriptors', async (t) => {
  const { equalFileContents } = await import('../../src/lib/core/file-content.mjs')
  const root = temporaryRoot(t)
  const left = path.join(root, 'first'),
    right = path.join(root, 'second')
  const open = limitReads(t, (file, length) => (file === left ? 37 : file === right ? 53 : length))
  const stat = fs.fstatSync
  let both
  t.mock.method(fs, 'fstatSync', function (fd, ...args) {
    const info = stat.call(this, fd, ...args)
    if (open.get(fd) === left || (both && open.get(fd) === right)) info.size = 0
    return info
  })
  fc.assert(
    fc.property(
      fc.uint8Array({ minLength: 1, maxLength: 256 }),
      fc.boolean(),
      fc.constantFrom('equal', 'edit', 'append-left', 'append-right'),
      (input, unknownSizes, mode) => {
        both = unknownSizes
        const a = Buffer.from(input),
          b = Buffer.from(input)
        if (mode === 'edit') b[b.length - 1] ^= 1
        fs.writeFileSync(left, mode === 'append-left' ? Buffer.concat([a, Buffer.from([0])]) : a)
        fs.writeFileSync(right, mode === 'append-right' ? Buffer.concat([b, Buffer.from([1])]) : b)
        assert.equal(equalFileContents(left, right), mode === 'equal')
        assert.equal(equalFileContents(right, left), mode === 'equal')
        assert.equal(open.size, 0)
      },
    ),
    {
      seed: 35106,
      numRuns: 32,
      examples: [
        [new Uint8Array([0]), true, 'edit'],
        [new Uint8Array([1]), false, 'equal'],
        [new Uint8Array([0]), false, 'append-left'],
        [new Uint8Array(4097), true, 'edit'],
      ],
    },
  )
})

test('comparison detects edits across block boundaries and growth after opening a file', async (t) => {
  const { equalFileContents } = await import('../../src/lib/core/file-content.mjs')
  const root = temporaryRoot(t)
  const left = path.join(root, 'first'),
    right = path.join(root, 'second')
  const block = 256 * 1024
  const data = Buffer.alloc(2 * block + 1, 0x33)
  fs.writeFileSync(left, data)
  for (const index of [0, block - 1, block, block + 1, data.length - 1]) {
    const changed = Buffer.from(data)
    changed[index] ^= 1
    fs.writeFileSync(right, changed)
    assert.equal(equalFileContents(left, right), false)
  }
  fs.writeFileSync(right, data)
  assert.equal(equalFileContents(left, right), true)
  let grew = false
  const open = limitReads(t, (file, length) => {
    if (file === right && !grew) {
      grew = true
      fs.appendFileSync(right, 'x')
    }
    return length
  })
  assert.equal(equalFileContents(left, right), false)
  assert.equal(grew, true)
  assert.equal(open.size, 0)
})

test('upgrading a digest cache re-reads only members with an incomplete stored prefix', {
  skip: process.platform === 'win32',
}, async (t) => {
  const { flushMemberDigestCacheForTest, resetMemberDigestCacheForTest } = await import(
    '../../src/lib/vm/crag-package.mjs'
  )
  const root = temporaryRoot(t)
  const cache = path.join(root, 'cache.json')
  const previous = process.env.KIN_CRAG_DIGEST_CACHE_FILE
  process.env.KIN_CRAG_DIGEST_CACHE_FILE = cache
  resetMemberDigestCacheForTest()
  t.after(() => {
    resetMemberDigestCacheForTest()
    if (previous === undefined) delete process.env.KIN_CRAG_DIGEST_CACHE_FILE
    else process.env.KIN_CRAG_DIGEST_CACHE_FILE = previous
  })
  const pkg = seedEncryptedPackage(root, { arch: 'amd64' })
  assert.equal(verifyCragV2Tree(pkg, { expectedArch: 'amd64' }).ok, true)
  flushMemberDigestCacheForTest()
  const baseline = JSON.parse(fs.readFileSync(cache, 'utf8'))
  const member = path.join(pkg, 'crag-v2')
  const other = path.join(pkg, 'crag-v2.payload.enc')
  const head = Buffer.from(baseline.entries[member].head, 'base64')
  const open = fs.openSync
  const reads = new Map()
  t.mock.method(fs, 'openSync', function (file, ...args) {
    if (file === member || file === other) reads.set(file, (reads.get(file) || 0) + 1)
    return open.call(this, file, ...args)
  })
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 63 }), (length) => {
      resetMemberDigestCacheForTest()
      baseline.entries[member].head = head.subarray(0, length).toString('base64')
      fs.writeFileSync(cache, JSON.stringify(baseline))
      reads.clear()
      const checked = verifyCragV2Tree(pkg, { expectedArch: 'amd64' })
      assert.equal(checked.ok, true, checked.error)
      assert.equal(reads.get(member), 1)
      assert.equal(reads.has(other), false)
      flushMemberDigestCacheForTest()
      const repaired = JSON.parse(fs.readFileSync(cache, 'utf8'))
      assert.equal(repaired.entries[member].head, head.toString('base64'))
    }),
    { seed: 35105, numRuns: 12, examples: [[0], [1], [63]] },
  )
})

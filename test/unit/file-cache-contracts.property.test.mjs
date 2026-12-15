import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import {
  VM_READ_CACHE_MAX_ENTRIES,
  atomicWriteJson,
  invalidateReadCache,
  invalidateVmSlotReadCache,
  readFileCached,
  readJsonCached,
  readJsonParsedCached,
} from '../../src/lib/vm/vm-file.mjs'

function paths(t) {
  const parent = fs.realpathSync(os.tmpdir())
  const dir = fs.mkdtempSync(path.join(parent, 'cache-contract-'))
  t.after(() => {
    invalidateReadCache()
    assert.equal(fs.realpathSync(dir), dir)
    assert.equal(path.dirname(dir), parent)
    fs.rmSync(dir, { recursive: true })
  })
  return { dir, file: path.join(dir, 'record.json') }
}

test('cached text and frozen JSON agree after rewrites, disappearance, corruption and explicit eviction', (t) => {
  const { file } = paths(t)
  const value = fc.record({ id: fc.integer({ min: 0, max: 9999 }), text: fc.string({ maxLength: 45 }) })
  const operation = fc.oneof(fc.constantFrom('remove', 'invalid', 'drop', 'empty', 'null'), value)
  fc.assert(
    fc.property(fc.array(operation, { minLength: 1, maxLength: 25 }), (ops) => {
      for (const step of ops) {
        if (step === 'remove') {
          if (fs.existsSync(file)) fs.unlinkSync(file)
        } else if (step === 'drop') invalidateReadCache(file)
        else if (step === 'invalid') atomicWriteJson(file, '{"unfinished":')
        else if (step === 'empty') atomicWriteJson(file, '')
        else if (step === 'null') atomicWriteJson(file, 'null')
        else atomicWriteJson(file, { record: { id: step.id, text: step.text }, list: [step.text] })
        const expected = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
        assert.equal(readFileCached(file), expected)
        if (expected === '' || expected === '{"unfinished":') {
          assert.throws(() => readJsonParsedCached(file), SyntaxError)
          assert.throws(() => readJsonCached(file), SyntaxError)
          continue
        }
        const mutable = readJsonCached(file)
        const shared = readJsonParsedCached(file)
        assert.deepEqual(mutable, expected == null ? null : JSON.parse(expected))
        assert.deepEqual(shared, mutable)
        if (!shared) continue
        assert.ok(Object.isFrozen(shared) && Object.isFrozen(shared.record) && Object.isFrozen(shared.list))
        assert.strictEqual(readJsonParsedCached(file), shared)
        mutable.record.text = 'mutated by caller'
        mutable.list.push('caller copy')
        assert.deepEqual(readJsonCached(file), shared)
      }
    }),
    {
      seed: 587701,
      numRuns: 32,
      examples: [[[{ id: 1, text: 'a' }, 'invalid', 'remove', 'null', 'empty', { id: 2, text: 'b' }]]],
    },
  )
})

test('every independent bigint identity component invalidates both caches even past Number precision', (t) => {
  const { file } = paths(t)
  const real = fs.statSync
  let signature
  t.mock.method(fs, 'statSync', (target, options) => {
    if (target === file && options?.bigint) return { ...signature }
    return real(target, options)
  })
  t.mock.method(fs, 'fstatSync', () => ({ ...signature }))
  const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']
  fc.assert(
    fc.property(fc.constantFrom(...fields), fc.integer({ min: 0, max: 10000 }), (key, k) => {
      invalidateReadCache(file)
      signature = Object.fromEntries(fields.map((f) => [f, (1n << 54n) + BigInt(4 * k)]))
      fs.writeFileSync(file, '{"state":1}')
      assert.equal(readJsonCached(file).state, 1)
      assert.equal(readJsonParsedCached(file).state, 1)
      fs.writeFileSync(file, '{"state":2}')
      const old = signature[key]
      signature[key]++
      assert.equal(Number(signature[key]), Number(old))
      assert.equal(readJsonCached(file).state, 2)
      assert.equal(readJsonParsedCached(file).state, 2)
    }),
    { seed: 117464, numRuns: 32, examples: fields.map((k) => [k, 0]) },
  )
})

test('a missing file returns null but every other filesystem error propagates and evicts stale state', (t) => {
  const { file } = paths(t)
  const original = fs.statSync
  let failure
  const fixed = { dev: 1n, ino: 1n, size: 1n, mtimeNs: 1n, ctimeNs: 1n }
  t.mock.method(fs, 'statSync', (target, options) => {
    if (file !== target) return original(target, options)
    if (failure) throw failure
    return fixed
  })
  t.mock.method(fs, 'fstatSync', () => fixed)
  const codes = ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EIO']
  fc.assert(
    fc.property(fc.constantFrom(...codes), fc.nat(8), (code, n) => {
      failure = null
      invalidateReadCache(file)
      fs.writeFileSync(file, String(n))
      assert.equal(readJsonCached(file), n)
      assert.equal(readJsonParsedCached(file), n)
      failure = Object.assign(new Error('local fixture'), { code })
      for (const read of [readFileCached, readJsonParsedCached]) {
        if (code === 'ENOENT') assert.equal(read(file), null)
        else
          assert.throws(
            () => read(file),
            (error) => error === failure,
          )
      }
      fs.writeFileSync(file, String(n + 1))
      failure = null
      assert.equal(readJsonCached(file), n + 1)
      assert.equal(readJsonParsedCached(file), n + 1)
    }),
    { seed: 713520, numRuns: 24, examples: codes.map((code) => [code, 1]) },
  )
})

test('a genuine non-directory parent is never treated as an absent slot on POSIX', (t) => {
  const { file } = paths(t)
  fs.writeFileSync(file, '0')
  const child = path.join(file, 'nested')
  let code
  try {
    fs.statSync(child)
  } catch (error) {
    code = error.code
  }
  for (const read of [readFileCached, readJsonParsedCached]) {
    if (code === 'ENOENT') assert.equal(read(child), null)
    else assert.throws(() => read(child), { code: 'ENOTDIR' })
  }
})

test('text cache eviction respects recency on hits and never caches misses', (t) => {
  const { dir } = paths(t)
  const base = path.join(dir, 'virtual-')
  const stat = fs.statSync
  const read = fs.readFileSync
  let reads = 0
  let missing = true
  const absent = base + 'absent'
  t.mock.method(fs, 'statSync', (file, options) => {
    if (typeof file !== 'string' || !file.startsWith(base)) return stat(file, options)
    if (file === absent && missing) throw Object.assign(new Error('synthetic absence'), { code: 'ENOENT' })
    return { dev: 1n, ino: 1n, size: 1n, mtimeNs: 1n, ctimeNs: 1n }
  })
  // Isolate capacity from disk allocation. The stat, open and descriptor
  // all refer to the same simulated revision, even when keys alias bytes.
  t.mock.method(fs, 'openSync', (file) => file)
  t.mock.method(fs, 'closeSync', () => {})
  t.mock.method(fs, 'fstatSync', () => ({ dev: 1n, ino: 1n, size: 1n, mtimeNs: 1n, ctimeNs: 1n }))
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file !== 'string' || !file.startsWith(base)) return read(file, ...args)
    reads++
    return '0'
  })
  invalidateReadCache()
  for (let i = 0; i < VM_READ_CACHE_MAX_ENTRIES; i++) readFileCached(base + i)
  assert.equal(reads, VM_READ_CACHE_MAX_ENTRIES)
  assert.equal(readFileCached(absent), null)
  missing = false
  readFileCached(base + 0)
  assert.equal(readFileCached(absent), '0')
  readFileCached(base + 0)
  assert.equal(reads, VM_READ_CACHE_MAX_ENTRIES + 1)
  readFileCached(base + 1)
  assert.equal(reads, VM_READ_CACHE_MAX_ENTRIES + 2)
})

test('disabling the read cache reparses frozen documents and bypasses stat lookups', async (t) => {
  const { file } = paths(t)
  const previous = process.env.KIN_VM_READ_CACHE_MS
  const moduleUrl = new URL('../../src/lib/vm/vm-file.mjs?cache-off', import.meta.url)
  process.env.KIN_VM_READ_CACHE_MS = '0'
  let uncached
  try {
    uncached = await import(moduleUrl)
  } finally {
    if (previous == null) delete process.env.KIN_VM_READ_CACHE_MS
    else process.env.KIN_VM_READ_CACHE_MS = previous
  }
  const stat = fs.statSync
  t.mock.method(fs, 'statSync', (p, ...args) => {
    assert.notEqual(p, file)
    return stat(p, ...args)
  })
  fs.writeFileSync(file, '{"a":1}')
  const first = uncached.readJsonParsedCached(file)
  assert.ok(Object.isFrozen(first))
  assert.notStrictEqual(first, uncached.readJsonParsedCached(file))
  fs.writeFileSync(file, '{"a":2}')
  assert.equal(uncached.readJsonCached(file).a, 2)
  fs.unlinkSync(file)
  assert.equal(uncached.readFileCached(file), null)
  assert.equal(uncached.readJsonParsedCached(file), null)
})

test('swapping the path between stat and open and restoring it never associates foreign bytes with the original file', (t) => {
  const { dir, file } = paths(t)
  const alternate = path.join(dir, 'alternate.json')
  const original = path.join(dir, 'saved.json')
  const stat = fs.statSync
  const read = fs.readFileSync
  let pending = false
  let redirected = false
  let identity
  t.mock.method(fs, 'statSync', (target, ...opts) => {
    const result = stat(target, ...opts)
    if (target !== file || !opts[0]?.bigint) return result
    if (pending) {
      identity = result
      pending = false
      fs.renameSync(file, original)
      fs.renameSync(alternate, file)
      redirected = true
    }
    // A symlink retarget leaves the original target's ctime intact.
    return identity
  })
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    const value = read(target, ...args)
    if (redirected) {
      fs.renameSync(file, alternate)
      fs.renameSync(original, file)
      redirected = false
    }
    return value
  })
  fc.assert(
    fc.property(fc.uuid(), fc.uuid(), fc.boolean(), (a, b, frozen) => {
      fc.pre(a !== b)
      const load = frozen ? readJsonParsedCached : readJsonCached
      invalidateReadCache(file)
      fs.writeFileSync(file, JSON.stringify({ id: a }))
      fs.writeFileSync(alternate, JSON.stringify({ id: b }))
      pending = true
      assert.equal(load(file).id, b)
      assert.ok(!pending && !redirected)
      assert.equal(load(file).id, a)
      assert.equal(load(file).id, a)
    }),
    {
      seed: 1110098,
      numRuns: 25,
      examples: [
        ['one', 'two', true],
        ['one', 'two', false],
      ],
    },
  )
})

test('slot invalidation evicts both text and parsed descendants and preserves sibling slots', (t) => {
  const { dir } = paths(t)
  const home = path.join(dir, 'vms')
  const files = ['a', 'ab'].map((id) => {
    const dir = path.join(home, id)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'config.json')
    fs.writeFileSync(file, JSON.stringify({ id }))
    readFileCached(file)
    return file
  })
  const [a, ab] = files.map(readJsonParsedCached)
  invalidateVmSlotReadCache(dir, 'a')
  assert.notStrictEqual(readJsonParsedCached(files[0]), a)
  assert.strictEqual(readJsonParsedCached(files[1]), ab)
  assert.equal(invalidateReadCache(files[0]), false)
  assert.equal(invalidateReadCache(files[1]), true)
})

// Run from the repository root with the local historical commits present.
// Read Git objects only. Never invoke a workflow, installer, or external service.
import assert from 'node:assert/strict'
import { checkMigrationSequence, file, git, migrations } from './local-git.mjs'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import fc from 'fast-check'
import { median } from '../../scripts/benchmark-helpers.mjs'

const ls = (ref, path) =>
  git('ls-tree', '--name-only', ref + ':' + path)
    .trim()
    .split('\n')
const sha = (text) => createHash('sha256').update(text).digest('hex')

test('be8f486d7 and 2bce5d8b3 compare the original upper-middle statistic with the repaired estimator', () => {
  const fix = '2bce5d8b3bf4ecc3d908114939471cf918f6270b'
  function load(ref, hash) {
    const source = file(ref, 'scripts/compare-performance.mjs')
    const body = source.slice(source.indexOf('const median ='), source.indexOf('const rounded ='))
    assert.equal(sha(body), hash)
    return runInNewContext(
      body + '\nmedian',
      {},
      { timeout: 500, contextCodeGeneration: { strings: false, wasm: false } },
    )
  }
  const oldHash = 'da91201da8523d2f30d88e4c54b97ca5bab276934fbe75b3a65eef231bba150b'
  const first = load('be8f486d7670084e7c1caaf95ce09750ec4c9884', oldHash)
  const prior = load(fix + '^', oldHash)
  const fixed = load(fix, '0e7f29f81d84142403a02f76b9b87bc045dc1827e3603276c924462deea20c6a')
  fc.assert(
    fc.property(fc.array(fc.integer(), { minLength: 1, maxLength: 50 }), (input) => {
      const ordered = input.slice().sort((a, b) => a - b)
      const n = Math.floor(input.length / 2)
      const differs = input.length % 2 === 0 && ordered[n - 1] !== ordered[n]
      assert.equal(first(input), prior(input))
      assert.equal(fixed(input), median(input))
      assert.equal(prior(input) !== fixed(input), differs)
    }),
    { seed: 782543, numRuns: 160, examples: [[[0, 1]], [[2, 2]], [[-1, 0, 1]]] },
  )
})

test('billing measurements track each historical schema without a stale migration count', () => {
  const commits = [
    '7e3f29c2e563188a9cec981db05bc4ff295844cb',
    'c6b4d74faa16500568cae743a95195efe263452a',
    'b5460574b71725191cc11bd8f40a05c3d60b9c06',
    'a74b38535c10dafb0da5c0bbb65b4c5a8bcc9447',
    '6595eeecee3b5945724815637fb9645725740b22',
    '4d9b05b93066e5eb2e817a8f9fd5594c9d662588',
    '91ab636e7d2f90a44d46cc1e41a47f03ee00c541',
  ]
  const path = 'legacy/node/src/lib/db/migrations'
  function count(ref) {
    const script = file(ref, 'scripts/benchmark-billing-aggregation.mjs')
    assert.match(script, /applyMigrations\(db\)/)
    const match = /assert\.equal\(migrations\.length, (\d+)\)/.exec(script)
    return match ? Number(match[1]) : null
  }
  for (const fix of commits) {
    const previous = fix + '^'
    assert.equal(git('rev-parse', previous + ':' + path), git('rev-parse', fix + ':' + path))
    const index = migrations(fix, path)
    const files = [...index.keys()].filter((name) => /^\d+.*\.sql$/.test(name)).sort()
    const before = count(previous)
    const after = count(fix)
    assert.ok(before > 0 && before < files.length)
    // The final repair removed the hard-coded number altogether.
    assert.equal(after, fix === commits.at(-1) ? null : files.length)
    checkMigrationSequence(files.map((name) => index.get(name)))
    // A resumed fixture with any already applied prefix must have exactly the suffix left.
    for (let applied = 0; applied <= files.length; applied++) {
      const remaining = files.slice(applied).length
      assert.equal((after ?? files.length) - applied, remaining)
      assert.notEqual(before - applied, remaining)
    }
  }
})

test('32fbc44e5 every explicitly selected regression path exists and surviving test order is preserved', () => {
  const fix = '32fbc44e58161ac4a057c87fa013421a5f22e2f9'
  const paths = (revision) =>
    [
      ...file(revision, '.github/workflows/test.yml').matchAll(
        /(?<![/\w.-])(?:src|test)\/[\w./-]+\.test\.(?:mjs|tsx|ts)\b/g,
      ),
    ].map(([path]) => (path.startsWith('src/') ? 'web/' + path : path))
  const files = new Set(git('ls-tree', '-r', '--name-only', fix, '--', 'web', 'test').trim().split('\n'))
  const before = paths(fix + '^')
  const after = paths(fix)
  const missing = before.filter((path) => !files.has(path))
  assert.equal(missing.length, 5)
  assert.deepEqual(
    after,
    before.filter((path) => files.has(path)),
  )
  fc.assert(
    fc.property(fc.subarray(before), (subset) => {
      const selected = new Set(subset)
      assert.deepEqual(
        after.filter((path) => selected.has(path)),
        before.filter((path) => files.has(path) && selected.has(path)),
      )
    }),
    { seed: 592135, numRuns: 64, examples: [[missing], [before]] },
  )
})

test('4156ed23b the ordered pair of index migrations remains valid after appending unrelated migrations', () => {
  const fix = '4156ed23b0c49ac33b7adbc2bd4d0bbb2fe83e4d'
  const target = 'test/unit/pg-log-writer.test.mjs'
  const current = file(fix, target)
  assert.match(file(fix + '^', target), /first\.at\(-1\), mig014/)
  assert.match(current, /first\.filter\(\(name\) => name === mig011 \|\| name === mig014\)/)
  const keys = [...current.matchAll(/const mig(?:011|014) = '([^']+)'/g)].map((m) => m[1])
  const all = ls(fix, 'legacy/node/src/lib/db/pg/pg-migrations')
    .filter((p) => p.endsWith('.sql'))
    .sort()
  assert.equal(keys.length, 2)
  assert.notEqual(all.at(-1), keys[1])
  fc.assert(
    fc.property(fc.subarray(all.filter((f) => !keys.includes(f))), (other) => {
      const entries = [...keys, ...other].sort()
      assert.deepEqual(
        entries.filter((k) => keys.includes(k)),
        keys,
      )
    }),
    { seed: 623172, numRuns: 48 },
  )
})

test('c5ce0f449 historical source upgrade and Compose agree on both timeout fallbacks', () => {
  const fix = 'c5ce0f4491a9b2961b9c8041b8d0a0ec9370d032'
  const test = (ref) =>
    Number(
      file(ref, 'test/unit/panel-upgrade-script.test.mjs').match(/assert\.equal\(up\[timeoutIdx \+ 1\], '(\d+)'\)/)[1],
    )
  const source = file(fix, 'scripts/panel-upgrade.sh')
  const defaults = [
    ...source
      .slice(source.indexOf('resolve_stop_grace_seconds()'), source.indexOf('STOP_GRACE_SECONDS=$('))
      .matchAll(/printf '(\d+)\\n'/g),
  ].map((m) => Number(m[1]))
  const seconds = Number(file(fix, 'docker-compose.yml').match(/VM2API_STOP_GRACE_PERIOD:-(\d+)s/)[1])
  assert.equal(defaults.length, 2)
  for (const fallback of defaults) {
    assert.equal(fallback, seconds)
    assert.equal(test(fix), fallback)
    assert.notEqual(test(fix + '^'), fallback)
  }
})

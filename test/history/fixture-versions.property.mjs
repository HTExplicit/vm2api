// Run with the pinned historical objects available locally. No workflow runs.
import assert from 'node:assert/strict'
import { git, migrations } from './local-git.mjs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import fc from 'fast-check'

test('fork a414671969 preserves the selected suites and runs each focused file once', () => {
  const fix = 'a41467196941ebe00102d171c7aa57b5af87a408'
  function entries(revision) {
    const source = git('show', revision + ':.github/workflows/test.yml')
    const [, list] = source.match(/for file in ([\s\S]*?); do\s+node --test "\$file"/)
    const files = list
      .replace(/\\\r?\n/g, ' ')
      .trim()
      .split(/\s+/)
    assert.ok(files.every((file) => /^test\/unit\/[\w.-]+\.test\.mjs$/.test(file)))
    return files
  }
  const before = entries(fix + '^')
  const after = entries(fix)
  const affected = 'test/unit/slot-browser-manager.test.mjs'
  const inventory = [...new Set(before)]
  assert.deepEqual(after, inventory)
  const once = (files) =>
    fc.property(fc.shuffledSubarray(inventory, { minLength: 1 }), (chosen) => {
      const selected = new Set(chosen)
      const observed = files.filter((path) => selected.has(path))
      assert.deepEqual(
        observed,
        inventory.filter((path) => selected.has(path)),
      )
    })
  const params = { seed: 1251541, numRuns: 120, examples: [[[affected]], [inventory]] }
  const witness = fc.check(once(before), { ...params, endOnFailure: true })
  assert.equal(witness.failed, true)
  assert.deepEqual(witness.counterexample, [[affected]])
  fc.assert(once(after), params)
})

test('fork af5bd8b994 accounts for every remaining migration at each historical schema boundary', () => {
  const fix = 'af5bd8b994ef27a2a16ad100cebbb68558ea52d4'
  const directory = 'src/lib/db/migrations'
  function expected(revision) {
    const test = git('show', revision + ':test/unit/billing-aggregation.test.mjs')
    const [, count] = test.match(/assert\.equal\(applied\.length, (\d+), 'test schema/)
    assert.equal(git('rev-parse', revision + ':' + directory).trim(), '66c9d30215f65dd90a7b3229e2c6dc92a645a708')
    return Number(count)
  }
  const oldCount = expected(fix + '^')
  const newCount = expected(fix)
  const index = migrations(fix, directory)
  const files = [...index.keys()].filter((file) => /^\d+.*\.sql$/.test(file)).sort()
  const sql = files.map((file) => index.get(file))
  const remaining = (count) =>
    fc.property(fc.integer({ min: 0, max: files.length }), (prefix) => {
      const db = new DatabaseSync(':memory:')
      try {
        db.exec('PRAGMA foreign_keys = ON')
        const observed = () =>
          db
            .prepare('PRAGMA table_info(usage_logs)')
            .all()
            .filter((row) => ['sent_model', 'upstream_response_model'].includes(row.name))
            .map((row) => row.name)
        for (const change of sql.slice(0, prefix)) db.exec(change)
        if (prefix < files.length) assert.deepEqual(observed(), [])
        let applied = 0
        for (const change of sql.slice(prefix)) {
          db.exec(change)
          applied++
        }
        assert.deepEqual(observed(), ['sent_model', 'upstream_response_model'])
        assert.equal(count - prefix, applied)
      } finally {
        db.close()
      }
    })
  const params = {
    seed: 1251542,
    numRuns: 60,
    examples: [[52], ...Array.from({ length: files.length + 1 }, (_, i) => [i])],
  }
  const witness = fc.check(remaining(oldCount), { ...params, endOnFailure: true })
  assert.equal(witness.failed, true)
  assert.deepEqual(witness.counterexample, [52])
  assert.equal(oldCount + 1, newCount)
  fc.assert(remaining(newCount), params)
})

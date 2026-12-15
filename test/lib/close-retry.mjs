import assert from 'node:assert/strict'
import fc from 'fast-check'

// Each stage may fail several times before it succeeds. Simulate an observer
// joining synchronously from inside the first physical step of every attempt.
export async function assertCloseRetries(stages, create) {
  const failures = fc.array(fc.integer({ min: 0, max: 2 }), { minLength: stages.length, maxLength: stages.length })
  await fc.assert(
    fc.asyncProperty(failures, async (counts) => {
      const remaining = new Map(stages.map((name, i) => [name, counts[i]]))
      const calls = []
      let joinNext, joined
      const resource = await create((name) => {
        calls.push(name)
        if (joinNext) {
          joinNext = false
          joined = resource.close()
        }
        const retries = remaining.get(name)
        assert.notEqual(retries, undefined)
        if (retries > 0) {
          remaining.set(name, retries - 1)
          throw Error('fixture close failed at ' + name)
        }
      })
      const failedAttempts = counts.reduce((sum, n) => sum + n, 0)
      for (let i = 0; i <= failedAttempts; i++) {
        joinNext = true
        joined = null
        const attempt = resource.close()
        const concurrent = resource.close()
        const results = await Promise.allSettled([attempt, concurrent, joined])
        assert.equal(joined, attempt)
        assert.equal(concurrent, attempt)
        assert.equal(results[0].status, i < failedAttempts ? 'rejected' : 'fulfilled')
        assert.deepEqual(results, [results[0], results[0], results[0]])
      }
      await resource.close()
      const expected = stages.flatMap((name, i) => Array(counts[i] + 1).fill(name))
      assert.deepEqual(calls, expected)
    }),
    {
      seed: 1250524,
      numRuns: 20,
      examples: [[stages.map((_, i) => Number(i === 1))], [stages.map(() => 0)]],
    },
  )
}

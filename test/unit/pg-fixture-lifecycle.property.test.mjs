import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { getPgPool } from '../../src/lib/db/database.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

test('overlapping closes wait for the same database teardown and worker exit', async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.integer({ min: 2, max: 8 }), async (global, callers) => {
      const store = await openTestDatabase({ global, prefix: 'close_shared' })
      const worker = store.db._worker
      const entered = Promise.withResolvers()
      const resume = Promise.withResolvers()
      const end = store.pgPool.end.bind(store.pgPool)
      let closes = 0
      store.pgPool.end = async () => {
        closes++
        entered.resolve()
        await resume.promise
        return end()
      }
      const calls = []
      let completed = 0
      try {
        calls.push(store.close())
        await entered.promise
        for (let i = 1; i < callers; i++) calls.push(store.close().then(() => completed++))
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(completed, 0)
      } finally {
        resume.resolve()
        await Promise.all(calls)
      }
      assert.equal(completed, callers - 1)
      assert.equal(worker.threadId, -1)
      assert.equal(closes, 1)
      await store.close()
      assert.equal(closes, 1)
    }),
    {
      seed: 183719,
      numRuns: 4,
      includeErrorInReport: true,
      examples: [
        [false, 2],
        [true, 3],
      ],
    },
  )
})

test('closing a superseded global fixture leaves the current database open', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 1000 }), async (value) => {
      const former = await openTestDatabase({ global: true, prefix: 'close_former' })
      let current
      try {
        current = await openTestDatabase({ global: true, prefix: 'close_current' })
        await former.close()
        assert.equal(getPgPool() === current.pgPool, true)
        assert.equal(current.db.prepare('SELECT CAST(? AS INTEGER) AS n').get(value).n, value)
        assert.equal((await current.pgPool.query('SELECT $1::integer AS n', [value])).rows[0].n, value)
      } finally {
        await former.close()
        await current?.close()
      }
    }),
    { seed: 183720, numRuns: 3, includeErrorInReport: true },
  )
})

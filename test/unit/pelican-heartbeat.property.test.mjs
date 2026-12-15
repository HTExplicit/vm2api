import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import fc from 'fast-check'
import { respondPelicanTest } from '../../src/lib/admin/pelican-test.mjs'

test('fork 12dc7bd50 sends uncompressed JSON heartbeats until completion or disconnect', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const schedule = fc.record({
    beats: fc.nat(8),
    disconnect: fc.boolean(),
    fail: fc.boolean(),
    text: fc.string({ maxLength: 80 }),
  })
  return fc.assert(
    fc.asyncProperty(schedule, async ({ beats, disconnect, fail, text }) => {
      const res = new EventEmitter()
      const chunks = []
      const job = Promise.withResolvers()
      let response
      res.writeHead = (status, headers) => {
        response = { status, headers }
      }
      res.write = (chunk) => chunks.push(chunk)
      res.end = (chunk) => {
        res.writableEnded = true
        chunks.push(chunk)
      }
      const task = respondPelicanTest({
        req: { headers: { 'accept-encoding': 'gzip, br' } },
        res,
        run: () => job.promise,
        heartbeatMs: 9,
      })
      for (let i = 0; i < beats; i++) t.mock.timers.tick(9)
      const prefix = chunks.join('')
      if (disconnect) {
        res.destroyed = true
        res.emit('close')
      }
      const value = { ok: true, text }
      if (fail) job.reject(Object.assign(new Error(text), { code: 'fixture' }))
      else job.resolve(value)
      await task
      assert.equal(response.status, 200)
      assert.equal(response.headers['content-encoding'], 'identity', 'heartbeat response must select identity encoding')
      assert.equal(response.headers['content-type'], 'application/json; charset=utf-8')
      assert.match(response.headers['cache-control'], /no-transform/)
      assert.equal(prefix, '\n'.repeat(beats))
      assert.equal(res.listenerCount('close'), 0)
      const body = chunks.join('')
      if (disconnect) assert.equal(body, prefix)
      else
        assert.deepEqual(
          JSON.parse(body),
          fail ? { ok: false, error: { code: 'fixture', message: text || 'Error' } } : { ok: true, data: value },
        )
      t.mock.timers.tick(90)
      assert.equal(chunks.join(''), body, 'completed or disconnected responses have no later heartbeat')
    }),
    {
      seed: 10202,
      numRuns: 55,
      includeErrorInReport: true,
      examples: [
        { beats: 1, disconnect: false, fail: false, text: '' },
        { beats: 0, disconnect: true, fail: true, text: 'retry' },
      ].map((x) => [x]),
    },
  )
})

import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import test from 'node:test'
import fc from 'fast-check'
import { SchedulerApiError, SchedulerClient } from '../../src/lib/transport/scheduler-client.mjs'

test('scheduler POST bytes and JSON replies are independent of empty bodies and UTF-8 chunk boundaries', async (t) => {
  const requests = []
  let reply
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (data) => chunks.push(data))
    req.on('end', () => {
      requests.push([req.method, req.url, req.headers['content-length'], Buffer.concat(chunks)])
      const { status, body, split } = reply
      res.writeHead(status, { 'content-type': 'application/json' })
      if (split > 0) {
        res.write(body.subarray(0, split))
        setImmediate(() => res.end(body.subarray(split)))
      } else res.end(body)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const client = new SchedulerClient({
    transport: 'tcp',
    host: '127.0.0.1',
    port: server.address().port,
    manageProcess: false,
    token: 'local-fixture',
  })
  t.after(async () => {
    await client.shutdown({ drain: false, stopProcess: false })
    await new Promise((resolve) => server.close(resolve))
  })
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.constantFrom('empty', 'single', 'split', 'invalid'),
      fc.string({ maxLength: 80 }),
      fc.integer({ min: 1, max: 3 }),
      async (post, form, sample, inside) => {
        requests.length = 0
        const packet = { fragment: '🌿', sample }
        const wire = Buffer.from(JSON.stringify(packet))
        const body = form === 'empty' ? Buffer.alloc(0) : form === 'invalid' ? wire.subarray(0, -1) : wire
        const split = form === 'split' ? wire.indexOf('🌿') + inside : 0
        reply = { status: form === 'empty' ? 204 : 200, body, split }
        const response = post ? client.syncConfig(packet) : client.health()
        if (form === 'invalid') {
          await assert.rejects(response, (e) => e instanceof SchedulerApiError && e.code === 'invalid_json')
        } else assert.deepEqual(await response, form === 'empty' ? { ok: true } : packet)
        assert.deepEqual(requests, [
          post
            ? ['POST', '/internal/v1/config/sync', String(wire.length), wire]
            : ['GET', '/internal/v1/health', undefined, Buffer.alloc(0)],
        ])
      },
    ),
    {
      seed: 1930310,
      numRuns: 48,
      examples: [
        [false, 'empty', '', 1],
        [true, 'single', '配置', 2],
        [true, 'split', 'a', 1],
        [false, 'split', 'b', 2],
        [true, 'split', 'c', 3],
        [true, 'invalid', 'broken', 1],
      ],
    },
  )
})

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import test from 'node:test'
import fc from 'fast-check'
import { bindResponseLogPersistence } from '../../src/lib/admin/request-log.mjs'
import { readBody } from '../../src/lib/http/respond.mjs'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'

const routes = [
  ['handleProtocol', 'openai.responses', 'go-worker-pool', '/v1/responses'],
  ['handleSearch', 'openai.search', 'codex-search', '/v1/alpha/search'],
  ['handleImages', 'openai.images', 'codex-images', '/v1/images/edits'],
]

for (const [name, protocol, via, path] of routes) {
  test(`${protocol} preserves request ownership, billing and log state across response orderings`, async () => {
    const outcome = fc.constantFrom('denied', 'invalid body', 'early return', 'throw', 'tap throws', 'writer throws')
    const timing = fc.constantFrom('sync finish', 'delayed finish', 'close first', 'finish-only adapter')
    await fc.assert(
      fc.asyncProperty(
        outcome,
        timing,
        fc.integer({ min: 0, max: 100 }),
        fc.boolean(),
        async (result, delivery, group, projected) => {
          const req = Readable.from([Buffer.from('{')])
          Object.assign(req, {
            headers: {},
            rawBodyBytes: Buffer.alloc(256),
            rawBody: 'fixture',
            presentedApiKey: 'fixture-key',
          })
          const res = Object.assign(new EventEmitter(), { statusCode: 200 })
          if (delivery !== 'finish-only adapter') res.writableEnded = false
          const order = [],
            rows = []
          let context,
            aborts = 0,
            groupReads = 0
          const rate = (group + 1) / 4
          function respond(status) {
            res.statusCode = status
            if (delivery !== 'finish-only adapter') res.writableEnded = true
            if (delivery === 'sync finish') res.emit('finish')
          }
          const sut = createHandleProtocol({
            cfg: { limits: { max_body_bytes: 4096 } },
            routingConfig: {},
            stats: { errors: 0 },
            groupsRepo: {
              rateMultiplier(id) {
                assert.equal(id, group)
                groupReads++
                return rate
              },
            },
            requestLog: {
              start(_req, meta) {
                assert.equal(_req, req)
                assert.deepEqual(meta, { protocol, pathName: path })
                order.push('start')
                return (context = { request_id: 'route-log', mode: 'debug' })
              },
              bindLifecycle(ctx) {
                assert.equal(ctx, context)
                order.push('bind')
              },
              tapResponse(ctx) {
                assert.equal(ctx, context)
                order.push('tap')
                if (result === 'tap throws') throw new Error('fixture tap failure')
              },
              abort(ctx) {
                assert.equal(ctx, context)
                aborts++
                ctx._liveSettled = true
              },
              finish(ctx, row) {
                assert.equal(ctx, context)
                rows.push(row)
                if (result === 'writer throws') throw new Error('fixture writer failure')
              },
            },
            requireAuth() {
              order.push('auth')
              req.apiKeyKind = 'managed'
              req.apiKeyRecord = { id: 'key-7', user_id: 0, group_id: group }
              if (projected) req.apiKeyRecord._authProjection = { groupId: group, groupRateMultiplier: rate }
              if (result === 'throw') throw new Error('fixture auth failure')
              if (result === 'early return') {
                res.writableEnded = false
                return false
              }
              if (result === 'denied') {
                req.authError = { code: 'fixture_denial', message: 'Fixture denied', status: 401 }
                respond(401)
                return false
              }
              return true
            },
            readBody(request, limit) {
              assert.equal(order.at(-1), 'auth')
              return readBody(request, limit)
            },
            json(_res, status) {
              assert.equal(_res, res)
              respond(status)
            },
          })
          const call = () =>
            name === 'handleProtocol'
              ? sut.handleProtocol(req, res, protocol, path)
              : name === 'handleImages'
                ? sut.handleImages(req, res, path, 'edits')
                : sut.handleSearch(req, res, path)
          if (result === 'throw' || result === 'tap throws') await assert.rejects(call, /fixture (auth|tap) failure/)
          else await call()
          assert.deepEqual(order, result === 'tap throws' ? ['start', 'bind', 'tap'] : ['start', 'bind', 'tap', 'auth'])
          assert.equal(res._kinRequestId, context.request_id)
          assert.deepEqual([req.rawBody, req.rawBodyBytes], [null, null])
          if (delivery === 'close first') res.emit('close')
          res.emit('finish')
          res.emit('close')
          res.emit('finish')
          const aborted = ['throw', 'early return', 'tap throws'].includes(result)
          assert.equal(aborts, Number(aborted || result === 'writer throws'))
          assert.equal(rows.length, Number(!aborted))
          assert.equal(groupReads, Number(!aborted && !projected))
          assert.equal(res.listenerCount('finish') + res.listenerCount('close') + req.listenerCount('aborted'), 0)
          if (aborted) return
          const [row] = rows
          assert.deepEqual(
            [row.protocol, row.via, row.api_key_kind, row.api_key_id, row.user_id, row.group_id, row.rate_multiplier],
            [protocol, via, 'managed', 'key-7', 0, group, rate],
          )
          assert.equal(row.status, result === 'denied' ? 401 : 400)
          assert.equal(row.error_code, result === 'denied' ? 'fixture_denial' : 'invalid_json')
          assert.equal(row.api_key_presented, result === 'denied' ? 'fixture-key' : undefined)
          assert.equal(Object.hasOwn(row, 'outbound_headers_source'), name === 'handleProtocol')
        },
      ),
      { seed: 91035, numRuns: 72, examples: [['denied', 'sync finish', 0, true]] },
    )
  })
}

test('aborting the log releases its payload exactly once, including when the writer abort hook throws', () => {
  const events = fc.array(fc.constantFrom('finish', 'close', 'persist', 'exit'), { maxLength: 20 })
  fc.assert(
    fc.property(fc.boolean(), fc.boolean(), events, (threw, abortThrows, tail) => {
      const res = Object.assign(new EventEmitter(), { writableEnded: false })
      let writes = 0
      let aborts = 0
      let releases = 0
      const log = bindResponseLogPersistence(
        res,
        () => {
          writes++
        },
        {
          logCtx: {},
          requestLog: {
            abort() {
              aborts++
              if (abortThrows) throw new Error('fixture abort')
            },
          },
          onAbort() {
            releases++
          },
        },
      )
      if (abortThrows) assert.throws(() => log.settleOnExit({ threw }), /fixture abort/)
      else assert.equal(log.settleOnExit({ threw }), 'aborted')
      for (const event of [...tail, 'persist', 'exit']) {
        if (event === 'persist') assert.equal(log.persist(), false)
        else if (event === 'exit') assert.equal(log.settleOnExit(), 'settled')
        else res.emit(event)
      }
      assert.deepEqual(
        [writes, aborts, releases, res.listenerCount('finish'), res.listenerCount('close')],
        [0, 1, 1, 0, 0],
      )
    }),
    { seed: 89144, numRuns: 128 },
  )
})

import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import test from 'node:test'
import fc from 'fast-check'

test('e2b80c3a9 incompatible thinking settings are stateless regardless of surrounding whitespace', async () => {
  const { stateOfReason } = await import('../../src/lib/pool/schedule-state.mjs')
  fc.assert(
    fc.property(fc.nat(8), fc.nat(8), (left, right) => {
      const reason = ' '.repeat(left) + 'thinking_incompatible' + '\t'.repeat(right)
      assert.deepEqual(stateOfReason(reason), { state: 'on', scope: null, soft: false, text: '' })
      assert.equal(stateOfReason(reason.trim() + '_unknown'), null)
    }),
    { seed: 965031, numRuns: 32 },
  )
})

test('05e94317a supported credit plans use exact normalized names', async () => {
  const { isProApiCreditPlan } = await import('../../src/lib/oauth/openai-api-credits.mjs')
  fc.assert(
    fc.property(fc.constantFrom('prolite', 'pro', 'promax'), fc.uuid(), (plan, other) => {
      assert.equal(isProApiCreditPlan('  ' + plan.toUpperCase() + '  '), true)
      assert.equal(isProApiCreditPlan(plan + other), false)
      assert.equal(isProApiCreditPlan(null), false)
      assert.equal(isProApiCreditPlan('plus'), false)
    }),
    { seed: 784092, numRuns: 36 },
  )
})

test('f9224d85f ordinary endpoint views keep the order and exclude managed entries with either source id', async () => {
  const { ordinaryEndpointView } = await import('../../src/lib/admin/openai-apikey.mjs')
  assert.equal(typeof ordinaryEndpointView, 'function')
  fc.assert(
    fc.property(fc.array(fc.tuple(fc.boolean(), fc.boolean()), { maxLength: 28 }), (choices) => {
      const entries = choices.map(([a, b], i) =>
        Object.freeze({
          id: String(i),
          source_vm_id: a ? 'vm' : '',
          source_account_id: b ? 'acct' : '',
        }),
      )
      const endpoint = Object.freeze({ id: 'endpoint', api_key_entries: Object.freeze(entries) })
      const expected = entries.filter((_, i) => !choices[i][0] && !choices[i][1])
      const result = ordinaryEndpointView(endpoint)
      if (entries.length && !expected.length) assert.equal(result, null)
      else assert.deepEqual(result, { id: 'endpoint', api_key_entries: expected })
    }),
    { seed: 167234, numRuns: 72, examples: [[[]], [[[true, false]]], [[[false, true]]]] },
  )
})

test('5eddcef7e listed but unbound accounts never inherit stale binding metadata', async () => {
  const { buildOpenaiApiKeyList } = await import('../../src/lib/admin/openai-apikey.mjs')
  const row = fc.record({
    has_key: fc.boolean(),
    pro_eligible: fc.boolean(),
    claim_status: fc.constantFrom('eligible', 'pending', 'claimed', 'unknown', 'ineligible'),
  })
  fc.assert(
    fc.property(fc.array(row, { minLength: 1, maxLength: 16 }), (flags) => {
      const vms = flags.map((_, i) => ({ id: 'vm-' + i }))
      const columns = ['key_id', 'endpoint_id', 'call_status', 'call_reason', 'call_error']
      const records = flags.map((state, i) => ({
        ...state,
        account_id: 'a-' + i,
        ...Object.fromEntries(columns.map((name) => [name, name + i])),
      }))
      const manager = { view: (vm) => records[vms.indexOf(vm)] }
      const items = buildOpenaiApiKeyList(vms, manager, null, 'UTC').items
      const expected = records.filter(
        (r) => r.has_key || r.pro_eligible || ['pending', 'claimed'].includes(r.claim_status),
      )
      assert.deepEqual(
        items.map((item) => item.account_id),
        expected.map((item) => item.account_id),
      )
      for (const [i, state] of expected.entries()) {
        for (const name of columns) assert.equal(items[i][name], state.has_key ? state[name] : null)
      }
    }),
    { seed: 110543, numRuns: 52, examples: [[[{ has_key: false, pro_eligible: true, claim_status: 'pending' }]]] },
  )
})

test('9b5f826f7 closing waits for a received callback but cancels an unconfirmed request', async () => {
  const { CodexBrowserLoginService } = await import('../../src/lib/oauth/codex-browser-login.mjs')
  assert.equal(typeof CodexBrowserLoginService.prototype.settleBeforeClose, 'function')
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), fc.uuid(), async (received, accepted, id) => {
      const saved = Promise.withResolvers()
      const events = []
      const state = {
        purpose: 'oauth',
        status: accepted ? 'oauth_complete' : 'error',
        message: 'test failure',
        result: { ok: true },
        siwc_session_id: id,
      }
      const service = Object.assign(Object.create(CodexBrowserLoginService.prototype), {
        jobs: new Map([[id, { callbackPromise: received ? Promise.resolve() : null, promise: saved.promise }]]),
        cancel: async (key) => events.push(['cancel', key]),
        browserManager: {
          state(key) {
            events.push(['read', key])
            return state
          },
        },
      })
      const closing = service.settleBeforeClose(id)
      await Promise.resolve()
      if (received) assert.deepEqual(events, [])
      else assert.deepEqual(events[0], ['cancel', id])
      saved.resolve()
      const answer = await closing
      assert.deepEqual(events, [...(received ? [] : [['cancel', id]]), ['read', id]])
      assert.deepEqual(
        answer,
        accepted
          ? { status: state.status, result: state.result, siwc_session_id: id }
          : { status: 'error', message: state.message },
      )
    }),
    { seed: 836049, numRuns: 32 },
  )
})

test('4bf9f13dc closing an idle relay releases each incomplete loopback connection', async () => {
  const { createBoundProxyRelay } = await import('../../src/lib/openai-api/platform-browser.mjs')
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (count) => {
      const peer = net.createServer()
      const sockets = []
      const requests = []
      let relay
      try {
        peer.listen(0, '127.0.0.1')
        await once(peer, 'listening')
        relay = await createBoundProxyRelay('http://127.0.0.1:' + peer.address().port)
        for (let i = 0; i < count; i++) {
          const accepted = once(peer, 'connection', { signal: AbortSignal.timeout(2500) })
          const request = http.request(relay.url, { method: 'CONNECT', path: 'example.invalid:443' })
          requests.push(request)
          request.on('error', () => {})
          request.end()
          const [socket] = await accepted
          socket.resume()
          sockets.push(socket)
        }
        const released = sockets.map((s) => once(s, 'close', { signal: AbortSignal.timeout(2500) }))
        await Promise.all([relay.close(), ...released])
        assert.ok(sockets.every((s) => s.destroyed))
      } finally {
        for (const req of requests) req.destroy()
        for (const socket of sockets) socket.destroy()
        await relay?.close()
        peer.close()
      }
    }),
    { seed: 986433, numRuns: 6, endOnFailure: true, examples: [[1], [3]] },
  )
})

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { handleCodexSearch, handleCodexImages } from '../../src/lib/protocol/handle-codex.mjs'

const routes = ['search', 'generations', 'edits']
const phases = ['acquire', 'switch', 'missing', 'before', 'failure']

function fixture(t) {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'json-lease-'))
  t.after(() => fs.rmSync(projectRoot, { recursive: true }))
  fs.mkdirSync(path.join(projectRoot, 'vms'))
  for (const id of ['one', 'two']) {
    fs.writeFileSync(
      path.join(projectRoot, 'vms', id + '.json'),
      JSON.stringify({
        id,
        platform: 'openai',
        family: 'codex',
        schedulable: true,
        status: 'running',
        codex: { plan_type: 'plus', access_token: 'offline' },
      }),
    )
  }
  return async (kind, phase, close, status = 200) => {
    const search = kind === 'search'
    const req = new EventEmitter()
    const res = new EventEmitter()
    const disconnect = () => (close ? res.emit('close') : req.emit('aborted'))
    if (phase === 'before') {
      if (close) res.destroyed = true
      else req.aborted = true
    }
    req.headers = { 'user-agent': 'codex_exec/0.163.0', 'x-codex-image-turn-id': 'example' }
    const events = []
    const logBag = {}
    const stats = { errors: 0, requests: 0, by_route: {} }
    const payload = { usage: { output_tokens: 7 }, ...(status >= 400 && { error: { code: 'fixture' } }) }
    const schedulerRuntime = {
      async acquireNode(input) {
        events.push('acquire')
        assert.equal(input.protocol, search ? 'openai.search' : 'openai.images')
        assert.equal(input.isEphemeralProbe, search)
        assert.equal(input.sessionId, logBag.scheduler_session_id)
        if (phase === 'acquire') disconnect()
        return { lease_id: 'a', selected_node: { node_id: phase === 'missing' ? 'missing' : 'one' } }
      },
      async switchNode(input) {
        events.push('switch:' + input.release_lease_id)
        if (phase === 'switch' || phase === 'missing') disconnect()
        return { lease_id: 'b', selected_node: { node_id: 'two' } }
      },
      async commitLease(id) {
        events.push('commit:' + id)
      },
      async releaseLease(id, { outcome }) {
        events.push(`release:${id}:${outcome}`)
      },
    }
    const post = async ({ vm }) => {
      events.push('post:' + vm.id)
      if (phase === 'throw') throw new Error('injected')
      if (phase === 'failure') disconnect()
      if (vm.id === 'one' && ['switch', 'failure', 'retry'].includes(phase)) {
        return { status: 503, text: '{}' }
      }
      return { status, text: JSON.stringify(payload) }
    }
    const handle = search ? handleCodexSearch : handleCodexImages
    const result = handle({
      projectRoot,
      kind,
      req,
      res,
      logBag,
      stats,
      schedulerRuntime,
      body: search
        ? { model: 'gpt-6.1-sol', commands: { search_query: [{ q: 'sample' }] } }
        : { model: 'gpt-image-2.5-flare', prompt: 'fixture' },
      ops: search ? { postCodexSearch: post } : { postCodexJson: post },
      recordFinal400: (item) => events.push('record:' + item.status),
      json: (_, code, body) => {
        events.push('send:' + code)
        return body
      },
    })
    if (phase === 'throw') await assert.rejects(result, /injected/)
    else assert.deepEqual(await result, phases.includes(phase) ? undefined : payload)
    assert.equal(req.listenerCount('aborted'), 0)
    assert.equal(res.listenerCount('close'), 0)
    return { events, logBag, stats, payload }
  }
}

test('disconnection before dispatch or handoff never commits a late lease or starts another request', async (t) => {
  const run = fixture(t)
  const expected = {
    before: [],
    acquire: ['acquire', 'release:a:aborted'],
    switch: ['acquire', 'post:one', 'switch:a', 'release:b:aborted'],
    missing: ['acquire', 'switch:a', 'release:b:aborted'],
    failure: ['acquire', 'post:one', 'release:a:aborted'],
  }
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...routes),
      fc.constantFrom(...phases),
      fc.boolean(),
      async (kind, phase, close) => {
        const { events, logBag, stats } = await run(kind, phase, close)
        assert.deepEqual(events, expected[phase])
        assert.equal(logBag.final_state, 'cancelled')
        assert.equal(stats.requests, Number(expected[phase].includes('post:one')))
      },
    ),
    {
      seed: 183934,
      numRuns: 20,
      examples: routes.flatMap((kind) => phases.flatMap((phase) => [false, true].map((close) => [kind, phase, close]))),
    },
  )
})

test('normal completion, one retry and thrown operations each settle the owned lease exactly once', async (t) => {
  const run = fixture(t)
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...routes),
      fc.constantFrom('ok', 'retry', 'throw'),
      fc.constantFrom(200, 201, 400, 404),
      async (kind, phase, status) => {
        const { events, logBag, stats, payload } = await run(kind, phase, false, status)
        const search = kind === 'search'
        assert.equal(stats.requests, 1)
        assert.deepEqual(stats.by_route, { [search ? 'openai.search' : 'openai.images']: 1 })
        const expected = ['acquire', 'post:one']
        if (phase === 'throw') return assert.deepEqual(events, [...expected, 'release:a:error'])
        const id = phase === 'retry' ? 'b' : 'a'
        if (phase === 'retry') expected.push('switch:a', 'post:two')
        expected.push('commit:' + id, `release:${id}:ok`)
        if (status === 400) expected.push('record:400')
        assert.deepEqual(events, [...expected, 'send:' + status])
        assert.equal(stats.errors, Number(status >= 400))
        assert.equal(logBag.final_state, status < 300 ? 'verified' : 'upstream_error')
        assert.deepEqual(logBag.image_usage, !search && status < 400 ? payload.usage : undefined)
      },
    ),
    {
      seed: 183935,
      numRuns: 42,
      examples: [
        ['search', 'retry', 400],
        ['edits', 'ok', 200],
        ['generations', 'throw', 201],
      ],
    },
  )
})

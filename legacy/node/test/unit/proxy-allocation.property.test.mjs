import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { makeTestProxyPool } from '../lib/proxy-pool.mjs'

const spec = fc.record({
  status: fc.constantFrom('ok', 'fail', 'unknown', 'dead', 'warming'),
  enabled: fc.boolean(),
  ipv6: fc.boolean(),
  owner: fc.constantFrom(null, 'mine', 'other'),
  load: fc.nat(6),
})

function row({ status, enabled, ipv6, owner, load }, i) {
  return {
    id: 'px-' + i,
    status,
    enabled,
    host: ipv6 ? '2001:db8::1' : '192.0.2.3',
    scheme: 'socks5',
    port: 1000 + i,
    owner_user_id: owner,
    bound_vm_ids: Array.from({ length: load }, (_, j) => 'slot-' + i + '-' + j),
  }
}
function local(node = '') {
  return {
    id: 'px-local' + (node ? '-' + node : ''),
    scheme: 'local',
    kind: 'local',
    host: 'local',
    port: 0,
    enabled: true,
    status: 'ok',
    bound_vm_ids: [],
  }
}

// The reference materializes a complete prospective list, partitions by
// ownership, then uses a stable sort. Production selects a minimum in one pass.
function pick(rows, owner, fallback, limit, node, ipv6) {
  const target = local(node).id
  const candidates = rows.filter(
    (p) =>
      p.enabled &&
      !['dead', 'fail'].includes(p.status) &&
      (p.kind !== 'local' || p.id === target) &&
      (ipv6 || !p.host.includes(':')) &&
      p.bound_vm_ids.length < limit,
  )
  let eligible = candidates.filter((p) => (p.owner_user_id ?? null) === owner)
  if (!eligible.length && owner && fallback) eligible = candidates.filter((p) => !p.owner_user_id)
  const score = (p) => ['ok', 'unknown', 'warming'].indexOf(p.status)
  return eligible.sort((a, b) => score(a) - score(b) || a.bound_vm_ids.length - b.bound_vm_ids.length)[0]?.id ?? null
}
test('dry allocation and commit agree for missing node rows, owner fallback, stable ties and capacity', async (t) => {
  let node
  const pool = await makeTestProxyPool(t, { vmNodeOf: () => node })
  t.mock.method(pool, 'save', () => {})
  const options = fc.record({
    own: fc.boolean(),
    fallback: fc.boolean(),
    ipv6: fc.boolean(),
    limit: fc.integer({ min: 1, max: 5 }),
    node: fc.constantFrom(null, 'a', 'b'),
    local: fc.boolean(),
    other: fc.boolean(),
  })
  const base = { own: false, fallback: false, ipv6: false, limit: 2, node: 'a', local: true, other: false }
  const good = { status: 'ok', enabled: true, ipv6: false, owner: null, load: 0 }
  fc.assert(
    fc.property(fc.array(spec, { maxLength: 40 }), options, (specs, opts) => {
      const rows = specs.map(row)
      if (opts.local) rows.unshift(local())
      if (opts.other) rows.splice(Math.floor(rows.length / 2), 0, local('b'))
      node = opts.node
      Object.assign(pool.state.config, { bind_limit: opts.limit, ipv6_enabled: opts.ipv6 })
      pool.state.proxies = rows
      pool._rebuildIndexes()
      const control = structuredClone(rows)
      const virtual = control.slice()
      if (node && opts.local && !virtual.some((p) => p.id === local(node).id)) {
        virtual.splice(virtual.findLastIndex((p) => p.kind === 'local') + 1, 0, local(node))
      }
      const owner = opts.own ? 'mine' : null
      const plan = { ownerUserId: owner, allowPlatformFallback: opts.fallback }
      const expected = pick(virtual, owner, opts.fallback, opts.limit, node, opts.ipv6)
      const preview = pool.allocateForVm('unassigned', { ...plan, dryRun: true })
      assert.deepEqual(rows, control)
      assert.equal(pool.findByVmId('unassigned'), null)
      assert.equal(preview?.id ?? null, expected)
      const actual = pool.allocateForVm('unassigned', plan)
      assert.equal(actual?.id ?? null, expected)
      assert.equal(pool.findByVmId('unassigned')?.id ?? null, expected)
      assert.equal(pool.state.proxies.filter((p) => p.bound_vm_ids.includes('unassigned')).length, expected ? 1 : 0)
    }),
    {
      seed: 440229,
      numRuns: 400,
      examples: [
        [[], base],
        [[good], base],
        [[good, good], { ...base, local: false }],
        [[good, { ...good, owner: 'mine', status: 'unknown', load: 1 }], { ...base, own: true, fallback: true }],
        [[], { ...base, own: true }],
        [[], { ...base, own: true, fallback: true }],
        [[], { ...base, other: true }],
      ],
      includeErrorInReport: true,
    },
  )
})

test('inventory counters equal independent per-row projections and expose no connection secrets', async (t) => {
  const pool = await makeTestProxyPool(t)
  fc.assert(
    fc.property(
      fc.array(spec, { maxLength: 40 }),
      fc.boolean(),
      fc.integer({ min: 1, max: 6 }),
      (specs, ipv6, limit) => {
        pool.state.proxies = specs.map((s, i) => ({ ...row(s, i), username: 'fixture', password: 'secret' }))
        Object.assign(pool.state.config, { ipv6_enabled: ipv6, bind_limit: limit })
        for (const ownerUserId of [undefined, null, 'mine', 'other']) {
          const got = pool.snapshot({ ownerUserId })
          const selected = specs.filter((p) => ownerUserId === undefined || p.owner === ownerUserId)
          const visible = selected.filter((p) => !p.ipv6 || ipv6)
          const enabled = visible.filter((p) => p.enabled && p.status !== 'dead')
          assert.deepEqual(got.config, pool.getConfig())
          assert.deepEqual(got.totals, {
            total: selected.length,
            free: enabled.filter((p) => p.load === 0).length,
            open: enabled.filter((p) => p.load < limit).length,
            bound: selected.filter((p) => p.load > 0).length,
            ok: enabled.filter((p) => p.status === 'ok').length,
            dead: selected.filter((p) => !p.enabled || p.status === 'dead').length,
            blocked: selected.length - visible.length,
            probing: false,
            slots_used: selected.reduce((v, p) => v + p.load, 0),
            slots_cap: limit * selected.length,
            bind_limit: limit,
          })
          assert.deepEqual(
            got.proxies.map((p) => p.id),
            pool.state.proxies
              .filter((p) => ownerUserId === undefined || p.owner_user_id === ownerUserId)
              .map((p) => p.id),
          )
          for (const p of got.proxies) {
            assert.ok(!('username' in p) && !('password' in p))
            p.bound_vm_ids.push('caller-only')
          }
          assert.ok(pool.state.proxies.every((p) => !p.bound_vm_ids.includes('caller-only')))
        }
      },
    ),
    { seed: 440230, numRuns: 160, includeErrorInReport: true },
  )
})

test('moving an existing slot clears every stale copy, including disabled rows, without removing other slots', async (t) => {
  const pool = await makeTestProxyPool(t)
  t.mock.method(pool, 'save', () => {})
  fc.assert(
    fc.property(fc.array(fc.boolean(), { minLength: 2, maxLength: 30 }), fc.nat(1000), (duplicate, choice) => {
      const target = choice % duplicate.length
      const rows = duplicate.map((exists, i) => ({
        ...row({ status: 'ok', enabled: i === target, load: 1 }, i),
        bound_vm_ids: ['keep-' + i, ...(exists ? ['move'] : [])],
      }))
      pool.state.proxies = rows
      pool.state.config.bind_limit = 4
      pool._rebuildIndexes()
      assert.equal(pool.bind(rows[target].id, 'move').ok, true)
      assert.equal(pool.findByVmId('move').id, rows[target].id)
      for (const [i, p] of rows.entries())
        assert.deepEqual(p.bound_vm_ids, ['keep-' + i, ...(i === target ? ['move'] : [])])
      pool.unbindVm('move')
      assert.equal(pool.findByVmId('move'), null)
      for (const [i, p] of rows.entries()) assert.deepEqual(p.bound_vm_ids, ['keep-' + i])
    }),
    { seed: 440231, numRuns: 120, includeErrorInReport: true },
  )
})

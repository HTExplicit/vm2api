import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import fc from 'fast-check'

// Import the declarations' targets only. Evaluating the gateway entry point
// would start listeners and background jobs.
const entry = fs.readFileSync(new URL('../../src/server.mjs', import.meta.url), 'utf8')
function namedImports(file) {
  const names = new Map()
  for (const [, list, dependency] of entry.matchAll(/import\s*\{([^{}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    if (dependency !== file) continue
    for (const item of list.replace(/\/\/[^\n]*/g, '').split(',')) {
      if (!item.trim()) continue
      const [original, alias = original] = item.trim().split(/\s+as\s+/)
      names.set(alias, original)
    }
  }
  return names
}

test('3b1929791 every named registry import in the gateway resolves to a real export', async () => {
  const registry = await import('../../src/lib/vm/vm-registry.mjs')
  const bindings = namedImports('./lib/vm/vm-registry.mjs')
  assert.ok(bindings.size > 0)
  for (const name of bindings.values()) assert.equal(Object.hasOwn(registry, name), true, name)
})

test('0d2ce559b every schedule hold constant used in a gateway condition is bound', async () => {
  const policy = await import('../../src/lib/pool/schedule-state.mjs')
  const bindings = namedImports('./lib/pool/schedule-state.mjs')
  const uses = [...entry.matchAll(/\.reason\s*===\s*(HOLD_[A-Z_]+)/g)].map((match) => match[1])
  assert.ok(uses.includes('HOLD_PROXY'))
  for (const name of new Set(uses)) {
    assert.ok(bindings.has(name), name)
    const reason = policy[bindings.get(name)]
    assert.equal(typeof reason, 'string')
    assert.ok(reason.length > 0)
  }
})

test('b5e436201 omitted helper defaults have the same canonical representation as explicit legacy defaults', async () => {
  const { egressConfigFor, egressConfigBody } = await import('../../src/lib/vm/egress.mjs')
  fc.assert(
    fc.property(fc.uuid(), fc.integer({ min: 10000, max: 20000 }), fc.boolean(), (id, number, forwarding) => {
      const input = {
        proxyId: id,
        proxyUrl: '',
        listenTcp: '127.0.0.1:' + number,
        listenDns: '127.0.0.1:' + (number + 1),
        domainForward: forwarding,
        env: {},
      }
      const explicit = { ...input, dnsUpstream: '', dnsEmptyTypes: [], routes: [] }
      const canonical = egressConfigFor(explicit)
      const legacy = { proxy_url: '', listen_tcp: input.listenTcp, listen_dns: input.listenDns }
      if (forwarding) legacy.domain_forward = true
      assert.deepEqual(canonical, { proxy_id: id, ...legacy })
      assert.equal(egressConfigBody(egressConfigFor(input)), egressConfigBody(canonical))
    }),
    { seed: 97355, numRuns: 32 },
  )
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { catalogIndexes } from '../../src/lib/protocol/gpt-ids.mjs'
import { getModelEntry, resolvePolicyModelId } from '../../src/lib/protocol/model-policy.mjs'
import { canonicalizePoolModelId, sameClaudeFamilyVersion } from '../../src/lib/protocol/pool-model-policy.mjs'
import { modelMatchesAllowlist } from '../../src/lib/pool/slot-model-gate.mjs'

// A specification in terms of public policy resolution and pairwise membership.
// It never consults a prepared allowlist or the index under test.
function names(model) {
  const raw = String(model || '').trim()
  if (!raw) return []
  const entry = getModelEntry(raw)
  return [raw, resolvePolicyModelId(raw) || raw, entry?.id || '', ...(entry?.aliases || [])]
    .map((v) => String(v).toLowerCase())
    .filter(Boolean)
}

function matches(a, b) {
  if (a === b || canonicalizePoolModelId(a) === canonicalizePoolModelId(b)) return true
  const [short, long] = a.length < b.length ? [a, b] : [b, a]
  return sameClaudeFamilyVersion(a, b) !== false && long.slice(0, short.length + 1) === short + '-'
}

function expected(model, allowed) {
  const list = Array.isArray(allowed) ? allowed.map((v) => String(v || '').trim()).filter(Boolean) : []
  if (!list.length) return true
  const alternatives = list.flatMap(names)
  return names(model).some((a) => alternatives.some((b) => matches(a, b)))
}

const model = fc.oneof(
  fc.constantFrom(
    'claude-opus-5',
    'Opus',
    'claude-5-opus',
    'claude-opus-5-5',
    'claude-opus-5-20260101',
    'claude-sonnet-5.5',
    'claude-5-5-sonnet',
    'foo',
    'foo-s',
    'foos',
    'vendor/gpt-6.2-sol',
    'gpt-6.2-sol',
    'gpt-6.2-sol-fast',
    'abc[1m]',
    'a-',
    '',
    '  ',
    'İ',
  ),
  fc.string(),
)

test('single and indexed lists agree with pairwise policy membership for every slot and every order', () => {
  fc.assert(
    fc.property(model, model, fc.array(fc.oneof(model, fc.constant(null)), { maxLength: 10 }), (query, other, raw) => {
      const indexes = catalogIndexes()
      const inputs = [Object.freeze(raw), [other], raw.slice().reverse(), null, [], raw]
      for (const list of inputs) {
        for (const name of [query, other]) {
          const result = expected(name, list)
          assert.equal(modelMatchesAllowlist(name, list), result)
          assert.equal(modelMatchesAllowlist(name, list, indexes), result)
        }
      }
    }),
    {
      seed: 853089,
      numRuns: 160,
      examples: [
        ['claude-opus-5', 'claude-opus-5-5', ['claude-opus-5-5']],
        ['foo', 'foos', ['foo-s', 'foo-s', null]],
        ['gpt-6.2-sol', 'vendor/gpt-6.2-sol', ['   ']],
      ],
    },
  )
})

test('normalization is local to one batch and reads each source list just once', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 32 }), (length) => {
      const allowed = Array.from({ length }, (_, i) => 'local-model-' + (i + 1))
      let reads = 0
      const list = new Proxy(allowed, {
        get(target, key, receiver) {
          if (/^\d+$/.test(String(key))) reads++
          return Reflect.get(target, key, receiver)
        },
      })
      const indexes = catalogIndexes()
      for (const id of allowed) assert.equal(modelMatchesAllowlist(id, list, indexes), true)
      assert.equal(modelMatchesAllowlist('unrelated', list, indexes), false)
      assert.equal(reads, length)
      allowed.splice(0, length, 'different')
      assert.equal(modelMatchesAllowlist('local-model-1', list, catalogIndexes()), false)
      assert.equal(modelMatchesAllowlist('different', list, catalogIndexes()), true)
    }),
    { seed: 721489, numRuns: 32 },
  )
})

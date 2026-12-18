import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { parsePlatformCreditSummary } from '../../src/lib/openai-api/platform-adapter.mjs'

const now = Date.UTC(2026, 0, 1)
const seconds = now / 1000
const future = seconds + 60
const sample = { id: 'g', effective_at: seconds, expires_at: future, grant_amount: '2', used_amount: '1' }
const parse = (rows) => parsePlatformCreditSummary(JSON.stringify({ grants: { data: rows } }), now)

test('null and malformed rows cannot discard neighboring valid credit observations', () => {
  fc.assert(
    fc.property(fc.nat(8), fc.nat(8), (a, b) => {
      const left = Array.from({ length: a }, (_, i) => ({ ...sample, id: 'a' + i }))
      const right = Array.from({ length: b }, (_, i) => ({ ...sample, id: 'b' + i, expires_at: null }))
      const invalid = [null, 0, false, {}, [], { ...sample, expires_at: 'invalid' }, { ...sample, effective_at: 1e15 }]
      assert.deepEqual(parse([...left, ...invalid, sample, ...right]), parse([...left, sample, ...right]))
    }),
    { seed: 1250436, numRuns: 60, examples: [[0, 0]] },
  )
})

test('the first expiry follows chronological order even across years with different ISO widths', () => {
  fc.assert(
    fc.property(fc.integer({ min: 10000, max: 250000 }), fc.nat(3600), fc.boolean(), (year, offset, reverse) => {
      const near = { ...sample, expires_at: future + offset, grant_amount: '3.2' }
      const far = { ...sample, expires_at: Date.UTC(year, 0, 1) / 1000 }
      const result = parse(reverse ? [far, near] : [near, far])
      assert.equal(result.next_expiring_at, new Date(near.expires_at * 1000).toISOString())
      assert.equal(result.next_expiring_amount, '2.2')
    }),
    { seed: 1250437, numRuns: 80, examples: [[10000, 0, false]] },
  )
})

function decimal(units, scale) {
  const digits = units.toString().padStart(scale + 1, '0')
  if (!scale) return digits
  const rest = digits.slice(-scale).replace(/0+$/, '')
  return digits.slice(0, -scale) + (rest ? '.' + rest : '')
}

test('the earliest active tie sums exact remainders without sorting or changing input order', () => {
  const amount = fc.bigInt({ min: 0n, max: 10n ** 28n })
  const grant = fc.record({
    granted: amount,
    used: amount,
    scale: fc.nat(18),
    usedScale: fc.nat(18),
    active: fc.constantFrom(-1, 0, 1),
    delay: fc.constantFrom(-1, 0, 1, 2, 1, 2, 3, null),
    scheduled: fc.boolean(),
    held: fc.boolean(),
  })
  fc.assert(
    fc.property(fc.array(grant, { maxLength: 40 }), (records) => {
      const rows = records.map((r, i) => ({
        id: 'row-' + i,
        grant_amount: decimal(r.granted, r.scale),
        used_amount: decimal(r.used, r.usedScale),
        effective_at: seconds + r.active,
        expires_at: r.delay === null ? null : seconds + r.delay,
        is_scheduled: r.scheduled,
        is_held_for_prepaid_transition: r.held,
      }))
      const eligible = records
        .map((r, i) => ({
          ...r,
          id: rows[i].id,
          remainder: r.granted * 10n ** BigInt(18 - r.scale) - r.used * 10n ** BigInt(18 - r.usedScale),
        }))
        .filter(
          (r) => r.active <= 0 && !r.held && !r.scheduled && r.remainder > 0n && (r.delay === null || r.delay > 0),
        )
      const result = parse(rows)
      const expected = eligible.map((row) => [row.id, decimal(row.remainder, 18)])
      assert.deepEqual(
        result.grants.map((r) => [r.id, r.remaining]),
        expected,
      )
      const delay = Math.min(...eligible.map((r) => r.delay ?? Infinity))
      const total = eligible.filter((r) => r.delay === delay).reduce((sum, r) => sum + r.remainder, 0n)
      assert.equal(result.next_expiring_at, delay === Infinity ? null : new Date(now + delay * 1000).toISOString())
      assert.equal(result.next_expiring_amount, delay === Infinity ? null : decimal(total, 18))
      assert.equal(result.balance, null)
      assert.equal(result.paid_balance, null)
    }),
    { seed: 1250438, numRuns: 400 },
  )
})

test('earlier remainders replace a later tie and equal expiries preserve sub-cent precision', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 18 }), fc.integer({ min: 1, max: 24 }), (scale, count) => {
      const base = { ...sample, grant_amount: decimal(10n ** BigInt(scale) + 1n, scale) }
      const later = { ...sample, expires_at: future + 1 }
      const rows = [later, later, ...Array(count).fill(base), later, { ...sample, expires_at: null }]
      const result = parse(rows)
      assert.equal(result.next_expiring_amount, decimal(BigInt(count), scale))
      assert.equal(result.next_expiring_at, new Date(future * 1000).toISOString())
    }),
    { seed: 1250439, numRuns: 120 },
  )
})

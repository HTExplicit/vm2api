import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { costColumnsFromUsage } from '../../src/lib/admin/pricing.mjs'
import { ULTRAFAST_PROMOTION_END } from '../../src/lib/admin/builtin-rates.mjs'
import { invalidatePriceCatalog, resolvePrice, setPriceCatalogTestHooks } from '../../src/lib/admin/price-catalog.mjs'

const before = ULTRAFAST_PROMOTION_END - 1
const model = 'gpt-6.2-sol'
const repo = new UsageLogsRepo({ prepare: () => ({}) })
const receipt = (id, at, fields = {}) => ({
  id: String(id),
  created_at: new Date(at).toISOString(),
  model,
  input_tokens: 1000,
  output_tokens: 100,
  service_tier: 'ultrafast',
  ...fields,
})

function catalog(t, overrides = {}) {
  const settings = { get: (name, fallback) => (name === 'model_price_overrides' ? overrides : fallback) }
  setPriceCatalogTestHooks({ settings, backgroundRefresh: false })
  t.after(() => setPriceCatalogTestHooks(null))
  resolvePrice(model, before)
}

test('repeated receipt and advisor model lookups are bounded within each price page', (t) => {
  let reads = 0
  const overrides = new Proxy(
    {},
    {
      get(target, key) {
        if (key === 'openai/' + model) reads++
        return target[key]
      },
    },
  )
  catalog(t, overrides)
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 64 }), fc.boolean(), (size, advisor) => {
      const rows = Array.from({ length: size }, (_, i) =>
        receipt(i, before - i, {
          input_tokens: i + 1,
          advisor_usage: advisor ? [{ model, input_tokens: 100 + i }] : null,
        }),
      )
      reads = 0
      repo._computeRepriceBatch([receipt('ref', before)])
      const perModel = reads
      assert.ok(perModel > 0)
      reads = 0
      const { updates } = repo._computeRepriceBatch(rows)
      assert.equal(updates.length, size)
      assert.notEqual(updates[0].total_cost, updates.at(-1).total_cost)
      assert.equal(reads, perModel, 'one catalog resolution per model and historical price period')
    }),
    { seed: 1250803, numRuns: 18 },
  )
})

test('interleaved promotion boundaries, allowances and model names never share a computed charge', (t) => {
  catalog(t)
  const line = fc.record({
    model: fc.constantFrom(model, 'gpt-6.2-astra', 'fixture-unknown'),
    input_tokens: fc.constantFrom(0, 1000, 272000, 272001),
    service_tier: fc.constantFrom('priority', 'ultrafast', 'default'),
    rate_multiplier: fc.constantFrom(0, 1, 1.5),
    subscription_allowance_multiplier: fc.constantFrom(null, 1, 2.5, 6),
  })
  fc.assert(
    fc.property(fc.array(line, { maxLength: 24 }), fc.boolean(), (extra, reverse) => {
      const rows = [
        receipt(0, before),
        receipt(1, before + 1),
        receipt(2, before - 1),
        ...extra.map((item, i) => receipt(i + 3, before + (i % 3), item)),
      ]
      if (reverse) rows.reverse()
      const { updates } = repo._computeRepriceBatch(rows, { writeActualCost: true })
      assert.deepEqual(
        updates.map((r) => r.id),
        rows.map((r) => r.id),
      )
      for (const [i, row] of rows.entries()) {
        const expected = costColumnsFromUsage(row, row.model, null, Date.parse(row.created_at), row)
        const saved = updates[i]
        assert.equal(saved.total_cost, expected.total_cost)
        assert.equal(saved.pricing_model, expected.pricing_model)
        assert.equal(
          saved.actual_cost,
          expected.total_cost == null ? null : expected.total_cost * (row.rate_multiplier ?? 1),
        )
      }
      const charge = (id) => updates.find((r) => r.id === id).total_cost
      assert.equal(charge('0'), charge('2'))
      assert.equal(charge('1'), 2 * charge('0'))
    }),
    { seed: 1250804, numRuns: 24 },
  )
})

test('price catalog changes are visible to the next synchronous batch', (t) => {
  const overrides = {}
  catalog(t, overrides)
  const rows = [receipt(1, before, { service_tier: 'default' })]
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 32 }), (rate) => {
      const quote = (input) => {
        overrides['openai/' + model] = { input, output: 1, cache_read: 0.1, cache_5m: 1, cache_1h: 2 }
        invalidatePriceCatalog()
        return repo._computeRepriceBatch(rows).updates[0].input_cost
      }
      assert.equal(quote(rate), rate / 1000)
      assert.equal(quote(rate + 1), (rate + 1) / 1000)
    }),
    { seed: 1250805, numRuns: 10 },
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { resolvePrice, setPriceCatalogTestHooks } from '../../src/lib/admin/price-catalog.mjs'
import { imageCostFromUsage } from '../../src/lib/admin/pricing.mjs'

const stamp = '2026-11-06T12:00:00.000Z'
const model = 'claude-opus-5'

test('sqlite price statements are reused without retaining limits, timestamps or a different database', (t) => {
  const sources = [1, 2].map((units) => {
    const db = createFrozenSqliteDatabase(':memory:')
    t.after(() => db.close())
    const repo = new UsageLogsRepo(db)
    const prepare = db.prepare.bind(db)
    const counts = new Map()
    const insert = prepare('INSERT INTO usage_logs(id, created_at, model, input_tokens) VALUES (?, ?, ?, ?)')
    const read = prepare('SELECT total_cost FROM usage_logs WHERE pricing_model IS NOT NULL')
    t.mock.method(db, 'prepare', (sql) => {
      if (/^(SELECT .*|UPDATE )usage_logs\b/s.test(sql)) counts.set(sql, (counts.get(sql) || 0) + 1)
      return prepare(sql)
    })
    return { db, repo, counts, insert, read, units }
  })
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 3 }), fc.integer({ min: -20, max: 20 }), (limit, shift) => {
      for (const { db, repo, counts, insert, read, units } of sources) {
        db.exec('DELETE FROM usage_logs')
        const at = new Date(Date.parse(stamp) + shift).toISOString()
        for (let i = 0; i < 4; i++) insert.run(String(i), at, model, units * 1_000_000)
        assert.equal(repo.backfillMissingCosts({ limit }), limit)
        assert.equal(read.all().length, limit)
        assert.equal(repo.repriceRange({ until: new Date(Date.parse(at) - 1) }).rows, 0)
        assert.equal(repo.repriceRange({ since: at, until: at }).changed, 4 - limit)
        assert.deepEqual(
          read.all().map((row) => row.total_cost),
          Array(4).fill(5 * units),
        )
        assert.equal(counts.size, 5)
        assert.equal(Math.max(...counts.values()), 1)
      }
    }),
    { seed: 1250806, numRuns: 20 },
  )
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 4 }), (size) => {
      const [a, b] = sources
      a.db.exec('DELETE FROM usage_logs')
      b.db.exec('DELETE FROM usage_logs')
      for (let i = 0; i < size; i++) b.insert.run(String(i), stamp, model, 2_000_000)
      a.repo.db = b.db
      try {
        assert.equal(a.repo.repriceRange({ since: stamp, until: stamp }).rows, size)
        assert.equal(a.repo.repriceRange().rows, size)
      } finally {
        a.repo.db = a.db
      }
      assert.equal(a.repo.repriceRange().rows, 0)
    }),
    { seed: 1250809, numRuns: 6 },
  )
})

test('image receipts reuse a quote without sharing token totals or accepting invalid splits', (t) => {
  const imageModel = 'gpt-image-2.6-flare'
  const repo = new UsageLogsRepo({ prepare: () => ({}) })
  let reads = 0
  const overrides = new Proxy(
    {},
    {
      get(target, key) {
        if (key === 'openai/' + imageModel) reads++
        return target[key]
      },
    },
  )
  const settings = { get: (name, fallback) => (name === 'model_price_overrides' ? overrides : fallback) }
  setPriceCatalogTestHooks({ settings, backgroundRefresh: false })
  t.after(() => setPriceCatalogTestHooks(null))
  resolvePrice(imageModel)
  reads = 0
  resolvePrice(imageModel)
  const perQuote = reads
  assert.ok(perQuote > 0)
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 25 }), fc.boolean(), (size, invalid) => {
      const rows = Array.from({ length: size }, (_, i) => ({
        id: String(i),
        created_at: stamp,
        protocol: 'openai.images',
        image_model: imageModel,
        image_usage: JSON.stringify({
          input_tokens: 4,
          output_tokens: i + 1,
          input_tokens_details: { text_tokens: 1, image_tokens: invalid && i === 0 ? 2 : 3 },
        }),
      }))
      const expected = rows.map((r) => imageCostFromUsage(JSON.parse(r.image_usage), imageModel).image_cost)
      reads = 0
      const { updates } = repo._computeRepriceBatch(rows)
      assert.deepEqual(
        updates.map((r) => r.total_cost),
        expected,
      )
      assert.equal(reads, perQuote)
      assert.equal(expected[0] == null, invalid)
      assert.notEqual(expected[0], expected.at(-1))
    }),
    { seed: 1250807, numRuns: 16 },
  )
})

test('exact model matches precede provider fallbacks across unclassified names', (t) => {
  const id = 'fixture-nonstandard'
  const rate = (input) => ({ input, output: 4, cache_read: 1, cache_5m: 2, cache_1h: 4 })
  t.after(() => setPriceCatalogTestHooks(null))
  fc.assert(
    fc.property(fc.boolean(), fc.boolean(), fc.boolean(), (exact, wildcard, snapshot) => {
      const overrides = {}
      if (exact) overrides['google/' + id] = rate(3)
      if (wildcard) overrides['anthropic/*'] = rate(1)
      const store = {
        model_price_overrides: overrides,
        price_catalog_modelsdev: snapshot ? { openai: { [id]: { price: rate(2) } } } : {},
      }
      setPriceCatalogTestHooks({ settings: { get: (key) => store[key] }, backgroundRefresh: false })
      const price = resolvePrice(id)
      assert.equal(price?.price.input ?? null, snapshot ? 2 : exact ? 3 : wildcard ? 1 : null)
      assert.equal(price?.platform ?? null, snapshot ? 'openai' : exact ? 'google' : wildcard ? 'anthropic' : null)
    }),
    {
      seed: 1250808,
      numRuns: 16,
      examples: [
        [false, true, false],
        [true, true, false],
        [true, true, true],
      ],
    },
  )
})

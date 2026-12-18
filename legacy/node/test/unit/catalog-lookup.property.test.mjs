import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { catalogIndexes, catalogModel, modelSlug } from '../../src/lib/protocol/gpt-ids.mjs'
import {
  getGptModelPolicy,
  resolveGptSpeedAlias,
  resetGptModelPolicy,
} from '../../src/lib/protocol/gpt-model-policy.mjs'
import { siwcCatalogSupportsTier, siwcModelAvailable } from '../../src/lib/vm/codex-siwc-store.mjs'
import { persistentCatalogEntry } from '../../src/lib/protocol/codex-persistent.mjs'

const ids = fc.constantFrom('gpt-a', 'GPT-A', 'gpt-a-fast', 'constructor', '__proto__', 'İ', 't', '')
const item = fc.record({
  id: ids,
  visible: fc.boolean(),
  catalog: fc.record({
    supported_in_api: fc.boolean(),
    service_tiers: fc.subarray([{ id: 'priority' }, { id: 'fast' }, { id: 'ultrafast' }]),
  }),
})

test('the final model component survives Unicode, empty components and nested prefixes', () => {
  fc.assert(
    fc.property(fc.array(fc.oneof(ids, fc.string()), { maxLength: 14 }), (pieces) => {
      const raw = pieces.join('/')
      assert.equal(modelSlug(raw), raw.split('/').at(-1))
    }),
    { seed: 328760, numRuns: 256, examples: [[['a', '', '']], [['İ', '🍃']]] },
  )
})

test('an index retains the first exact row per list, even if a later duplicate is visible', () => {
  fc.assert(
    fc.property(fc.array(item, { minLength: 12, maxLength: 60 }), ids, fc.boolean(), (rows, key, fetched) => {
      const lookups = catalogIndexes()
      Object.freeze(rows)
      for (const row of rows) {
        Object.freeze(row)
        Object.freeze(row.catalog)
        Object.freeze(row.catalog.service_tiers)
        for (const tier of row.catalog.service_tiers) Object.freeze(tier)
      }
      for (const list of [rows, rows.slice().reverse(), [], null, rows]) {
        const expected = list?.find((row) => row.id === key)
        const binding = { models: list, models_fetched_at: fetched ? 1 : null }
        const model = 'vendor/' + key
        assert.equal(catalogModel(list, key, lookups), expected)
        assert.equal(siwcModelAvailable(list, model, lookups), !list || !!expected)
        for (const tier of ['priority', 'ultrafast']) {
          const tiers = expected?.catalog.service_tiers
          const allowed = !!(
            expected?.visible &&
            expected.catalog.supported_in_api &&
            tiers.some((t) => (t.id === 'fast' ? 'priority' : t.id) === tier)
          )
          const support = !fetched && !expected ? null : allowed
          assert.equal(siwcCatalogSupportsTier(binding, model, tier, lookups), support)
          assert.equal(siwcCatalogSupportsTier({ ...binding, bound: false }, model, tier, lookups), false)
        }
      }
    }),
    { seed: 112583, numRuns: 144 },
  )
})

test('batch alias resolution follows the first case-insensitive policy key and refreshes on a new listing', (t) => {
  t.after(resetGptModelPolicy)
  const policy = getGptModelPolicy()
  fc.assert(
    fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom('fast', 'ultrafast'),
      (disabled, reversed, actual, suffix) => {
        const choices = [
          ['Gpt-Foo', { enabled: !disabled }],
          ['gpt-foo', { enabled: disabled }],
        ]
        if (reversed) choices.reverse()
        policy.models = Object.fromEntries(choices)
        const name = 'vendor/GPT-FOO-' + suffix
        const indexes = catalogIndexes()
        const first = (model) => resolveGptSpeedAlias(model, { allowSiwc: true, indexes })
        assert.deepEqual(first(name), resolveGptSpeedAlias(name, { allowSiwc: true }))
        assert.equal(first(name).base, choices[0][0])
        if (actual) policy.models['gpt-foo-' + suffix] = { enabled: true }
        else delete policy.models[choices[0][0]]
        assert.deepEqual(
          resolveGptSpeedAlias(name, { allowSiwc: true, indexes: catalogIndexes() }),
          resolveGptSpeedAlias(name, { allowSiwc: true }),
        )
      },
    ),
    { seed: 157182, numRuns: 48 },
  )
})

test('persistent metadata belongs to the first eligible entry of that exact list', () => {
  const messages = {
    persistent_instructions: 'local',
    persistent_turn_budget: { instructions: 'test', deadline_template: 'fixture', budget_seconds: 45 },
  }
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 40 }), fc.boolean(), (count, hidden) => {
      const catalog = { supported_in_api: true, model_messages: messages, supported_reasoning_levels: ['persistent'] }
      const row = { id: 'gpt-a', visible: true, catalog }
      const list = [
        ...Array.from({ length: count }, (_, n) => ({ id: 'other-' + n })),
        { ...row, visible: !hidden },
        { ...row, catalog: { ...catalog } },
      ]
      const byId = catalogIndexes()
      assert.equal(persistentCatalogEntry(list, 'prefix/gpt-a', byId), hidden ? null : catalog)
      assert.equal(persistentCatalogEntry(list.slice().reverse(), 'gpt-a', byId), list.at(-1).catalog)
    }),
    {
      seed: 797214,
      numRuns: 64,
      examples: [
        [14, true],
        [13, false],
      ],
    },
  )
})

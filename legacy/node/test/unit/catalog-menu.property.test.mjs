import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { codexClientCatalog, filterCodexTierAliases } from '../../src/lib/protocol/codex-client-catalog.mjs'
import {
  getGptModelPolicy,
  listGptSpeedAliases,
  resetGptModelPolicy,
} from '../../src/lib/protocol/gpt-model-policy.mjs'

const id = 'gpt-6.2-sol'
const alias = id + '-fast'
const rows = {
  data: [
    { id, family: 'codex' },
    { id: alias, alias_of: id, service_tier: 'priority', family: 'codex' },
  ],
}
function model(eligible) {
  return {
    id,
    visible: eligible,
    catalog: {
      supported_in_api: true,
      service_tiers: [{ id: 'priority', name: 'Fast' }],
      input_modalities: ['text'],
    },
  }
}

test('reusing and editing the same catalog array cannot leak tier eligibility across listings', (t) => {
  t.after(resetGptModelPolicy)
  getGptModelPolicy().models = { [id]: { id, enabled: true }, 'gpt-6-other': { enabled: false } }
  fc.assert(
    fc.property(
      fc.array(fc.boolean(), { minLength: 2, maxLength: 9 }),
      fc.integer({ min: 0, max: 48 }),
      (states, pad) => {
        const models = Array.from({ length: pad }, (_, i) => ({ id: 'filler-' + i }))
        models.push(model(false), model(true))
        const slot = { codex_siwc: { enabled: true, bound: true, models } }
        const slots = [slot]
        for (const visible of states) {
          models[pad] = model(visible)
          const advertised = listGptSpeedAliases({ siwcSlots: slots })
          assert.equal(
            advertised.some((r) => r.id === alias),
            visible,
          )
          const available = filterCodexTierAliases(rows, slots, new Set())
          assert.equal(
            available.data.some((r) => r.id === alias),
            visible,
          )
          const client = codexClientCatalog(rows, { slots, clientVersion: '0.180.0' })
          assert.equal(
            client.models.some((r) => r.slug === alias),
            visible,
          )
          assert.equal(slot.codex_siwc.models, models)
        }
      },
    ),
    {
      seed: 543614,
      numRuns: 60,
      examples: [
        [[true, false, true], 16],
        [[false, true], 14],
      ],
    },
  )
})

test('the first eligible slot is sufficient for listing but client capabilities still intersect every allowed route', (t) => {
  t.after(resetGptModelPolicy)
  getGptModelPolicy().models = { [id]: { id, enabled: true } }
  fc.assert(
    fc.property(fc.boolean(), fc.boolean(), fc.boolean(), (wide, restricted, reversed) => {
      const build = (hasImage, denied) => {
        const entry = model(true)
        if (hasImage) entry.catalog.input_modalities.push('image')
        const models = [...Array.from({ length: 22 }, (_, i) => ({ id: 'unused-' + i })), entry]
        // Scope may be inherited. A spread copy would lose the restriction.
        const slot = Object.create({ allowed_models: denied ? ['gpt-6.1-terra'] : [id] })
        slot.codex_siwc = { enabled: true, bound: true, models }
        return slot
      }
      const slots = [build(wide, false), build(false, restricted)]
      if (reversed) slots.reverse()
      assert.equal(filterCodexTierAliases(rows, slots, new Set()).data.length, 2)
      const result = codexClientCatalog(rows, { slots })
      assert.deepEqual(
        result.models.map((row) => row.slug),
        [id, alias],
      )
      for (const row of result.models) {
        assert.deepEqual(row.input_modalities, wide && restricted ? ['text', 'image'] : ['text'])
      }
    }),
    {
      seed: 369347,
      numRuns: 24,
      examples: [
        [true, true, true],
        [true, false, false],
      ],
    },
  )
})

test('once indexed, reading more models in the same list does not rescan all model ids', (t) => {
  t.after(resetGptModelPolicy)
  const policy = getGptModelPolicy()
  fc.assert(
    fc.property(fc.integer({ min: 16, max: 80 }), (size) => {
      const ids = Array.from({ length: size }, (_, i) => 'gpt-7-sample-' + (i + 1))
      policy.models = Object.fromEntries(ids.map((key) => [key, { enabled: true }]))
      let reads = 0
      const models = ids.map((key) => ({
        ...model(true),
        get id() {
          reads++
          return key
        },
      }))
      const slot = { codex_siwc: { enabled: true, bound: true, models } }
      const listing = listGptSpeedAliases({ siwcSlots: [slot] })
      assert.equal(listing.length, size)
      assert.ok(reads <= size, 'each stored identifier should be read at most once')
    }),
    { seed: 280463, numRuns: 36 },
  )
})

test('deduplicating native capabilities keeps the first persistent source and the last mixed tier label', (t) => {
  t.after(resetGptModelPolicy)
  const policy = getGptModelPolicy()
  policy.models = {
    [id]: {
      id,
      enabled: true,
      catalog: {
        service_tiers: [{ id: 'priority', name: 'Native' }],
        supported_reasoning_levels: ['low'],
      },
    },
  }
  const catalog = { data: [rows.data[0]] }
  function native(n) {
    const messages = {
      persistent_instructions: 'slot ' + n,
      persistent_turn_budget: { instructions: 'x', deadline_template: 'budget', budget_seconds: 45 },
    }
    return {
      nativePersistentModels: [
        {
          id,
          visible: true,
          catalog: {
            supported_in_api: true,
            supported_reasoning_levels: ['persistent'],
            model_messages: messages,
          },
        },
      ],
    }
  }
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 40 }), fc.nat(8), (count, skip) => {
      const slots = Array.from({ length: count }, (_, i) => native(i))
      const offset = skip % count
      for (let i = 0; i < offset; i++) slots[i].persistentUnknown = true
      const render = (list) => codexClientCatalog(catalog, { slots: list, clientVersion: '0.180.0' }).models[0]
      const all = render(slots)
      assert.equal(all.model_messages.persistent_instructions, 'slot ' + offset)
      assert.deepEqual(all, render([slots[offset]]))
      const extra = { codex_siwc: { enabled: true, models: [model(true)] } }
      assert.equal(render([...slots, extra]).service_tiers[0].name, 'Fast')
      assert.equal(render([slots[0], extra, slots[1]]).service_tiers[0].name, 'Native')
    }),
    { seed: 457892, numRuns: 32, examples: [[3, 2]] },
  )
})

test('ordinary tiers intersect explicit lists, while speeds retain their first position and last label', (t) => {
  t.after(resetGptModelPolicy)
  getGptModelPolicy().models = { [id]: { id, enabled: true } }
  const list = fc.array(fc.constantFrom('auto', 'flex', 'Flex', 'priority', ' fast ', 'ultrafast'), { maxLength: 8 })
  fc.assert(
    fc.property(fc.array(list, { minLength: 1, maxLength: 9 }), fc.option(list), (accounts, api) => {
      const named = (ids, route) => ids.map((key, i) => ({ id: key, name: route + '/' + i }))
      const routes = accounts.map(named)
      const slots = routes.map((service_tiers) => {
        const entry = model(true)
        entry.catalog.service_tiers = service_tiers
        return { codex_siwc: { enabled: true, models: [entry] } }
      })
      const last = api && named(api, 'api')
      if (last) routes.push(last)
      const catalog = { data: [{ id, family: 'codex', catalog: { service_tiers: last } }] }
      const expected = new Map()
      for (const tier of routes.flat()) {
        const key = tier.id === ' fast ' ? 'priority' : tier.id
        const speed = key === 'priority' || key === 'ultrafast'
        if (speed || routes.every((route) => route.some((t) => t.id === key))) {
          expected.set(key, { id: key, name: tier.name, description: tier.name })
        }
      }
      const actual = codexClientCatalog(catalog, { slots, apiModelIds: new Set([id]) })
      assert.deepEqual(actual.models[0].service_tiers, [...expected.values()])
    }),
    {
      seed: 1930402,
      numRuns: 160,
      examples: [
        [
          [
            ['flex', 'flex', 'priority'],
            ['auto', ' fast '],
            ['flex', 'ultrafast'],
          ],
          null,
        ],
        [[['auto', 'priority', 'auto', 'flex']], []],
        [
          [
            ['flex', 'priority', 'auto'],
            ['auto', 'flex'],
          ],
          ['auto', ' fast ', 'flex'],
        ],
      ],
    },
  )
})

test('merging a shared ordinary tier reads a bounded number of identifiers per route', (t) => {
  t.after(resetGptModelPolicy)
  getGptModelPolicy().models = { [id]: { id, enabled: true } }
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 128 }), (count) => {
      let reads = 0
      const slots = Array.from({ length: count }, (_, i) => {
        const entry = model(true)
        entry.catalog.service_tiers = [
          {
            get id() {
              reads++
              return 'auto'
            },
            name: 'route-' + i,
          },
        ]
        return { codex_siwc: { enabled: true, models: [entry] } }
      })
      const { models } = codexClientCatalog({ data: [rows.data[0]] }, { slots })
      assert.equal(models[0].service_tiers[0].name, 'route-' + (count - 1))
      assert.ok(reads <= 8 * count, 'unexpected cross-route scan: ' + reads + ' reads for ' + count + ' routes')
    }),
    { seed: 1930403, numRuns: 32, examples: [[3], [1], [16]] },
  )
})

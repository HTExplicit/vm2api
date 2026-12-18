import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { officialPromptShape, profileForPreset } from '../../src/lib/identity/official-profiles.mjs'
import { resolveSystemPromptSpec } from '../../src/lib/identity/system-prompt-spec.mjs'

test('retired 303 aliases use the full preset while the minimal preset leaves the harness off', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('official_303', '303', 'official-303', ' OFFICIAL_303 '),
      fc.constantFrom('cli', 'sdk-cli'),
      fc.boolean(),
      fc.boolean(),
      (alias, entry, officialPassthrough, strictPassthrough) => {
        const resolve = (preset) =>
          resolveSystemPromptSpec({
            routing: { compatibility: { persona_preset: preset, cc_entrypoint: entry } },
            officialPassthrough,
            strictPassthrough,
          })
        const full = resolve('official_full')
        const minimal = resolve('official')
        assert.deepEqual(resolve(alias), full)
        assert.equal(profileForPreset(alias), profileForPreset('official_full'))
        assert.equal(full.sections.core_prompt, true)
        assert.equal(minimal.sections.core_prompt, false)
        for (const spec of [minimal, full]) {
          assert.equal(spec.sections.behavior_guidance, true)
          assert.equal(spec.caller_system.policy, 'relocate_user')
          assert.deepEqual(spec.identity, full.identity)
        }
      },
    ),
    { seed: 19305, numRuns: 64 },
  )
})

test('the 5.5 prompt selector boundary survives provider prefixes, dates and context suffixes', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('sonnet', 'haiku'),
      fc.constantFrom('', 'provider/', 'pool/provider/'),
      fc.constantFrom('', '-20261022'),
      fc.constantFrom('', '[1m]'),
      (family, prefix, date, context) => {
        const shape = (version) => officialPromptShape(`${prefix}claude-${family}-${version}${date}${context}`)
        assert.equal(shape('5-5'), 'lean')
        assert.equal(shape('4-5'), 'full')
      },
    ),
    { seed: 19305, numRuns: 48 },
  )
})

// Run with node --test test/history/locale-for-location.property.mjs in a
// checkout containing the two historical objects. The implementation was
// later retired. This test exercises only its pure language-tag conversion.
import assert from 'node:assert/strict'
import { file as source } from './local-git.mjs'
import { createHash } from 'node:crypto'
import test from 'node:test'
import fc from 'fast-check'

const fix = '27273f7f9d96d910266a9d5dc569136084c516a1'
const file = 'src/lib/openai-api/platform-browser.mjs'
async function loadConversion(revision, sha256) {
  const text = source(revision, file)
  const [, body] = text.match(/^(?:export )?(function localeForLocation\([\s\S]*?^})/m)
  // Pin the reviewed function before evaluating it. Never import its surrounding module.
  assert.equal(createHash('sha256').update(body).digest('hex'), sha256)
  return (await import('data:text/javascript,' + encodeURIComponent('export default ' + body))).default
}

const params = {
  seed: 183801,
  numRuns: 300,
  examples: [
    ['US', null, 'en'],
    ['TW', 'zh-Hant-TW', 'en-US'],
  ],
}
const tag = fc.constantFrom(
  null,
  '',
  'not a tag',
  'zh',
  'zh-Hant-TW',
  'en',
  'en-US-u-nu-latn',
  'es-US',
  'fr-CA',
  'de-Latn-DE',
  'es-MX',
  'ja-JP',
  'fr-FR',
  'EN-us',
  'sr-Cyrl-RS',
)
function spec(convert) {
  return fc.property(
    fc.constantFrom('US', 'CA', 'TW', 'DE', 'FR', 'MX', 'RS', 'JP'),
    tag,
    tag,
    (country, previous, requested) => {
      const match = [requested, previous, 'und-' + country]
        .flatMap((value) => {
          if (!value) return []
          try {
            return [new Intl.Locale(value).maximize()]
          } catch {
            return []
          }
        })
        .find((locale) => locale.region === country)
      const result = convert({ country_code: country }, previous, requested)
      assert.equal(result, match.language + '-' + country)
      assert.equal(convert({ country_code: country }, null, result), result)
    },
  )
}

test('the original conversion preserves a regionless tag on the US example', async () => {
  const parent = await loadConversion(fix + '^', '4d46bcd4f17187c075faf3d1d509744fbaeb8488ba393e7b87948cbff45d709d')
  const result = fc.check(spec(parent), { ...params, endOnFailure: true })
  assert.equal(result.failed, true)
  assert.deepEqual(result.counterexample, ['US', null, 'en'])
  assert.equal(parent({ country_code: 'US' }, null, 'en'), 'en')
})

test('the historical fix returns an idempotent language-region pair in preference order', async () => {
  const fixed = await loadConversion(fix, '0a829d5a30dd3d15a769a91da29308fb4a6d7b3935752b73fb33f37f4f3c6c7d')
  fc.assert(spec(fixed), params)
})

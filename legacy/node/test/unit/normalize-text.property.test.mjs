import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { normalizeText } from '../../src/lib/core/distill-detect.mjs'

// Read whole non-whitespace spans. Only a preceding backslash joins two spans.
function fromWords(value) {
  const words =
    String(value || '')
      .toLowerCase()
      .match(/\S+/g) || []
  let output = ''
  for (const word of words) {
    if (output && !output.endsWith('\\')) output += ' '
    output += word
  }
  return output
}

const whitespace = Array.from(
  '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff',
)
const fragment = fc.oneof(
  fc.constantFrom(...whitespace, '\\', '\\\\', 'Σ', 'Α', '\u0345', '\u0301', 'İ', '\u200b', '\u0085', '\u180e'),
  fc.integer({ min: 0, max: 0xffff }).map((n) => String.fromCharCode(n)),
  fc.integer({ min: 0x10000, max: 0x10ffff }).map((n) => String.fromCodePoint(n)),
)

test('text normalization preserves words, escapes, and UTF-16 code units and is idempotent', () => {
  fc.assert(
    fc.property(fc.array(fragment, { maxLength: 200 }), (parts) => {
      const input = parts.join('')
      const result = normalizeText(input)
      assert.equal(result, fromWords(input))
      assert.equal(normalizeText(result), result)
    }),
    { seed: 271804, numRuns: 3000 },
  )
})

test('every ECMAScript whitespace pair behaves the same at edges, inside words, and after backslashes', () => {
  for (const left of whitespace) {
    for (const right of whitespace) {
      const gap = left + right
      for (const input of [gap, gap + 'Α\u0345Σ' + gap, 'Σ' + gap + 'İ', 'x\\\\' + gap + '\\' + left + 'Σ']) {
        assert.equal(normalizeText(input), fromWords(input))
      }
    }
  }
})

test('lowercasing preserves the whitespace partition for every Unicode code point', () => {
  const spaces = new Set(whitespace)
  for (let point = 0; point <= 0x10ffff; point++) {
    const char = String.fromCodePoint(point)
    const lower = char.toLowerCase()
    if (spaces.has(char)) {
      assert.equal(lower, char)
      assert.equal(char.trim(), '')
      assert.doesNotMatch(char, /\p{Cased}/u)
    } else if (!lower || /\s/u.test(lower) || !char.trim()) {
      assert.fail('unexpected case or whitespace mapping at U+' + point.toString(16))
    }
  }
})

test('normalization retains falsy defaults and converts a supplied object to a string exactly once', () => {
  for (const value of [null, undefined, false, 0, 0n, NaN, true, 9, Symbol('WHAT'), [' A ', 'Β']]) {
    assert.equal(normalizeText(value), fromWords(value))
  }
  let conversions = 0
  assert.equal(
    normalizeText({
      toString() {
        conversions++
        return ' İ\\ \tΑ\u0345Σ '
      },
    }),
    'i\u0307\\α\u0345ς',
  )
  assert.equal(conversions, 1)
})

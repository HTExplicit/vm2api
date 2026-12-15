import type { OpenaiApiView } from '@/types/panel-vm'
import fc from 'fast-check'
import { expect, it } from 'vitest'
import { openaiApiCreditDetailRows } from './openai-api-credit-details'

it('fork d4005aeb7 paid and expiring amounts truncate toward zero at cents even above floating-point precision', () => {
  const integers = [
    '0',
    '7',
    '9007199254740993',
    '123456789012345678901234567890',
  ]
  const signs = ['', '-', '+']
  const examples: [string, string, string][] = []
  for (const integer of integers) {
    for (const sign of signs) {
      for (let cents = 0; cents < 100; cents++) {
        const kept = String(cents).padStart(2, '0')
        const tail = String(99 - cents).padStart(2, '0') + '98765'
        examples.push([integer, sign, kept + tail])
      }
    }
  }

  const whole = fc.bigInt({ min: 0n, max: 10n ** 80n - 1n }).map(String)
  const fraction = fc
    .array(fc.integer({ min: 0, max: 9 }), { maxLength: 64 })
    .map((xs) => xs.join(''))
  fc.assert(
    fc.property(
      whole,
      fc.constantFrom(...signs),
      fraction,
      (integer, sign, digits) => {
        const value = sign + integer + (digits ? '.' + digits : '')
        // Compute whole cents as an exact rational, independently of the display parser.
        const cents =
          (BigInt(integer + digits) * 100n) / 10n ** BigInt(digits.length)
        const tail = String(cents % 100n)
          .padStart(2, '0')
          .replace(/0+$/, '')
        const expected =
          cents === 0n
            ? '$0'
            : '$' + sign + String(cents / 100n) + (tail ? '.' + tail : '')
        const rows = openaiApiCreditDetailRows({
          paid_balance: value,
          next_expiring_amount: value,
          next_expiring_at: '2030-01-01T00:00:00Z',
        } as OpenaiApiView)
        expect(rows.slice(0, 2)).toEqual([
          ['购买余额', expected],
          ['最近到期额度', expected],
        ])
      }
    ),
    { seed: 1930223, numRuns: examples.length + 256, examples }
  )
})

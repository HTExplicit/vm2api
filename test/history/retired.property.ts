import fc from 'fast-check'
import { expect, it } from 'vitest'
import { normalizeColumnOrder } from './use-vm-column-order'

it('fed1dda86 removing retired columns never reorders surviving saved columns', () => {
  const keys = ['vm', 'status', 'usage', 'cost']
  const item = fc.oneof(fc.constantFrom(...keys, 'type', 'req', 'sched'), fc.string(), fc.integer())
  fc.assert(fc.property(fc.array(item), raw => {
    const actual = normalizeColumnOrder(Object.freeze(raw))
    const rank = (k: string) => raw.includes(k) ? raw.indexOf(k) : raw.length
    expect(actual).toEqual([...keys].sort((a, b) => rank(a) - rank(b)))
    expect(normalizeColumnOrder(actual)).toEqual(actual)
  }), { seed: 904233, numRuns: 96, examples: [[['cost', 'sched', 'status', 'cost', 'req']]] })
})

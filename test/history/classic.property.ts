import fc from 'fast-check'
import { expect, it } from 'vitest'
import { CLASSIC_COLUMNS, METRIC_COLUMNS, normalizeColumns } from './vm-list-columns'

// Run beside the historical vm-list-columns.ts. The current grid has no pinned vm column.
it('c0ddcb099 classic layout pins identity even when hidden, misplaced or repeated', () => {
  const defaults = [...CLASSIC_COLUMNS, ...METRIC_COLUMNS]
  expect(CLASSIC_COLUMNS).toEqual(['vm', 'sched', 'type', 'status', 'req', 'usage', 'cost'])
  const keys = fc.array(fc.oneof(fc.constantFrom(...defaults), fc.string(), fc.constant(null)))
  fc.assert(fc.property(keys, keys, (saved, visible) => {
    const next = normalizeColumns(Object.freeze(saved), Object.freeze(visible))
    const rank = (key: string) => key === 'vm' ? -1 : saved.includes(key) ? saved.indexOf(key) : saved.length
    expect(next.order).toEqual([...defaults].sort((a, b) => rank(a) - rank(b)))
    expect(next.visible[0]).toBe('vm')
    expect(next.visible.length).toBe(new Set(next.visible).size)
    expect(new Set(next.visible)).toEqual(new Set(defaults.filter(k => k === 'vm' || visible.includes(k))))
    expect(normalizeColumns(next.order, next.visible)).toEqual(next)
    expect(normalizeColumns(saved, null).visible).toEqual(CLASSIC_COLUMNS)
  }), { seed: 257435, numRuns: 96, examples: [[['status', 'vm', 'vm'], []]] })
})

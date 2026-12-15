import fc from 'fast-check'
import { isDeepStrictEqual } from 'node:util'
import { expect, it } from 'vitest'
import { reconcileDraft } from './reconcile-draft'

type Fields = {
  name: string
  limit: number
  mode: string
  items: string[]
  optional?: string
}
const word = fc.constantFrom('', 'x', 'y', '中文')
const fields: fc.Arbitrary<Fields> = fc.record(
  {
    name: word,
    limit: fc.integer({ min: 0, max: 3 }),
    mode: word,
    items: fc.array(word, { maxLength: 4 }),
    optional: fc.option(word, { nil: undefined }),
  },
  { requiredKeys: ['name', 'limit', 'mode', 'items'] }
)

it('merges only clean fields, including field removal, and keeps linked choices atomic', () => {
  const group = ['mode', 'items'] as const
  fc.assert(
    fc.property(fields, fields, fields, (previous, local, incoming) => {
      for (const record of [previous, local, incoming]) {
        Object.freeze(record.items)
        Object.freeze(record)
      }
      const field = (obj: Fields, key: keyof Fields) =>
        Object.keys(obj).includes(key) ? [obj[key]] : []
      const dirty = (key: keyof Fields) =>
        !isDeepStrictEqual(field(local, key), field(previous, key))
      const dirtyGroup = group.some(dirty)
      const expected = { ...local }
      for (const key of [
        'name',
        'limit',
        'mode',
        'items',
        'optional',
      ] as const) {
        if (dirty(key) || (dirtyGroup && (key === 'mode' || key === 'items')))
          continue
        if (Object.keys(incoming).includes(key))
          Object.assign(expected, { [key]: incoming[key] })
        else Reflect.deleteProperty(expected, key)
      }
      const next = reconcileDraft(local, previous, incoming, group)
      expect({ ...next }).toStrictEqual(expected)
      if (isDeepStrictEqual(expected, { ...local })) expect(next).toBe(local)
      expect(reconcileDraft(next, incoming, incoming, group)).toBe(next)
    }),
    { seed: 14802, numRuns: 300 }
  )
})

it('adopts the next remote change after the server has caught up with a local edit', () => {
  fc.assert(
    fc.property(fields, fields, fields, (previous, edited, later) => {
      const acknowledged = structuredClone(edited)
      const next = reconcileDraft(edited, previous, acknowledged, [
        'mode',
        'items',
      ])
      expect(next).toBe(edited)
      expect({
        ...reconcileDraft(next, acknowledged, later, ['mode', 'items']),
      }).toStrictEqual({ ...later })
    }),
    { seed: 14803, numRuns: 100 }
  )
})

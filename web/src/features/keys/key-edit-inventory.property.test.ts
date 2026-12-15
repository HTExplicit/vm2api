import type { Vm } from '@/types/panel-vm'
import fc from 'fast-check'
import { expect, it } from 'vitest'
import { keyLimitsPayload, type KeyLimitsDraft } from './key-payload'

it('fork 3515b6ac8 submits live slot IDs in first-selection order after an inventory change', () => {
  const ids = ['vm-a', 'vm-b', 'vm-c']
  const examples: [string[], string[]][] = []
  for (let liveMask = 1; liveMask <= 7; liveMask++) {
    const live = ids.filter((_, i) => (liveMask & (1 << i)) !== 0)
    for (let selectedMask = 1; selectedMask <= 7; selectedMask++) {
      const picked = ids.filter((_, i) => (selectedMask & (1 << i)) !== 0)
      examples.push([live, picked], [live, [...picked].reverse()])
    }
  }

  const id = fc.constantFrom(
    ...ids,
    '0',
    'constructor',
    '__proto__',
    'toString',
    'slot-2',
    'slot-10'
  )
  const selections = fc.array(id, { maxLength: 40 })
  fc.assert(
    fc.property(selections, selections, (live, order) => {
      const vms = live.map((id) => ({ id, platform: 'anthropic' }) as Vm)
      const draft: KeyLimitsDraft = {
        name: 'fixture',
        category: 'oauth',
        group_type: 'anthropic',
        allowed_vms: [
          ...order.map((id) => ' ' + id + ' '),
          ...order,
          'missing',
        ],
        allowed_models: '',
        max_concurrency: 1,
        quota_requests: 0,
        quota_usd: 0,
        rpm: 0,
        expires_in_days: 0,
      }
      const before = [...draft.allowed_vms]
      const expected = order.filter(
        (id, i) => order.indexOf(id) === i && live.includes(id)
      )
      const submit = () =>
        keyLimitsPayload(draft, 'edit', { isAdmin: true, vms })
      if (expected.length) {
        expect(
          submit().allowed_vms,
          'an edited key must exclude deleted slots'
        ).toEqual(expected)
      } else {
        expect(submit, 'an empty required scope must be rejected').toThrow()
      }
      expect(draft.allowed_vms).toEqual(before)
      expect(vms.map((vm) => vm.id)).toEqual(live)
    }),
    { seed: 1930224, numRuns: examples.length + 256, examples }
  )
})

import type { ApiKeyItem } from '@/types/panel-keys'
import fc from 'fast-check'
import { expect, it } from 'vitest'
import { keyDraft, keyLimitsPayload } from './key-payload'
import { vmSelectionMode } from './key-vm-selection'

const id = fc.constantFrom('pool-a', 'pool-b', 'pool-c', 'pool-d')
const mode = fc.constantFrom<'strict_pool' | 'legacy_scope' | undefined>(
  'strict_pool',
  'legacy_scope',
  undefined
)

it('editing a limit preserves binding mode, the primary pool and every allowed pool in order', () => {
  fc.assert(
    fc.property(
      id,
      fc.array(id, { maxLength: 10 }),
      mode,
      fc.nat({ max: 999 }),
      (primary, list, bindingMode, rpm) => {
        const initial = {
          id: 'k',
          name: 'key',
          category: 'oauth',
          group_type: 'all',
          vm_pool_id: primary,
          default_pool_id: primary,
          allowed_pool_ids: list,
          pool_binding_mode: bindingMode,
        } as ApiKeyItem
        const draft = keyDraft(initial, true)
        const output = keyLimitsPayload({ ...draft, rpm }, 'edit', {
          isAdmin: true,
        })
        const expected = [...new Set(list)]
        if (!expected.includes(primary)) expected.unshift(primary)
        expect(output).toMatchObject({
          rpm,
          pool_binding_mode: bindingMode ?? 'strict_pool',
          vm_pool_id: primary,
          default_pool_id: primary,
          allowed_pool_ids: expected,
        })
        expect(initial.allowed_pool_ids).toBe(list)
        expect(keyDraft(initial, false).allowed_pool_ids).toBeUndefined()
      }
    ),
    { seed: 14806, numRuns: 160 }
  )
})

it('restores a strict record without its legacy alias and keeps secondary pools when the default changes', () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(id, { minLength: 1 }),
      id,
      fc.boolean(),
      (allowed, primary, useDefault) => {
        const initial = {
          id: 'k',
          category: 'oauth',
          group_type: 'all',
          pool_binding_mode: 'strict_pool',
          allowed_pool_ids: allowed,
          default_pool_id: useDefault ? allowed[0] : null,
        } as ApiKeyItem
        const draft = keyDraft(initial, true)
        expect(draft.group_type).toBe('pool')
        expect(draft.vm_pool_id).toBe(allowed[0])
        const next = keyLimitsPayload(
          { ...draft, vm_pool_id: primary },
          'edit',
          { isAdmin: true }
        )
        expect(next.pool_binding_mode).toBe('strict_pool')
        expect(next.default_pool_id).toBe(primary)
        expect(next.allowed_pool_ids).toEqual(
          allowed.includes(primary) ? allowed : [primary, ...allowed]
        )
      }
    ),
    { seed: 14807, numRuns: 100 }
  )
})

it('legacy pool membership makes VM selection optional without relaxing API account scope', () => {
  fc.assert(
    fc.property(
      id,
      fc.boolean(),
      fc.constantFrom('anthropic', 'openai'),
      (pool, primary, group) => {
        const draft = {
          ...keyDraft(null, true),
          group_type: group as 'anthropic' | 'openai',
          pool_binding_mode: 'legacy_scope' as const,
          vm_pool_id: primary ? pool : '',
          allowed_pool_ids: primary ? [] : [pool],
        }
        expect(vmSelectionMode(draft)).toBe('optional')
        expect(keyLimitsPayload(draft, 'edit')).toMatchObject({
          allowed_pool_ids: [pool],
          allowed_vms: [],
        })
        const account = { ...draft, group_type: 'openai_apikey' as const }
        expect(vmSelectionMode(account)).toBe('required')
        expect(() => keyLimitsPayload(account, 'edit')).toThrow(
          '至少选择一个 API 账号'
        )
      }
    ),
    { seed: 18304, numRuns: 30 }
  )
})

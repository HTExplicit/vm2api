import type { Vm } from '@/types/panel-vm'
import fc from 'fast-check'
import { expect, it } from 'vitest'
import { keyDraft, keyLimitsPayload } from './key-payload'
import { keyVmSelection } from './key-vm-selection'

function slot(id: string, eligible: boolean): Vm {
  return {
    id,
    platform: 'openai',
    family: 'codex',
    openai_api: { has_key: eligible },
  } as Vm
}

const id = fc.constantFrom('a', 'b', 'c', 'd')
const run = { seed: 1262401, numRuns: 400 } as const

it('matches a full inventory oracle for ordered selections, dormant accounts and conflicting duplicate rows', () => {
  fc.assert(
    fc.property(
      fc.array(fc.tuple(id, fc.boolean()), { maxLength: 16 }),
      fc.array(id, { maxLength: 12 }),
      fc.array(id, { maxLength: 5 }),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      (rows, picked, saved, edit, accounts, tenant) => {
        const vms = rows.map(([name, ok]) => slot(name, ok))
        const draft = {
          ...keyDraft(null, true),
          group_type: accounts
            ? ('openai_apikey' as const)
            : ('openai' as const),
          category: accounts ? ('api' as const) : ('oauth' as const),
          allowed_vms: picked.map((v) => ' ' + v + ' '),
          permission_tier: tenant ? ('tenant' as const) : ('platform' as const),
          owner_id: tenant ? 'owner' : null,
        }
        const kept = [...new Set(picked)].filter(
          (name) => !edit || rows.some(([key]) => key === name)
        )
        const invalid =
          accounts &&
          kept.some(
            (name) =>
              !(edit && saved.includes(name)) &&
              !rows.some(([key, eligible]) => key === name && eligible)
          )
        const submit = () =>
          keyLimitsPayload(draft, edit ? 'edit' : 'create', {
            vms,
            currentAllowedVms: saved,
          })
        if (!kept.length && !tenant)
          expect(submit).toThrow(
            accounts ? '至少选择一个 API 账号' : '至少选择一台 VM'
          )
        else if (invalid) expect(submit).toThrow('新增账号需已配置 API key')
        else expect(submit().allowed_vms).toEqual(kept)
        expect(draft.allowed_vms).toEqual(picked.map((v) => ' ' + v + ' '))
      }
    ),
    {
      ...run,
      examples: [
        [
          [
            ['a', false],
            ['a', true],
            ['b', false],
          ],
          ['a', 'b', 'a', 'c'],
          ['b'],
          true,
          true,
          false,
        ],
        [[], ['a'], ['a'], true, true, true],
      ],
    }
  )
})

it('stops inventory reads after every requested ID has qualified, and skips unrelated scopes', () => {
  fc.assert(
    fc.property(
      fc.array(id, { minLength: 1, maxLength: 30 }),
      fc.nat(8),
      (picked, extra) => {
        let tailReads = 0
        const tail = Array.from({ length: extra + 1 }, () => ({
          ...slot('unused', true),
          get id() {
            tailReads++
            return 'unused'
          },
        }))
        const vms = [
          ...picked.map((name) => slot(name, false)),
          ...picked.map((name) => slot(name, true)),
          ...tail,
        ]
        const base = keyDraft(null, true)
        const accounts = {
          ...base,
          group_type: 'openai_apikey' as const,
          category: 'api' as const,
          allowed_vms: picked,
        }
        expect(keyLimitsPayload(accounts, 'edit', { vms }).allowed_vms).toEqual(
          [...new Set(picked)]
        )
        expect(tailReads).toBe(0)
        for (const draft of [
          base,
          { ...base, group_type: 'gemini' as const },
          { ...base, category: 'api' as const },
        ]) {
          expect(
            keyLimitsPayload(draft, 'edit', { vms: tail }).allowed_vms
          ).toEqual([])
          expect(tailReads).toBe(0)
        }
        const ordinary = {
          ...base,
          group_type: 'openai' as const,
          allowed_vms: picked,
        }
        expect(
          keyVmSelection(ordinary, vms, true, undefined, vms).draft.allowed_vms
        ).toEqual([...new Set(picked)])
        expect(tailReads).toBe(0)
      }
    ),
    { ...run, numRuns: 70 }
  )
})

it('keeps unresolved selections open through the last row, including after a refresh', () => {
  const draft = {
    ...keyDraft(null, true),
    group_type: 'openai_apikey' as const,
    category: 'api' as const,
    allowed_vms: ['one', 'two', 'one'],
  }
  const vms = [slot('one', true), slot('two', false)]
  const submit = () => keyLimitsPayload(draft, 'edit', { vms }).allowed_vms
  expect(submit).toThrow('新增账号需已配置 API key')
  vms.push(slot('two', true))
  expect(submit()).toEqual(['one', 'two'])
  vms.splice(1)
  expect(submit()).toEqual(['one'])
})

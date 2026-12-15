import { createContext, useContext, type ComponentProps } from 'react'
import type { Vm } from '@/types/panel-vm'
import fc from 'fast-check'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { PelicanAccountPicker } from './account-picker'

// A portal has no DOM target during server rendering. Expose its children only
// for the expanded-row checks. The closed checks use the real popover.
const Expanded = createContext(false)
vi.mock('@/components/ui/popover', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/ui/popover')>()
  return {
    ...actual,
    PopoverContent: (props: ComponentProps<typeof actual.PopoverContent>) =>
      useContext(Expanded) ? (
        <>{props.children}</>
      ) : (
        <actual.PopoverContent {...props} />
      ),
  }
})

function pickerRows(accounts: Vm[], selectedIds: string[]) {
  const html = renderToStaticMarkup(
    <Expanded.Provider value>
      <PelicanAccountPicker
        accounts={accounts}
        selectedIds={selectedIds}
        onChange={() => {}}
      />
    </Expanded.Provider>
  )
  return [...html.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/g)].map(
    ([, row]) => ({
      text: [...row.matchAll(/>([^<>]+)</g)].map(([, text]) => text),
      markup: row,
    })
  )
}

it('fork 5427d4b9c displays each blocked account reason as visible text', () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          missing: fc.boolean(),
          token: fc.boolean(),
          custom: fc.boolean(),
          selected: fc.boolean(),
        }),
        { minLength: 1, maxLength: 8 }
      ),
      (inputs) => {
        const accounts = inputs.map(({ missing, token, custom }, i): Vm => ({
          id: `slot-${i}`,
          availability_state: 'unavailable',
          schedule_state: 'unschedulable',
          schedulable: false,
          has_token: token,
          unschedulable_reason: missing ? 'no_credential' : 'proxy_failed',
          unschedulable_text: custom ? `blocked-${i}` : '',
          unschedulable_detail: { message: `detail-${i}` },
        }))
        const rows = pickerRows(
          accounts,
          accounts.filter((_, i) => inputs[i].selected).map((vm) => vm.id)
        )
        expect(rows).toHaveLength(accounts.length)
        for (const [i, vm] of accounts.entries()) {
          const reason =
            inputs[i].missing && !inputs[i].token
              ? vm.unschedulable_text || '未导入凭据'
              : `不可调度 · ${vm.unschedulable_text || vm.unschedulable_reason}：detail-${i}`
          expect(rows[i].text).toContain(reason)
          expect(rows[i].markup).toContain(
            `aria-checked="${inputs[i].selected}"`
          )
          expect(rows[i].markup).toContain(`aria-label="选择 ${vm.id}"`)
        }
      }
    ),
    { seed: 5427, numRuns: 100 }
  )
})

it('uses the two availability labels and shows the reason on restricted available accounts', () => {
  fc.assert(
    fc.property(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 10 }),
      (flags) => {
        const accounts = flags.map((restricted, i): Vm => ({
          id: `slot-${i}`,
          availability_state: 'available',
          schedule_state: restricted ? 'restricted' : 'on',
          has_token: true,
          restricted,
          restriction_text: `limit-${i}`,
        }))
        for (const [i, row] of pickerRows(accounts, []).entries()) {
          expect(row.text).toContain('可用')
          expect(row.text.includes(`limit-${i}`)).toBe(flags[i])
        }
        const unavailable = accounts.map((vm): Vm => ({
          ...vm,
          availability_state: 'unavailable',
        }))
        for (const row of pickerRows(unavailable, []))
          expect(row.text).toContain('不可用')
      }
    ),
    { seed: 14801, numRuns: 60 }
  )
})

it('renders a closed picker from counts alone, including during loading', () => {
  fc.assert(
    fc.property(
      fc.nat({ max: 64 }),
      fc.boolean(),
      fc.boolean(),
      (count, loading, disabled) => {
        let reads = 0
        const accounts = Array.from({ length: count }, (_, i) => ({
          get id() {
            reads++
            return String(i)
          },
        }))
        const selectedIds = count ? ['0'] : []
        const html = renderToStaticMarkup(
          <PelicanAccountPicker
            accounts={accounts}
            selectedIds={selectedIds}
            loading={loading}
            disabled={disabled}
            onChange={() => {}}
          />
        )
        expect(html).toContain(`选择测试账号，已选 ${selectedIds.length} 个`)
        expect(html).toContain(
          loading
            ? '正在读取账号…'
            : `账号 · 已选 ${selectedIds.length} / ${count}`
        )
        expect(html.includes('disabled=""')).toBe(disabled || loading)
        expect(reads).toBe(0)
      }
    ),
    { seed: 12501, numRuns: 60 }
  )
})

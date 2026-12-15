import type { ApiKeyItem } from '@/types/panel-keys'
import type { Vm } from '@/types/panel-vm'
import fc from 'fast-check'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { KeyLimitsDialog } from './key-limits-dialog'

it('a closed editor reads neither the saved selection nor inventory, including during polling', () => {
  fc.assert(
    fc.property(fc.nat({ max: 64 }), fc.boolean(), (size, ready) => {
      let reads = 0
      const ids = Array.from({ length: size }, (_, i) => String(i))
      const initial = {
        id: 'key',
        group_type: 'openai_apikey',
        get allowed_models() {
          reads++
          return ['m']
        },
        get allowed_vms() {
          reads++
          return ids
        },
      } as ApiKeyItem
      const vms = ids.map((id): Vm => ({
        get id() {
          reads++
          return id
        },
      }))
      const noop = () => {}
      const html = renderToStaticMarkup(
        <KeyLimitsDialog
          mode='edit'
          open={false}
          pending={false}
          initial={initial}
          vms={vms}
          vmsReady={ready}
          onOpenChange={noop}
          onSubmit={noop}
        />
      )
      expect(html).not.toContain('type="checkbox"')
      expect(reads).toBe(0)
    }),
    { seed: 12507, numRuns: 60 }
  )
})

import { type ReactNode } from 'react'
import type { Vm, VmProxySnap } from '@/types/panel-vm'
import fc from 'fast-check'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { proxyHostLabel } from '@/lib/vm-status'
import { proxyAddress } from '@/features/openai-apikey/key-display'
import { VmProxyTab } from './detail-proxy-tab'
import { vmDetailTabs, vmPermsFor } from './vm-perms'

const lookups = vi.hoisted(() => ({ count: 0 }))
vi.mock('@/features/proxies/use-vps-ip', () => ({
  useLocalProxyLabelOpts() {
    lookups.count++
    return {}
  },
}))
vi.mock('@/components/ui/tabs', () => ({
  TabsContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}))

describe('account proxy presentation', () => {
  it('keeps raw and bracketed IPv6 hosts unambiguous in account and slot details', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 65535 }),
        fc.integer({ min: 1, max: 65535 }),
        fc.boolean(),
        (suffix, port, brackets) => {
          const address = '2001:db8::' + suffix.toString(16)
          const host = brackets ? '[' + address + ']' : address
          const proxy = {
            id: 'external',
            name: 'fixture',
            available: true,
            host,
            port,
          }
          expect(proxyAddress(proxy)).toBe('[' + address + ']:' + port)
          expect(proxyAddress(proxy)).toBe(proxyHostLabel(proxy))
        }
      ),
      { seed: 1262104, numRuns: 60 }
    )
    expect(
      proxyAddress({
        id: null,
        name: '',
        available: false,
        host: 'gateway.test',
        port: null,
      })
    ).toBe('')
    expect(
      proxyAddress({
        id: null,
        name: '',
        available: true,
        host: 'gateway.test',
        port: '1080',
      })
    ).toBe('gateway.test:1080')
  })

  it('mounts the slot proxy content only for roles that have the tab', () => {
    const vm = { id: 'slot', node_id: null } as Vm
    const proxy: VmProxySnap = {
      id: 'example-proxy',
      host: '192.0.2.3',
      port: 1080,
    }
    const noop = () => {}
    const props = {
      vm,
      proxy,
      boundId: proxy.id!,
      free: [],
      pool: [],
      bindId: '',
      busy: () => false,
      onBindIdChange: noop,
      onUnbind: noop,
      onAllocate: noop,
      onBind: noop,
      onProbe: noop,
      onGeo: noop,
    }
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('admin', 'super', 'user', 'unknown', null), {
          minLength: 3,
          maxLength: 8,
        }),
        (roles) => {
          for (const role of roles) {
            const perms = vmPermsFor(role)
            lookups.count = 0
            const html = renderToStaticMarkup(
              <VmProxyTab
                {...props}
                canManage={perms.admin}
                visible={vmDetailTabs(perms).includes('proxy')}
              />
            )
            const allowed = role === 'admin' || role === 'super'
            expect(lookups.count).toBe(allowed ? 1 : 0)
            if (allowed) expect(html).toContain('example-proxy')
            else expect(html).toBe('')
          }
        }
      ),
      {
        seed: 1262105,
        numRuns: 16,
        examples: [[['admin', 'user', null, 'super']]],
      }
    )
  })
})

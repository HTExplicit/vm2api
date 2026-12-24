import { type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { CodexCredentialFields } from './codex-credential-fields'
import { VmDrawerBody } from './vm-drawer'

vi.mock('./vm-actions-context', () => ({ useVmActions: () => ({}) }))
vi.mock('./vm-perms', async (importOriginal) => {
  const original = await importOriginal<typeof import('./vm-perms')>()
  return { ...original, useVmPerms: () => original.vmPermsFor('admin') }
})
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children?: ReactNode }) => <a>{children}</a>,
}))
const vm = { id: 'vm-01', today_cost: 1.25, today_requests: 3 } as Vm

function renderDrawer(slot: Vm) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(['panel', 'vm', 'vm-01', 'health', '24h'], {
    range: '24h',
    slot_min: 30,
    start: '2026-11-21T00:00:00.000Z',
    buckets: [[1, 0]],
    top_errors: [],
  })
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <VmDrawerBody vm={slot} now={0} />
    </QueryClientProvider>
  )
}

describe('抽屉里的成本口径', () => {
  it('names Shanghai-calendar spend as Beijing time', () => {
    const html = renderDrawer(vm)
    expect(html).toContain('今日 · 北京时间')
    expect(html).toContain('$1.25')
    expect(html).toContain('近 7 天')
    expect(html).toContain('7 天额度窗口')
    expect(html).toContain('7 天额度窗口 · 成功 / 失败')
    expect(html).toContain('每请求 · 7 天额度窗口')
    expect(html).not.toContain('>7D</button>')
    expect(html).not.toContain('7D 成功 / 失败')
    expect(html).not.toContain('每请求 · 7D')
    expect(html).toContain('有请求的时间段')
    expect(html).toContain('1 段 · 每段 30 分钟')
    expect(html).not.toContain('有请求时长')
  })

  it('shows account lifetime cost and tokens next to the seven-day window', () => {
    const html = renderDrawer({
      ...vm,
      lifetime_usage: { cost: 72.3, tokens: 950 },
    })
    expect(html).toMatch(
      /账号总计<\/td><td>[^<]*<\/td><td>950<\/td><td>\$72\.30</
    )
    expect(html).toContain('7 天额度窗口')
  })
})

it('shows stored native OAuth and the SIWC rebind reason in the expanded card', () => {
  const slot: Vm = {
    id: 'gpt-slot',
    family: 'codex',
    has_token: false,
    codex_oauth: {
      has_access: false,
      has_refresh: true,
      access_expires_at: null,
    },
    codex_siwc: {
      bound: true,
      enabled: true,
      has_token: false,
      status: 'reauth_required',
      expires_at: null,
      next_refresh_at: null,
      models: null,
      last_refresh_error: { outcome_unknown: true },
    },
  }
  const html = renderToStaticMarkup(<CodexCredentialFields vm={slot} />)
  expect(html).toContain('Access 未保存 · Refresh 已保存')
  expect(html).toContain('续期结果未确认，需重新绑定')
})

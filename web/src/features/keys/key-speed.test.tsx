import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ApiKeyItem } from '@/types/panel-keys'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { KeyLimitsDialog } from './key-limits-dialog'

// Expose the editor in SSR without a browser portal.
vi.mock('@/components/ui/dialog', () => {
  const part = ({ children }: { children: ReactNode }) => <>{children}</>
  return {
    Dialog: part,
    DialogContent: part,
    DialogHeader: part,
    DialogTitle: part,
    DialogDescription: part,
    DialogFooter: part,
  }
})

function render(initial?: ApiKeyItem) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <KeyLimitsDialog
        isAdmin={false}
        initial={initial}
        open
        pending={false}
        onSubmit={() => {}}
        onOpenChange={() => {}}
      />
    </QueryClientProvider>
  )
}

it('exposes independent settings to key owners and shows the active preset', () => {
  const create = render()
  expect(create).toContain('仅支持 Fast 的模型')
  expect(create).toContain('支持 Ultrafast 的模型')
  expect(create).toMatch(/aria-pressed="true"[^>]*>(?:<span[^>]*>)?跟随客户端/)
  const edit = render({
    id: 'key',
    category: 'oauth',
    group_type: 'all',
    openai_speed_policy: { fast_only: 'fast', ultrafast_capable: 'ultrafast' },
  })
  expect(edit).toMatch(/aria-pressed="true"[^>]*>(?:<span[^>]*>)?自动最快/)
  expect(edit).toContain('覆盖客户端')
})

it('hides the controls on keys without a Codex route', () => {
  for (const item of [
    { id: 'direct', category: 'api' },
    { id: 'images', key_mode: 'image_only' },
    { id: 'claude', group_type: 'anthropic' },
    { id: 'gemini', group_type: 'gemini' },
  ] as const) {
    expect(render(item)).not.toContain('OpenAI 模型加速')
  }
})

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { CodexSiwcState, Vm } from '@/types/panel-vm'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { fmtExpiresAt } from '@/lib/format'
import { Tabs } from '@/components/ui/tabs'
import { VmAccountTab } from './detail-account-tab'

const codexExpiry = Date.parse('2026-11-27T09:00:00Z')
const siwcExpiry = Date.parse('2026-11-27T10:00:00Z')
const subscriptionExpiry = '2026-12-31'
const grant: CodexSiwcState = {
  bound: true,
  enabled: false,
  status: 'ready',
  expires_at: siwcExpiry,
  next_refresh_at: 0,
  has_token: true,
  models: null,
}

function render(patch: Partial<Vm> = {}) {
  const queryClient = new QueryClient()
  queryClient.setQueryData(['panel', 'me'], { user: 'operator', role: 'admin' })
  const vm: Vm = {
    id: 'gpt-slot',
    family: 'codex',
    platform: 'openai',
    has_token: true,
    codex_access_expires_at: codexExpiry,
    codex_siwc: grant,
    chatgpt_subscription_active_until: subscriptionExpiry,
    ...patch,
  }
  const html = renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <Tabs value='account'>
        <VmAccountTab
          id={vm.id}
          vm={vm}
          acc={{}}
          dash={{ data: undefined }}
          credType='none'
          officialCc={false}
          u5={0}
          u7={0}
          tierKey='none'
          todayReadCache={0}
          todayWriteCache={0}
          todayHit={null}
          today={{ requests: 0, input: 0, output: 0 }}
          canRefresh={false}
          refreshBlocked=''
          busy={() => false}
          onNeedProxy={() => {}}
          onAction={() => {}}
          onCredentialCommitted={() => {}}
        />
      </Tabs>
    </QueryClientProvider>
  )
  queryClient.clear()
  return html
}

function fieldValue(html: string, label: string) {
  return html.match(new RegExp(label + '</div><div[^>]*>([^<]*)'))?.[1]
}

describe('GPT slot credential expiry', () => {
  it('shows native token storage independently of an unusable SIWC route', () => {
    const html = render({
      has_token: false,
      has_refresh: false,
      codex_oauth: { has_access: true, has_refresh: true, access_expires_at: codexExpiry },
      codex_siwc: {
        ...grant, enabled: true, has_token: false, status: 'reauth_required',
        last_refresh_error: { outcome_unknown: true },
      },
    })
    expect(fieldValue(html, 'Codex OAuth')).toBe('Access 已保存 · Refresh 已保存')
    expect(fieldValue(html, 'SIWC 绑定')).toBe('续期结果未确认，需重新绑定')
    expect(fieldValue(html, 'Codex 令牌到期')).toBe(fmtExpiresAt(codexExpiry))

    const siwcOnly = render({
      codex_oauth: { has_access: false, has_refresh: false, access_expires_at: null },
      codex_siwc: { ...grant, enabled: true },
    })
    expect(fieldValue(siwcOnly, 'Codex OAuth')).toBe('Access 未保存 · Refresh 未保存')
    expect(fieldValue(siwcOnly, 'SIWC 绑定')).toBe('已绑定并启用')
    expect(fieldValue(siwcOnly, 'Codex 令牌到期')).toBe('—')
  })

  it('shows both access expiries and a separate subscription with SIWC disabled', () => {
    const html = render()
    expect(fieldValue(html, 'Codex 令牌到期')).toBe(fmtExpiresAt(codexExpiry))
    expect(fieldValue(html, 'SIWC 令牌到期')).toBe(fmtExpiresAt(siwcExpiry))
    expect(html).toContain('订阅到期')
    expect(html).toContain(subscriptionExpiry)
  })

  it('distinguishes an unbound grant from one with an unknown expiry', () => {
    expect(fieldValue(render({ codex_siwc: null }), 'SIWC 令牌到期')).toBe(
      '未绑定'
    )
    const html = render({
      codex_access_expires_at: null,
      codex_siwc: { ...grant, expires_at: null },
      expires_at: new Date(siwcExpiry).toISOString(),
    })
    expect(fieldValue(html, 'Codex 令牌到期')).toBe('未知')
    expect(fieldValue(html, 'SIWC 令牌到期')).toBe('未知')
  })

  it('distinguishes a saved binding from successful renewal and pending persistence', () => {
    const show = (state: Partial<CodexSiwcState>) =>
      render({ codex_siwc: { ...grant, enabled: true, ...state } })
    expect(show({ renewal_verified: false })).toContain('尚无自动续期成功记录')
    expect(
      show({ renewal_verified: true, last_refresh_success_at: siwcExpiry })
    ).toContain('自动续期已验证')
    const held = show({
      status: 'waiting_refresh',
      dispatch_ready: false,
      renewal_verified: false,
    })
    expect(held).toContain('访问令牌不可用，等待续期')
    expect(held).toContain('暂停接单')
    expect(show({ status: 'save_pending' })).toContain('换票结果等待保存')
  })

  it('shows backoff and handles an immediately due renewal', () => {
    const retryAt = Date.parse('2099-11-27T10:00:00Z')
    const html = render({
      codex_siwc: {
        ...grant,
        status: 'refresh_backoff',
        next_refresh_at: retryAt,
      },
    })
    expect(html).toContain('等待重试续期')
    expect(html).toContain(fmtExpiresAt(retryAt))
    expect(render()).toContain('已到续期时间')
  })

  it('shows the SOCKS failure and retry time and distinguishes expired unknowns from confirmed rejection', () => {
    const retryAt = Date.parse('2099-12-01T10:00:00Z')
    const show = (patch: Partial<CodexSiwcState>) =>
      render({ codex_siwc: { ...grant, enabled: true, ...patch } })
    const html = show({
      status: 'refresh_backoff',
      next_refresh_at: retryAt,
      last_refresh_error: {
        stage: 'proxy_connect',
        code: 'request_timeout',
        at: siwcExpiry,
        duration_ms: 15000,
      },
    })
    for (const text of [
      '代理建连失败，等待重试',
      'request_timeout',
      '15000 ms',
      fmtExpiresAt(siwcExpiry),
      fmtExpiresAt(retryAt),
    ]) {
      expect(html).toContain(text)
    }
    const tls = show({
      status: 'refresh_backoff',
      next_refresh_at: retryAt,
      last_refresh_error: { stage: 'tls_handshake', code: 'ECONNRESET' },
    })
    expect(tls).toContain('TLS 握手失败，等待重试')
    expect(tls).toContain('与授权服务建立 TLS 连接')
    expect(tls).toContain(fmtExpiresAt(retryAt))
    expect(tls).not.toContain('需重新绑定')
    const legacy = show({
      status: 'reauth_required',
      next_refresh_at: null,
      has_token: false,
      last_refresh_error: { outcome_unknown: true },
    })
    expect(legacy).toContain('续期结果未确认，需重新绑定')
    expect(legacy).not.toContain('上次续期')
    expect(legacy).toContain('在槽位浏览器重新绑定')
    const rejected = show({
      status: 'reauth_required',
      last_refresh_error: {
        stage: 'token_response',
        code: 'invalid_grant',
        http_status: 400,
      },
    })
    expect(rejected).toContain('授权已失效，需重新绑定')
    expect(rejected).toContain('HTTP 400')
  })
})

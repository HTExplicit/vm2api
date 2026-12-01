import type { Vm } from '@/types/panel-vm'
import { siwcBindingLabel } from '@/lib/cred-type'
import { fmtExpiresAt } from '@/lib/format'
import { Field } from './detail-section-primitives'

export function CodexCredentialFields({ vm }: { vm: Vm }) {
  const oauth = vm.codex_oauth
  const expiry = oauth ? oauth.access_expires_at : vm.codex_access_expires_at
  const siwc = vm.codex_siwc
  return (
    <>
      <Field label='Codex OAuth' compact>
        {oauth
          ? `Access ${oauth.has_access ? '已保存' : '未保存'} · Refresh ${oauth.has_refresh ? '已保存' : '未保存'}`
          : '状态未知'}
      </Field>
      <Field label='Codex 令牌到期' compact>
        {expiry
          ? fmtExpiresAt(expiry)
          : oauth && !oauth.has_access
            ? '—'
            : '未知'}
      </Field>
      <Field label='SIWC 绑定' compact>
        {siwcBindingLabel(siwc)}
      </Field>
      <Field label='SIWC 令牌到期' compact>
        {siwc?.bound
          ? siwc.expires_at
            ? fmtExpiresAt(siwc.expires_at)
            : '未知'
          : '未绑定'}
      </Field>
    </>
  )
}

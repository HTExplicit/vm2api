import type { AuthScheme, OauthFlavor, Vm } from '@/types/panel-vm'
import { isCodexVm } from '@/lib/vm-kind'

export type CredType =
  'oauth' | 'setup-token' | 'official-setup-token' | 'apikey' | 'siwc' | 'none'

const CRED_TYPE_LABEL: Record<CredType, string> = {
  oauth: 'OAuth',
  'setup-token': 'Setup Token',
  'official-setup-token': '官方 Setup Token',
  apikey: 'Console',
  siwc: 'SIWC',
  none: '无凭证',
}

export function credTypeFromMode(raw: unknown): CredType {
  const m = String(raw || '')
    .toLowerCase()
    .replace(/_/g, '-')
  if (!m) return 'none'
  if (
    m === 'official-setup-token' ||
    m === 'office-setup-token' ||
    m === 'claude-setup-token'
  ) {
    return 'official-setup-token'
  }
  if (m === 'setup-token') return 'setup-token'
  if (m === 'apikey' || m === 'api-key' || m === 'console') return 'apikey'
  if (m === 'siwc') return 'siwc'
  return 'oauth'
}

export function credTypeOf(vm: Vm | undefined): CredType {
  if (vm?.siwc) return 'siwc'
  if (!vm?.has_token) return 'none'
  return credTypeFromMode(vm.credential_mode || vm.claude_mode || '')
}

export function credTypeLabel(type: CredType): string {
  return CRED_TYPE_LABEL[type] || '无凭证'
}

export type CredEndpoint = 'console' | 'oauth' | 'api' | 'siwc' | 'none'

const CRED_ENDPOINT_LABEL: Record<CredEndpoint, string> = {
  console: 'Console',
  oauth: 'OAuth',
  api: 'API',
  siwc: 'SIWC',
  none: '无凭证',
}

export function credEndpointLabel(endpoint: CredEndpoint): string {
  return CRED_ENDPOINT_LABEL[endpoint]
}

export function credentialRegistrationOf(vm: Vm): CredEndpoint {
  if (isCodexVm(vm) && vm.codex_oauth)
    return vm.codex_oauth.has_access || vm.codex_oauth.has_refresh
      ? 'oauth'
      : 'none'
  if (!vm.has_token) return 'none'
  if (isCodexVm(vm)) return 'oauth'
  const type = credTypeOf(vm)
  if (type === 'apikey') return 'api'
  if (vm.oauth_registration) return vm.oauth_registration
  return type === 'official-setup-token' ? 'console' : 'oauth'
}

export function credentialRegistrationLabel(vm: Vm): string {
  const registration = credentialRegistrationOf(vm)
  if (isCodexVm(vm)) {
    if (!vm.codex_oauth) return 'OAuth 状态未知'
    return registration === 'oauth' ? 'OAuth 已保存' : 'OAuth 未保存'
  }
  return registration === 'none' ? '无凭证' : registration
}

export function siwcBindingLabel(state: Vm['codex_siwc']): string {
  const failure = state?.last_refresh_error
  if (state?.status === 'reauth_required') {
    if (failure?.outcome_unknown) return '续期结果未确认，需重新绑定'
    if (failure?.code === 'invalid_client')
      return '客户端注册已失效，需重新绑定'
    return failure ? '授权已失效，需重新绑定' : '需要重新绑定'
  }
  if (state?.status === 'refresh_outcome_unknown')
    return state.has_token ? '续期结果未确认' : '续期结果未确认，需重新绑定'
  if (state?.status === 'save_pending') return '换票结果等待保存'
  if (state?.status === 'waiting_refresh') return '访问令牌不可用，等待续期'
  if (state?.status === 'refresh_pending') return '正在续期'
  if (state?.status === 'refresh_backoff') {
    if (failure?.stage === 'proxy_connect') return '代理建连失败，等待重试'
    if (failure?.stage === 'tls_handshake') return 'TLS 握手失败，等待重试'
    if (failure?.stage === 'proxy_selection') return '代理出口不可用，等待重试'
    return '等待重试续期'
  }
  if (state?.enabled) return '已绑定并启用'
  return state?.bound ? '已绑定，当前使用普通 Codex' : '未绑定'
}

/**
 * Claude 槽刷新走 OAuth 接口，但实际推理都是 `Authorization: Bearer` 调 Console
 * （Setup Token 形式），所以 OAuth 与 Setup Token 都归 Console；只有 `x-api-key`
 * 方案才算 API。GPT 槽走 Codex OAuth，归 OAuth。
 *
 * 归类只看实际生效的认证方案（`authSchemeOf`），不看 `credential_mode`：
 * 后者记录的是凭证怎么导入的，同一个 OAuth 授权可以被「转为 Setup Token」，
 * 但调用形式并没有因此不同。
 */
export function credEndpointOf(vm: Vm | undefined): CredEndpoint {
  if (vm?.siwc) return 'siwc'
  if (!vm?.has_token) return 'none'
  if (isCodexVm(vm)) return 'oauth'
  return authSchemeOf(vm) === 'x_api_key' ? 'api' : 'console'
}

export function supportsOfficialCc(vm: Vm | undefined): boolean {
  if (isCodexVm(vm)) return false
  return credTypeOf(vm) === 'oauth'
}

export function canRefreshCredential(vm: Vm | undefined): boolean {
  if (vm?.siwc) return true
  if (isCodexVm(vm)) return Boolean(vm?.has_refresh)
  const type = credTypeOf(vm)
  if (type === 'apikey' || type === 'official-setup-token') return false
  if (type === 'setup-token') return !!vm?.has_refresh
  return true
}

export type ImportKind = 'oauth' | 'setup-token' | 'apikey'

export function importSurfaceFor(vm: Vm | undefined): 'claude' | 'codex' {
  return isCodexVm(vm) ? 'codex' : 'claude'
}

export type ImportMethod = 'session' | 'link' | 'cc'

export const IMPORT_KINDS: { id: ImportKind; label: string }[] = [
  { id: 'oauth', label: 'OAuth' },
  { id: 'setup-token', label: 'Setup Token' },
  { id: 'apikey', label: 'Console' },
]

export function importMethodsFor(
  kind: ImportKind
): { id: ImportMethod; label: string }[] {
  if (kind === 'apikey') return []
  const methods: { id: ImportMethod; label: string }[] = [
    { id: 'cc', label: 'Claude Code 授权' },
    { id: 'link', label: '授权链接' },
    { id: 'session', label: 'Cookie / Token' },
  ]
  if (kind === 'setup-token') return methods.filter((item) => item.id !== 'cc')
  return methods
}

export function setupTokenAuthLinkHint(
  proxyHint?: string | null,
  generated = false
): string {
  const outlet = proxyHint || '同一槽出口'
  if (generated) {
    return `申请完整 OAuth 权限，经 platform 换票并开通身份权限；换回的是 8 小时可自动刷新的 OAuth 票据（非 1 年期）。浏览器须走 ${outlet}，支持粘贴 code#state 或完整回调链接。以 Setup Token 模式运行，不跑官方初装；如需导入 claude setup-token 的 1 年期长期票，请切到「Cookie / Token」页签直接粘贴 sk-ant-oat01-…。`
  }
  return `连接形式：生成完整 OAuth 权限授权链接，换回的是 8 小时可自动刷新的 OAuth 票据（非 1 年期）。浏览器须走 ${outlet}，拿到授权结果后经槽出口向 platform 换票并开通权限，落盘后以 Setup Token 模式运行；如需导入 claude setup-token 的 1 年期长期票，请切到「Cookie / Token」页签直接粘贴 sk-ant-oat01-…。`
}

export function defaultImportKind(): ImportKind {
  return 'oauth'
}

export function defaultImportMethod(kind: ImportKind): ImportMethod {
  return kind === 'oauth' ? 'cc' : 'link'
}

export function resolveImportMethod(
  kind: ImportKind,
  method: ImportMethod
): ImportMethod {
  const allowed = importMethodsFor(kind).map((item) => item.id)
  if (allowed.includes(method)) return method
  return defaultImportMethod(kind)
}

const AUTH_SCHEME_LABEL: Record<AuthScheme, string> = {
  x_api_key: 'x-api-key',
  authorization_bearer: 'Authorization: Bearer',
}

export function authSchemeLabel(scheme: AuthScheme): string {
  return AUTH_SCHEME_LABEL[scheme]
}

export function normalizeAuthScheme(raw: unknown): AuthScheme | null {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/-/g, '_')
  if (s === 'authorization_bearer' || s === 'bearer' || s === 'authorization')
    return 'authorization_bearer'
  if (s === 'x_api_key' || s === 'apikey' || s === 'api_key') return 'x_api_key'
  return null
}

export function defaultAuthScheme(kind: ImportKind | CredType): AuthScheme {
  return kind === 'apikey' ? 'x_api_key' : 'authorization_bearer'
}

export function authSchemeOf(vm: Vm | undefined): AuthScheme {
  return (
    normalizeAuthScheme(vm?.auth_scheme) ?? defaultAuthScheme(credTypeOf(vm))
  )
}

// Never pass setup-token-session's 'claude_setup_token' to generate-auth-url; it silently degrades to CAI PKCE.
export function oauthFlavorFor(
  kind: ImportKind,
  method: ImportMethod
): OauthFlavor {
  if (kind === 'setup-token') return 'setup_token'
  return method === 'cc' ? 'claude_code' : 'cai'
}

export function importTypeFor(kind: ImportKind): 'apikey' | 'setup-token' | '' {
  if (kind === 'apikey') return 'apikey'
  if (kind === 'setup-token') return 'setup-token'
  return ''
}

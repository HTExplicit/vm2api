import { canSetSpeed } from './key-speed'
import type { ApiKeyItem, ImagePolicy } from '@/types/panel-keys'
import type { PoolBindingMode } from '@/types/panel-pools'
import type { Vm } from '@/types/panel-vm'
import { isOpenaiApiKeyCandidate } from '@/features/vm/openai-api-state'
import { matchSelectedVms } from './key-vm-selection'

export type KeyGroupType =
  'all' | 'anthropic' | 'openai' | 'openai_apikey' | 'gemini' | 'pool'

export const KEY_ALLOWED_MODELS_MAX = 200

export type KeyLimitsDraft = {
  image?: ImagePolicy
  imageVersion?: string
  name: string
  category: 'oauth' | 'api' | 'all'
  api_endpoint_id?: string
  permission_tier?: 'platform' | 'tenant' | 'resource'
  owner_id?: string | null
  allowed_endpoints?: string[]
  allowed_gemini_envs?: string[]
  /** 入站 device_id 信任边界：untrusted = 中转 Key，不参与设备封禁（仅管理员可配）。 */
  device_id_trust?: 'trusted' | 'untrusted'
  pool_binding_mode?: PoolBindingMode
  default_pool_id?: string
  allowed_pool_ids?: string[]
  max_concurrency: number
  quota_requests: number
  quota_usd: number
  rpm: number
  expires_in_days: number
  group_type: KeyGroupType
  allowed_vms: string[]
  /** 兼容旧单池字段别名；新表单优先读写 default_pool_id。 */
  vm_pool_id?: string
  /** 逗号、空格或换行分隔；留空不限。 */
  allowed_models: string
  openai_speed_policy?: ApiKeyItem['openai_speed_policy']
}

function nonNegative(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0)
    throw new Error(`${label}必须是非负数`)
  return value
}

/** 拆成模型名列表：去空白，按不分大小写去重，保留第一次的写法。 */
export function parseModelList(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const name of text.split(/[\s,，]+/)) {
    if (!name || seen.has(name.toLowerCase())) continue
    seen.add(name.toLowerCase())
    out.push(name)
  }
  return out
}

export function groupTypeOf(value?: string): KeyGroupType {
  if (
    value === 'anthropic' ||
    value === 'openai' ||
    value === 'openai_apikey' ||
    value === 'gemini'
  )
    return value
  return 'all'
}

export function keyDraft(
  initial: ApiKeyItem | null | undefined,
  hasPools: boolean
): KeyLimitsDraft {
  const primary = initial?.default_pool_id || initial?.vm_pool_id || ''
  const strict =
    initial?.pool_binding_mode === 'strict_pool' ||
    (initial?.pool_binding_mode == null && Boolean(primary))
  const group = hasPools && strict ? 'pool' : groupTypeOf(initial?.group_type)
  return {
    name: initial?.name || '',
    category:
      group === 'openai_apikey' || initial?.category === 'api'
        ? 'api'
        : initial?.category === 'all'
          ? 'all'
          : 'oauth',
    api_endpoint_id: initial?.api_endpoint_id || '',
    ...(initial
      ? { permission_tier: initial.permission_tier, owner_id: initial.owner_id }
      : {}),
    ...(hasPools ? { device_id_trust: initial?.device_id_trust ?? 'trusted' } : {}),
    max_concurrency: Number(initial?.max_concurrency ?? 20),
    quota_requests: Number(initial?.quota_requests ?? 0),
    quota_usd: Number(initial?.quota_usd ?? 0),
    rpm: Number(initial?.rpm ?? 0),
    expires_in_days: initial ? 0 : 30,
    group_type: group,
    allowed_vms:
      group === 'all' || group === 'pool' ? [] : initial?.allowed_vms || [],
    ...(initial && hasPools
      ? {
          // The single selector edits the default. Other saved pool memberships
          // still belong to this key when a limit or the default changes.
          vm_pool_id:
            primary || (strict ? initial.allowed_pool_ids?.[0] || '' : ''),
          pool_binding_mode: strict
            ? ('strict_pool' as const)
            : ('legacy_scope' as const),
          allowed_pool_ids: initial.allowed_pool_ids ?? [],
        }
      : {}),
    allowed_models: (initial?.allowed_models || []).join(', '),
    ...(initial?.openai_speed_policy ? { openai_speed_policy: initial.openai_speed_policy } : {}),
  }
}

function dedupeIds(list: string[] | undefined): string[] {
  if (!Array.isArray(list)) return []
  return [...new Set(list.map((id) => String(id || '').trim()).filter(Boolean))]
}

type KeyOptions = { isAdmin?: boolean; vms?: Vm[]; currentAllowedVms?: string[] }

function checkedVmIds(
  ids: string[], edit: boolean, accounts: boolean, { vms, currentAllowedVms }: KeyOptions
) {
  if (!vms || !ids.length || (!edit && !accounts)) return ids
  const retained = new Set(edit && accounts ? currentAllowedVms : undefined)
  const accepts = accounts ? (vm: Vm) => retained.has(vm.id) || isOpenaiApiKeyCandidate(vm) : undefined
  const matches = matchSelectedVms(ids, vms, accepts)
  const kept = edit ? ids.filter(id => matches.get(id) !== 'missing') : ids
  if (accounts && kept.some(id => matches.get(id) !== 'eligible')) throw new Error('新增账号需已配置 API key')
  return kept
}

function poolFields(draft: KeyLimitsDraft, mode: PoolBindingMode, clear = false) {
  const primary = clear ? '' : String(draft.default_pool_id ?? draft.vm_pool_id ?? '').trim()
  const members = clear ? [] : dedupeIds(draft.allowed_pool_ids)
  if (primary && !members.includes(primary)) members.unshift(primary)
  const selected = primary || (mode === 'strict_pool' ? members[0] : null) || null
  if (mode === 'strict_pool' && !selected) throw new Error('严格分组池模式下至少选择一个分组池')
  return { pool_binding_mode: mode, default_pool_id: selected, allowed_pool_ids: members, vm_pool_id: selected }
}

export function keyLimitsPayload(
  draft: KeyLimitsDraft,
  mode: 'create' | 'edit',
  options: KeyOptions = {}
): Record<string, unknown> {
  const isAdmin = options.isAdmin ?? true
  if (!isAdmin && draft.group_type === 'openai_apikey')
    throw new Error('OpenAI(apikey) 分组仅管理员可设置')
  const requests = nonNegative(draft.quota_requests, '请求额度')
  if (!Number.isInteger(requests)) throw new Error('请求额度必须是整数')
  const body: Record<string, unknown> = {
    max_concurrency: nonNegative(draft.max_concurrency, '并发'),
    quota_requests: requests,
    quota_usd: nonNegative(draft.quota_usd, 'USD 额度'),
    rpm: nonNegative(draft.rpm, 'RPM'),
  }
  if (draft.image) {
    if (!isAdmin) throw new Error('仅管理员可签发生图专属密钥')
    const image = draft.image
    const all = image.pool_binding_mode === 'all_resources'
    if (
      (all
        ? image.default_pool_id !== null || image.allowed_pool_ids.length > 0
        : !image.default_pool_id ||
          !image.allowed_pool_ids.includes(image.default_pool_id)) ||
      !image.allowed_models.length
    )
      throw new Error('请检查生图模型与默认池')
    if (mode === 'edit' && !draft.imageVersion)
      throw new Error('缺少配置版本，请刷新后重试')
    return {
      ...body,
      name: draft.name.trim(),
      ...(mode === 'create' && draft.expires_in_days > 0
        ? { expires_in_days: draft.expires_in_days }
        : {}),
      key_mode: 'image_only',
      category: 'oauth',
      group_type: 'all',
      pool_binding_mode: image.pool_binding_mode,
      permission_tier: image.permission_tier,
      owner_id: image.owner_id,
      group_id: image.group_id,
      default_pool_id: image.default_pool_id,
      allowed_pool_ids: image.allowed_pool_ids,
      allowed_models: image.allowed_models,
      image_billing: image.image_billing,
    }
  }
  const isApi = draft.category === 'api' && draft.group_type !== 'openai_apikey'
  const allowsEndpoint = isApi || draft.category === 'all'
  const allowTenantEmptyVms =
    draft.permission_tier === 'tenant' &&
    Boolean(String(draft.owner_id || '').trim())

  const poolBindingMode: PoolBindingMode =
    isAdmin && draft.pool_binding_mode === 'strict_pool'
      ? 'strict_pool'
      : 'legacy_scope'
  const hasPoolConfig =
    isAdmin &&
    (draft.pool_binding_mode !== undefined ||
      draft.default_pool_id !== undefined ||
      draft.allowed_pool_ids !== undefined ||
      draft.vm_pool_id !== undefined)

  if (draft.group_type === 'gemini' && (!isAdmin || isApi)) {
    throw new Error('Gemini 平台只允许管理员创建宿主机 OAuth 密钥')
  }
  // API 直连与混合模式只有管理员可以设置
  if (isAdmin)
    body.category =
      draft.group_type === 'openai_apikey' ? 'api' : draft.category

  // 权限分层、属主、多端点与多 Gemini 环境授权（仅管理员可配）
  if (isAdmin && draft.permission_tier !== undefined) {
    body.permission_tier = draft.permission_tier
  }
  if (isAdmin && draft.owner_id !== undefined) {
    const owner = String(draft.owner_id || '').trim()
    body.owner_id = owner || null
  }
  if (isAdmin && draft.allowed_endpoints !== undefined) {
    body.allowed_endpoints = dedupeIds(draft.allowed_endpoints)
  }
  if (isAdmin && draft.allowed_gemini_envs !== undefined) {
    body.allowed_gemini_envs = dedupeIds(draft.allowed_gemini_envs)
  }
  if (isAdmin && draft.device_id_trust !== undefined) {
    body.device_id_trust =
      draft.device_id_trust === 'untrusted' ? 'untrusted' : 'trusted'
  }

  if (
    isAdmin &&
    poolBindingMode !== 'strict_pool' &&
    allowsEndpoint &&
    draft.api_endpoint_id !== undefined
  ) {
    const endpointId = draft.api_endpoint_id.trim()
    if (isApi && mode === 'create' && !endpointId)
      throw new Error('请选择 API 渠道')
    body.api_endpoint_id = endpointId || null
  }

  if (poolBindingMode === 'strict_pool') {
    Object.assign(body, poolFields(draft, poolBindingMode))
    body.group_type = 'all'
    body.allowed_vms = []
  } else {
    const group_type = groupTypeOf(draft.group_type)
    const ids =
      isApi || group_type === 'all' || group_type === 'gemini'
        ? []
        : dedupeIds(draft.allowed_vms)
    const allowed_vms = checkedVmIds(ids, mode === 'edit', group_type === 'openai_apikey', options)
    const clearPools = isAdmin && (isApi || group_type === 'openai_apikey')
    const binding = hasPoolConfig ? poolFields(draft, poolBindingMode, clearPools) : null
    if (
      !isApi &&
      draft.category !== 'all' &&
      !allowTenantEmptyVms &&
      !binding?.allowed_pool_ids.length &&
      group_type !== 'all' &&
      group_type !== 'gemini' &&
      allowed_vms.length === 0
    ) {
      throw new Error(
        group_type === 'openai_apikey'
          ? '至少选择一个 API 账号'
          : '至少选择一台 VM'
      )
    }
    body.group_type = group_type
    body.allowed_vms = allowed_vms
    if (binding) Object.assign(body, binding)
    else if (clearPools) body.vm_pool_id = null
  }

  const allowed_models = parseModelList(draft.allowed_models)
  if (allowed_models.length > KEY_ALLOWED_MODELS_MAX) {
    throw new Error(`允许的模型最多 ${KEY_ALLOWED_MODELS_MAX} 个`)
  }
  body.allowed_models = allowed_models
  if (draft.openai_speed_policy !== undefined) {
    body.openai_speed_policy = canSetSpeed(draft) ? draft.openai_speed_policy : null
  }
  if (mode === 'create') {
    body.name = draft.name.trim()
    const days = nonNegative(draft.expires_in_days, '有效期')
    if (days > 0) body.expires_in_days = days
  }
  return body
}

import { Skeleton } from '@/components/ui/skeleton'
import {
  lazy,
  Suspense,
  memo,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import type { ApiEndpoint } from '@/types/panel-api-endpoints'
import { canSetSpeed, speedLabel, speedPresets } from './key-speed'
import type { ApiKeyItem, ImagePolicy, OpenaiSpeedPolicy } from '@/types/panel-keys'
import type { SchedulerPool } from '@/types/panel-pools'
import {
  isPromptLockedProvider,
  poolModelsSummaryLabel,
  PROVIDER_SCOPE_LABELS,
  SYSTEM_PROMPT_MODE_LABELS,
} from '@/features/pools/pool-rules'
import type { Vm } from '@/types/panel-vm'
import { formatBalanceAmount } from '@/lib/decimal-display'
import { reconcileDraft } from '@/lib/reconcile-draft'
import { slotCodeOf, slotDisplayTitle, slotRawEmail } from '@/lib/vm-kind'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { OptionSelect } from '@/components/ui/select'
import {
  openaiApiBalanceStatusText,
  isOpenaiApiKeyCandidate,
} from '@/features/vm/openai-api-state'
import { groupTypeOf, keyDraft, type KeyLimitsDraft } from './key-payload'
import { visibleVmSelection, vmSelectionMode, vmsInGroup } from './key-vm-selection'

const PRESETS = {
  max_concurrency: { label: '并发', values: [0, 1, 2, 4, 8, 16, 20, 32, 64] },
  quota_requests: { label: '请求额度', values: [0, 1000, 5000, 10000, 50000], editValue: 100000 },
  rpm: { label: 'RPM', values: [0, 30, 60, 120, 600], editValue: 300 },
  expires_in_days: { label: '有效期', values: [0, 7, 30, 90, 365] },
}
type PresetField = keyof typeof PRESETS

const EMPTY_IDS: string[] = []
const EMPTY_VMS: Vm[] = []

export type { KeyLimitsDraft } from './key-payload'

function withCurrent(opts: number[], current: number): number[] {
  if (opts.includes(current)) return opts
  return [...opts, current].sort((a, b) => a - b)
}

function optLabel(field: PresetField, n: number): string {
  if (n === 0) return field === 'expires_in_days' ? '永久' : '不限'
  if (field === 'expires_in_days') return n === 365 ? '一年' : `${n} 天`
  return field === 'quota_requests' && n >= 1000 ? `${n / 1000}k` : String(n)
}

function poolOptionMeta(pool: SchedulerPool): string {
  const provider =
    PROVIDER_SCOPE_LABELS[pool.provider_scope] || pool.provider_scope
  const prompt = isPromptLockedProvider(pool.provider_scope)
    ? '透传'
    : SYSTEM_PROMPT_MODE_LABELS[pool.system_prompt_mode] ||
      pool.system_prompt_mode
  const models = poolModelsSummaryLabel(pool.allowed_models, { compact: true })
  const modelPart =
    pool.allowed_models && pool.allowed_models.length > 0 ? ` · ${models}` : ''
  return `${provider} · ${prompt}${modelPart}${pool.enabled ? '' : ' · 已停用'}`
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string
  htmlFor?: string
  children: ReactNode
}) {
  return (
    <div className='space-y-1'>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
    </div>
  )
}

const SelectField = memo(function SelectField({
  label,
  className,
  ...props
}: Omit<ComponentProps<typeof OptionSelect>, 'triggerProps'> & {
  label: string
  className?: string
}) {
  const id = useId()
  return (
    <Field label={label} htmlFor={id}>
      <OptionSelect {...props} triggerProps={{ id, className }} />
    </Field>
  )
})

function leavePool(next: KeyLimitsDraft) {
  next.pool_binding_mode = 'legacy_scope'
  next.allowed_pool_ids = []
}

function groupOptions(api: boolean, hasPools: boolean) {
  const options: [string, string][] = [
    ['all', api ? 'all · 全部协议' : 'all · 全局可调度'],
  ]
  if (!api && hasPools) options.push(['pool', '账号池'])
  options.push(
    ['anthropic', api ? 'anthropic · Anthropic 协议' : 'anthropic'],
    ['openai', api ? 'openai · OpenAI 协议' : 'openai']
  )
  if (hasPools) options.push(['openai_apikey', 'OpenAI(apikey)'])
  if (!api && hasPools) options.push(['gemini', 'Gemini · CRAGAnti'])
  return options
}

const NumSelect = memo(function NumSelect({
  field,
  mode,
  value,
  onChange,
}: {
  field: PresetField
  mode: 'create' | 'edit'
  value: number
  onChange: (field: PresetField, n: number) => void
}) {
  const spec = PRESETS[field]
  const values = mode === 'edit' && 'editValue' in spec
    ? withCurrent(spec.values, spec.editValue)
    : spec.values
  return (
    <SelectField
      label={spec.label}
      value={String(value)}
      onValueChange={(v) => onChange(field, Number(v))}
      options={withCurrent(values, value).map((n) => [
        String(n),
        optLabel(field, n),
      ])}
    />
  )
})

const ImageKeyFields = lazy(() => import('./image-key-fields'))

function SpeedSettings({ value, onChange }: {
  value?: OpenaiSpeedPolicy | null
  onChange: (value: OpenaiSpeedPolicy) => void
}) {
  const policy = value ?? speedPresets[0].policy
  const label = speedLabel(policy)
  return (
    <fieldset className='min-w-0 space-y-3 rounded-lg border p-3 sm:col-span-2'>
      <legend className='px-1 text-sm font-medium'>OpenAI 模型加速</legend>
      <div className='grid grid-cols-2 gap-1.5 sm:grid-cols-4'>
        {speedPresets.map((preset) => (
          <Button
            key={preset.label}
            type='button'
            size='sm'
            variant={label === preset.label ? 'default' : 'outline'}
            className='px-1 text-xs'
            aria-pressed={label === preset.label}
            onClick={() => onChange(preset.policy)}
          >
            {preset.label}
          </Button>
        ))}
      </div>
      <div className='grid gap-3 sm:grid-cols-2'>
        <SelectField
          label='仅支持 Fast 的模型'
          value={policy.fast_only}
          onValueChange={(v) => onChange({ ...policy, fast_only: v === 'fast' ? 'fast' : 'inherit' })}
          options={[['inherit', '跟随客户端'], ['fast', 'Fast']]}
        />
        <SelectField
          label='支持 Ultrafast 的模型'
          value={policy.ultrafast_capable}
          onValueChange={(v) => onChange({ ...policy, ultrafast_capable: v === 'fast' || v === 'ultrafast' ? v : 'inherit' })}
          options={[['inherit', '跟随客户端'], ['fast', 'Fast'], ['ultrafast', 'Ultrafast']]}
        />
      </div>
      <p className='text-xs leading-relaxed text-muted-foreground'>
        仅影响这把密钥的 Codex OAuth 和 SIWC 请求，支持持续推理。指定速度会覆盖客户端选择，可能增加额度消耗。
        所选档位不可用时，按 Ultrafast → Fast → 标准逐级降档。
      </p>
    </fieldset>
  )
}

type KeyLimitsDialogProps = {
  isAdmin?: boolean
  imageSupported?: boolean
  startImage?: boolean
  saveError?: Error | null
  onReissue?: () => void
  mode: 'create' | 'edit'
  open: boolean
  onOpenChange: (open: boolean) => void
  initial?: ApiKeyItem | null
  pending: boolean
  onSubmit: (draft: KeyLimitsDraft) => void
  vms?: Vm[]
  vmsReady?: boolean
  vmsError?: boolean
  pools?: SchedulerPool[]
  poolsLoading?: boolean
  poolsError?: boolean
  channels?: ApiEndpoint[]
  channelsLoading?: boolean
  channelsError?: boolean
}

export function KeyLimitsDialog(props: KeyLimitsDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent>
        <KeyLimitsEditor key={props.initial?.id ?? String(props.startImage)} {...props} />
      </DialogContent>
    </Dialog>
  )
}

function KeyLimitsEditor({
  isAdmin,
  imageSupported,
  startImage,
  saveError,
  onReissue,
  mode,
  open,
  onOpenChange,
  initial,
  pending,
  onSubmit,
  vms = EMPTY_VMS,
  vmsReady = false,
  vmsError = false,
  pools,
  poolsLoading = false,
  poolsError = false,
  channels,
  channelsLoading,
  channelsError,
}: KeyLimitsDialogProps) {
  const [draft, setDraft] = useState(() =>
    keyDraft(mode === 'edit' ? initial : null, pools !== undefined)
  )
  const base = useRef<{ identity: string; draft: KeyLimitsDraft } | null>(null)
  const modelsInput = useRef<HTMLInputElement>(null)
  const fieldId = useId()
  const hasPools = pools !== undefined
  const canIssueImages = isAdmin && imageSupported
  const [image, setImage] = useState(initial?.key_mode === 'image_only' || !!startImage)
  const [policy, setPolicy] = useState<ImagePolicy | null>(null)
  const conflict = saveError && 'code' in saveError && saveError.code === 'image_config_conflict'

  useLayoutEffect(() => {
    if (!open) {
      base.current = null
      return
    }
    if (mode === 'edit' && !initial) return
    const identity = JSON.stringify([
      mode,
      initial?.id,
      initial?.owner_id,
      initial?.permission_tier,
      hasPools,
    ])
    const next = keyDraft(mode === 'edit' ? initial : null, hasPools)
    const previous = base.current
    base.current = { identity, draft: next }
    // Model text only affects the submitted payload. Let the input own typing
    // and refresh it only when opening a record or when it is still pristine.
    const field = modelsInput.current
    if (
      field &&
      field.value !== next.allowed_models &&
      (previous?.identity !== identity ||
        field.value === previous.draft.allowed_models)
    ) {
      field.value = next.allowed_models
    }
    if (previous?.identity === identity) {
      setDraft((local) => {
        // The selector edits the default pool. A refreshed membership list
        // remains authoritative as long as all three snapshots are strict.
        const strict =
          local.pool_binding_mode === 'strict_pool' &&
          previous.draft.pool_binding_mode === 'strict_pool' &&
          next.pool_binding_mode === 'strict_pool'
        return reconcileDraft(
          local,
          previous.draft,
          next,
          strict ? SCOPE_FIELDS : POOL_SCOPE_FIELDS
        )
      })
    } else {
      setDraft(next)
    }
  }, [open, mode, initial, hasPools])

  const changeField = useCallback(<K extends keyof KeyLimitsDraft,>(field: K, value: KeyLimitsDraft[K]) => {
    setDraft(d => ({ ...d, [field]: value }))
  }, [])
  const preset = (field: PresetField) => (
    <NumSelect
      field={field}
      mode={mode}
      value={draft[field]}
      onChange={changeField}
    />
  )
  const apiAccounts = draft.group_type === 'openai_apikey'
  const inventoryLabel = apiAccounts ? '可用账号' : '可用 VM'
  const isApi =
    draft.category === 'api' &&
    !apiAccounts &&
    draft.pool_binding_mode !== 'strict_pool'
  const retainedIds =
    mode === 'edit' && initial?.group_type === 'openai_apikey'
      ? initial.allowed_vms || EMPTY_IDS
      : EMPTY_IDS
  const legacyApi =
    mode === 'edit' &&
    initial?.category === 'api' &&
    initial.group_type !== 'openai_apikey' &&
    !initial.api_endpoint_id
  const unchangedChannel =
    !!draft.api_endpoint_id &&
    initial?.api_endpoint_id === draft.api_endpoint_id
  const channelId = draft.api_endpoint_id
  const { options: channelOptions, selected: selectedChannel, hasEnabled } = useMemo(() => {
    const enabled = isApi ? (channels || []).filter(channel => !channel.disabled) : []
    const selected = enabled.find(channel => channel.id === channelId)
    const options: [string, string][] = enabled.map(channel => [
      channel.id, `${channel.name || channel.id} · ${channel.protocol ?? ''} · ${channel.base_url ?? ''}`,
    ])
    if (channelId && unchangedChannel && !selected) options.unshift([channelId, `原渠道不可用 · ${channelId}`])
    if (legacyApi) options.unshift(['__legacy__', '沿用原协议筛选（未绑定）'])
    return { options, selected, hasEnabled: enabled.length > 0 }
  }, [isApi, channels, channelId, unchangedChannel, legacyApi])
  const initialGroup = initial?.group_type
  const selectChannel = useCallback((id: string) => {
    const legacy = id === '__legacy__'
    setDraft(d => ({
      ...d, api_endpoint_id: legacy ? '' : id, group_type: legacy ? groupTypeOf(initialGroup) : 'all',
    }))
  }, [initialGroup])
  const { group_type, allowed_vms } = draft
  const requirement = vmSelectionMode(draft)
  const selectedAccounts = apiAccounts ? allowed_vms : undefined
  const listed = useMemo(
    () => isApi ? EMPTY_VMS : vmsInGroup(vms, group_type, retainedIds, selectedAccounts),
    [isApi, vms, group_type, retainedIds, selectedAccounts]
  )
  const selection = useMemo(
    () => visibleVmSelection(allowed_vms, requirement, vmsReady, listed),
    [allowed_vms, requirement, vmsReady, listed]
  )
  const toggleSlot = useCallback((id: string, checked: boolean) => {
    setDraft((d) => ({
      ...d,
      allowed_vms: checked
        ? [...d.allowed_vms, id]
        : d.allowed_vms.filter((v) => v !== id),
    }))
  }, [])
  function selectCategory(value: string) {
    setDraft(d => {
      const next = { ...d, vm_pool_id: d.vm_pool_id, api_endpoint_id: d.api_endpoint_id }
      next.category = value === 'api' || value === 'all' ? value : 'oauth'
      if (next.category === 'oauth') next.api_endpoint_id = ''
      if (value === 'oauth' && d.group_type === 'openai_apikey') next.group_type = 'openai'
      if (value === 'api') {
        next.vm_pool_id = ''
        if (d.group_type !== 'openai_apikey') next.allowed_vms = []
        if (d.group_type === 'pool' || d.group_type === 'gemini') next.group_type = 'all'
        if (d.group_type === 'pool') leavePool(next)
      }
      return next
    })
  }

  function selectGroup(value: string) {
    const group = value === 'pool' ? 'pool' : groupTypeOf(value)
    const rows = isApi && group !== 'openai_apikey' ? [] : vmsInGroup(vms, group)
    const keep = new Set(rows.map(vm => vm.id))
    setDraft(d => {
      const next = { ...d, group_type: group, allowed_vms: d.allowed_vms.filter(id => keep.has(id)) }
      if (group === 'openai_apikey' || group === 'gemini') {
        next.category = group === 'gemini' ? 'oauth' : 'api'
        next.api_endpoint_id = ''
      }
      if (hasPools) {
        next.vm_pool_id = !isApi && group === 'pool' ? d.vm_pool_id || '' : ''
        if (d.group_type === 'pool' && group !== 'pool') leavePool(next)
      }
      return next
    })
  }
  const scopeBlocked = image ? !canIssueImages || !policy || !!conflict :
    (mode === 'edit' && !initial) ||
    (isApi
      ? !selectedChannel &&
        !unchangedChannel &&
        !(legacyApi && !draft.api_endpoint_id)
      : draft.group_type === 'pool'
        ? !draft.vm_pool_id
        : draft.group_type !== 'all' &&
          draft.group_type !== 'gemini' &&
          selection.blocked)

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {mode === 'create'
            ? '生成密钥'
            : `编辑 · ${initial?.name || initial?.id || ''}`}
        </DialogTitle>
      </DialogHeader>
      {mode === 'edit' && initial ? (
        <p className='text-xs text-muted-foreground'>
          <span className='font-mono'>
            {initial.key_prefix || initial.prefix || initial.id}
          </span>
          {initial.inflight ? ` · 进行中 ${initial.inflight}` : ''}
        </p>
      ) : null}
      <div className='grid gap-3 sm:grid-cols-2'>
        {mode === 'create' ? (
          <Field label='名称' htmlFor={`${fieldId}-name`}>
            <Input
              id={`${fieldId}-name`}
              value={draft.name}
              placeholder='client-a'
              onChange={(e) => changeField('name', e.target.value)}
            />
          </Field>
        ) : null}
        {canIssueImages && mode === 'create' ? (
          <SelectField label='用途' value={image ? 'image' : 'standard'}
            options={[[ 'standard', '普通密钥' ], [ 'image', '生图专属密钥' ]]}
            onValueChange={(v) => { setPolicy(null); setImage(v === 'image') }} />
        ) : null}
        {pools && !image ? (
          <SelectField
            label='分类'
            value={draft.category}
            onValueChange={selectCategory}
            options={[
              ['oauth', 'OAuth 槽位'],
              ['api', 'API 直连'],
              ...(draft.category === 'all' || initial?.category === 'all'
                ? [['all', '全部（OAuth + API）'] as const]
                : []),
            ]}
          />
        ) : null}
        {preset('max_concurrency')}
        {preset('quota_requests')}
        <Field label='USD 额度' htmlFor={`${fieldId}-budget`}>
          <Input
            id={`${fieldId}-budget`}
            type='number'
            min={0}
            step='0.01'
            value={draft.quota_usd}
            onChange={(e) => changeField('quota_usd', Number(e.target.value))}
          />
        </Field>
        {preset('rpm')}
        {mode === 'create' ? preset('expires_in_days') : null}
        {image ? (
          <div className='space-y-2 sm:col-span-2'>
            {canIssueImages ? (
              <Suspense fallback={<Skeleton className='h-32' />}>
                <ImageKeyFields initial={initial} pools={pools} poolsLoading={poolsLoading}
                  poolsError={poolsError} onPolicy={setPolicy} />
              </Suspense>
            ) : <p>当前控制面不支持修改生图专属密钥。</p>}
            {conflict ? <p role='alert'>配置已变更，请关闭后重新打开。</p> : null}
          </div>
        ) : <>
        {isApi ? (
          <div className='space-y-1 sm:col-span-2'>
            <SelectField
              label='API 渠道'
              className='w-full'
              placeholder='选择已启用的渠道'
              value={draft.api_endpoint_id || (legacyApi ? '__legacy__' : '')}
              onValueChange={selectChannel}
              options={channelOptions}
            />
            <p className='text-xs text-muted-foreground'>
              {selectedChannel
                ? selectedChannel.models?.length
                  ? selectedChannel.protocol === 'gemini'
                    ? `已保存 ${selectedChannel.models.length} 个模型；默认走原生 Gemini（/v1beta 与 /v1），同时支持 OpenAI / Anthropic 多协议调用。`
                    : `已保存 ${selectedChannel.models.length} 个模型；此密钥只调用所选渠道。`
                  : '此渠道尚未保存模型。请先到 API 页面获取模型。'
                : channelsError
                  ? '无法加载 API 渠道。请重试。'
                  : channelsLoading
                    ? '正在加载 API 渠道…'
                    : unchangedChannel
                      ? '原渠道已停用或删除，调用不会切换到其他渠道。'
                      : !hasEnabled
                        ? '暂无已启用的 API 渠道。请先配置渠道。'
                        : '选择渠道后，此密钥只调用该渠道。'}
            </p>
          </div>
        ) : null}
        {!isApi || (legacyApi && !draft.api_endpoint_id) ? (
          <SelectField
            label={isApi ? 'API 协议' : '平台 / 分组'}
            value={draft.group_type}
            onValueChange={selectGroup}
            options={groupOptions(isApi, hasPools)}
          />
        ) : null}
        {!isApi &&
          (draft.group_type === 'pool' ? (
            <div className='space-y-1'>
              <SelectField
                label='账号池'
                disabled={poolsLoading && !pools?.length}
                placeholder={poolsLoading ? '正在加载账号池…' : '选择账号池'}
                value={draft.vm_pool_id || ''}
                onValueChange={(id) => changeField('vm_pool_id', id)}
                options={(pools || []).map((pool) => [
                  pool.id,
                  `${pool.name ?? ''} · ${poolOptionMeta(pool)}`,
                ])}
              />
              {poolsError && !pools?.length ? (
                <p role='alert' className='text-xs text-destructive'>账号池加载失败，请重试。</p>
              ) : null}
            </div>
          ) : draft.group_type === 'gemini' ? (
            <p className='text-xs text-muted-foreground sm:col-span-2'>
              仅用于 Gemini 宿主机账号，不使用 VM 或直连渠道。默认支持原生
              Gemini（/v1beta 与 /v1），同时兼容 OpenAI Chat / Responses 与
              Anthropic Messages 协议。
            </p>
          ) : draft.group_type === 'all' ? (
            <p className='text-xs text-muted-foreground sm:col-span-2'>
              all 是最高权限，不再选择 VM。
            </p>
          ) : (
            <div className='sm:col-span-2'>
              <Field label={apiAccounts ? '使用这些账号的 API key' : '可用 VM'}>
                {!vmsReady ? (
                  <p role='status' className='text-xs text-muted-foreground'>
                    {vmsError
                      ? `无法加载${inventoryLabel}，请刷新后重试。保存已暂停。`
                      : `正在核对${inventoryLabel}…`}
                  </p>
                ) : selection.removed.length > 0 ? (
                  <p role='status' className='text-xs text-muted-foreground'>
                    已排除当前不可用的旧选择：{selection.removed.join(', ')}。
                    请确认{inventoryLabel}后保存。
                  </p>
                ) : null}
                <KeyLimitsVmList listed={listed} selectedIds={selection.ids} retainedIds={retainedIds}
                  apiAccounts={apiAccounts} vmsReady={vmsReady} vmsError={vmsError} onToggle={toggleSlot} />
                {apiAccounts ? (
                  <p className='text-xs text-muted-foreground'>
                    显示已配置 API key 的账号，余额不限制选择和调用。
                    已有绑定可保留或移除。 各账号请求沿用绑定代理，API
                    独立开关关闭时暂停调用。
                  </p>
                ) : null}
              </Field>
            </div>
          ))}
        {hasPools ? (
          <label className='flex items-center gap-2 text-sm sm:col-span-2'>
            <input
              type='checkbox'
              checked={draft.device_id_trust === 'untrusted'}
              onChange={(e) =>
                changeField('device_id_trust', e.target.checked ? 'untrusted' : 'trusted')
              }
            />
            中转 Key 使用共享设备标识，按会话独立处理
          </label>
        ) : null}
        {canSetSpeed(draft) && (draft.group_type !== 'pool' ||
          !['anthropic', 'gemini', 'google', 'api'].includes(pools?.find(p => p.id === draft.default_pool_id)?.provider_scope ?? '')) ? (
          <SpeedSettings
            value={draft.openai_speed_policy}
            onChange={(v) => changeField('openai_speed_policy', v)}
          />
        ) : null}
        <div className='sm:col-span-2'>
          <Field label='允许的模型' htmlFor={`${fieldId}-models`}>
            <Input
              id={`${fieldId}-models`}
              ref={modelsInput}
              defaultValue={draft.allowed_models}
              placeholder='留空不限，例如 claude-sonnet-5, gpt-6-sol'
            />
          </Field>
          <p className='mt-1 text-xs text-muted-foreground'>
            按客户端请求里写的模型名匹配（不分大小写，映射前，Claude Code 的
            [1m] 后缀自动忽略），逗号分隔；名单外的模型直接返回 400。
          </p>
        </div>
        </>}
      </div>
      <DialogFooter>
        {mode === 'edit' && canIssueImages && onReissue ? (
          <Button variant='outline' onClick={onReissue} disabled={pending}>
            {image ? '另建普通密钥' : '另建生图专属密钥'}
          </Button>
        ) : null}
        <Button
          variant='outline'
          onClick={() => onOpenChange(false)}
          disabled={pending}
        >
          取消
        </Button>
        <Button
          onClick={() => {
            if (!scopeBlocked)
              onSubmit({
                ...draft,
                ...(image && policy ? { image: policy, imageVersion: initial?.image_config_version } : {}),
                allowed_vms: selection.ids,
                allowed_models:
                  modelsInput.current?.value ?? draft.allowed_models,
              })
          }}
          disabled={
            pending || (mode === 'create' && !draft.name.trim()) || scopeBlocked
          }
          loading={pending}
        >
          {mode === 'create' ? '生成' : '保存'}
        </Button>
      </DialogFooter>
    </>
  )
}

type ChoiceControls = {
  apiAccounts: boolean
  disabled: boolean
  onToggle: (id: string, checked: boolean) => void
}

export function KeyLimitsVmList({
  uid, listed, selectedIds, vmsReady, vmsError, retainedIds = [], apiAccounts = false, onToggle,
}: {
  uid?: string
  listed: Vm[]
  selectedIds: string[]
  retainedIds?: string[]
  apiAccounts?: boolean
  vmsReady: boolean
  vmsError: boolean
  onToggle: ChoiceControls['onToggle']
}) {
  if (!vmsReady && !vmsError && !listed.length) {
    return <div aria-busy='true' aria-label='正在加载账号'><Skeleton className='h-12 w-full' /></div>
  }
  return (
    <div id={uid} className='max-h-40 space-y-1 overflow-y-auto rounded-md border p-2'>
      {!listed.length ? (
        <p className='text-xs text-muted-foreground'>
          {vmsError ? '账号列表加载失败' : apiAccounts ? '尚无已配置 API key 的账号' : '该分组下没有 VM'}
        </p>
      ) : (
        <VmChoices rows={listed} selectedIds={selectedIds} retainedIds={retainedIds}
          apiAccounts={apiAccounts} disabled={!vmsReady} onToggle={onToggle} />
      )}
    </div>
  )
}

const VmChoices = memo(function VmChoices({
  rows,
  selectedIds,
  retainedIds,
  ...controls
}: ChoiceControls & {
  rows: Vm[]
  selectedIds: string[]
  retainedIds: string[]
}) {
  const selected = new Set(selectedIds)
  const retained = useMemo(() => new Set(retainedIds), [retainedIds])
  return rows.map((vm) => (
    <VmChoice
      key={vm.id}
      vm={vm}
      checked={selected.has(vm.id)}
      retained={retained.has(vm.id)}
      {...controls}
    />
  ))
})

const VmChoice = memo(function VmChoice({
  vm,
  checked,
  retained,
  apiAccounts,
  disabled,
  onToggle,
}: ChoiceControls & {
  vm: Vm
  checked: boolean
  retained: boolean
}) {
  const title = apiAccounts ? null : slotDisplayTitle(vm)
  const code = apiAccounts ? null : slotCodeOf(vm)
  const balanceStatus = apiAccounts
    ? openaiApiBalanceStatusText(vm.openai_api)
    : null
  return (
    <label className='flex items-center gap-2 text-sm'>
      <input
        type='checkbox'
        className='size-3.5'
        checked={checked}
        disabled={disabled}
        onChange={(e) => onToggle(vm.id, e.currentTarget.checked)}
      />
      {apiAccounts ? (
        <span className='min-w-0 flex-1'>
          <span className='block truncate'>
            {vm.email || vm.name || vm.id}
            {retained && !isOpenaiApiKeyCandidate(vm) ? ' · 已选账号' : ''}
          </span>
          <span className='block text-xs text-muted-foreground'>
            {vm.openai_api?.balance != null
              ? `API $${formatBalanceAmount(vm.openai_api.balance)}`
              : 'API 余额未知'}
            {balanceStatus ? ` · ${balanceStatus}` : ''}
            {vm.openai_api?.quota_blocked ? ' · 上游额度阻断' : ''}
            {' · '}
            {vm.openai_api?.has_key
              ? `key 已保存 · API ${vm.openai_api.enabled ? '已开启' : '已关闭'}`
              : '尚未配置 key'}
          </span>
        </span>
      ) : (
        <>
          <span className='truncate' title={slotRawEmail(vm) || undefined}>
            {title}
          </span>
          {code && code !== title ? (
            <span className='font-mono text-xs text-muted-foreground'>
              {code}
            </span>
          ) : null}
        </>
      )}
    </label>
  )
})

const SCOPE_FIELDS = [
  'category',
  'api_endpoint_id',
  'group_type',
  'vm_pool_id',
  'pool_binding_mode',
  'allowed_vms',
] as const
const POOL_SCOPE_FIELDS = [...SCOPE_FIELDS, 'allowed_pool_ids'] as const

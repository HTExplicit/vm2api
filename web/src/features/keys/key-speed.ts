import type { OpenaiSpeedPolicy } from '@/types/panel-keys'

export const speedPresets = [
  {
    label: '跟随客户端',
    policy: { fast_only: 'inherit', ultrafast_capable: 'inherit' },
  },
  {
    label: '全部 Fast',
    policy: { fast_only: 'fast', ultrafast_capable: 'fast' },
  },
  {
    label: '仅 Ultrafast',
    policy: { fast_only: 'inherit', ultrafast_capable: 'ultrafast' },
  },
  {
    label: '自动最快',
    policy: { fast_only: 'fast', ultrafast_capable: 'ultrafast' },
  },
] as const satisfies readonly { label: string; policy: OpenaiSpeedPolicy }[]

export function canSetSpeed(key: {
  category?: string
  group_type?: string
  key_mode?: string
}) {
  return (
    key.category !== 'api' &&
    key.key_mode !== 'image_only' &&
    ['all', 'openai', 'pool'].includes(key.group_type ?? 'all')
  )
}

export function speedLabel(policy?: OpenaiSpeedPolicy | null) {
  const value = policy ?? speedPresets[0].policy
  return (
    speedPresets.find(
      ({ policy: p }) =>
        p.fast_only === value.fast_only &&
        p.ultrafast_capable === value.ultrafast_capable
    )?.label ?? (value.fast_only === 'fast' ? '仅 Fast 单档' : '双档用 Fast')
  )
}

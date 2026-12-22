import { sessionCapOf } from '@/lib/fable-status'
import type { Vm } from '@/types/panel-vm'
import { cn } from '@/lib/utils'
import { seatTitle } from '@/lib/vm-status'
import { rackCapacity } from './vm-rack-model'

/** Claude 展示会话占位，GPT 和 Gemini 展示在途请求与并发上限。 */
export function VmSeats({
  vm,
  compact = false,
}: {
  vm: Vm
  compact?: boolean
}) {
  const capacity = rackCapacity(vm)
  const sessions = vm.seats_max == null ? sessionCapOf(vm) : null
  const sessionLabel = sessions ? (
    <span title='GPT 会话数 / 上限' aria-label={`会话 ${sessions.active}/${sessions.max || (compact ? '∞' : '不限')}`} className='inline-flex items-center gap-1 tabular-nums'>
      <span>会话</span>
      <span><b>{sessions.active}</b>/{sessions.max || '不限'}</span>
    </span>
  ) : null
  if (!capacity) return sessionLabel
  const { kind, used, max } = capacity
  const codexSessionActive = sessions?.active ?? vm.session_active ?? 0
  const codexSessionMax = sessions?.max ?? vm.session_max ?? vm.max_sessions ?? 0
  if (used == null)
    return <span title='控制面在途请求数未知'>在途 —/{max} {sessionLabel}</span>
  // queue_depth 优先取节点自身粘性会话的排队数（新引擎）；旧引擎回落池级投影时，
  // Codex 不重复计入每张卡片。
  const queued = kind === 'codex' && vm.session_active == null ? 0 : Number(vm.queue_depth) || 0
  const share = (n: number) => (max > 0 ? Math.min(100, (n / max) * 100) : 0)
  const active = share(used)
  return (
    <span
      className={cn(
        'inline-flex min-w-0 items-center overflow-hidden whitespace-nowrap',
        compact ? 'gap-1' : 'gap-1.5'
      )}
      title={
        kind === 'codex'
          ? `GPT 在途请求 ${used}/${max}（并发上限） · 会话占用 ${codexSessionActive}/${codexSessionMax > 0 ? codexSessionMax : '不限'}${queued ? ` · 排队 ${queued}` : ''}`
          : queued
            ? `${seatTitle(vm)}；排队 ${queued} = 粘住本机、等本机会话占位释放的请求数`
            : seatTitle(vm)
      }
    >
      {compact ? null : <span>{kind === 'claude' ? '会话占位' : '在途'}</span>}
      <span
        aria-hidden='true'
        className={cn(
          'relative h-1.5 shrink-0 overflow-hidden rounded-full track-recessed',
          compact ? (kind === 'codex' ? 'w-5' : 'w-7') : 'w-12'
        )}
      >
        <i
          className='absolute inset-y-0 left-0 bg-primary motion-safe:transition-[width] motion-safe:duration-300'
          style={{ width: `${active}%` }}
        />
      </span>
      <span className='shrink-0 tabular-nums'>
        <b
          className={cn(
            'font-semibold',
            max > 0 && used >= max
              ? 'text-[color:var(--status-caution)]'
              : 'text-foreground'
          )}
        >
          {used}
        </b>
        /{max}
      </span>
      {sessionLabel}
      {queued ? (
        <span className='shrink-0 font-medium text-[color:var(--status-warn)] tabular-nums'>
          {compact ? `+${queued}` : `排队 ${queued}`}
        </span>
      ) : null}
    </span>
  )
}

import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'

const labels = {
  'codex-kernel': 'Codex',
  'codex-siwc': 'SIWC',
  'siwc-login': 'SIWC 独立',
  'siwc-prewarm': 'SIWC 预热',
}

export function GptRouteBadge({
  via,
  reauth = false,
  compact = false,
}: {
  via: keyof typeof labels
  reauth?: boolean
  compact?: boolean
}) {
  return (
    <Badge
      variant='outline'
      data-gpt-route={via}
      title={
        reauth
          ? 'SIWC 需重新绑定'
          : via === 'siwc-login'
            ? '独立登录，不参与推理调度'
            : undefined
      }
      className={cn(
        'rounded px-1 py-0 text-[10px] leading-tight transition-none',
        via === 'codex-kernel'
          ? 'border-violet-300 bg-violet-50 text-violet-900 dark:border-violet-700 dark:bg-violet-950 dark:text-violet-200'
          : 'border-teal-300 bg-teal-50 text-teal-900 dark:border-teal-700 dark:bg-teal-950 dark:text-teal-200'
      )}
    >
      {labels[via]}
      {reauth ? (
        <span className='text-destructive'>
          {compact ? <span aria-hidden>!</span> : null}
          <span className={compact ? 'sr-only' : undefined}>需重新绑定</span>
        </span>
      ) : null}
    </Badge>
  )
}

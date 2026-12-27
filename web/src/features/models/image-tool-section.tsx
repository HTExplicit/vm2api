import type { PolicyPrice } from '@/types/panel-pricing'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { ModelVendorIcon } from '@/components/model-vendor-icon'
import { PriceSummary } from './model-parts'
import type { ImageToolModel } from './policy'
import { fmtImageRates } from './price-display'

type Props = {
  models: ImageToolModel[]
  /** Draft switches; a model missing here shows its saved state. */
  enabled: Record<string, { enabled: boolean }> | undefined
  pricing: Record<string, PolicyPrice | null> | undefined
  onToggle: (id: string, on: boolean) => void
  mappings?: Record<string, string>
  onMap: (next: Record<string, string>) => void
}

const defaultMappings = { 'gpt-image-2': 'gpt-image-2.6-sunburst' }

export function ImageToolSection({
  models,
  enabled,
  pricing,
  onToggle,
  mappings = defaultMappings,
  onMap,
}: Props) {
  if (!models.length) return null
  function changeTarget(source: string, target: string) {
    const next = { ...mappings }
    if (target === source) delete next[source]
    else next[source] = target
    onMap(next)
  }
  function wouldCycle(source: string, target: string) {
    const seen = new Set([source])
    for (let id = target; id; id = mappings[id]) {
      if (seen.has(id)) return true
      seen.add(id)
    }
    return false
  }
  return (
    <section className='min-w-0 space-y-3 rounded-2xl border border-border/70 bg-card p-4 shadow-sm'>
      <div className='max-w-3xl space-y-1'>
        <div className='flex items-center justify-between gap-2'>
          <h3 className='font-semibold'>图像模型</h3>
          <Button
            type='button'
            size='sm'
            variant='outline'
            onClick={() => onMap({ ...defaultMappings })}
          >
            恢复默认映射
          </Button>
        </div>
        <p className='text-sm leading-6 text-muted-foreground'>
          Codex 生成、编辑和图片工具只映射一次。指定日期的快照保持原样。
          图片按转发目标计价，上游可能返回其他型号。Free 套餐不接 Images 请求。
        </p>
      </div>
      <div className='grid gap-3 md:grid-cols-2 xl:grid-cols-3'>
        {models.map((m) => {
          const on = enabled?.[m.id]?.enabled ?? m.enabled
          const target = mappings[m.id] || m.id
          const unavailable =
            target !== m.id &&
            !(
              enabled?.[target]?.enabled ??
              models.find((item) => item.id === target)?.enabled
            )
          const price = pricing?.[m.id]
          const checkId = `image-tool-${m.id}`
          return (
            <div
              key={m.id}
              className='flex h-full min-w-0 flex-col gap-3 rounded-xl border border-border/70 bg-background/60 p-3.5 text-sm'
            >
              <div className='flex min-w-0 items-start gap-3'>
                <div className='mt-0.5 grid size-9 shrink-0 place-items-center rounded-lg bg-muted/70 ring-1 ring-border/60'>
                  <ModelVendorIcon modelId={m.id} className='size-5' />
                </div>
                <div className='min-w-0 flex-1'>
                  <div className='flex flex-wrap items-center gap-1.5'>
                    <h4 className='truncate font-semibold'>{m.display_name}</h4>
                    <Badge variant='outline'>图像</Badge>
                    {m.upstream_default ? (
                      <Badge variant='secondary'>上游默认</Badge>
                    ) : null}
                    {on ? null : <Badge variant='outline'>停用</Badge>}
                  </div>
                  <p className='mt-0.5 truncate font-mono text-[11px] text-muted-foreground'>
                    {m.id}
                    {m.snapshots.length ? ` · ${m.snapshots.join(', ')}` : ''}
                  </p>
                </div>
                <Label
                  htmlFor={checkId}
                  className='flex min-h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-border/60 bg-background/70 px-2 py-1 text-xs font-normal text-muted-foreground pointer-coarse:min-h-11'
                >
                  <Checkbox
                    id={checkId}
                    checked={on}
                    onCheckedChange={(next) => onToggle(m.id, next === true)}
                    aria-label={`启用 ${m.display_name}`}
                  />
                  <span>启用</span>
                </Label>
              </div>
              <div className='space-y-1'>
                <span className='text-xs text-muted-foreground'>
                  转发目标
                </span>
                <Select
                  value={target}
                  onValueChange={(id) => changeTarget(m.id, id)}
                >
                  <SelectTrigger
                    className='w-full'
                    aria-label={`${m.display_name} 转发目标`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={m.id}>直通原型号</SelectItem>
                    {models
                      .filter((item) => item.id !== m.id)
                      .map((item) => (
                        <SelectItem
                          key={item.id}
                          value={item.id}
                          disabled={
                            !(enabled?.[item.id]?.enabled ?? item.enabled) ||
                            wouldCycle(m.id, item.id)
                          }
                        >
                          {item.display_name}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
                {unavailable && (
                  <p className='text-xs text-destructive'>
                    目标已停用，请更换目标或恢复直通。
                  </p>
                )}
              </div>
              <PriceSummary price={price?.effective} source={price?.source} />
              <div className='flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs'>
                <span className='text-muted-foreground'>图像 token / 1M</span>
                <span className='font-mono tabular-nums'>
                  {fmtImageRates(price?.effective)}
                </span>
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

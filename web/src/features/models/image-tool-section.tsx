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
import { Switch } from '@/components/ui/switch'
import { ModelVendorIcon } from '@/components/model-vendor-icon'
import { Fact } from './model-parts'
import type { ImageToolModel } from './policy'
import {
  fmtImageRates,
  fmtOpenaiRates,
  priceSourceLabel,
} from './price-display'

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
    <section className='space-y-3 rounded-2xl border border-border/70 bg-card p-4 shadow-sm'>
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
      <div className='grid gap-3 md:grid-cols-2'>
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
          return (
            <div
              key={m.id}
              className='flex gap-3 rounded-xl border border-border/70 bg-background/60 p-3 text-sm'
            >
              <div className='mt-0.5 grid size-9 shrink-0 place-items-center rounded-lg bg-muted/70 ring-1 ring-border/60'>
                <ModelVendorIcon modelId={m.id} className='size-5' />
              </div>
              <div className='min-w-0 flex-1 space-y-2'>
                <div className='flex flex-wrap items-center gap-2'>
                  <h4 className='truncate font-semibold'>{m.display_name}</h4>
                  <Badge variant='outline'>图像</Badge>
                  {m.upstream_default ? (
                    <Badge variant='secondary'>上游默认</Badge>
                  ) : null}
                  {on ? null : <Badge variant='outline'>停用</Badge>}
                </div>
                <p className='truncate font-mono text-[11px] text-muted-foreground'>
                  {m.id}
                  {m.snapshots.length ? ` · ${m.snapshots.join(', ')}` : ''}
                </p>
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
                <div className='space-y-1'>
                  <Fact
                    label='文本 input / cached / output'
                    value={`${fmtOpenaiRates(price?.effective)} / 1M`}
                    mono
                  />
                  <Fact
                    label='图像 token input / cached / output'
                    value={`${fmtImageRates(price?.effective)} / 1M`}
                    mono
                  />
                  <Fact
                    label='价格来源'
                    value={priceSourceLabel(price?.source)}
                  />
                </div>
              </div>
              <div className='flex shrink-0 flex-col items-end gap-1'>
                <Switch
                  checked={on}
                  onCheckedChange={(next) => onToggle(m.id, next)}
                  aria-label={`启用 ${m.display_name}`}
                />
                <span className='text-xs text-muted-foreground'>
                  {on ? '启用' : '停用'}
                </span>
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

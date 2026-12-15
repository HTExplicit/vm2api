export const PELICAN_PROMPT =
  '创建一个HTML，内容是SVG绘制一个鹈鹕骑自行车的2D动画，你不需要任何测试'

export type PelicanAccount = {
  vmId: string
  vmName: string
  email?: string
}

export type PelicanResult = {
  ok: boolean
  vm_id: string
  model: string
  reasoning_effort: string
  text: string | null
  duration_ms: number
  usage?: {
    input_tokens?: number
    output_tokens?: number
    [key: string]: unknown
  } | null
  stop_reason?: string | null
  error?: { code?: string; message?: string } | null
}

export type PelicanItem = PelicanAccount & {
  id: string
  status: keyof typeof PELICAN_STATUS
  result?: PelicanResult
}

export type PelicanBatch = {
  id: string
  createdAt: number
  model: string
  reasoningEffort: string
  results: PelicanItem[]
}

export const PELICAN_STATUS = {
  queued: { label: '未发送', color: 'text-muted-foreground' },
  running: { label: '生成中', color: 'text-primary' },
  success: { label: '已完成', color: 'text-[color:var(--status-ok)]' },
  error: { label: '失败', color: 'text-[color:var(--status-bad)]' },
  cancelled: { label: '未发送', color: 'text-muted-foreground' },
  interrupted: { label: '结果未知', color: 'text-[color:var(--status-warn)]' },
} as const

export function batchSummary(batch: PelicanBatch) {
  const counts = { 已完成: 0, 生成中: 0, 失败: 0, 未发送: 0, 结果未知: 0 }
  for (const { status } of batch.results) {
    const tone = PELICAN_STATUS[status]
    if (tone) counts[tone.label]++
  }
  const { 已完成, ...rest } = counts
  return [
    `${已完成} / ${batch.results.length} 已完成`,
    ...Object.entries(rest)
      .filter(([, n]) => n)
      .map(([label, n]) => `${n} ${label}`),
  ].join(' · ')
}

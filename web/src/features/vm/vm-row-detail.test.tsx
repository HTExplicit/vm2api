import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import fc from 'fast-check'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VmHealthPayload } from './queries'
import { vmWindows } from './vm-rack-model'
import { VmRowDetail } from './vm-row-detail'
import { windowTiming } from './window-timing'

const controls = vi.hoisted(() => ({
  role: 'admin' as string | null,
  result: {
    data: undefined as VmHealthPayload | undefined,
    isPending: false,
    isError: false,
    error: null as Error | null,
  },
  query: vi.fn(),
  api: vi.fn(),
}))

vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: controls.query,
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    search,
    children,
  }: {
    to: string
    search: Record<string, string | number | boolean>
    children: string
  }) => (
    <a
      href={
        to +
        '?' +
        new URLSearchParams(
          Object.entries(search).map(([key, value]) => [key, String(value)])
        )
      }
    >
      {children}
    </a>
  ),
}))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: controls.api,
}))
vi.mock('./vm-perms', async (importOriginal) => {
  const original = await importOriginal<typeof import('./vm-perms')>()
  return {
    ...original,
    useVmPerms: () => original.vmPermsFor(controls.role),
  }
})

vi.mock('./claude-reset-actions', () => ({
  ClaudeResetActions: ({ vm, now }: { vm: Vm; now: number }) => (
    <span data-testid='claude-reset-actions' data-vm={vm.id} data-now={now} />
  ),
}))

const NOW = Date.parse('2026-11-16T12:00:00Z')

function health(overrides: Partial<VmHealthPayload> = {}): VmHealthPayload {
  return {
    range: '24h',
    slot_min: 30,
    start: '2026-11-15T12:00:00Z',
    buckets: [[9, 1]],
    top_errors: [],
    ...overrides,
  }
}

function render(overrides: Partial<Vm> = {}) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <VmRowDetail
        vm={{ id: 'slot / one', ...overrides }}
        now={NOW}
        onOpenDetail={() => {}}
        id='slot-detail'
      />
    </QueryClientProvider>
  )
}

function section(html: string, label: string) {
  const match = html.match(
    new RegExp(`<section[^>]*aria-label="${label}"[^>]*>([\\s\\S]*?)</section>`)
  )
  expect(match, `${label} section`).not.toBeNull()
  return match![1]
}

beforeEach(() => {
  controls.role = 'admin'
  controls.result = {
    data: health(),
    isPending: false,
    isError: false,
    error: null,
  }
  controls.query.mockReset().mockImplementation(() => controls.result)
  controls.api.mockReset().mockResolvedValue(health())
})

describe('VM row detail layout', () => {
  it('opens with the account status and detail link without duplicating the metadata section', () => {
    const html = render({
      email: 'sample@example.test',
      node_name: 'Example host',
      seats_max: 2,
    })
    expect(html).not.toContain('aria-label="账号信息"')
    expect(html.match(/sample@example\.test/g)).toHaveLength(1)
    expect(html).not.toContain('Example host')
    expect(html).not.toContain('席位占用')
    expect(html).not.toContain('当前内核')
    expect(html).toContain('打开完整详情')
    expect(html.indexOf('打开完整详情')).toBeLessThan(
      html.indexOf('aria-label="请求健康"')
    )
    expect(controls.api).not.toHaveBeenCalled()
  })
})

describe('VM row cost breakdown', () => {
  it('retains window token counts, per-request cost and the cumulative cost', () => {
    const html = section(
      render({
        today_requests: 2,
        today_cost: 1.25,
        window_7d_requests: 10,
        window_7d_tokens: 987,
        window_7d_cost: 4,
        total_cost: 12.5,
      }),
      '成本拆分'
    )
    expect(html).toMatch(/scope="col"[^>]*>Token<\/th>/)
    expect(html).toContain('>987</td>')
    expect(html).toContain('每请求 · 7 天额度窗口')
    expect(html).toContain('$0.400')
    expect(html).toContain('$12.50')
  })
})

describe('VM row request health', () => {
  it('links admins to every failure for the slot and active health range', () => {
    const html = section(render(), '请求健康')
    expect(html).toContain(
      `/logs?vmId=slot+%2F+one&amp;startTime=${NOW - 86400_000}&amp;endTime=${NOW + 1}&amp;failedOnly=true&amp;includeMuted=true`
    )
    expect(html).toContain('查看失败日志')
  })

  it('enables the explicit 24h SLA query for admins and preserves its request identity', async () => {
    const html = section(render(), '请求健康')
    expect(controls.query).toHaveBeenCalledTimes(1)
    const options = controls.query.mock.calls[0][0]
    expect(options).toMatchObject({
      queryKey: ['panel', 'vm', 'slot / one', 'health', '24h'],
      enabled: true,
      staleTime: 30_000,
    })
    expect(html).toContain('aria-label="健康时间范围"')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('90.0%')
    expect(html).toContain('aria-label="请求健康时间线"')
    expect(controls.api).not.toHaveBeenCalled()
    await options.queryFn()
    expect(controls.api).toHaveBeenCalledExactlyOnceWith(
      '/api/panel/vms/slot%20%2F%20one/health?range=24h'
    )
  })

  it.each(['user', 'super'])(
    'disables SLA queries and shows the permission boundary for %s',
    (role) => {
      controls.role = role
      const html = section(render(), '请求健康')
      expect(controls.query.mock.calls[0][0].enabled).toBe(false)
      expect(html).toContain('健康明细仅管理员可查看')
      expect(html).not.toContain('aria-label="健康时间范围"')
      expect(html).not.toContain('aria-label="请求健康时间线"')
      expect(html).not.toContain('90.0%')
      expect(controls.api).not.toHaveBeenCalled()
    }
  )

  it('shows only the 24h samples included in the authorized list for a non-admin', () => {
    controls.role = 'user'
    const html = section(render({ health_24h: [[97, 3]] }), '请求健康')
    expect(controls.query.mock.calls[0][0].enabled).toBe(false)
    expect(html).toContain('97.0%')
    expect(html).not.toContain('90.0%')
    expect(html).not.toContain('主要错误')
    expect(controls.api).not.toHaveBeenCalled()
  })

  it('keeps the query disabled while the role is unknown', () => {
    controls.role = null
    controls.result = { ...controls.result, data: undefined, isPending: true }
    const html = section(render(), '请求健康')
    expect(controls.query.mock.calls[0][0].enabled).toBe(false)
    expect(html).toContain('animate-pulse')
    expect(html).not.toContain('健康明细仅管理员可查看')
    expect(html).not.toContain('该时段无请求')
    expect(controls.api).not.toHaveBeenCalled()
  })

  it('shows unknown data for missing buckets without reporting an empty or successful period', () => {
    controls.result.data = health({ buckets: undefined })
    const html = section(render(), '请求健康')
    expect(html).toContain('请求健康数据未知')
    expect(html).not.toContain('aria-label="请求健康时间线"')
    expect(html).not.toContain('该时段无请求')
    expect(html).not.toContain('100%')
  })

  it('treats explicit null buckets as a successful query with no requests', () => {
    controls.result.data = health({ buckets: null })
    const html = section(render(), '请求健康')
    expect(html).toContain('aria-label="请求健康时间线"')
    expect(html).toContain('该时段无请求')
    expect(html).toMatch(/成功率<\/span><b[^>]*>—<\/b>/)
    expect(html).toMatch(/请求<\/span><b[^>]*>0<\/b>/)
    expect(html).not.toContain('请求健康数据未知')
    expect(html).not.toContain('加载失败')
  })

  it('shows a measured zero-request period without inventing a success rate', () => {
    controls.result.data = health({
      buckets: Array.from({ length: 48 }, () => [0, 0]),
    })
    const html = section(render(), '请求健康')
    expect(html).toContain('aria-label="请求健康时间线"')
    expect(html).toContain('该时段无请求')
    expect(html).toMatch(/成功率<\/span><b[^>]*>—<\/b>/)
    expect(html).toMatch(/请求<\/span><b[^>]*>0<\/b>/)
    expect(html).not.toContain('请求健康数据未知')
  })

  it('keeps query failures distinct from unknown data and zero requests', () => {
    controls.result = {
      data: undefined,
      isPending: false,
      isError: true,
      error: new Error('SLA fixture unavailable'),
    }
    const html = section(render(), '请求健康')
    expect(html).toContain('加载失败：SLA fixture unavailable')
    expect(html).not.toContain('请求健康数据未知')
    expect(html).not.toContain('该时段无请求')
    expect(html).not.toContain('aria-label="请求健康时间线"')
  })
})

describe('VM row quota integration', () => {
  it('keeps the Codex quota actions and subscription credits inside the usage card', () => {
    const page = render({
      platform: 'openai',
      family: 'codex',
      has_token: true,
      codex_usage: {
        pending_refresh: true,
        last_success_at: '2026-11-16T11:00:00Z',
        last_success: {
          windows: [
            { id: '5h', used_percent: 12 },
            { id: '7d', used_percent: 34 },
          ],
        },
      },
      codex_credits: {
        status: 'pending',
        has_credits: true,
        unlimited: false,
        balance: '12.345',
        fetched_at: '2026-11-16T11:00:00Z',
        invalidated_at: null,
      },
    })
    const html = section(page, '用量窗口明细')
    expect(html).toContain('12%')
    expect(html).toContain('34%')
    expect(html).toContain('aria-label="额度待刷新，最近测量：')
    expect(html).toContain('12.345 积分')
    expect(html).toContain('余额待刷新')
    expect(page.split('刷新额度和积分')).toHaveLength(2)
    expect(html).not.toContain('管理 OpenAI API Key')
  })

  it('places supported Claude card actions in the usage card and passes the shared clock', () => {
    const html = render({
      platform: 'anthropic',
      has_token: true,
      credential_mode: 'oauth',
    })
    expect(html).toContain(
      `data-testid="claude-reset-actions" data-vm="slot / one" data-now="${NOW}"`
    )
    expect(section(html, '用量窗口明细')).toContain(
      'data-testid="claude-reset-actions"'
    )
    expect(
      render({
        platform: 'anthropic',
        has_token: true,
        credential_mode: 'apikey',
      })
    ).not.toContain('data-testid="claude-reset-actions"')
  })

  it('uses the server card capability for converted grants and respects explicit denial', () => {
    const converted = {
      platform: 'anthropic',
      has_token: true,
      credential_mode: 'setup-token',
    } as const
    expect(render({ ...converted, can_claude_reset: true })).toContain(
      'data-testid="claude-reset-actions"'
    )
    const noCards = render({ ...converted, can_claude_reset: false })
    expect(noCards).not.toContain('data-testid="claude-reset-actions"')
    expect(noCards).toContain('主动查询')
    expect(
      render({
        ...converted,
        credential_mode: 'oauth',
        can_claude_reset: false,
      })
    ).not.toContain('data-testid="claude-reset-actions"')
  })

  it.each([
    { reset: undefined, label: '已满 · 重置时间未知' },
    {
      reset: '2026-11-16T11:59:00Z',
      label: '已满 · 等待额度更新',
    },
  ])(
    'keeps a measured full window without promising recovery when its reset is $reset',
    ({ reset, label }) => {
      const html = section(
        render({
          platform: 'openai',
          family: 'codex',
          has_token: true,
          utilization_5h: 1,
          reset_5h: reset,
          codex_usage: {
            windows: [{ id: '5h', used_percent: 100, reset_at: reset }],
          },
        }),
        '用量窗口明细'
      )
      expect(html).toContain('100%')
      expect(html).toContain(label)
      expect(html).not.toContain('后恢复')
    }
  )

  it.each([
    {
      schedule_state: 'on',
      availability_state: 'available',
      restricted: true,
      restriction_text: '人工 5H 上限',
      label: '调度可用：人工 5H 上限',
    },
    {
      schedule_state: 'unschedulable',
      availability_state: 'unavailable',
      unschedulable_text: '凭证需要恢复',
      label: '调度不可用：凭证需要恢复',
    },
  ] as const)(
    'keeps the $schedule_state scheduling explanation beside the quota windows',
    ({ label, ...vm }) => {
      const html = section(render(vm), '用量窗口明细')
      expect(html).toContain(label)
      expect(html).not.toContain('data-testid="claude-reset-actions"')
    }
  )
})

it('cdf8ea57f scheduling details keep the reason for both restricted and unavailable slots', () => {
  fc.assert(
    fc.property(fc.nat(), fc.boolean(), (suffix, available) => {
      const reason = '窗口维护 ' + suffix
      const html = section(
        render(
          available
            ? {
                schedule_state: 'on',
                availability_state: 'available',
                restricted: true,
                restriction_text: reason,
              }
            : {
                schedule_state: 'unschedulable',
                availability_state: 'unavailable',
                unschedulable_text: reason,
              }
        ),
        '用量窗口明细'
      )
      expect(html).toContain(`调度${available ? '可用' : '不可用'}：${reason}`)
      expect(html).not.toContain('data-testid="claude-reset-actions"')
    }),
    {
      seed: 86110,
      numRuns: 28,
      examples: [
        [0, true],
        [0, false],
      ],
    }
  )
})

it('bb118e645 the expanded row omits duplicated host and seat metadata', () => {
  fc.assert(
    fc.property(fc.uuid(), fc.integer({ min: 1, max: 20 }), (name, seats) => {
      const html = render({
        email: name + '@example.test',
        node_name: 'node-' + name,
        seats_max: seats,
      })
      expect(html).not.toContain('aria-label="账号信息"')
      expect(html).not.toContain('node-' + name)
      expect(html).not.toContain('席位占用')
      expect(html.split(name + '@example.test').length).toBeLessThanOrEqual(2)
    }),
    { seed: 351811, numRuns: 12 }
  )
})

it('541c8cd23 each quota refresh action remains in its own usage card', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 98 }),
      fc.integer({ min: 1, max: 98 }),
      (short, week) => {
        const page = render({
          platform: 'openai',
          family: 'codex',
          has_token: true,
          codex_usage: {
            pending_refresh: true,
            last_success_at: '2026-11-16T11:00:00Z',
            last_success: {
              windows: [
                { id: '5h', used_percent: short },
                { id: '7d', used_percent: week },
              ],
            },
          },
          codex_credits: {
            status: 'pending',
            has_credits: true,
            unlimited: false,
            balance: '12.345',
            fetched_at: '2026-11-16T11:00:00Z',
            invalidated_at: null,
          },
        })
        const html = section(page, '用量窗口明细')
        const action = page.includes('data-testid="codex-quota-actions"')
          ? 'data-testid="codex-quota-actions"'
          : '刷新额度和积分'
        expect(page.split(action)).toHaveLength(2)
        expect(html).toContain(action)
        expect(html).toContain(short + '%')
        expect(html).toContain(week + '%')
      }
    ),
    { seed: 518381, numRuns: 14 }
  )
})

it('5e1475ab1 c292cc071 9cb367614 detail usage and elapsed time follow actual quota windows under the query provider', () => {
  const prop = fc.property(
    fc.constantFrom('7d', '24h'),
    fc.integer({ min: 0, max: 100 }),
    fc.integer({ min: 1, max: 99 }),
    (id, used, elapsed) => {
      const minutes = id === '7d' ? 10080 : 1440
      const reset = new Date(
        NOW + minutes * 600 * (100 - elapsed)
      ).toISOString()
      const quota = {
        id,
        label: id,
        used_percent: used,
        window_minutes: minutes,
        reset_at: reset,
      }
      const vm: Vm = {
        id: 'window',
        platform: 'openai',
        family: 'codex',
        has_token: true,
        utilization_7d: used / 100,
        reset_7d: reset,
        codex_usage: { windows: [quota] },
      }
      const original = structuredClone(vm)
      const window = vmWindows(vm).find((row) => row.key === id)!
      expect(window.durationMs).toBe(minutes * 60_000)
      expect(window.pct).toBe(used)
      expect(windowTiming(window, NOW).elapsedPct).toBeCloseTo(elapsed, 6)
      const card = section(render(vm), '用量窗口明细')
      expect(card).toContain('>' + id.toUpperCase() + '</b>')
      expect(card).toContain('>' + used + '%</b>')
      expect(card).toContain('时间已过 ' + elapsed + '%')
      expect(vm).toEqual(original)
    }
  )
  fc.assert(prop, {
    seed: 8902160,
    numRuns: 32,
    examples: [
      ['7d', 18, 60],
      ['24h', 1, 50],
      ['7d', 1, 60],
    ],
  })
})

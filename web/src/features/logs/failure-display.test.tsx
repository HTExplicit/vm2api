import type { UsageLogRow } from '@/types/panel-usage-logs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { StatusBadge } from './log-cells'
import { FailureDiagnosticsPanel } from './log-detail/failure-diagnostics'

describe('failure display', () => {
  it('explains live SIWC continuation without an HTTP status or an upstream ID', () => {
    const row = {
      via: 'codex-siwc', failureDiagnostics: { component: 'codex-siwc', upstreamHttpStatus: null,
        upstreamRequestId: null, responseCommitted: true,
        transport: { upstream: 'websocket', connectionReused: true, inputMode: 'incremental',
          inputBytes: 81, snapshotExceeded: true } },
    } as UsageLogRow
    const html = renderToStaticMarkup(<FailureDiagnosticsPanel row={row} />)
    for (const label of ['WebSocket · 复用', '增量续接', '81 字节', '超过 8 MiB']) expect(html).toContain(label)
  })

  it('distinguishes local SIWC validation from an upstream 200 with a failed SSE event', () => {
    const local = {
      via: 'codex-siwc', requestId: 'local', attemptCount: 0, errorCode: 'siwc_unsupported_capability',
    } as UsageLogRow
    expect(renderToStaticMarkup(<FailureDiagnosticsPanel row={local} />)).toContain('vm2api 请求校验')
    const stream = {
      via: 'codex-siwc', requestId: 'stream', attemptCount: 1,
      failureDiagnostics: { component: 'codex-siwc', upstreamHttpStatus: 200, responseErrorStatus: 403,
        upstreamRequestId: null, responseCommitted: true },
    } as UsageLogRow
    const html = renderToStaticMarkup(<FailureDiagnosticsPanel row={stream} />)
    expect(html).toContain('流内错误状态')
    expect(html).toContain('>200<')
    expect(html).toContain('>403<')
  })

  it('shows the observed upstream HTTP status and request ID for SIWC', () => {
    const row = {
      requestId: 'request-one',
      via: 'codex-siwc',
      upstreamStatus: 502,
      failureDiagnostics: {
        component: 'codex-siwc',
        upstreamHttpStatus: 400,
        upstreamRequestId: 'req_mock_siwc',
        responseCommitted: false,
      },
    } as UsageLogRow
    const html = renderToStaticMarkup(<FailureDiagnosticsPanel row={row} />)
    expect(html).toContain('SIWC 上游请求')
    expect(html).toContain('>400<')
    expect(html).toContain('复制上游请求 ID')
    expect(html).toContain('req_mock_siwc')
    expect(html).not.toContain('Codex 内核转发')
  })

  it('makes a classified stream failure visible beside its original HTTP code', () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <StatusBadge
          statusCode={200}
          finalState='incomplete'
          errorClass='transport'
          errorLabel='传输中断'
          errorCode='ECONNRESET'
        />
      </TooltipProvider>
    )
    expect(html).toContain('传输中断')
    expect(html).toContain('HTTP 200')
    expect(html).not.toContain('bg-green-100')
  })

  it('shows observed stage and copy controls without native output or invented root cause', () => {
    const row = {
      requestId: 'request-one',
      failureDiagnostics: {
        component: 'codex-kernel',
        phase: 'stream',
        kernelRunId: 'run-one',
        lastEventType: 'response.output_text.delta',
        lastEventAgoMs: 1000,
        responseCommitted: true,
        usageState: 'partial',
      },
    } as UsageLogRow
    const html = renderToStaticMarkup(<FailureDiagnosticsPanel row={row} />)
    expect(html).toContain('读取响应流')
    expect(html).toContain('仅取得部分用量')
    expect(html).toContain('复制请求 ID')
    expect(html).toContain('复制内核运行 ID')
    expect(html).toContain('根因需结合服务器内核日志确认')
    expect(html).not.toContain('stdout')
  })
})

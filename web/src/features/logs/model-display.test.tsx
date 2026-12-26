import type { UsageLogRow } from '@/types/panel-usage-logs'
import fc from 'fast-check'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { RequestResponseModelDisplay } from './log-cells'
import { SummaryTab } from './log-detail/summary-tab'
import { resolveModelAuditDisplay, statusBadgeLabel } from './log-display'

const historicalRow: UsageLogRow = {
  id: 'old-log',
  requestId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  userId: null,
  userName: null,
  keyId: null,
  keyName: null,
  sessionId: null,
  clientSessionId: null,
  inboundDeviceId: null,
  providerName: null,
  accountId: null,
  vmId: null,
  vmName: null,
  model: 'legacy-model',
  originalModel: 'client-alias',
  sentModel: null,
  actualResponseModel: null,
  modelMismatch: 1,
  endpoint: '/v1/responses',
  protocol: 'openai.responses',
  method: 'POST',
  statusCode: 200,
  logMode: 'normal',
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: null,
  cacheCreation5mInputTokens: 0,
  cacheCreation1hInputTokens: 0,
  cacheTtlApplied: null,
  totalTokens: 0,
  costUsd: null,
  actualCostUsd: null,
  costBreakdown: null,
  groupCostMultiplier: null,
  durationMs: null,
  firstByteMs: null,
  ttftMs: null,
  generationMs: null,
  stopReason: null,
  attemptCount: null,
  finalState: null,
  via: null,
  stream: null,
  hasTools: null,
  serviceTier: null,
  upstreamServiceTier: null,
  speed: null,
  context1mApplied: null,
  reasoningEffort: null,
  errorClass: null,
  errorLabel: null,
  errorOwner: null,
  errorCode: null,
  errorMessage: null,
  jevState: null,
  blockedBy: null,
  blockedReason: null,
  userAgent: null,
  clientIp: null,
  apiKeyPresented: null,
  specialSettings: [],
  providerChain: [],
}

function cell(overrides: Partial<UsageLogRow> = {}) {
  return renderToStaticMarkup(
    <RequestResponseModelDisplay row={{ ...historicalRow, ...overrides }} />
  )
}

describe('requested and returned model display', () => {
  it('only conflicting explicit tiers on the same Gemini base produce a difference, and an unnamed observation stays unknown', () => {
    const tier = fc.constantFrom(null, 'low', 'high', 'ultra', 'xhigh')
    fc.assert(
      fc.property(
        tier,
        tier,
        fc.boolean(),
        fc.boolean(),
        (left, right, pathPrefix, suffix) => {
          const name = (effort: string | null, paren: boolean) => {
            const base = (pathPrefix ? 'models/' : '') + 'gemini-fixture'
            return (
              base + (effort ? (paren ? '(' + effort + ')' : '-' + effort) : '')
            )
          }
          const sent = name(left, suffix),
            received = name(right, !suffix)
          const canonical = (value: string) =>
            value === 'ultra' ? 'xhigh' : value
          const differs = Boolean(
            left && right && canonical(left) !== canonical(right)
          )
          for (const missing of [null, '/', 'models/[1m]', ' ']) {
            expect(
              resolveModelAuditDisplay({
                originalModel: missing,
                model: sent,
                sentModel: sent,
                actualResponseModel: received,
              })
            ).toEqual({ hasRedirect: false, hasActualMismatch: differs })
            expect(
              resolveModelAuditDisplay({
                originalModel: sent,
                model: received,
                sentModel: missing,
                actualResponseModel: received,
              })
            ).toEqual({ hasRedirect: differs, hasActualMismatch: false })
          }
        }
      ),
      {
        seed: 14507,
        numRuns: 50,
        examples: [
          ['ultra', 'xhigh', true, true],
          ['high', 'ultra', false, false],
        ],
      }
    )
  })

  it('keeps the request label independent of the sole upstream-return observation', () => {
    const name = fc.option(
      fc.constantFrom(
        'client-alias',
        'routed',
        'sent-only',
        'observed',
        '同名',
        ''
      ),
      { nil: null }
    )
    fc.assert(
      fc.property(
        name,
        name,
        name,
        name,
        (originalModel, model, sentModel, actualResponseModel) => {
          const row = {
            ...historicalRow,
            originalModel,
            model,
            sentModel,
            actualResponseModel,
          }
          const text = cell(row).replace(/<[^>]+>/g, '')
          expect(
            text.endsWith(
              `请求：${originalModel ?? model ?? '未知'}上游返回：${actualResponseModel ?? '未知'}`
            )
          ).toBe(true)
          expect(text).not.toContain('发送：')
          const detail = renderToStaticMarkup(
            <SummaryTab row={row} scrollToRedirect={false} />
          )
            .replace(/<[^>]+>/g, '')
            .replace(/\s+/g, '')
          expect(detail).toContain(
            `请求模型${originalModel ?? '未知'}发送模型${sentModel ?? '未知'}上游返回模型${actualResponseModel ?? '未知'}`
          )
        }
      ),
      {
        seed: 14505,
        numRuns: 48,
        examples: [
          [null, 'routed', 'sent-only', null],
          ['同名', 'routed', '同名', '同名'],
        ],
      }
    )
  })

  it('fork 7197e378a never substitutes a sent model for the returned observation', () => {
    fc.assert(
      fc.property(fc.nat(9999), fc.boolean(), (n, returned) => {
        const actual = returned ? 'observed-' + n : null
        const html = cell({
          originalModel: 'asked-' + n,
          model: 'routed-' + n,
          sentModel: 'sent-' + n,
          actualResponseModel: actual,
        })
        const text = html.replace(/<[^>]+>/g, '')
        expect(text).not.toContain('sent-' + n)
        expect(text).toContain(actual ?? '未知')
      }),
      {
        seed: 14821,
        numRuns: 20,
        examples: [
          [0, false],
          [1, true],
        ],
      }
    )
  })

  it('fork ef5fe8991 keeps the request and returned models visible as independent observations', () => {
    fc.assert(
      fc.property(fc.nat(9999), fc.boolean(), (n, legacy) => {
        const row = {
          originalModel: legacy ? null : 'asked-' + n,
          model: 'routed-' + n,
          sentModel: 'sent-' + n,
          actualResponseModel: 'observed-' + n,
        }
        const text = cell(row).replace(/<[^>]+>/g, '')
        expect(text).toContain('请求：' + (row.originalModel ?? row.model))
        expect(text).toContain('上游返回：' + row.actualResponseModel)
      }),
      {
        seed: 14822,
        numRuns: 20,
        examples: [
          [0, false],
          [1, true],
        ],
      }
    )
  })

  it.each([
    ['codex-siwc', 200, 'verified', 'SIWC'],
    ['codex-siwc', 400, 'rejected', 'SIWC'],
    ['codex-siwc', 200, 'incomplete', 'SIWC'],
    ['codex-kernel', 200, 'verified', 'Codex'],
    ['siwc-prewarm', 200, 'siwc-prewarm', 'SIWC 预热'],
  ] as const)(
    'shows persisted %s beside the model for HTTP %s',
    (via, statusCode, finalState, label) => {
      const html = cell({
        via,
        statusCode,
        finalState,
        vmId: 'slot-a',
        attemptCount: via === 'siwc-prewarm' ? 0 : 1,
      })
      expect(html).toContain(`>${label}</span>`)
    }
  )

  it('leaves unknown routes and pre-admission failures unlabelled', () => {
    expect(cell()).not.toContain('data-slot="badge"')
    expect(
      cell({ via: 'codex-uds', vmId: 'slot-a', attemptCount: 1 })
    ).not.toContain('data-gpt-route')
    expect(
      cell({ via: 'codex-kernel', statusCode: 429, attemptCount: 0 })
    ).not.toContain('data-slot="badge"')
    expect(statusBadgeLabel(200, 'siwc-prewarm', null)).toBe('预热完成')
  })

  it('uses the historical model only for a missing request name and keeps the upstream return unknown', () => {
    const html = cell({ originalModel: null })
    expect(html).toContain('legacy-model')
    expect(html).toContain('未知')
    expect(html).not.toContain('client-alias')
    expect(html).not.toContain('发送')
    expect(html.match(/legacy-model/g)).toHaveLength(1)
  })

  it('keeps both lines when the request and upstream return names are equal', () => {
    const html = cell({
      originalModel: 'model-a',
      sentModel: 'model-a',
      actualResponseModel: 'model-a',
    })
    expect(html).toContain('model-a')
    expect(html).not.toContain('发送')
    expect(html.match(/model-a/g)).toHaveLength(2)
  })

  it('shows the request alias and upstream return while omitting the sent target', () => {
    const html = cell({
      originalModel: 'alias-a',
      sentModel: 'sent-model-b',
      actualResponseModel: 'returned-model-c',
    })
    expect(html).toContain('alias-a')
    expect(html).toContain('returned-model-c')
    expect(html).not.toContain('sent-model-b')
    expect(html).not.toContain('legacy-model')
    expect(html).not.toContain('发送')
    expect(html).not.toContain('计费仍然基于')
  })

  it.each([
    {
      sentModel: null,
      actualResponseModel: null,
      sent: '未知',
      returned: '未知',
    },
    {
      sentModel: 'model-a',
      actualResponseModel: 'model-a',
      sent: 'model-a',
      returned: 'model-a',
    },
    {
      sentModel: 'model-a',
      actualResponseModel: 'model-b',
      sent: 'model-a',
      returned: 'model-b',
    },
  ])(
    'always shows all three model sources in details: $sent / $returned',
    ({ sentModel, actualResponseModel, sent, returned }) => {
      const html = renderToStaticMarkup(
        <SummaryTab
          row={{ ...historicalRow, sentModel, actualResponseModel }}
          scrollToRedirect={false}
        />
      )
      const text = html.replace(/<[^>]*>/g, '').replace(/\s+/g, '')
      expect(text).toContain(
        `请求模型client-alias发送模型${sent}上游返回模型${returned}`
      )
      expect(text).not.toContain('计费:实际')
      expect(text).not.toContain('实际响应模型')
    }
  )
})

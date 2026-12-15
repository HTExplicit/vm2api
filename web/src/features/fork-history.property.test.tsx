import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import fc from 'fast-check'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'

it('aa216be4b maintenance labels identify the CLI failure without swallowing unknown codes', async () => {
  const { geminiCheckLabels, geminiMaintenanceCodeLabel } =
    await import('./settings/gemini-maintenance')
  expect(geminiCheckLabels.agy_version).toContain('CLI')
  const codes = ['missing', 'unsupported', 'version_unknown', 'below_min']
  fc.assert(
    fc.property(fc.constantFrom(...codes), fc.uuid(), (reason, extra) => {
      const code = 'gemini_maintenance_agy_' + reason
      expect(geminiMaintenanceCodeLabel(code)).toContain('CLI')
      expect(geminiMaintenanceCodeLabel(code + extra)).toBeNull()
    }),
    { seed: 420891, numRuns: 32 }
  )
})

it('maintenance codes are looked up only among the declared string labels', async () => {
  const { geminiMaintenanceCodeLabel } =
    await import('./settings/gemini-maintenance')
  fc.assert(
    fc.property(
      fc.constantFrom(...Object.getOwnPropertyNames(Object.prototype)),
      (code) => {
        expect(geminiMaintenanceCodeLabel(code)).toBeNull()
      }
    ),
    {
      seed: 195291,
      numRuns: 36,
      examples: [['constructor'], ['toString'], ['__proto__']],
    }
  )
})

it('159bbd1a2 HTTP redirects and errors keep the status tooltip without terminal metadata', async () => {
  const { statusBadgeTooltip } = await import('./logs/log-display')
  fc.assert(
    fc.property(
      fc.option(fc.integer({ min: 100, max: 599 })),
      fc.constantFrom(null, 'verified'),
      (status, state) => {
        const expected =
          status != null && status >= 300 ? 'HTTP ' + status : null
        expect(statusBadgeTooltip(status, state, null)).toBe(expected)
      }
    ),
    {
      seed: 403295,
      numRuns: 100,
      examples: [
        [299, null],
        [300, null],
        [503, 'verified'],
      ],
    }
  )
})

it('0e4f2d28a complete fenced documents are extracted without surrounding commentary', async () => {
  const { extractPelicanHtml } = await import('./pelican/output')
  fc.assert(
    fc.property(
      fc.uuid(),
      fc.constantFrom('html', 'HTML', ''),
      (label, language) => {
        const markup = '<html><body>' + label + '</body></html>'
        const fence = String.fromCharCode(96).repeat(3)
        const source =
          'before\n' +
          fence +
          language +
          '\n' +
          markup +
          '\n' +
          fence +
          '\nafter'
        expect(extractPelicanHtml(source)).toBe(markup)
        expect(extractPelicanHtml(label)).toBeNull()
      }
    ),
    { seed: 687623, numRuns: 44 }
  )
})

it('a60ec3315 preview fitting inserts one script before the closing body or after a fragment', async () => {
  const { pelicanPreviewDocument } = await import('./pelican/preview-fit')
  fc.assert(
    fc.property(
      fc.uuid(),
      fc.constantFrom('</body>', '</BODY>', '</Body  >', ''),
      (text, closing) => {
        const prefix = '<body><p>' + text + '</p>'
        const result = pelicanPreviewDocument(prefix + closing)
        expect(
          result.startsWith(prefix + '<script data-pelican-preview-fit>')
        ).toBe(true)
        expect(result.endsWith('</script>' + closing)).toBe(true)
        expect(result.split('data-pelican-preview-fit')).toHaveLength(2)
      }
    ),
    { seed: 281316, numRuns: 32 }
  )
})

it('preview insertion uses the original UTF-16 offsets and ignores lookalike tag names', async () => {
  const { pelicanPreviewDocument } = await import('./pelican/preview-fit')
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 12 }), fc.uuid(), (count, label) => {
      const prefix = '<body>' + 'İ'.repeat(count) + label + '</bodyguard>'
      const end = '</BoDy></html>'
      const result = pelicanPreviewDocument(prefix + end)
      expect(
        result.startsWith(prefix + '<script data-pelican-preview-fit>')
      ).toBe(true)
      expect(result.endsWith('</script>' + end)).toBe(true)
      expect(
        pelicanPreviewDocument(prefix).startsWith(prefix + '<script')
      ).toBe(true)
    }),
    { seed: 357412, numRuns: 38, examples: [[1, 'a']] }
  )
})

it('19ca8d926 all ten scheduling levels are ordered and custom values survive selection', async () => {
  const { SCHEDULE_LEVELS, withCurrent } = await import('./vm/scheduling-steps')
  expect(SCHEDULE_LEVELS).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  fc.assert(
    fc.property(
      fc.subarray(SCHEDULE_LEVELS),
      fc.integer({ min: 0, max: 15 }),
      (keys, current) => {
        const options: [number, string][] = keys.map((k) => [k, 'level-' + k])
        const copy = structuredClone(options)
        const next = withCurrent(options, current)
        expect(next.map(([key]) => key)).toEqual(
          [...new Set([...keys, current])].sort((a, b) => a - b)
        )
        expect(withCurrent(next, current)).toEqual(next)
        expect(options).toEqual(copy)
      }
    ),
    { seed: 134403, numRuns: 64 }
  )
})

it('d85bee59d activation forms disable completion and guard empty or busy submissions', async () => {
  const { CragActivationForm } = await import('./vm/crag-license-editor')
  fc.assert(
    fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom('', '  ', 'local example'),
      (disabled, activating, code) => {
        const markup = renderToStaticMarkup(
          <CragActivationForm
            code={code}
            disabled={disabled}
            activating={activating}
            error={null}
            onChange={() => {}}
            onActivate={() => {}}
          />
        )
        expect(markup).toMatch(/<form\b[^>]*autocomplete="off"/i)
        expect(markup).toMatch(
          /<textarea\b[^>]*autocomplete="(?:chrome-)?off"/i
        )
        expect(/<button\b[^>]*\sdisabled=""/.test(markup)).toBe(
          disabled || activating || !code.trim()
        )
      }
    ),
    { seed: 634919, numRuns: 24 }
  )
})

it('71c5828c1 an inline login trigger exposes its collapsed state independently of the slot', async () => {
  const { ClaudeLogin } = await import('./vm/claude-login')
  const client = new QueryClient()
  try {
    fc.assert(
      fc.property(fc.uuid(), fc.boolean(), (id, disabled) => {
        const vm = { id } as Parameters<typeof ClaudeLogin>[0]['vm']
        const html = renderToStaticMarkup(
          <QueryClientProvider client={client}>
            <ClaudeLogin vm={vm} disabled={disabled} onLogin={() => {}} />
          </QueryClientProvider>
        )
        expect(html).toMatch(/<button\b[^>]*aria-expanded="false"/)
        expect(/<button\b[^>]*\sdisabled=""/.test(html)).toBe(disabled)
      }),
      { seed: 313603, numRuns: 16 }
    )
  } finally {
    client.clear()
  }
})

it('ded5dc7d3 the trace summary counts distinct source accounts independently of attempts and slots', async () => {
  const { LogicTraceTab } = await import('./logs/log-detail/logic-trace-tab')
  fc.assert(
    fc.property(fc.array(fc.nat(4), { minLength: 2, maxLength: 8 }), (ids) => {
      const providerChain = ids.map((id, i) => ({
        attemptNumber: i + 1,
        sourceAccountId: 'account-' + id,
        vmId: 'slot-' + i,
        accountId: 'row-' + i,
        selectionReason: 'roundrobin',
        upstreamStatus: 200,
        terminalState: 'verified',
        downstreamCommitted: true,
        startedAt: '2026-02-01T10:00:00Z',
        completedAt: '2026-02-01T10:00:01Z',
        latencyMs: 1000,
      }))
      const row = { providerChain, statusCode: 200 } as unknown as Parameters<
        typeof LogicTraceTab
      >[0]['row']
      const html = renderToStaticMarkup(<LogicTraceTab row={row} />)
      expect(html).toContain(new Set(ids).size + ' 个账号')
    }),
    { seed: 71882, numRuns: 22, examples: [[[1, 1, 1]], [[0, 1]]] }
  )
})

it('f69a69085 every fallback installer URL targets the repository main branch', async () => {
  const { REPO_URL, UPGRADE_COMMAND } = await import('../config/repo')
  const repository = new URL(REPO_URL)
  const sources = UPGRADE_COMMAND.match(/https?:\/\/\S+/g) ?? []
  expect(sources).toHaveLength(1)
  for (const raw of sources) {
    const source = new URL(raw)
    expect(source.origin).toBe('https://raw.githubusercontent.com')
    expect(source.pathname).toBe(
      repository.pathname + '/main/deploy/install.sh'
    )
    expect(
      source.username + source.password + source.search + source.hash
    ).toBe('')
  }
})

it('current column preferences keep the first occurrence and append missing columns in default order', async () => {
  const {
    DEFAULT_COL_ORDER: defaults,
    sanitizeColOrder,
    readColOrder,
    writeColOrder,
    COL_ORDER_STORAGE_KEY,
  } = await import('./vm/vm-table-columns')
  const id = fc.oneof(
    fc.constantFrom(...defaults, 'type', 'req', 'vm', 'constructor'),
    fc.string(),
    fc.integer(),
    fc.constant(null)
  )
  fc.assert(
    fc.property(fc.array(id, { maxLength: 64 }), (raw) => {
      const result = sanitizeColOrder(Object.freeze(raw))
      // Independent ordering oracle: sort by first position, stable for missing keys.
      const rank = (key: string) =>
        raw.includes(key) ? raw.indexOf(key) : raw.length
      const expected = [...defaults].sort((a, b) => rank(a) - rank(b))
      expect(result).toEqual(expected)
      expect(sanitizeColOrder(result)).toEqual(result)
      const memory = new Map<string, string>([['unrelated', 'unchanged']])
      writeColOrder(result, {
        setItem: (key, value) => memory.set(key, value),
        removeItem: (key) => memory.delete(key),
      })
      expect(
        readColOrder({ getItem: (key) => memory.get(key) ?? null })
      ).toEqual(result)
      expect(memory.has(COL_ORDER_STORAGE_KEY)).toBe(
        expected.some((key, i) => defaults[i] !== key)
      )
      expect(memory.get('unrelated')).toBe('unchanged')
    }),
    {
      seed: 457315,
      numRuns: 128,
      examples: [[[]], [['req', 'exit', 'exit', 'account', 'vm', 'type']]],
    }
  )
})

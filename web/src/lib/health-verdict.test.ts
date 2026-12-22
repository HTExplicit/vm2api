import { describe, expect, it } from 'vitest'
import { formatRecoveryHint } from './health-verdict'

describe('probe recovery hint', () => {
  const now = 1_800_000_000_000
  const probe = { kind: 'probe', next_probe_at_ms: now + 50_000 }

  it('prefers the scheduler timestamp and waits for evidence after it expires', () => {
    const mixed = { ...probe, next_probe_at: now + 90_000 }
    expect(formatRecoveryHint(mixed, now)).toBe('探针探测 (50s)')
    expect(formatRecoveryHint(mixed, now + 50_000)).toBe('等待探针验证')
    expect(formatRecoveryHint({ kind: 'probe' }, now)).toBe('等待探针验证')
  })

  it.each(['next_probe_at', 'at_ms', 'until_ms'])(
    'accepts legacy %s',
    (key) => {
      expect(
        formatRecoveryHint({ kind: 'probe', [key]: now + 5000 }, now)
      ).toBe('探针探测 (5s)')
    }
  )
})

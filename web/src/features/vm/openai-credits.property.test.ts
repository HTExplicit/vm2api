import type { Vm, VmCodexCredits } from '@/types/panel-vm'
import fc from 'fast-check'
import { expect, it } from 'vitest'
import { CODEX_CREDITS_TTL_MS, describeCodexCredits } from './openai-credits'

it('fork c5b8c866a: a pending or invalidated sample keeps its balance but cannot qualify as spendable', () => {
  const now = Date.UTC(2026, 10, 24, 12)
  const age = fc.oneof(
    fc.constantFrom(0, CODEX_CREDITS_TTL_MS, CODEX_CREDITS_TTL_MS + 1),
    fc.integer({ min: 0, max: 2 * CODEX_CREDITS_TTL_MS })
  )
  fc.assert(
    fc.property(
      age,
      fc.boolean(),
      fc.boolean(),
      fc.integer({ min: 1, max: 999 }),
      (ms, unlimited, hasCredits, balance) => {
        const fetchedAt = new Date(now - ms).toISOString()
        for (const status of ['available', 'pending'] as const) {
          for (const invalidated of [false, true]) {
            for (const limited of [false, true]) {
              const credits: VmCodexCredits = {
                balance,
                unlimited,
                has_credits: hasCredits,
                status,
                fetched_at: fetchedAt,
                invalidated_at: invalidated
                  ? new Date(now).toISOString()
                  : null,
              }
              const vm = {
                codex_credits: credits,
                restriction_reason: limited ? 'rate_limited' : null,
              } as Vm
              const view = describeCodexCredits(vm, now)
              const fresh =
                ms <= CODEX_CREDITS_TTL_MS &&
                !invalidated &&
                status !== 'pending'
              expect(view.statusKey).toBe(
                limited
                  ? 'rate_limited'
                  : !(unlimited || hasCredits)
                    ? 'empty'
                    : fresh
                      ? 'spendable'
                      : 'stale'
              )
              expect(view.balanceText).toBe(
                unlimited ? '无限' : `${balance} 积分`
              )
              expect(view.fetchedAtMs).toBe(now - ms)
            }
          }
        }
      }
    ),
    { seed: 12523, numRuns: 48, examples: [[0, false, true, 1]] }
  )
})

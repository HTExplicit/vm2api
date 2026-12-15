import type { ProviderScope, SchedulerPool } from '@/types/panel-pools'
import fc from 'fast-check'
import { expect, it } from 'vitest'
import {
  buildPoolPayload,
  createDefaultPoolDraft,
  poolToDraft,
} from './pool-rules'

it('fork f3d67a461 uses the provider default on create and legacy restore, preserving a saved timeout', () => {
  const scope = fc.constantFrom<ProviderScope>(
    'openai',
    'anthropic',
    'google',
    'api',
    'mixed'
  )
  fc.assert(
    fc.property(
      scope,
      fc.integer({ min: 1000, max: 300000 }),
      (provider_scope, ms) => {
        const expected = provider_scope === 'openai' ? 300000 : 60000
        const draft = createDefaultPoolDraft({
          provider_scope,
          name: 'fixture',
        })
        const pool = { ...draft, id: 'fixture' } as SchedulerPool
        // Older records lack this field.
        Reflect.deleteProperty(pool, 'session_queue_timeout_ms')
        expect(buildPoolPayload(draft).session_queue_timeout_ms).toBe(expected)
        expect(
          buildPoolPayload(poolToDraft(pool)).session_queue_timeout_ms
        ).toBe(expected)
        expect(
          buildPoolPayload(
            poolToDraft({ ...pool, session_queue_timeout_ms: ms })
          ).session_queue_timeout_ms
        ).toBe(ms)
      }
    ),
    { seed: 27803, numRuns: 48, examples: [['openai', 60000]] }
  )
})

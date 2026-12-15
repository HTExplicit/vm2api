import type { ProviderScope, SchedulerPool } from '@/types/panel-pools'
import fc from 'fast-check'
import { expect, it } from 'vitest'
import {
  poolFormDraft,
  poolFormPayload,
  reconcilePoolDraft,
  selectedPoolMembers,
} from './pool-form-draft'
import { createDefaultPoolDraft } from './pool-rules'

const scopes = fc.constantFrom<ProviderScope>(
  'anthropic',
  'openai',
  'api',
  'google',
  'mixed'
)
const defaultMs = (scope: ProviderScope) =>
  scope === 'openai' ? 300000 : 60000
const stored = fc.oneof(
  fc.constantFrom(null, 60000, 300000),
  fc.integer({ min: 1000, max: 300000 })
)

it('preserves an explicit timeout, even when equal to the former default, and resolves a cleared one on save', () => {
  fc.assert(
    fc.property(scopes, scopes, stored, fc.boolean(), (from, to, ms, edit) => {
      const override = {
        provider_scope: from,
        ...(ms === null ? {} : { session_queue_timeout_ms: ms }),
      }
      const record = {
        ...createDefaultPoolDraft(override),
        id: 'p',
        name: 'p',
        session_queue_timeout_ms: ms,
      } as SchedulerPool
      const draft = edit ? poolFormDraft(record) : poolFormDraft(null, override)
      const changed = { ...draft, name: 'pool', provider_scope: to }
      expect(poolFormPayload(changed).session_queue_timeout_ms).toBe(
        ms ?? defaultMs(to)
      )
      expect(
        poolFormPayload({ ...changed, session_queue_timeout_ms: '' })
          .session_queue_timeout_ms
      ).toBe(defaultMs(to))
      expect(
        poolFormPayload({ ...changed, session_queue_timeout_ms: 0 })
          .session_queue_timeout_ms
      ).toBe(defaultMs(to))
    }),
    { seed: 14804, numRuns: 160 }
  )
})

it('a refresh updates clean fields while a dirty policy survives a competing scope change as one choice', () => {
  fc.assert(
    fc.property(
      fc.string({ minLength: 1 }),
      fc.integer({ min: 1000, max: 299999 }),
      (text, ms) => {
        const previous = poolFormDraft(null, {
          provider_scope: 'anthropic',
          name: 'p',
          system_prompt_mode: 'append',
          system_prompt_text: 'before',
        })
        const local = { ...previous, system_prompt_text: 'local-' + text }
        const remote = poolFormDraft(null, {
          provider_scope: 'openai',
          name: 'remote',
          session_queue_timeout_ms: ms,
        })
        const next = reconcilePoolDraft(local, previous, remote)
        expect(next.name).toBe('remote')
        expect(next.session_queue_timeout_ms).toBe(ms)
        expect([
          next.provider_scope,
          next.system_prompt_mode,
          next.system_prompt_text,
        ]).toEqual(['anthropic', 'append', 'local-' + text])
        expect(reconcilePoolDraft(previous, previous, remote)).toStrictEqual(
          remote
        )
      }
    ),
    { seed: 14805, numRuns: 100 }
  )
})

it('keeps remote changes to untouched members and applies only explicit local choices', () => {
  const id = fc.constantFrom('a', 'b', 'c:1', 'd', 'e')
  fc.assert(
    fc.property(
      fc.uniqueArray(id),
      fc.array(fc.tuple(id, fc.boolean())),
      (saved, clicks) => {
        const rows = saved.map((node_id) => ({
          node_type: 'api_endpoint',
          node_id,
        }))
        const key = (v: string) => 'api_endpoint:' + v
        const changes = new Map(
          clicks.map(([v, checked]) => [key(v), checked] as const)
        )
        const selected = selectedPoolMembers(rows, changes)
        const ordered = [...new Set([...saved, ...clicks.map(([v]) => v)])]
        const expected = ordered.filter((v) => {
          const last = [...clicks].reverse().find(([k]) => k === v)
          return last ? last[1] : saved.includes(v)
        })
        expect([...selected]).toEqual(expected.map(key))
        expect(rows.map((m) => m.node_id)).toEqual(saved)
      }
    ),
    { seed: 18303, numRuns: 150 }
  )
})

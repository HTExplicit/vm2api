import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { resolveSlotState, stateOfReason } from '../../src/lib/pool/schedule-state.mjs'

const now = Date.parse('2026-03-01T00:00:00Z')

test('fork 1194cf693 after c1b7660d1: identity drift alone is stateless and an explicit restriction still expires', () => {
  fc.assert(
    fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.integer({ min: 1, max: 1_000_000 }),
      (failed, off, stopped, duration) => {
        const vm = {
          schedule_off: off,
          status: stopped ? 'stopped' : 'running',
          ...(failed && { unschedulable: { reason: 'maintenance_failed', detail: { step: 4 } } }),
        }
        const input = {
          vm,
          restrictionReason: 'principal_identity_drift',
          restrictionUntil: now + duration,
          seats: { used: 4, max: 4 },
          availability: { key: 'ok' },
          now,
        }
        const state = resolveSlotState(input)
        assert.equal(
          state.schedule_state,
          failed ? 'unschedulable' : off ? 'off' : stopped ? 'unschedulable' : 'restricted',
        )
        if (state.schedule_state === 'restricted') {
          assert.equal(state.restriction_reason, 'principal_identity_drift')
          assert.equal(state.restriction_until, now + duration)
          assert.equal(state.restriction_scope, 'slot')
          assert.equal(state.restriction_text, null)
          const expired = resolveSlotState({ ...input, now: input.restrictionUntil })
          assert.equal(expired.restriction_reason, 'seats_full')
          assert.equal(expired.restriction_scope, 'new_session')
          const idle = resolveSlotState({ ...input, seats: null, now: input.restrictionUntil })
          assert.equal(idle.schedule_state, 'on')
          assert.equal(idle.restriction_until, null)
        }
        // The current mainline classifies this diagnostic separately from durable slot failures.
        assert.deepEqual(stateOfReason(' principal_identity_drift '), {
          state: 'on',
          scope: null,
          soft: false,
          text: '',
        })
      },
    ),
    { seed: 1250302, numRuns: 60, examples: [[false, false, false, 1]] },
  )
})

test('fork 8af5d3f64 retains 2a0138797: only a tagged proxy hold for a different binding gets the historical label', () => {
  const tag = fc.constantFrom(null, '', '  ', 'a', ' a ', 'b', 'A', 'constructor', '节点')
  fc.assert(
    fc.property(
      tag,
      tag,
      fc.constantFrom('proxy_cooldown', 'worker_unhealthy'),
      fc.string(),
      (held, bound, reason, message) => {
        const vm = {
          status: 'running',
          schedulable: false,
          proxy: { id: bound },
          schedule_hold: { reason, detail: { tag: held, message } },
        }
        const state = resolveSlotState({ vm })
        const isOld = held?.trim() && bound?.trim() && held.trim() !== bound.trim()
        assert.equal(state.schedule_state, 'restricted')
        assert.equal(state.restriction_reason, reason)
        assert.equal(
          state.restriction_text,
          reason === 'worker_unhealthy' ? '槽服务异常' : isOld ? '历史代理遗留' : '代理异常',
        )
      },
    ),
    { seed: 1250303, numRuns: 100 },
  )
})

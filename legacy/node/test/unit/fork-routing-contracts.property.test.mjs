import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import fc from 'fast-check'

const uuid = fc.uuid()
const names = fc.constantFrom('gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol')
const now = Date.UTC(2026, 8, 24)

test('746fe02e5 the last nonempty effort update wins without modifying input history', async () => {
  const { effectiveCodexEffort } = await import('../../src/lib/protocol/codex-persistent.mjs')
  const event = fc.record({
    type: fc.constantFrom('configuration_update', 'message'),
    reasoning: fc.record({ effort: fc.constantFrom(' ', ' Low ', 'HIGH', ' persistent ', null) }),
  })
  fc.assert(
    fc.property(fc.array(event, { maxLength: 24 }), (input) => {
      const history = input.map((item) => Object.freeze({ ...item, reasoning: Object.freeze({ ...item.reasoning }) }))
      const body = Object.freeze({ input: Object.freeze(history), reasoning: Object.freeze({ effort: ' Medium ' }) })
      let expected = 'medium'
      for (const item of input) {
        if (item.type !== 'configuration_update') continue
        const value = item.reasoning.effort?.trim()
        if (value) expected = value.toLowerCase()
      }
      assert.equal(effectiveCodexEffort(body), expected)
      assert.strictEqual(body.input, history)
    }),
    { seed: 624543, numRuns: 84 },
  )
})

test('b1ef4735f standalone search respects the slot allowlist independently of inference catalog entries', async () => {
  const { codexSlotAllowsModel } = await import('../../src/lib/pool/codex-slot-pool.mjs')
  fc.assert(
    fc.property(names, fc.boolean(), fc.boolean(), (model, allowed, visible) => {
      const slot = {
        allowed_models: [allowed ? model : 'unrelated'],
        codex_siwc: { enabled: true, models: [{ id: visible ? model : 'other' }] },
      }
      assert.equal(codexSlotAllowsModel(slot, model, null, 'openai.search'), allowed)
      assert.equal(codexSlotAllowsModel(slot, model, null, 'openai.responses'), allowed && visible)
    }),
    { seed: 960145, numRuns: 40, examples: [['gpt-6.2-astra', true, false]] },
  )
})

test('4a1064d34 standalone images use their own model eligibility while embedded work remains scoped', async () => {
  const { codexSlotAllowsModel } = await import('../../src/lib/pool/codex-slot-pool.mjs')
  fc.assert(
    fc.property(fc.boolean(), fc.boolean(), uuid, (allowed, visible, suffix) => {
      const model = 'image-fixture-' + suffix
      const slot = {
        policy: { allowed_models: [allowed ? model : 'other'] },
        codex_siwc: { enabled: true, models: visible ? [{ id: model }] : [] },
      }
      assert.equal(codexSlotAllowsModel(slot, model, null, 'openai.images'), allowed)
      assert.equal(codexSlotAllowsModel(slot, model, null, 'openai.responses'), allowed && visible)
    }),
    { seed: 270092, numRuns: 44, examples: [[true, false, 'image']] },
  )
})

test('7bf819343 account matching requires a nonempty subject and agreement on the workspace', async () => {
  const { sameSiwcOwner } = await import('../../src/lib/vm/codex-siwc-store.mjs')
  fc.assert(
    fc.property(uuid, uuid, fc.boolean(), fc.boolean(), (subject, workspace, userMatch, workspaceMatch) => {
      const left = { subject, workspace }
      const right = {
        subject: userMatch ? subject : subject + 'x',
        workspace: workspaceMatch ? workspace : workspace + 'x',
      }
      assert.equal(sameSiwcOwner(left, right), userMatch && workspaceMatch)
      assert.equal(sameSiwcOwner(right, left), sameSiwcOwner(left, right))
      assert.equal(sameSiwcOwner({ subject: '', workspace }, { subject: '', workspace }), false)
    }),
    { seed: 469381, numRuns: 52 },
  )
})

test('6e310f80b subscription snapshots take precedence only for the same account', async () => {
  const { codexSubscriptionView } = await import('../../src/lib/vm/codex-slot.mjs')
  const plan = fc.constantFrom('chatgptplus', 'chatgptpro', 'chatgptteamplan')
  const labels = new Map([
    ['chatgptplus', 'plus'],
    ['chatgptpro', 'pro'],
    ['chatgptteamplan', 'team'],
  ])
  fc.assert(
    fc.property(uuid, fc.boolean(), plan, fc.integer({ min: 1, max: 90000 }), (id, matching, band, span) => {
      const stored = new Date(now - span).toISOString()
      const current = new Date(now + span).toISOString()
      const account = { chatgpt_account_id: id, chatgpt_subscription_active_until: stored, chatgpt_plan_type: 'legacy' }
      const snapshot = {
        account_id: matching ? id : id + 'x',
        active_until: current,
        plan_type: band,
        source: 'fixture',
      }
      const view = codexSubscriptionView(account, { codex: { subscription: snapshot } })
      assert.equal(view.active_until, matching ? current : stored)
      assert.equal(view.plan_type, matching ? labels.get(band) : 'legacy')
      assert.equal(account.chatgpt_subscription_active_until, stored)
    }),
    { seed: 282014, numRuns: 52 },
  )
})

test('0c739eb5d migrating a retired maintenance hold is idempotent and preserves an operator stop', async () => {
  const { migrateScheduleRecord } = await import('../../src/lib/pool/schedule-state.mjs')
  fc.assert(
    fc.property(uuid, fc.boolean(), (id, stopped) => {
      const slot = { id, status: 'running', schedule_hold: { reason: 'maintenance' }, schedule_off: stopped }
      assert.equal(migrateScheduleRecord(slot), true)
      assert.equal(slot.schedule_hold, undefined)
      assert.equal(Boolean(slot.schedule_off), stopped)
      assert.equal(slot.schedulable, !stopped)
      const once = structuredClone(slot)
      assert.equal(migrateScheduleRecord(slot), false)
      assert.deepEqual(slot, once)
      const independent = { id, schedule_hold: { reason: 'other' } }
      assert.equal(migrateScheduleRecord(independent), false)
      assert.equal(independent.schedule_hold.reason, 'other')
    }),
    { seed: 779023, numRuns: 32 },
  )
})

test('5d7a132d6 only main-frame navigation emits an address and closing detaches every listener', async () => {
  const { BrowserStream } = await import('../../src/lib/browser/browser-stream.mjs')
  fc.assert(
    fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 24 }), (choices) => {
      const frame = {}
      const page = Object.assign(new EventEmitter(), { mainFrame: () => frame, url: () => 'about:blank' })
      const stream = new BrowserStream({ page })
      let count = 0
      stream.sendNavigation = () => {
        count++
      }
      for (const main of choices) page.emit('framenavigated', main ? frame : {})
      assert.equal(count, choices.filter(Boolean).length)
      stream.close()
      assert.equal(page.listenerCount('framenavigated'), 0)
      assert.equal(page.listenerCount('domcontentloaded'), 0)
    }),
    { seed: 191450, numRuns: 36, examples: [[[true, false, true]]] },
  )
})

test('e9ddce405 modifier keys are released in reverse order when a browser key action fails', async () => {
  const { BrowserStream } = await import('../../src/lib/browser/browser-stream.mjs')
  const chords = fc.shuffledSubarray(['Control', 'Alt', 'Meta', 'Shift'], { minLength: 1 })
  await fc.assert(
    fc.asyncProperty(chords, fc.boolean(), async (keys, fails) => {
      const events = []
      const keyboard = {
        down: async (key) => events.push('+' + key),
        up: async (key) => events.push('-' + key),
        press: async (key) => {
          events.push(key)
          if (fails) throw new Error('test interruption')
        },
      }
      const page = { keyboard, isClosed: () => false }
      const stream = new BrowserStream({ page, setTimer: () => null })
      const ws = { readyState: 1, send() {} }
      stream.clients.set(ws, {})
      try {
        await stream.input(ws, { type: 'key', key: [...keys, 'K'].join('+') })
        assert.deepEqual(events, [...keys.map((k) => '+' + k), 'K', ...keys.toReversed().map((k) => '-' + k)])
      } finally {
        stream.clients.delete(ws)
        stream.close()
      }
    }),
    { seed: 438511, numRuns: 28 },
  )
})

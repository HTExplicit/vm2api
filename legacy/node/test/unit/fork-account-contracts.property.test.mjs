import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'

const identifier = fc.uuid()
const speeds = ['standard', 'fast', 'priority', 'ultrafast']
const band = fc.constantFrom(...speeds)
const names62 = ['gpt-6.2-sol', 'gpt-6.2-astra']
const older = ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna']

test('68fc31845 the completion echo preserves concrete tiers but never invents one', async () => {
  const { completedBillingTier } = await import('../../src/lib/admin/pricing.mjs')
  assert.equal(typeof completedBillingTier, 'function')
  fc.assert(
    fc.property(fc.constantFrom(...speeds, 'flex', 'default', 'auto', '', 'invalid'), fc.boolean(), (value, upper) => {
      const expected = [...speeds, 'flex', 'default'].includes(value) ? value : null
      assert.equal(completedBillingTier(' ' + (upper ? value.toUpperCase() : value) + '\n'), expected)
      assert.equal(completedBillingTier([value]), null)
      assert.equal(completedBillingTier(null), null)
    }),
    { seed: 725633, numRuns: 48 },
  )
})

test('275fb7410 both 6.2 models use the same allowance scale across namespaced speed tiers', async () => {
  const pricing = await import('../../src/lib/admin/pricing.mjs')
  const multiplier = pricing.subscriptionAllowanceMultiplier || pricing.siwcAllowanceMultiplier
  assert.equal(typeof multiplier, 'function')
  fc.assert(
    fc.property(fc.constantFrom(...names62), band, identifier, (name, tier, prefix) => {
      const expected = { standard: 1, fast: 2, priority: 2, ultrafast: 6 }[tier]
      assert.equal(multiplier(name, tier), expected)
      assert.equal(multiplier(prefix + '/' + name.toUpperCase(), ' ' + tier.toUpperCase()), expected)
    }),
    { seed: 501362, numRuns: 56 },
  )
})

test('fc29d58e6 older subscription speed bands retain the Pro rate and distinct Ultrafast allowance', async () => {
  const pricing = await import('../../src/lib/admin/pricing.mjs')
  const multiplier = pricing.subscriptionAllowanceMultiplier || pricing.siwcAllowanceMultiplier
  fc.assert(
    fc.property(fc.constantFrom(...older), band, identifier, (name, tier, prefix) => {
      const high = older.indexOf(name) < 2 ? 8 : null
      const expected = { standard: 1, fast: 2.5, priority: 2.5, ultrafast: high }[tier]
      assert.equal(multiplier(prefix + '/' + name, tier), expected)
      assert.equal(multiplier(name, 'flex'), null)
    }),
    { seed: 861700, numRuns: 72, examples: [['gpt-6-astra', 'priority', 'group']] },
  )
})

test('80fe7ccc2 catalog speed availability is per visible supported model, independent of order', async () => {
  const { siwcCatalogSupportsTier } = await import('../../src/lib/vm/codex-siwc-store.mjs')
  assert.equal(typeof siwcCatalogSupportsTier, 'function')
  fc.assert(
    fc.property(fc.boolean(), fc.boolean(), fc.boolean(), fc.subarray(speeds), (bound, visible, supported, tiers) => {
      const items = (ids) => ({ supported_in_api: supported, service_tiers: ids.map((id) => ({ id })) })
      const model = { id: names62[0], visible, catalog: items(tiers) }
      const other = { id: names62[1], visible: true, catalog: items(speeds) }
      for (const models of [
        [other, model],
        [model, other],
      ]) {
        const input = { bound, models, models_fetched_at: 5 }
        const check = (tier) => siwcCatalogSupportsTier(input, 'group/' + model.id, tier)
        assert.equal(check('ultrafast'), bound && visible && supported && tiers.includes('ultrafast'))
        assert.equal(
          check('priority'),
          bound && visible && supported && (tiers.includes('fast') || tiers.includes('priority')),
        )
      }
      assert.equal(siwcCatalogSupportsTier({ bound: true }, model.id, 'priority'), null)
    }),
    { seed: 255934, numRuns: 96 },
  )
})

test('0c137ee63 published Ultrafast models require exact base names', async () => {
  const { isPublishedGptUltrafastModel } = await import('../../src/lib/protocol/gpt-ids.mjs')
  assert.equal(typeof isPublishedGptUltrafastModel, 'function')
  fc.assert(
    fc.property(fc.constantFrom(...names62, ...older.slice(0, 2)), identifier, (id, suffix) => {
      assert.equal(isPublishedGptUltrafastModel(id), true)
      assert.equal(isPublishedGptUltrafastModel(id + '-' + suffix), false)
      assert.equal(isPublishedGptUltrafastModel(suffix + '/' + id), false)
    }),
    { seed: 387083, numRuns: 44 },
  )
})

test('c5008c26f Astra high-speed routing recognizes the explicit alias or a matching tier', async () => {
  const { isAstraUltrafast } = await import('../../src/lib/protocol/gpt-ids.mjs')
  assert.equal(typeof isAstraUltrafast, 'function')
  fc.assert(
    fc.property(identifier, band, fc.boolean(), (prefix, tier, explicit) => {
      const id = prefix + '/gpt-6.2-astra' + (explicit ? '-ultrafast' : '')
      assert.equal(isAstraUltrafast(id, tier), explicit || tier === 'ultrafast')
      assert.equal(isAstraUltrafast(prefix + '/gpt-6.2-sol', tier), false)
    }),
    { seed: 408313, numRuns: 48 },
  )
})

test('21a08de3f the balance refresh interval accepts whole minutes from manual to one day', async () => {
  const { balanceRefreshIntervalMinutes, normalizeOpenaiApiConfig, validateOpenaiApiPatch } = await import(
    '../../src/lib/openai-api/config.mjs'
  )
  const minutes = fc.oneof(fc.integer({ min: -2, max: 1442 }), fc.constantFrom(null, true, '0', 0.1, NaN, Infinity))
  fc.assert(
    fc.property(minutes, (value) => {
      const source = Object.freeze({ balance_refresh_interval_minutes: value, unaffected: 3 })
      const valid = Number.isInteger(value) && value >= 0 && value <= 1440
      const expected = valid ? value : 10
      assert.equal(balanceRefreshIntervalMinutes({ openai_api: source }), expected)
      const result = normalizeOpenaiApiConfig(source)
      assert.deepEqual(result, { balance_refresh_interval_minutes: expected, unaffected: 3 })
      assert.deepEqual(normalizeOpenaiApiConfig(result), result)
      if (valid) assert.doesNotThrow(() => validateOpenaiApiPatch(source))
      else assert.throws(() => validateOpenaiApiPatch(source), { code: 'invalid_openai_api_config' })
    }),
    { seed: 130571, numRuns: 88, examples: [[0], [1440], [-1], [1441]] },
  )
})

test('2441b5f69 stale access and retry deadlines determine the next refresh without mutating state', async () => {
  const { siwcRefreshDue, summarizeCodexSiwc } = await import('../../src/lib/vm/codex-siwc-store.mjs')
  const time = fc.nat(900000)
  const owner = { subject: 'test', workspace: 'local' }
  const now = 500000
  fc.assert(
    fc.property(time, time, time, fc.boolean(), fc.boolean(), (expiry, earliest, retry, rejected, present) => {
      const record = Object.freeze({
        expires_at: expiry,
        earliest_refresh_at: earliest,
        retry_at: retry,
        access_rejected: rejected,
        access_token: present ? 'fixture' : '',
      })
      const due = present && !rejected ? Math.max(expiry - 300000, 0) : 0
      assert.equal(siwcRefreshDue(record), Math.max(due, earliest, retry))
      const summary = summarizeCodexSiwc(
        { ...record, owner, enabled: true, client_id: 'sample', state: 'ready', refresh_token: 'fixture' },
        owner,
        now,
      )
      assert.equal(summary.next_refresh_at, Math.max(due, earliest, retry))
      const valid = present && !rejected && expiry > now
      const ready = valid || Math.max(due, earliest, retry) <= now
      assert.equal(summary.access_valid, valid)
      assert.equal(summary.renewable, true)
      assert.equal(summary.dispatch_ready, ready)
      assert.equal(summary.status, retry > now ? 'refresh_backoff' : ready ? 'ready' : 'waiting_refresh')
    }),
    {
      seed: 687642,
      numRuns: 88,
      examples: [
        [0, 0, 500001, false, false],
        [0, 0, 500000, true, true],
        [900000, 1, 2, true, true],
        [900000, 0, 1, false, false],
      ],
    },
  )
})

test('c6c930a93 a refresh diagnostic belongs to exactly one subject and workspace', async () => {
  const { summarizeCodexSiwc } = await import('../../src/lib/vm/codex-siwc-store.mjs')
  fc.assert(
    fc.property(identifier, identifier, fc.boolean(), fc.nat(100000), (subject, workspace, unknown, elapsed) => {
      const owner = { subject, workspace }
      const failure = { at: 1, stage: 'connect', code: 'test', duration_ms: elapsed, http_status: null }
      const record = {
        enabled: true,
        owner,
        client_id: 'sample',
        state: unknown ? 'refresh_outcome_unknown' : 'ready',
        last_refresh_error: { ...failure, internal: 'omitted' },
      }
      const summary = summarizeCodexSiwc(record, { ...owner }, 10)
      assert.deepEqual(summary.last_refresh_error, unknown ? { ...failure, outcome_unknown: true } : failure)
      for (const mismatch of [
        { subject: subject + 'x', workspace },
        { subject, workspace: workspace + 'x' },
      ]) {
        const other = summarizeCodexSiwc(record, mismatch, 10)
        assert.equal(other.bound, false)
        assert.equal('last_refresh_error' in other, false)
      }
    }),
    { seed: 595742, numRuns: 56 },
  )
})

test('1e949fd52 a disconnected account reports its own scheduling reason and preserves operator stops', async () => {
  const { evaluateAccount, resolveScheduleState } = await import('../../src/lib/pool/availability.mjs')
  fc.assert(
    fc.property(fc.boolean(), fc.boolean(), identifier, (enabled, stopped, id) => {
      const vm = { id, codex_siwc: { enabled, status: 'reauth_required' }, schedule_off: stopped }
      const availability = evaluateAccount({ vm, hasToken: false, hasRefresh: false })
      assert.equal(availability.reason, enabled ? 'siwc_reauth_required' : 'no_credential')
      assert.equal(availability.usable, false)
      assert.equal(availability.accept, false)
      if (stopped) assert.equal(resolveScheduleState({ vm, availability }).schedule_state, 'off')
    }),
    { seed: 79103, numRuns: 42, examples: [[true, true, 'slot']] },
  )
})

test('af8cafdc6 the node cooldown blocks stale-credit work until the exact deadline', async () => {
  const { needsStaleCodexCreditsRefresh } = await import('../../src/lib/oauth/openai-quota.mjs')
  const now = Date.UTC(2026, 11, 1)
  const vm = {
    platform: 'openai',
    family: 'codex',
    status: 'running',
    schedulable: true,
    has_token: true,
    has_refresh: true,
    codex: {
      has_access: true,
      has_refresh: true,
      extra: {
        codex_5h_used_percent: 100,
        codex_5h_window_minutes: 300,
        codex_5h_reset_at: new Date(now + 3600000).toISOString(),
      },
      credits: {
        has_credits: true,
        unlimited: false,
        balance: '10',
        fetched_at: new Date(now - 3600000).toISOString(),
      },
    },
  }
  fc.assert(
    fc.property(fc.integer({ min: -60000, max: 60000 }), (delta) => {
      assert.equal(
        needsStaleCodexCreditsRefresh({ ...vm, node_cooldown: { until: now + delta } }, null, now),
        delta <= 0,
      )
    }),
    { seed: 228594, numRuns: 64, examples: [[1], [0], [-1]] },
  )
})

test('1199243aa a failed browser configuration never creates an interactive job', async () => {
  const { SlotBrowserManager } = await import('../../src/lib/browser/slot-browser-manager.mjs')
  fc.assert(
    fc.property(identifier, fc.boolean(), (slot, hasJob) => {
      const unavailable = new Error('test configuration unavailable')
      const calls = []
      const manager = Object.assign(Object.create(SlotBrowserManager.prototype), {
        currentVm: (id) => calls.push(['check', id]),
        open: () => {
          throw new Error('unexpected launch')
        },
        jobs: new Map(hasJob ? [[slot, { status: 'ready' }]] : []),
        runtime: {
          isInstalling: false,
          launchConfig() {
            throw unavailable
          },
        },
      })
      assert.throws(
        () => manager.browserTicket(slot),
        (err) => err === unavailable,
      )
      assert.deepEqual(calls, [['check', slot]])
      assert.equal(manager.jobs.size, Number(hasJob))
    }),
    { seed: 993415, numRuns: 42 },
  )
})

test('123b9687d PostgreSQL endpoint entries retain source metadata across unrelated updates', async (t) => {
  const { ApiEndpointsRepo } = await import('../../src/lib/db/repos/api-endpoints-repo.mjs')
  const { openTestDatabase } = await import('../lib/pg-test-db.mjs')
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'entry_fields' })
  t.after(() => close())
  const repository = new ApiEndpointsRepo(db, { pgPool })
  await pgPool.query("INSERT INTO api_endpoints(id,name,base_url) VALUES ('local','sample','http://127.0.0.1.invalid')")
  await fc.assert(
    fc.asyncProperty(identifier, identifier, fc.boolean(), async (slot, account, disabled) => {
      const record = {
        id: slot,
        endpoint_id: 'local',
        api_key: 'fixture-only',
        source_vm_id: slot,
        source_account_id: account,
        created_at: '2026-03-01T10:00:00.000Z',
      }
      try {
        const added = await repository.insertKeyAsync(record)
        assert.equal(added.source_vm_id, slot)
        assert.equal(added.source_account_id, account)
        const changed = await repository.updateKeyAsync(slot, { disabled, source_account_id: ' ' + slot + ' ' })
        assert.equal(changed.source_account_id, slot)
        assert.equal(changed.source_vm_id, slot)
        assert.equal(changed.disabled, disabled)
        const stored = await repository.updateKeyAsync(slot, { disabled: !disabled })
        assert.equal(stored.source_account_id, slot)
        assert.equal(stored.source_vm_id, slot)
        assert.equal(stored.disabled, !disabled)
      } finally {
        await pgPool.query('DELETE FROM api_endpoint_keys WHERE id=$1', [slot])
      }
    }),
    { seed: 504602, numRuns: 16 },
  )
})

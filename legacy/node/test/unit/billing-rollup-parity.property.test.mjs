import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { readDashboardRollupStateAsync, runDashboardAggregation } from '../../src/lib/db/pg/dashboard-aggregator.mjs'
import { runRetentionCleanupAsync } from '../../src/lib/db/pg/pg-log-writer.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { isErrorRow, SLA_OK_ERROR_CODES, FAILED_REQUEST_STATES } from '../../src/lib/admin/error-class.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

const hour = 3_600_000
const now = Date.UTC(2030, 5, 12, 12)
const iso = (ms) => new Date(ms).toISOString()
const rule = { account_id: 'A', vm_id: 'V', reset_7d_oi: iso(now + 24 * hour) }
const largeScope = [rule, ...Array.from({ length: 250 }, (_, i) => ({ account_id: 'unused-' + i }))]

async function ledger(t) {
  const fixture = await openTestDatabase({ prefix: 'billing_parity' })
  t.after(() => fixture.close())
  t.mock.timers.enable({ apis: ['Date'], now })
  return { ...fixture, repo: new UsageLogsRepo(fixture.db, { pgPool: fixture.pgPool }) }
}

test('signed daily corrections survive arbitrary partitions by lifetime identity', async (t) => {
  const { db, repo } = await ledger(t)
  const insert = db.prepare(`INSERT INTO usage_logs
    (id, created_at, account_id, vm_id, usage_account_id, model, input_tokens, total_cost, pricing_model)
    VALUES (?, ?, 'A', 'V', ?, 'fixture', ?, ?, 'unpriced')`)
  const corrections = fc.array(fc.tuple(fc.integer({ min: -50, max: 50 }), fc.integer({ min: 0, max: 4 })), {
    minLength: 1,
    maxLength: 12,
  })
  await fc.assert(
    fc.asyncProperty(corrections, async (rows) => {
      db.exec('DELETE FROM usage_logs')
      for (const [i, [amount, identity]] of rows.entries()) {
        insert.run(String(i), iso(now), 'identity-' + identity, amount, amount / 8)
      }
      const net = rows.reduce((sum, [amount]) => sum + amount, 0)
      const positive = rows.reduce((sum, [amount]) => sum + Math.max(0, amount), 0)
      for (const accountWindows of [null, [rule], largeScope]) {
        for (const read of ['billingStatsReadOnly', 'billingStatsAsync']) {
          const bill = await repo[read]({ now, accountWindows })
          assert.equal(bill.accounts.length, 1)
          const slot = bill.accounts[0]
          assert.equal(slot.input_tokens, net)
          assert.deepEqual([slot.today.input_tokens, slot.today.total_cost], [net, net / 8])
          const window = accountWindows ? positive : net
          assert.deepEqual([slot.window_5h.input_tokens, slot.window_5h.total_cost], [window, window / 8])
          assert.equal(slot.window_5h.unpriced, rows.filter(([amount]) => amount > 0).length)
          assert.equal(
            bill.lifetime_accounts.reduce((sum, row) => sum + row.total_tokens, 0),
            net,
          )
        }
      }
    }),
    {
      seed: 495121,
      numRuns: 20,
      examples: [
        [
          [
            [-10, 0],
            [31, 1],
            [2, 1],
          ],
        ],
      ],
    },
  )
})

test('raw, hourly and event reads agree with JavaScript model fallback across a legacy sealed hour', async (t) => {
  const { pgPool, repo } = await ledger(t)
  const spaces = [...Array(0x10000).keys()].map((n) => String.fromCharCode(n)).filter((c) => c.trim() === '')
  const mixed = fc.array(fc.constantFrom(...spaces, 'X', ' ', '\u0085', '\u200b'), { maxLength: 10 })
  const upstreamModels = [
    null,
    '',
    ' \t FaBlE-cloud ',
    'other',
    '\u0085',
    '\u200b',
    ...spaces,
    ...fc.sample(mixed, { seed: 902146, numRuns: 100 }).map((chars) => chars.join('')),
  ]
  const legacyHour = now - 5 * hour
  let count = 0
  for (const [i, upstream] of upstreamModels.entries()) {
    const model = 'FaBlE-local'
    const fable = (upstream?.trim() || model).toLowerCase().includes('fable')
    const spaceOnly = upstream?.replace(/^ +| +$/g, '') || model
    const hourStart = fable && !spaceOnly.toLowerCase().includes('fable') ? legacyHour : now - 3 * hour
    if (fable) count++
    await pgPool.query(
      `INSERT INTO usage_logs
      (id, created_at, account_id, vm_id, model, upstream_model, input_tokens, total_cost, pricing_model)
      VALUES ($1, $2, 'A', 'V', $3, $4, 2, 0.25, 'fixture')`,
      [String(i), iso(hourStart + i), model, upstream],
    )
  }
  await pgPool.query(
    `INSERT INTO usage_logs (id, created_at, account_id, vm_id, model, pricing_model)
    VALUES ('tail', $1, 'A', 'V', 'other', 'fixture')`,
    [iso(now)],
  )
  await runDashboardAggregation(pgPool, { fullBackfill: true })
  const state = await readDashboardRollupStateAsync(pgPool)
  assert.ok(state.ready && state.sealedHourMs > legacyHour)
  const hourlyCount = async () =>
    Number(
      (
        await pgPool.query(`SELECT SUM(total_requests) AS n
    FROM usage_dashboard_hourly_accounts WHERE is_fable = 1`)
      ).rows[0].n,
    )
  assert.equal(await hourlyCount(), count)
  // Simulate the precise bit written by a space-only-trim writer. Every other
  // aggregate, the persisted watermark and the raw records remain intact.
  const changed = await pgPool.query(
    `UPDATE usage_dashboard_hourly_accounts SET is_fable = 0
    WHERE bucket_start = $1 AND account_id = 'A' AND is_fable = 1`,
    [iso(legacyHour)],
  )
  assert.equal(changed.rowCount, 1)
  assert.ok((await hourlyCount()) < count)
  const hourly = t.mock.method(repo, '_billingRollupFromAccountAggQuery')
  for (const accountWindows of [[rule], largeScope.slice(0, 250), largeScope]) {
    for (const read of ['billingStatsReadOnly', 'billingStatsAsync']) {
      const bill = await repo[read]({ now, accountWindows })
      assert.equal(bill.total.requests, upstreamModels.length + 1)
      const { requests, tokens, cost } = bill.accounts[0].window_fable
      assert.deepEqual([requests, tokens, cost], [count, count * 2, count / 4])
    }
  }
  assert.equal(hourly.mock.callCount(), 2)
  const { sql, params } = hourly.mock.calls[0].result
  const client = await pgPool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL enable_seqscan = off')
    const plan = await client.query('EXPLAIN (FORMAT JSON) ' + sql, params)
    assert.match(JSON.stringify(plan.rows), /idx_usage_logs_fable_fallback_created/)
    assert.match(JSON.stringify(plan.rows), /idx_usage_logs_preheader_created/)
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
})

test('sealed hours from before the nullable status fix count each request once without rewriting receipts', async (t) => {
  const { db, pgPool, repo } = await ledger(t)
  const insert = db.prepare(`INSERT INTO usage_logs
    (id, created_at, account_id, vm_id, model, input_tokens, total_cost, pricing_model, status, error_code, final_state)
    VALUES (?, ?, 'A', 'V', 'm', 10, 0.125, 'fixture', ?, ?, ?)`)
  const failureAt = now - 7 * hour
  insert.run('before', iso(failureAt + 1), null, 'ECONNRESET', null)
  insert.run('after', iso(failureAt + 2), null, null, 'transport_error')
  insert.run('ok', iso(failureAt + 3), 200, null, 'verified')
  insert.run('cancel', iso(failureAt + 4), null, 'client_cancelled', 'cancelled')
  insert.run('pending', iso(failureAt + 5), null, null, null)
  insert.run('other', iso(now - 5 * hour), 503, 'upstream_error', 'error')
  insert.run('tail', iso(now), 200, null, 'verified')
  await runDashboardAggregation(pgPool, { fullBackfill: true })
  const simulate = await pgPool.query(
    `UPDATE usage_dashboard_hourly_accounts SET sla_errors = 0
    WHERE bucket_start = $1 AND account_id = 'A' AND sla_errors = 2`,
    [iso(failureAt)],
  )
  assert.equal(simulate.rowCount, 1)
  const snapshot = () => db.prepare('SELECT * FROM usage_dashboard_hourly_accounts ORDER BY bucket_start').all()
  const original = snapshot()
  const sealed = t.mock.method(repo, '_billingRollupFromAccountAggQuery')
  await fc.assert(
    fc.asyncProperty(fc.option(fc.integer({ min: 0, max: 180 }), { nil: null }), async (offset) => {
      repo.invalidateBillingCache()
      const accountWindows = offset === null ? null : [{ ...rule, reset_7d: iso(now + (1 + offset) * 60_000) }]
      const raw = repo.billingStatsReadOnly({ now, accountWindows })
      repo.invalidateBillingCache()
      const merged = await repo.billingStatsAsync({ now, accountWindows })
      const summary = (report) => {
        const row = report.accounts.find((item) => item.account_id === 'A')
        return [row.requests, row.success, row.errors, row.window_7d_errors, row.input_tokens, row.total_cost]
      }
      assert.deepEqual(summary(raw), [7, 3, 3, 3, 70, 0.875])
      assert.deepEqual(summary(merged), summary(raw))
      assert.deepEqual(merged.accounts[0].health_24h, raw.accounts[0].health_24h)
    }),
    { seed: 328536, numRuns: 12, examples: [[null], [0]] },
  )
  assert.equal(sealed.mock.callCount(), 12)
  assert.ok(sealed.mock.calls.every((call) => /outcome_gaps AS/.test(call.result.sql)))
  assert.deepEqual(snapshot(), original)
})

test('sealed count repairs distinguish neutral rows, mixed writers, account keys and historic model flags', async (t) => {
  const { db, pgPool, repo } = await ledger(t)
  const at = now - 11 * hour
  const insert = db.prepare(`INSERT INTO usage_logs
    (id, created_at, account_id, vm_id, usage_account_id, model, upstream_model, status, error_code, final_state, pricing_model)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'fixture')`)
  let id = 0
  for (const [owner, model, upstream] of [
    ['one', 'm', null],
    ['two', 'fable', '\t'],
    ['three', 'm', 'm'],
  ]) {
    const row = (status, error, state) => {
      id++
      insert.run(
        String(id),
        iso(at + id),
        'A',
        owner === 'three' ? 'W' : 'V',
        owner,
        model,
        upstream,
        status,
        error,
        state,
      )
    }
    row(null, null, 'transport_error')
    row(null, 'ECONNRESET', null)
    row(499, null, 'cancelled')
    row(200, null, 'siwc-prewarm')
    row(null, null, null)
    row(503, 'upstream_error', 'error')
    row(200, null, 'verified')
  }
  insert.run('tail', iso(now), 'A', 'V', 'one', 'm', null, 200, null, null)
  await runDashboardAggregation(pgPool, { fullBackfill: true })
  const raw = repo.billingStatsReadOnly({ now })
  const summary = (report) =>
    report.accounts.map((r) => [r.vm_id, r.requests, r.success, r.errors, r.window_7d_errors]).sort()
  assert.deepEqual(summary(raw), [
    ['V', 15, 3, 6, 6],
    ['W', 7, 1, 3, 3],
  ])
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 2 }), fc.boolean(), async (missing, legacy) => {
      // A legacy flag always falls back to raw data. Also exercise the normal
      // hourly correction with no model ambiguity, for every omitted count.
      await pgPool.query("UPDATE usage_logs SET upstream_model = $1 WHERE usage_account_id = 'two'", [
        legacy ? '\t' : 'fable',
      ])
      const changed = await pgPool.query(
        `UPDATE usage_dashboard_hourly_accounts SET sla_errors = 3 - $1::integer,
      is_fable = $2 WHERE bucket_start = $3 AND lifetime_account_id = 'two'`,
        [missing, legacy ? 0 : 1, iso(at)],
      )
      assert.equal(changed.rowCount, 1)
      repo.invalidateBillingCache()
      const merged = await repo.billingStatsAsync({ now })
      assert.deepEqual(summary(merged), summary(raw))
    }),
    {
      seed: 78213,
      numRuns: 12,
      examples: [
        [0, false],
        [1, false],
        [2, false],
        [1, true],
        [2, true],
      ],
    },
  )
})

test('covered groups skip legacy repairs and never expose the internal decision to callers', async (t) => {
  const { db, pgPool, repo } = await ledger(t)
  const insert = db.prepare(`INSERT INTO usage_logs
    (id, created_at, account_id, vm_id, model, input_tokens, status, error_code, final_state, pricing_model)
    VALUES (?, ?, 'A', 'V', 'm', 10, ?, ?, ?, 'fixture')`)
  const groups = [
    [200, null, 'verified'],
    [500, 'internal', 'error'],
    [null, null, 'transport_error'],
    [null, 'client_cancelled', 'cancelled'],
    [null, 'upstream_rate_limit', 'rejected'],
  ]
  const planned = t.mock.method(repo, '_billingRollupFromAccountAggQuery')
  await fc.assert(
    fc.asyncProperty(fc.array(fc.constantFrom(...groups), { minLength: 1, maxLength: 15 }), async (rows) => {
      db.exec('DELETE FROM usage_logs')
      for (const [i, row] of rows.entries()) insert.run(String(i), iso(now - 8 * hour + i), ...row)
      insert.run('tail', iso(now), 200, null, 'verified')
      await runDashboardAggregation(pgPool, { fullBackfill: true })
      repo.invalidateBillingCache()
      const direct = repo.billingStatsReadOnly({ now })
      planned.mock.resetCalls()
      const actual = await repo.billingStatsAsync({ now })
      assert.deepEqual(actual.accounts, direct.accounts)
      assert.equal(planned.mock.callCount(), 1)
      const { sql } = planned.mock.calls[0].result
      assert.match(sql, /AS recheck_outcomes/)
      assert.doesNotMatch(sql, /outcome_gaps AS/)
      assert.equal(JSON.stringify(actual).includes('recheck_outcomes'), false)
    }),
    { seed: 23016, numRuns: 18 },
  )
})

test('an uncertain hourly result is discarded as a unit and a failed full read never becomes a cached answer', async (t) => {
  const { db, pgPool, repo } = await ledger(t)
  await pgPool.query(
    `INSERT INTO usage_logs (id, created_at, account_id, vm_id, model, input_tokens,
      status, error_code, final_state, pricing_model) VALUES
    ('kept', $1, 'A', 'V', 'm', 10, 200, NULL, 'verified', 'fixture'),
    ('lost', $1, 'B', 'X', 'm', 2, NULL, 'ECONNRESET', NULL, 'fixture'),
    ('tail', $2, 'A', 'V', 'm', 3, 200, NULL, 'verified', 'fixture')`,
    [iso(now - 8 * hour), iso(now)],
  )
  await runDashboardAggregation(pgPool, { fullBackfill: true })
  db.exec("UPDATE usage_dashboard_hourly_accounts SET sla_errors = 0 WHERE account_id = 'B'")
  const query = pgPool.query.bind(pgPool)
  const calls = []
  const failure = new Error('test full read rejected')
  let fail = true
  t.mock.method(pgPool, 'query', async (sql, params) => {
    if (/AS recent_gaps/.test(sql)) {
      const state = await query(sql, params)
      assert.equal(state.rows[0].recent_gaps, fail)
      // Simulate a missing hint. The statement must still detect the gap.
      delete state.rows[0].recent_gaps
      return state
    }
    return query(sql, params)
  })
  const readHeavy = repo._readHeavyRowsAsync.bind(repo)
  t.mock.method(repo, '_readHeavyRowsAsync', async (pool, sql, params, opts) => {
    if (/AS recheck_outcomes/.test(sql)) {
      const probe = { rows: await readHeavy(pool, sql, params, opts) }
      assert.equal(probe.rows.length, 2)
      assert.equal(probe.rows.filter((r) => r.recheck_outcomes === true).length, fail ? 1 : 0)
      if (fail) for (const row of probe.rows) row.all_input_tokens = 9999
      calls.push('probe')
      return probe.rows
    }
    if (/outcome_gaps AS/.test(sql)) {
      calls.push('full')
      if (fail) throw failure
    }
    return readHeavy(pool, sql, params, opts)
  })
  await assert.rejects(repo.billingStatsAsync({}), (error) => error === failure)
  fail = false
  const bill = await repo.billingStatsAsync({})
  assert.deepEqual(calls, ['probe', 'full', 'full'])
  assert.equal(bill.total.requests, 3)
  assert.equal(bill.total.input_tokens, 15)
  assert.equal(bill.accounts.find((r) => r.account_id === 'B').errors, 1)
  repo.invalidateBillingCache()
  repo._preferFullRollupUntil = 0
  db.exec("UPDATE usage_dashboard_hourly_accounts SET sla_errors = 1 WHERE account_id = 'B'")
  const updated = await repo.billingStatsAsync({})
  assert.deepEqual(calls, ['probe', 'full', 'full', 'probe'])
  assert.equal(updated.accounts.find((r) => r.account_id === 'B').errors, 1)
})

test('one unknown group invalidates the entire optimistic rollup, even in the middle of a large result', async () => {
  const values = fc.constantFrom(false, true, undefined, null, 0, 'false')
  await fc.assert(
    fc.asyncProperty(fc.array(values, { maxLength: 100 }), fc.boolean(), async (flags, fullFirst) => {
      const repo = Object.create(UsageLogsRepo.prototype)
      const inputs = Object.freeze({ checkPreheader: fullFirst, sealedHourMs: now, windows: null })
      const probe = { sql: 'probe', params: [now] }
      const full = { sql: 'complete', params: [now + 1] }
      const partial = Object.freeze(flags.map((flag, i) => Object.freeze({ id: i, recheck_outcomes: flag })))
      const complete = Object.freeze([{ id: flags.length, value: 'complete' }])
      const calls = []
      const pool = {
        async query(sql, params) {
          calls.push(sql)
          assert.strictEqual(params, sql === 'complete' ? full.params : probe.params)
          return { rows: sql === 'complete' ? complete : partial }
        },
      }
      repo._billingRollupFromAccountAggQuery = (options) => {
        assert.deepEqual(options, { ...inputs, checkPreheader: true })
        return full
      }
      const result = await repo._readAccountRollup(pool, inputs, fullFirst ? full : probe)
      const retry = !fullFirst && flags.some((value) => value !== false)
      assert.strictEqual(result, fullFirst || retry ? complete : partial)
      assert.deepEqual(calls, fullFirst ? ['complete'] : retry ? ['probe', 'complete'] : ['probe'])
    }),
    {
      seed: 854491,
      numRuns: 120,
      examples: [
        [[false, true, false], false],
        [[false, 0], false],
        [[false, undefined], false],
        [[], false],
      ],
    },
  )
})

test('the first corrected read uses a single fresh result when a write lands between queries', async (t) => {
  const { pgPool, repo } = await ledger(t)
  const before = iso(now - 8 * hour)
  const insert = (id, created, status, code, tokens) =>
    pgPool.query(
      `INSERT INTO usage_logs
      (id, created_at, account_id, vm_id, model, input_tokens, status, error_code, pricing_model)
      VALUES ($1, $2, 'A', 'V', 'm', $3, $4, $5, 'fixture')`,
      [id, created, tokens, status, code],
    )
  await insert('gap', before, null, 'ECONNRESET', 3)
  await insert('old-tail', iso(now), 200, null, 5)
  await runDashboardAggregation(pgPool, { fullBackfill: true })
  await pgPool.query('UPDATE usage_dashboard_hourly_accounts SET sla_errors = 0')
  const query = pgPool.query.bind(pgPool)
  let writes = 0
  t.mock.method(pgPool, 'query', async (sql, params) => {
    const result = await query(sql, params)
    if (/AS recent_gaps/.test(sql)) result.rows[0].recent_gaps = false
    return result
  })
  const readHeavy = repo._readHeavyRowsAsync.bind(repo)
  t.mock.method(repo, '_readHeavyRowsAsync', async (pool, sql, params, opts) => {
    const result = { rows: await readHeavy(pool, sql, params, opts) }
    if (/AS recheck_outcomes/.test(sql)) {
      assert.equal(result.rows[0].recheck_outcomes, true)
      assert.equal(Number(result.rows[0].all_requests), 2)
      await insert('new-tail', iso(now + 1), 200, null, 7)
      writes++
    }
    return result.rows
  })
  const { total, accounts } = await repo.billingStatsAsync({ now })
  assert.equal(writes, 1)
  assert.equal(total.requests, 3)
  assert.equal(total.input_tokens, 15)
  assert.equal(accounts[0].errors, 1)
  assert.equal(accounts[0].window_7d_errors, 1)
})

test('health boundaries include the left edge, the final instant and offsets down to one microsecond', async (t) => {
  const { db, repo } = await ledger(t)
  const sqlite = createFrozenSqliteDatabase(':memory:')
  t.after(() => sqlite.close())
  const local = new UsageLogsRepo(sqlite)
  const inserts = [db, sqlite].map((handle) =>
    handle.prepare(`INSERT INTO usage_logs
    (id,created_at,status,model,account_id,vm_id,final_state,error_code) VALUES (?,?,?,'m','A','V',?,?)`),
  )
  const inputs = fc.tuple(
    fc.constantFrom(1, 2, 48, 84, 256, 257),
    fc.constantFrom(1, 30, 120),
    fc.constantFrom(1971, 2000, 2026, 2039, 2225),
    fc.integer({ min: 0, max: 999 }),
  )
  await fc.assert(
    fc.asyncProperty(inputs, fc.nat(300), async ([slots, slotMin, year, millis], value) => {
      for (const handle of [db, sqlite]) handle.exec('DELETE FROM usage_logs')
      const last = Date.UTC(year, 5, 15, 5, 26, 11, millis)
      const span = slotMin * 60_000
      const start = last - slots * span
      const expected = Array.from({ length: slots }, () => [0, 0])
      let seq = 0
      const add = (ms, micros, ok) => {
        const timestamp = micros ? iso(ms).slice(0, -1) + String(micros).padStart(3, '0') + 'Z' : iso(ms)
        seq++
        for (const insert of inserts)
          insert.run(String(seq), timestamp, ok ? 200 : null, ok ? 'verified' : 'transport_error', ok ? '' : null)
        if (ms < start || ms > last || (ms === last && micros > 0)) return
        const slot = Math.min(slots - 1, Math.floor((ms - start) / span))
        expected[slot][ok ? 0 : 1]++
      }
      const cut = start + (slots > 1 ? 1 + (value % (slots - 1)) : 0) * span
      add(start - 1, 0, true)
      add(start, 0, false)
      add(cut - 1, 999, false)
      add(cut, 0, true)
      add(cut, 1, false)
      add(last - 1, 999, false)
      add(last, 0, true)
      add(last, 1, false)
      add(last + 1, 0, false)
      for (const insert of inserts) insert.run('invalid', iso(cut).slice(0, -1) + 'badZ', 200, 'verified', null)
      const options = { now: last, slots, slotMin }
      const query = repo._healthBucketsGroupedQuery(options)
      assert.equal(query.sql.includes('width_bucket'), slots <= 256)
      const rows = await repo._readRowsAsync(query.sql, query.params)
      const fromPool = repo._formatHealthBuckets(rows, { ...options, start, slotMs: span })
      assert.deepEqual(fromPool.get('A\0V'), expected)
      assert.deepEqual(local.healthBuckets(options).get('A\0V'), expected)
      assert.deepEqual(repo.healthBuckets({ ...options, vmId: 'V' }).get('V'), expected)
    }),
    {
      seed: 534726,
      numRuns: 32,
      examples: [
        [[1, 1, 1971, 0], 0],
        [[48, 30, 2039, 31], 0],
        [[257, 1, 2026, 735], 25],
      ],
    },
  )
})

test('mid-hour pruning keeps the entire slot history and counts each lifetime receipt once', async (t) => {
  const { pgPool, repo } = await ledger(t)
  const head = now - 8 * 24 * hour
  for (const [id, stamp, units] of [['old', head, 1], ['kept', head + hour / 2, 2], ['tail', now, 4]]) {
    await pgPool.query(
      `INSERT INTO usage_logs
        (id, created_at, account_id, vm_id, usage_account_id, model, input_tokens, total_cost, pricing_model, status)
       VALUES ($1, $2, 'A', 'V', 'owner', 'm', $3, $4, 'fixture', 200)`,
      [id, iso(stamp), units, units / 8],
    )
  }
  await runDashboardAggregation(pgPool, { fullBackfill: true })
  const check = async () => {
    repo.invalidateBillingCache()
    for (const accountWindows of [null, [rule]]) {
      const bill = await repo.billingStatsAsync({ now, accountWindows })
      assert.deepEqual([bill.total.requests, bill.total.total_cost], [3, 7 / 8])
      assert.equal(bill.accounts.length, 1)
      assert.equal(bill.accounts[0].input_tokens, 7)
      assert.equal(bill.accounts[0].window_5h.input_tokens, 4)
      assert.deepEqual(bill.lifetime_accounts, [{ account_id: 'owner', total_cost: 7 / 8, total_tokens: 7 }])
    }
  }
  await check()
  const clean = await runRetentionCleanupAsync(pgPool, { usageCutoff: iso(head + hour / 4), now })
  assert.equal(clean.usage_logs, 1)
  await check()
  await runDashboardAggregation(pgPool, { fullBackfill: true })
  await check()
})

test('old gaps outside both recent samples are still repaired on the first read', async (t) => {
  const { db, repo, pgPool } = await ledger(t)
  const plan = t.mock.method(repo, '_billingRollupFromAccountAggQuery')
  const insert = db.prepare(`INSERT INTO usage_logs
    (id,created_at,account_id,vm_id,model,status,final_state,input_tokens,total_cost,pricing_model)
    VALUES (?,?,?,'V','m',?,?,10,0.125,'fixture')`)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 9, max: 24 }), fc.boolean(), async (recent, warm) => {
      // A full backfill now preserves buckets older than the first surviving log.
      db.exec('TRUNCATE usage_logs, usage_dashboard_hourly_accounts')
      insert.run('legacy', iso(now - (recent + 2) * hour), 'A', null, 'transport_error')
      for (let i = 1; i <= recent; i++) {
        insert.run(String(i), iso(now - i * hour), 'B', warm ? 200 : null, warm ? 'siwc-prewarm' : null)
      }
      insert.run('tail', iso(now), 'B', 200, 'verified')
      await runDashboardAggregation(pgPool, { fullBackfill: true })
      const changed = await pgPool.query(
        "UPDATE usage_dashboard_hourly_accounts SET sla_errors = 0 WHERE account_id = 'A'",
      )
      assert.equal(changed.rowCount, 1)
      const regular = await readDashboardRollupStateAsync(pgPool)
      assert.equal('recentGaps' in regular, false)
      const state = await readDashboardRollupStateAsync(pgPool, { billing: true })
      assert.equal(state.recentGaps, false)
      repo._preferFullRollupUntil = 0
      repo.invalidateBillingCache()
      plan.mock.resetCalls()
      const result = await repo.billingStatsAsync({ now })
      assert.equal(result.accounts.find((r) => r.account_id === 'A').errors, 1)
      assert.equal(result.accounts.find((r) => r.account_id === 'B').errors, 0)
      assert.equal(result.total.requests, recent + 2)
      assert.deepEqual(
        plan.mock.calls.map((c) => c.arguments[0].checkPreheader),
        [false, true],
      )
    }),
    {
      seed: 401833,
      numRuns: 10,
      examples: [
        [9, false],
        [12, true],
      ],
    },
  )
})

test('health aggregation preserves one independent SLA outcome per combination in both databases', async (t) => {
  const { pgPool, repo } = await ledger(t)
  const sqlite = createFrozenSqliteDatabase(':memory:')
  t.after(() => sqlite.close())
  const local = new UsageLogsRepo(sqlite)
  const statuses = [null, 0, 100, 200, 302, 399, 400, 401, 429, 499, 500, 503]
  const codes = [null, '', 'internal', 'ECONNRESET', ...SLA_OK_ERROR_CODES]
  const states = [null, '', 'verified', 'cancelled', 'siwc-prewarm', ...FAILED_REQUEST_STATES]
  const cases = statuses.flatMap((status) =>
    codes.flatMap((error_code) => states.map((final_state) => ({ status, error_code, final_state }))),
  )
  const put = sqlite.prepare(`INSERT INTO usage_logs (id,account_id,created_at,status,error_code,final_state)
    VALUES (?,?,?,?,?,?)`)
  const when = iso(now - 42000)
  const expected = new Map()
  cases.forEach((row, i) => {
    const id = 'row-' + i
    const { status, error_code, final_state } = row
    put.run(id, id, when, status, error_code, final_state)
    const exempt = status === 429 || SLA_OK_ERROR_CODES.has(error_code)
    const failed = isErrorRow(row)
    const ok = exempt || (status != null && status < 400 && !failed && final_state !== 'siwc-prewarm')
    if (ok || failed) expected.set(id, [Number(ok), Number(failed && !exempt)])
  })
  await pgPool.query(
    `INSERT INTO usage_logs (id,account_id,created_at,status,error_code,final_state)
    SELECT 'row-' || (n-1), 'row-' || (n-1), $1, status, code, state
    FROM unnest($2::int[], $3::text[], $4::text[]) WITH ORDINALITY AS data(status,code,state,n)`,
    [when, ...['status', 'error_code', 'final_state'].map((key) => cases.map((row) => row[key]))],
  )
  const options = { now, slots: 2, slotMin: 1 }
  const q = repo._healthBucketsGroupedQuery(options)
  const results = [
    local.healthBuckets(options),
    repo._formatHealthBuckets(await repo._readRowsAsync(q.sql, q.params), {
      now,
      slots: 2,
      slotMs: q.slotMs,
      start: q.start,
    }),
  ]
  for (const result of results) {
    assert.equal(result.size, expected.size)
    for (const [id, counts] of expected) assert.deepEqual(result.get(id + '\0'), [[0, 0], counts], id)
  }
})

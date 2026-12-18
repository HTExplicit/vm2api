/** Billing reports compared with the fixed 028 read path on an isolated PostgreSQL schema. */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { UsageLogsRepo as Patched } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { ReferenceBillingRepo as Original } from '../../../../test/fixtures/billing-stats-028-reference.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

const NOW = Date.parse('2026-10-26T12:00:00.000Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR
const iso = (ms) => new Date(ms).toISOString()

function row(id, overrides = {}) {
  return {
    id,
    request_id: id,
    created_at: iso(NOW - HOUR),
    log_mode: 'summary',
    method: 'POST',
    path: '/v1/responses',
    protocol: 'openai-responses',
    model: 'gpt-fixture',
    status: 200,
    account_id: 'A',
    vm_id: 'vm-a',
    input_tokens: 31,
    output_tokens: 17,
    cache_read_tokens: 11,
    cache_creation_tokens: 7,
    input_cost: 0.01010101,
    output_cost: 0.02020202,
    cache_read_cost: 0.0030303,
    cache_creation_cost: 0.0040404,
    total_cost: 0.03737373,
    pricing_model: 'fixture-priced',
    ...overrides,
  }
}

function boundaryRows(prefix, start, overrides = {}) {
  return [-1, 0, 1].map((offset) =>
    row(`${prefix}-${offset}`, {
      created_at: iso(start + offset),
      ...overrides,
    }),
  )
}

const windows = [
  {
    account_id: 'A',
    vm_id: 'vm-a',
    reset_5h: iso(NOW + 2 * HOUR),
    reset_7d: iso(NOW + 2 * DAY),
    reset_7d_oi: iso(NOW + DAY),
  },
]
const fiveStart = NOW - 3 * HOUR
const sevenStart = NOW - 5 * DAY
const fableStart = NOW - 6 * DAY
const findAccount = (result, account, vm = 'vm-a') =>
  result.accounts.find((item) => item.account_id === account && item.vm_id === vm)

const cases = [
  { name: 'empty rolling result', rows: [], accountWindows: null },
  { name: 'empty aligned result', rows: [], accountWindows: windows },
  {
    name: 'rolling 5h/7d and Shanghai day inclusive millisecond boundaries',
    rows: [
      ...boundaryRows('rolling-5h', NOW - 5 * HOUR),
      ...boundaryRows('rolling-7d', NOW - 7 * DAY),
      ...boundaryRows('shanghai-today', Date.parse('2026-10-25T16:00:00.000Z')),
      row('future-accepted', { created_at: iso(NOW + DAY) }),
    ],
    accountWindows: null,
    check(result) {
      assert.equal(result.window_5h.requests, 3)
      assert.equal(result.window_7d.requests, 9)
      assert.equal(result.today.requests, 6)
    },
  },
  {
    name: 'aligned 5h/7d/7d_oi inclusive millisecond boundaries',
    rows: [
      ...boundaryRows('aligned-5h', fiveStart),
      ...boundaryRows('aligned-7d', sevenStart),
      ...boundaryRows('aligned-fable', fableStart, { model: 'FaBlE-test' }),
    ],
    accountWindows: windows,
    check(result) {
      const a = findAccount(result, 'A')
      assert.equal(a.window_5h.requests, 2)
      assert.equal(a.window_7d.requests, 5)
      assert.equal(a.window_fable.requests, 2)
      assert.equal(a.window_5h_start, iso(fiveStart))
      assert.equal(a.window_7d_start, iso(sevenStart))
      assert.equal(a.window_fable.start, iso(fableStart))
    },
  },
  {
    name: 'elapsed reset starts new window at reset instant',
    rows: [
      ...boundaryRows('elapsed-5h', NOW - 2 * HOUR),
      ...boundaryRows('elapsed-7d', NOW - DAY),
      ...boundaryRows('elapsed-oi', NOW - 2 * DAY, { model: 'fable-test' }),
    ],
    accountWindows: [
      {
        account_id: 'A',
        vm_id: 'vm-a',
        reset_5h: iso(NOW - 2 * HOUR),
        reset_7d: iso(NOW - DAY),
        reset_7d_oi: iso(NOW - 2 * DAY),
      },
    ],
    check(result) {
      const a = findAccount(result, 'A')
      assert.equal(a.window_5h.requests, 2)
      assert.equal(a.window_7d.requests, 5)
      assert.equal(a.window_fable.requests, 2)
    },
  },
  {
    name: 'exact account+vm then account then vm window precedence; shared vm isolation',
    rows: [
      row('precise-A', { created_at: iso(NOW - 2 * HOUR) }),
      row('account-A', { vm_id: 'vm-b', created_at: iso(NOW - 2 * HOUR) }),
      row('account-B', { account_id: 'B', vm_id: 'shared', created_at: iso(NOW - 2 * HOUR) }),
      row('vm-C', { account_id: 'C', vm_id: 'shared', created_at: iso(NOW - 2 * HOUR) }),
      row('unmatched-E', { account_id: 'E', vm_id: 'vm-e', created_at: iso(NOW - 2 * HOUR) }),
    ],
    accountWindows: [
      { account_id: 'A', vm_id: 'vm-other', reset_5h: iso(NOW - HOUR) },
      { account_id: 'A', vm_id: 'vm-a', reset_5h: iso(NOW + HOUR) },
      { account_id: 'B', vm_id: 'vm-else', reset_5h: iso(NOW - HOUR) },
      { account_id: 'unrelated', vm_id: 'shared', reset_5h: iso(NOW + HOUR) },
    ],
    check(result) {
      assert.equal(findAccount(result, 'A').window_5h.requests, 1)
      assert.equal(findAccount(result, 'A', 'vm-b').window_5h.requests, 0)
      assert.equal(findAccount(result, 'B', 'shared').window_5h.requests, 0)
      assert.equal(findAccount(result, 'C', 'shared').window_5h.requests, 1)
      assert.equal(findAccount(result, 'E', 'vm-e').window_5h.requests, 1)
    },
  },
  {
    name: 'final_account_id takes priority and empty identities use existing fallback',
    rows: [
      row('final-priority-1', { account_id: 'old-A', final_account_id: 'final-Z' }),
      row('final-priority-2', { account_id: 'old-B', final_account_id: 'final-Z' }),
      row('empty-final', { account_id: 'fallback-A', final_account_id: '' }),
      row('empty-account', { account_id: '', final_account_id: '', vm_id: 'fallback-vm' }),
      row('null-account', { account_id: null, final_account_id: null, vm_id: null }),
      row('empty-vm-account', { account_id: '', final_account_id: '', vm_id: '' }),
    ],
    accountWindows: windows,
    check(result) {
      assert.equal(findAccount(result, 'final-Z').requests, 2)
      assert.equal(findAccount(result, 'fallback-A').requests, 1)
      assert.equal(findAccount(result, 'fallback-vm', 'fallback-vm').requests, 1)
      assert.equal(findAccount(result, '—', null).requests, 1)
      assert.equal(findAccount(result, '', null).requests, 1)
      assert.equal(
        result.accounts.some((a) => a.account_id === 'old-A'),
        false,
      )
    },
  },
  ...[null, windows].map((accountWindows) => ({
    name: `null and empty VM identify one PG billing slot (${accountWindows ? 'aligned' : 'rolling'})`,
    rows: [
      row('null-vm', { account_id: 'N', vm_id: null, total_cost: 0.1 }),
      row('empty-vm', { account_id: 'N', vm_id: '', total_cost: 0.2 }),
      row('other-account-null', { account_id: 'M', vm_id: null, total_cost: 0.3 }),
    ],
    accountWindows,
    check(result) {
      assert.equal(result.accounts.length, 2)
      assert.equal(findAccount(result, 'N', null).window_5h.requests, 2)
      assert.equal(findAccount(result, 'M', null).window_5h.requests, 1)
      assert.equal(result.window_5h.requests, 3)
    },
  })),
  {
    name: 'lifetime identities split independently while preserving the original billing slot',
    rows: [
      row('lifetime-first', { usage_account_id: 'openai:first', input_tokens: -10, total_cost: -0.5 }),
      row('lifetime-second', { usage_account_id: 'openai:second', input_tokens: 31, total_cost: 0.25 }),
      row('lifetime-second-again', { usage_account_id: 'openai:second', input_tokens: 2, total_cost: 0.125 }),
    ],
    accountWindows: windows,
    check(result) {
      assert.equal(result.accounts.length, 1)
      assert.equal(findAccount(result, 'A').requests, 3)
      assert.equal(findAccount(result, 'A').input_tokens, 23)
    },
  },
  {
    name: 'fable matching trims JS whitespace, folds case, and prefers nonempty upstream model',
    rows: [
      row('fable-model', { model: '  FaBlE-test  ', upstream_model: null }),
      row('fable-empty-upstream', { model: 'FABLE-test', upstream_model: '' }),
      row('fable-whitespace-upstream', { model: 'Fable-test', upstream_model: ' \t\r\n ' }),
      row('fable-nbsp-upstream', { model: 'Fable-test', upstream_model: '\u00a0\u2003\ufeff' }),
      row('fable-ignored-model', { model: 'Fable-test', upstream_model: ' CLAUDE-SONNET ' }),
      row('fable-upstream', { model: 'claude-sonnet', upstream_model: ' \t xFaBlEy \n' }),
      row('nonfable-model', { model: 'claude-sonnet', upstream_model: null }),
    ],
    accountWindows: windows,
    check(result) {
      assert.equal(findAccount(result, 'A').window_fable.requests, 5)
    },
  },
  {
    name: 'SLA success/error predicates include cancelled/auth/quota classifications',
    rows: [
      row('sla-success'),
      row('sla-error-code', { status: 200, error_code: 'upstream_error' }),
      row('sla-server-error', { status: 500, error_code: 'upstream_error' }),
      row('sla-429', { status: 429 }),
      row('sla-queue', { status: 529, error_code: 'pool_queue_timeout' }),
      row('sla-ingress', { status: 401, error_code: 'invalid_api_key' }),
      row('sla-cancel', { status: 499, error_code: 'client_cancelled' }),
      row('sla-credential', { status: 403, error_code: 'upstream_auth_error' }),
      row('sla-null-status', { status: null }),
    ],
    accountWindows: windows,
    check(result) {
      const a = findAccount(result, 'A')
      assert.equal(a.window_5h.success, 5)
      assert.equal(a.window_5h.errors, 3)
      assert.equal(a.window_7d.success, 5)
      assert.equal(a.window_7d.errors, 3)
    },
  },
  {
    name: 'unpriced counts require positive total tokens; individual negative tokens and costs clamp',
    rows: [
      row('unpriced-zero', {
        pricing_model: 'unpriced',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
      }),
      row('unpriced-positive', {
        pricing_model: 'unpriced',
        input_tokens: 1,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
      }),
      row('unpriced-negative-total', {
        pricing_model: 'unpriced',
        input_tokens: -7,
        output_tokens: 1,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        input_cost: -0.1,
        output_cost: -0.2,
        cache_read_cost: -0.3,
        cache_creation_cost: -0.4,
        total_cost: -1,
      }),
      row('unpriced-positive-mixed', {
        pricing_model: 'unpriced',
        input_tokens: -2,
        output_tokens: 5,
        cache_read_tokens: 1,
        cache_creation_tokens: 0,
      }),
    ],
    accountWindows: windows,
    check(result) {
      const a = findAccount(result, 'A')
      assert.equal(a.window_5h.unpriced, 2)
      assert.equal(a.window_5h.input_tokens, 1)
      assert.equal(a.window_5h.output_tokens, 6)
      assert.equal(a.window_5h.prompt_tokens, -7)
      assert.equal(a.window_5h.total_cost, 0.11212119)
    },
  },
  {
    name: 'historical account with no rows in current aligned windows',
    rows: [row('old-only', { created_at: iso(NOW - 20 * DAY) })],
    accountWindows: windows,
    check(result) {
      const a = findAccount(result, 'A')
      assert.equal(a.window_5h.requests, 0)
      assert.equal(a.window_7d.requests, 0)
      assert.equal(a.window_fable.requests, 0)
      assert.equal(Object.hasOwn(a.window_5h, 'prompt_tokens'), false)
    },
  },
  {
    name: 'eight decimal cost arithmetic matches per-row official rounding',
    rows: Array.from({ length: 96 }, (_, index) =>
      row(`precision-${index}`, {
        model: index % 2 ? 'fable-test' : 'gpt-fixture',
        input_cost: index % 2 ? 0.00000001 : 0.12345678,
        output_cost: 0.01000001,
        cache_read_cost: 0.00000003,
        cache_creation_cost: 0.00000007,
        total_cost: index % 2 ? 0.01000012 : 0.13345689,
      }),
    ),
    accountWindows: windows,
    check(result) {
      assert.equal(findAccount(result, 'A').window_5h.requests, 96)
      assert.equal(findAccount(result, 'A').window_5h.input_cost, 5.92592592)
    },
  },
  {
    name: 'missing/invalid resets fall back; numeric seconds and ms remain accepted',
    rows: [
      row('fallback-missing', { account_id: 'missing' }),
      row('fallback-invalid', { account_id: 'invalid' }),
      row('reset-seconds', { account_id: 'seconds' }),
      row('reset-ms', { account_id: 'milliseconds' }),
    ],
    accountWindows: [
      { account_id: 'missing', vm_id: 'vm-a' },
      { account_id: 'invalid', vm_id: 'vm-a', reset_5h: 'invalid', reset_7d: 'invalid', reset_7d_oi: 'invalid' },
      { account_id: 'seconds', vm_id: 'vm-a', reset_5h: (NOW + HOUR) / 1000, reset_7d: String((NOW + DAY) / 1000) },
      { account_id: 'milliseconds', vm_id: 'vm-a', reset_5h: NOW + HOUR, reset_7d: String(NOW + DAY) },
    ],
  },
]

let fixture
before(async () => {
  fixture = await openTestDatabase({ prefix: 'billing_028' })
  fixture.db.prepare('UPDATE schema_migrations SET applied_at = ?').run('2026-09-01T00:00:00.000Z')
  fixture.db
    .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value')
    .run('usage_logs_pruned_through', JSON.stringify('2026-09-15T00:00:00.000Z'))
})
after(async () => {
  await fixture?.close()
})

function insertRows(db, records) {
  for (const record of records) {
    const columns = Object.keys(record)
    db.prepare(`INSERT INTO usage_logs (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(
      ...columns.map((column) => record[column]),
    )
  }
}

function repos(t, records) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const { db, pgPool } = fixture
  db.exec('DELETE FROM usage_logs')
  insertRows(db, records)
  return { db, original: new Original(db), patched: new Patched(db, { pgPool }) }
}

function assertBillingStats(actual, expected, db, message) {
  const { lifetime_accounts, ...existing } = actual
  existing.accounts = existing.accounts.map(({ health_24h, ...account }) => account)
  // PG may sum doubles in a different order for equivalent GROUP BY plans.
  // Monetary fields have eight decimal places. Counts, timestamps and keys stay exact.
  const normalizeReport = (report) => {
    const normalized = JSON.parse(
      JSON.stringify(report, (key, value) =>
        typeof value === 'number' && (key === 'cost' || key.endsWith('_cost')) ? Number(value.toFixed(8)) : value,
      ),
    )
    for (let i = 1; i < normalized.accounts.length; i++) {
      assert.ok(normalized.accounts[i - 1].total_cost >= normalized.accounts[i].total_cost, 'descending cost')
    }
    // SQL specifies only descending cost. Resolve ties by identity for this comparison.
    normalized.accounts.sort(
      (a, b) =>
        b.total_cost - a.total_cost ||
        a.account_id.localeCompare(b.account_id) ||
        (a.vm_id || '').localeCompare(b.vm_id || ''),
    )
    return normalized
  }
  assert.deepStrictEqual(normalizeReport(existing), normalizeReport(expected), message)
  const lifetime = new Map(
    db
      .prepare('SELECT account_id, total_cost, total_tokens FROM account_lifetime_usage_archive')
      .all()
      .map((record) => [record.account_id, { ...record }]),
  )
  for (const record of db.prepare('SELECT * FROM usage_logs').all()) {
    const account = record.usage_account_id || record.final_account_id || record.account_id
    if (!account || (!record.usage_account_id && (account === record.vm_id || account === '—'))) continue
    const previous = lifetime.get(account) || { account_id: account, total_cost: 0, total_tokens: 0 }
    previous.total_cost += record.total_cost || 0
    previous.total_tokens +=
      (record.input_tokens || 0) +
      (record.output_tokens || 0) +
      (record.cache_read_tokens || 0) +
      (record.cache_creation_tokens || 0)
    lifetime.set(account, previous)
  }
  const normalize = (rows) =>
    rows
      .map((record) => ({ ...record, total_cost: Number(record.total_cost.toFixed(8)) }))
      .sort((left, right) => left.account_id.localeCompare(right.account_id))
  assert.deepStrictEqual(normalize(lifetime_accounts), normalize([...lifetime.values()]), `${message}: lifetime usage`)
}

const cacheScopes = [
  windows,
  [{ account_id: 'B', vm_id: 'vm-b', reset_5h: iso(NOW + HOUR) }],
  [{ account_id: 'A', vm_id: 'vm-a', reset_5h: iso(NOW + 3 * HOUR) }],
]
for (const example of cases) {
  test(example.name, (t) => {
    const { db, original, patched } = repos(t, example.rows)
    const options = { now: NOW, accountWindows: example.accountWindows }
    const expected = original.billingStats(options)
    example.check?.(expected)
    const actual = patched.billingStatsReadOnly(options)
    example.check?.(actual)
    assertBillingStats(actual, expected, db, example.name)
  })
}

function cachedLedger(t, records = [row('cache-A'), row('cache-B', { account_id: 'B', vm_id: 'vm-b' })]) {
  const { db, original, patched } = repos(t, records)
  const rollup = t.mock.method(patched, '_billingRollupQuery')
  const health = t.mock.method(patched, 'healthBuckets')
  const read = (scope, explicit = false, snapshotTime = Date.now()) => {
    const opts = { accountWindows: cacheScopes[scope] }
    const actual = patched.billingStatsReadOnly(explicit ? { ...opts, now: Date.now() } : opts)
    assertBillingStats(
      actual,
      original.billingStats({ ...opts, now: snapshotTime }),
      db,
      'cached versus reference at snapshot time',
    )
    return actual
  }
  return { db, patched, read, rollup, health }
}

test('another scope shares the health query; a repeated scope shares the complete bill', (t) => {
  const { read, rollup, health } = cachedLedger(t)
  const first = read(0)
  read(1)
  assert.strictEqual(read(0), first)
  assert.equal(rollup.mock.callCount(), 2)
  assert.equal(health.mock.callCount(), 1)
})

test('a later scope cannot extend the shared chart lifetime past ten seconds', (t) => {
  const { read, rollup, health } = cachedLedger(t)
  read(0)
  t.mock.timers.setTime(NOW + 9000)
  const second = read(1)
  t.mock.timers.setTime(NOW + 9999)
  assert.strictEqual(read(1, false, NOW + 9000), second)
  assert.equal(health.mock.callCount(), 1)
  t.mock.timers.setTime(NOW + 10000)
  assert.notStrictEqual(read(1), second)
  assert.equal(health.mock.callCount(), 2)
  assert.equal(rollup.mock.callCount(), 3)
})

for (const same of [true, false]) {
  test('Shanghai midnight updates today on ' + (same ? 'the same' : 'a new') + ' scope inside the TTL', (t) => {
    const midnight = Date.parse('2026-10-26T16:00:00.000Z')
    const { read, rollup } = cachedLedger(t, [
      row('day-before', { created_at: iso(midnight - 6000) }),
      row('day-after', { created_at: iso(midnight + 1000) }),
    ])
    t.mock.timers.setTime(midnight - 5000)
    assert.equal(read(0).today.requests, 2)
    t.mock.timers.setTime(midnight + 1000)
    const after = read(same ? 0 : 1)
    assert.equal(after.today_start, iso(midnight))
    assert.equal(after.today.requests, 1)
    assert.equal(rollup.mock.callCount(), 2)
  })
}

for (const warmed of [false, true]) {
  test('explicit time reads fresh data and preserves ' + (warmed ? 'warm' : 'empty') + ' caches', (t) => {
    const { db, patched, read, rollup, health } = cachedLedger(t)
    if (warmed) read(0)
    const entries = [...patched._billingStatsCache.entries()]
    insertRows(db, [row('added-after-snapshot')])
    for (const scope of [0, 1]) {
      assert.equal(read(scope, true).total.requests, 3)
      assert.deepEqual([...patched._billingStatsCache.entries()], entries)
    }
    assert.equal(rollup.mock.callCount(), warmed ? 3 : 2)
    assert.equal(health.mock.callCount(), warmed ? 3 : 2)
  })
}

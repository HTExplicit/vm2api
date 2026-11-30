import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  openDatabase,
  closeDatabase,
  getDb,
  isDbOpen,
  getDbPath,
  applyMigrations,
  resolveDbPath,
  vacuumInto,
  withTransaction,
} from '../../src/lib/db/database.mjs'

let tmp

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-db-test-'))
})

afterEach(() => {
  closeDatabase()
  fs.rmSync(tmp, { recursive: true, force: true })
  delete process.env.KIN_DB_PATH
})

test('openDatabase creates db, applies migrations, WAL enabled', () => {
  const db = openDatabase({ dataDir: tmp })
  assert.ok(isDbOpen())
  assert.equal(getDbPath(), path.join(tmp, 'kin.db'))
  const mode = db.prepare('PRAGMA journal_mode').get()
  assert.equal(String(Object.values(mode)[0]).toLowerCase(), 'wal')
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((r) => r.name)
  for (const t of [
    'settings',
    'api_keys',
    'accounts',
    'account_allocations',
    'sticky_sessions',
    'proxies',
    'vms',
    'usage_logs',
    'request_log_debug',
    'backup_records',
    'account_runtime',
    'request_attempts',
    'schema_migrations',
    'api_endpoints',
    'api_endpoint_keys',
    'api_endpoint_models',
    'users',
    'groups',
    'account_groups',
    'redeem_codes',
  ]) {
    assert.ok(tables.includes(t), `missing table ${t}`)
  }
  const keyCols = db
    .prepare('PRAGMA table_info(api_keys)')
    .all()
    .map((r) => r.name)
  assert.ok(keyCols.includes('category'), 'api_keys missing category')
})

test('migration 005 adds protocol usage alignment columns', () => {
  const db = openDatabase({ dataDir: tmp })
  const cols = (table) =>
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((r) => r.name)
  const reqCols = cols('usage_logs')
  for (const c of [
    'cache_creation_5m_tokens',
    'cache_creation_1h_tokens',
    'requested_model',
    'upstream_model',
    'model_mismatch',
    'first_token_ms',
    'stop_reason',
    'input_cost',
    'output_cost',
    'cache_read_cost',
    'cache_creation_cost',
    'total_cost',
    'pricing_model',
    'service_tier',
    'speed',
    'long_context',
  ])
    assert.ok(reqCols.includes(c), `usage_logs missing ${c}`)
  for (const c of ['cache_read_tokens', 'cache_creation_tokens']) {
    assert.ok(cols('accounts').includes(c), `accounts missing ${c}`)
    assert.ok(cols('api_keys').includes(c), `api_keys missing ${c}`)
  }
  // The accounts table is the source of truth for scheduling windows.
  const accCols = cols('accounts')
  for (const c of [
    'rate_limited_at',
    'rate_limit_reset_at',
    'overload_until',
    'session_window_start',
    'session_window_end',
    'session_window_status',
    'schedulable',
    'priority',
  ])
    assert.ok(accCols.includes(c), `accounts missing ${c}`)
})

test('pre-005 database upgrades in place and keeps old rows readable', () => {
  // Build a DB with migrations 001–004 only, insert a legacy row, then upgrade.
  const migSrc = path.resolve('src/lib/db/migrations')
  const oldDir = path.join(tmp, 'old-migs')
  fs.mkdirSync(oldDir, { recursive: true })
  for (const f of fs.readdirSync(migSrc)) {
    if (f < '005') fs.copyFileSync(path.join(migSrc, f), path.join(oldDir, f))
  }
  const dbPath = path.join(tmp, 'upgrade.db')
  const legacy = new DatabaseSync(dbPath)
  applyMigrations(legacy, { migrationsDir: oldDir })
  legacy
    .prepare(`
    INSERT INTO request_logs (id, request_id, ts, protocol, model, status, input_tokens, output_tokens)
    VALUES ('log_old', 'rid_old', ?, 'anthropic.messages', 'claude-sonnet-5', 200, 7, 2)
  `)
    .run(new Date().toISOString())
  legacy.close()

  process.env.KIN_DB_PATH = dbPath
  const db = openDatabase({ dbPath })
  const row = db.prepare('SELECT * FROM usage_logs WHERE request_id = ?').get('rid_old')
  assert.equal(row.input_tokens, 7)
  // migration 017 normalizes NULL token counters to 0
  assert.equal(row.cache_creation_5m_tokens, 0)
  assert.equal(row.stop_reason, null)
  // new rows can use the new columns
  db.prepare(`
    INSERT INTO usage_logs (id, request_id, created_at, protocol, model, status, upstream_model, stop_reason, first_token_ms)
    VALUES ('log_new', 'rid_new', ?, 'anthropic.messages', 'claude-sonnet-5', 200, 'claude-sonnet-5', 'end_turn', 21)
  `).run(new Date().toISOString())
  assert.equal(
    db.prepare('SELECT stop_reason FROM usage_logs WHERE request_id = ?').get('rid_new').stop_reason,
    'end_turn',
  )
})

test('migration 053 adds unknown observed models without rewriting historical model or billing fields', () => {
  const migrations = path.resolve('src/lib/db/migrations')
  const oldDir = path.join(tmp, 'pre-053')
  fs.mkdirSync(oldDir)
  for (const file of fs.readdirSync(migrations)) {
    if (file < '053') fs.copyFileSync(path.join(migrations, file), path.join(oldDir, file))
  }
  const db = new DatabaseSync(path.join(tmp, 'models053.db'))
  try {
    applyMigrations(db, { migrationsDir: oldDir })
    db.exec(`
      INSERT INTO usage_logs (
        id, request_id, created_at, model, requested_model, upstream_model, model_mismatch,
        input_tokens, output_tokens, pricing_model, input_cost, output_cost, total_cost, actual_cost,
        source_account_id, source_vm_id, source_email
      ) VALUES (
        'log-legacy', 'req-legacy', '2026-11-01T00:00:00Z', 'request-A', 'request-A', 'legacy-B', 1,
        10, 5, 'legacy-price', 0.001, 0.002, 0.003, 0.006,
        'source-account', 'source-vm', 'source@example.test'
      );
    `)
    const before = { ...db.prepare('SELECT * FROM usage_logs WHERE id = ?').get('log-legacy') }
    applyMigrations(db, { migrationsDir: migrations })
    const {
      sent_model,
      upstream_response_model,
      failure_diagnostics_json,
      usage_account_id,
      upstream_status,
      upstream_400_message,
      upstream_type,
      error_details,
      advisor_usage,
      advisor_cost,
      completed_billing_tier,
      siwc_allowance_multiplier,
      cache_write_12h_tokens,
      ...after
    } = db.prepare('SELECT * FROM usage_logs WHERE id = ?').get('log-legacy')
    assert.equal(failure_diagnostics_json, null)
    assert.equal(usage_account_id, null)
    assert.equal(sent_model, null)
    assert.equal(upstream_response_model, null)
    for (const field of [upstream_type, error_details, advisor_usage, advisor_cost, completed_billing_tier, siwc_allowance_multiplier, cache_write_12h_tokens]) assert.equal(field, null)
    assert.deepEqual(after, before)
    assert.deepEqual(applyMigrations(db, { migrationsDir: migrations }), [])
  } finally {
    db.close()
  }
})

test('openDatabase is idempotent singleton; getDb throws when closed', () => {
  const a = openDatabase({ dataDir: tmp })
  const b = openDatabase({ dataDir: path.join(tmp, 'other') })
  assert.equal(a, b)
  closeDatabase()
  assert.throws(() => getDb(), /not opened/)
})

test('migrations are idempotent across reopen', () => {
  openDatabase({ dataDir: tmp })
  closeDatabase()
  const db = openDatabase({ dataDir: tmp })
  const rows = db.prepare('SELECT version FROM schema_migrations').all()
  assert.equal(rows.length, new Set(rows.map((r) => r.version)).size)
})

test('migration 059 onward preserves the published 9102 ledger, browser state and diagnostics', () => {
  const migrations = path.resolve('src/lib/db/migrations')
  const oldDir = path.join(tmp, 'published-9102')
  fs.mkdirSync(oldDir)
  for (const file of fs.readdirSync(migrations)) {
    if (file.endsWith('.sql') && file < '059') fs.copyFileSync(path.join(migrations, file), path.join(oldDir, file))
  }
  const dbPath = path.join(tmp, 'upgrade-9102.db')
  let db = new DatabaseSync(dbPath)
  try {
    applyMigrations(db, { migrationsDir: oldDir })
    db.exec(`
      INSERT INTO users (id, email, username, password_hash) VALUES ('kept-user', 'kept@example.test', 'kept-user', 'kept-hash');
      INSERT INTO api_keys (id, key, key_hash, quota_used) VALUES ('kept-key', 'kept-secret', 'kept-key-hash', 7);
      INSERT INTO accounts (id, vm_id, credentials, schedulable) VALUES ('kept-account', 'kept-slot', '{"refresh":"kept"}', 0);
      INSERT INTO vms (id, status, vm_json, access_token, refresh_token, schedulable)
        VALUES ('kept-slot', 'stopped', '{"id":"kept-slot","schedule_off":true}', 'kept-access', 'kept-refresh', 0);
      INSERT INTO slot_browser_profiles (vm_id, fingerprint_json, storage_state_enc, billing_session_enc, created_at, updated_at)
        VALUES ('kept-slot', 'kept-fingerprint', 'kept-storage', 'kept-billing', 'created', 'updated');
      INSERT INTO openai_api_accounts (account_id, fingerprint_json, storage_state_enc, created_at, updated_at)
        VALUES ('kept-account', 'kept-platform-fingerprint', 'kept-platform-storage', 'created', 'updated');
      INSERT INTO usage_logs (id, request_id, created_at, status, error_code, input_tokens, output_tokens, total_cost, failure_diagnostics_json)
        VALUES ('kept-log', 'kept-request', 'before', 502, 'ECONNRESET', 12, 4, 0.03, '{"phase":"stream","kernelRunId":"kept-run"}');
      UPDATE settings SET value = 'true' WHERE key = 'account_browser_shard_migrated';
    `)
    const preservedTables = [
      'users',
      'api_keys',
      'accounts',
      'vms',
      'slot_browser_profiles',
      'openai_api_accounts',
      'settings',
    ]
    const before = Object.fromEntries(
      preservedTables.map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]),
    )
    const beforeLogs = db.prepare('SELECT * FROM usage_logs').all()
    const ledger = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
    const oldColumns = db
      .prepare('PRAGMA table_info(usage_logs)')
      .all()
      .map((row) => row.name)
    assert.deepEqual(applyMigrations(db, { migrationsDir: migrations }), [
      '059_account_lifetime_usage.sql',
      '060_crag_shop_orders.sql',
      '061_crag_shop_commerce.sql',
      '062_crag_shop_activation.sql',
      '063_api_key_endpoint.sql',
      '064_risk_audit_bans.sql',
      '065_crag_shop_order_dispatch.sql',
      '066_refusal_session_blocks.sql',
      '067_crag_shop_order_closed.sql',
      '068_api_endpoint_body_policy.sql',
      '069_proxy_dns_disable_svcb_https.sql',
      '070_crag_shop_redemption.sql',
      '071_crag_shop_device_host.sql',
      '072_crag_shop_activation_error.sql',
      '073_multi_tier_key_permissions.sql',
      '074_log_error_details_and_hop_correlation.sql',
      '075_usage_logs_advisor_billing.sql',
      '076_scheduler_center.sql',
      '077_scheduler_pool_prompt_default.sql',
      '078_api_endpoint_body_policy_backfill.sql',
      '079_openai_session_queue_timeout.sql',
      '080_siwc_completed_billing_tier.sql',
      '081_siwc_allowance_pricing.sql',
    ])
    assert.deepEqual(db.prepare("SELECT * FROM schema_migrations WHERE version < '059' ORDER BY version").all(), ledger)
    for (const table of preservedTables)
      assert.deepEqual(
        db.prepare(`SELECT ${Object.keys(before[table][0] || {}).join(', ') || '*'} FROM ${table}`).all(),
        before[table],
      )
    assert.deepEqual(db.prepare(`SELECT ${oldColumns.join(', ')} FROM usage_logs`).all(), beforeLogs)
    assert.equal(
      db.prepare("SELECT usage_account_id FROM usage_logs WHERE id = 'kept-log'").get().usage_account_id,
      null,
    )
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM account_lifetime_usage_archive').get().count, 0)
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
    const completeLedger = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
    db.close()
    db = new DatabaseSync(dbPath)
    assert.deepEqual(applyMigrations(db, { migrationsDir: migrations }), [])
    assert.deepEqual(db.prepare('SELECT * FROM schema_migrations ORDER BY version').all(), completeLedger)
    for (const table of preservedTables)
      assert.deepEqual(
        db.prepare(`SELECT ${Object.keys(before[table][0] || {}).join(', ') || '*'} FROM ${table}`).all(),
        before[table],
      )
    assert.deepEqual(db.prepare(`SELECT ${oldColumns.join(', ')} FROM usage_logs`).all(), beforeLogs)
  } finally {
    db.close()
  }
})

test('migration 037 normalizes OpenAI input including NULL route fields; SUM(prompt) holds', () => {
  const migSrc = path.resolve('src/lib/db/migrations')
  const oldDir = path.join(tmp, 'pre-037')
  fs.mkdirSync(oldDir, { recursive: true })
  for (const f of fs.readdirSync(migSrc)) {
    if (f < '037') fs.copyFileSync(path.join(migSrc, f), path.join(oldDir, f))
  }
  const dbPath = path.join(tmp, 'bill037.db')
  const db = new DatabaseSync(dbPath)
  applyMigrations(db, { migrationsDir: oldDir })

  const cacheModel = `LOWER(TRIM(COALESCE(
    NULLIF(NULLIF(pricing_model, ''), 'unpriced'), NULLIF(upstream_model, ''),
    NULLIF(model, ''), requested_model, ''
  )))`
  const openaiIds = [
    'gpt-6-astra',
    'gpt-6.1-sol',
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    'gpt-5.6',
    'gpt-5.5-pro',
    'gpt-5.5',
    'gpt-5.4-mini',
    'gpt-5.4-nano',
    'gpt-5.4-pro',
    'gpt-5.4',
    'gpt-5.3-codex',
    'gpt-5.2-pro',
    'gpt-5.2',
    'gpt-5.1',
    'gpt-5-mini',
    'gpt-5-nano',
    'gpt-5-pro',
    'gpt-5',
    'gpt-4.1-mini',
    'gpt-4.1-nano',
    'gpt-4.1',
    'gpt-4o-2024-05-13',
    'gpt-4o-mini',
    'gpt-4o',
    'o1-pro',
    'o1',
    'o3-pro',
    'o3-mini',
    'o3',
    'o4-mini',
    'gpt-4-turbo',
    'gpt-4',
    'gpt-3.5-turbo-instruct',
    'gpt-3.5-turbo-1106',
    'gpt-3.5-turbo',
    'gpt-5.1-codex-mini',
    'gpt-5.3-chat-latest',
    'gpt-5.6-cyber',
    'gpt-5.5-cyber',
    'chat-latest',
    'gpt-5-codex',
    'gpt-5.1-codex',
    'gpt-5.1-codex-max',
    'gpt-5-chat-latest',
    'gpt-5.1-chat-latest',
    'gpt-5.2-codex',
    'gpt-5.2-chat-latest',
  ]
    .map((id) => `'${id}'`)
    .join(', ')
  const oldPrompt = `CASE
    WHEN via = 'api-kernel' AND protocol = 'anthropic.messages' AND stream = 0
    THEN IFNULL(input_tokens, 0) + IFNULL(cache_read_tokens, 0) + IFNULL(cache_creation_tokens, 0)
    WHEN via LIKE 'codex-%'
      OR (${cacheModel} LIKE 'gpt%' AND ${cacheModel} NOT LIKE 'gpt-image%')
      OR ${cacheModel} LIKE 'codex-%'
      OR ${cacheModel} IN (${openaiIds})
    THEN IFNULL(input_tokens, 0)
    ELSE IFNULL(input_tokens, 0) + IFNULL(cache_read_tokens, 0) + IFNULL(cache_creation_tokens, 0)
  END`
  const newPrompt = 'IFNULL(input_tokens, 0) + IFNULL(cache_read_tokens, 0) + IFNULL(cache_creation_tokens, 0)'

  const ins = db.prepare(`
    INSERT INTO usage_logs (
      id, request_id, created_at, model, protocol, stream, via,
      input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, upstream_model
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const at = '2026-09-01T00:00:00.000Z'
  ins.run('n-via', 'r-via', at, 'gpt-5.4', 'anthropic.messages', 0, null, 100, 80, 0, 2, null)
  ins.run('n-proto', 'r-proto', at, 'gpt-5.4', null, 0, 'go-worker-pool', 100, 80, 0, 2, null)
  ins.run('n-stream', 'r-stream', at, 'gpt-5.4', 'anthropic.messages', null, 'go-worker-pool', 100, 80, 0, 2, null)
  ins.run('n-all', 'r-all', at, 'gpt-5.4', null, null, null, 100, 80, 0, 2, null)
  ins.run('keep-api', 'r-api', at, 'gpt-5.4', 'anthropic.messages', 0, 'api-kernel', 20, 80, 0, 2, 'gpt-5.4')
  ins.run('keep-claude', 'r-claude', at, 'claude-sonnet-5', 'anthropic.messages', 0, null, 20, 80, 0, 2, null)
  ins.run('codex', 'r-codex', at, 'gpt-5.4', 'openai.responses', 1, 'codex-kernel', 100000, 80000, 0, 2000, null)

  const before = db.prepare(`SELECT SUM(${oldPrompt}) AS n FROM usage_logs`).get().n
  applyMigrations(db, { migrationsDir: migSrc })
  const after = db.prepare(`SELECT SUM(${newPrompt}) AS n FROM usage_logs`).get().n
  assert.equal(after, before)

  const cols = db
    .prepare('PRAGMA table_info(usage_logs)')
    .all()
    .map((r) => r.name)
  for (const c of ['web_search_requests', 'web_search_cost', 'price_source', 'price_version']) {
    assert.ok(cols.includes(c), `missing ${c}`)
  }

  const get = (id) => db.prepare('SELECT input_tokens, cache_read_tokens FROM usage_logs WHERE id = ?').get(id)
  assert.equal(get('n-via').input_tokens, 20)
  assert.equal(get('n-proto').input_tokens, 20)
  assert.equal(get('n-stream').input_tokens, 20)
  assert.equal(get('n-all').input_tokens, 20)
  assert.equal(get('keep-api').input_tokens, 20)
  assert.equal(get('keep-claude').input_tokens, 20)
  assert.equal(get('codex').input_tokens, 20000)
  // Earlier prunes were never recorded; existing rows only vouch for history from the oldest one.
  const pruned = db.prepare("SELECT value FROM settings WHERE key = 'usage_logs_pruned_through'").get()
  assert.equal(JSON.parse(pruned.value), at)
  db.close()
})

test('checksum mismatch on applied migration throws', () => {
  const migDir = path.join(tmp, 'migs')
  fs.mkdirSync(migDir, { recursive: true })
  fs.writeFileSync(path.join(migDir, '001_a.sql'), 'CREATE TABLE t1 (a TEXT);')
  const db = new DatabaseSync(path.join(tmp, 'x.db'))
  applyMigrations(db, { migrationsDir: migDir })
  fs.writeFileSync(path.join(migDir, '001_a.sql'), 'CREATE TABLE t1 (a TEXT, b TEXT);')
  assert.throws(() => applyMigrations(db, { migrationsDir: migDir }), /checksum mismatch/)
  db.close()
})

test('CRLF-applied checksum of the same SQL is accepted and rewritten', () => {
  const migDir = path.join(tmp, 'migs')
  fs.mkdirSync(migDir, { recursive: true })
  const lf = 'CREATE TABLE t1 (a TEXT);\n'
  const crlf = lf.replace(/\n/g, '\r\n')
  fs.writeFileSync(path.join(migDir, '001_a.sql'), lf)
  const db = new DatabaseSync(path.join(tmp, 'x.db'))
  applyMigrations(db, { migrationsDir: migDir })
  const crlfHash = crypto.createHash('sha256').update(crlf).digest('hex')
  db.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = ?').run(crlfHash, '001')
  assert.doesNotThrow(() => applyMigrations(db, { migrationsDir: migDir }))
  const stored = db.prepare('SELECT checksum FROM schema_migrations WHERE version = ?').get('001').checksum
  assert.notEqual(stored, crlfHash)
  assert.equal(stored.length, 64)
  db.close()
})

test('new migration files apply in order and record checksums', () => {
  const migDir = path.join(tmp, 'migs')
  fs.mkdirSync(migDir, { recursive: true })
  fs.writeFileSync(path.join(migDir, '001_a.sql'), 'CREATE TABLE t1 (a TEXT);')
  const db = new DatabaseSync(path.join(tmp, 'x.db'))
  let applied = applyMigrations(db, { migrationsDir: migDir })
  assert.deepEqual(applied, ['001_a.sql'])
  fs.writeFileSync(path.join(migDir, '002_b.sql'), 'ALTER TABLE t1 ADD COLUMN b TEXT;')
  applied = applyMigrations(db, { migrationsDir: migDir })
  assert.deepEqual(applied, ['002_b.sql'])
  const rows = db.prepare('SELECT version, checksum FROM schema_migrations ORDER BY version').all()
  assert.equal(rows.length, 2)
  assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.checksum)))
  db.close()
})

test('failed migration rolls back and is not recorded', () => {
  const migDir = path.join(tmp, 'migs')
  fs.mkdirSync(migDir, { recursive: true })
  fs.writeFileSync(path.join(migDir, '001_bad.sql'), 'CREATE TABLE ok1 (a TEXT); THIS IS NOT SQL;')
  const db = new DatabaseSync(path.join(tmp, 'x.db'))
  assert.throws(() => applyMigrations(db, { migrationsDir: migDir }), /001_bad\.sql failed/)
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((r) => r.name)
  assert.ok(!tables.includes('ok1'), 'rollback should drop partial table')
  assert.equal(db.prepare('SELECT COUNT(*) c FROM schema_migrations').get().c, 0)
  db.close()
})

test('KIN_DB_PATH env overrides path', () => {
  const custom = path.join(tmp, 'custom', 'my.db')
  process.env.KIN_DB_PATH = custom
  assert.equal(resolveDbPath({ dataDir: tmp }), custom)
  openDatabase({ dataDir: tmp })
  assert.equal(getDbPath(), custom)
  assert.ok(fs.existsSync(custom))
})

test('vacuumInto produces a consistent snapshot', () => {
  const db = openDatabase({ dataDir: tmp })
  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(
    'k1',
    '"v1"',
    new Date().toISOString(),
  )
  const dest = path.join(tmp, 'backup', 'snap.db')
  vacuumInto(db, dest)
  const snap = new DatabaseSync(dest)
  const row = snap.prepare('SELECT value FROM settings WHERE key = ?').get('k1')
  assert.equal(row.value, '"v1"')
  snap.close()
})

test('withTransaction commits and rolls back', () => {
  const db = openDatabase({ dataDir: tmp })
  withTransaction(db, () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('a', '1')").run()
  })
  assert.ok(db.prepare("SELECT * FROM settings WHERE key='a'").get())
  assert.throws(
    () =>
      withTransaction(db, () => {
        db.prepare("INSERT INTO settings (key, value) VALUES ('b', '2')").run()
        throw new Error('boom')
      }),
    /boom/,
  )
  assert.equal(db.prepare("SELECT * FROM settings WHERE key='b'").get(), undefined)
})

test('withTransaction only runs inline for a real outer transaction', () => {
  const db = openDatabase({ dataDir: tmp })
  db.exec('BEGIN')
  withTransaction(db, () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('nested', '1')").run()
  })
  assert.equal(db.isTransaction, true)
  db.exec('ROLLBACK')
  assert.equal(db.prepare("SELECT * FROM settings WHERE key='nested'").get(), undefined)

  const closed = new DatabaseSync(':memory:')
  closed.close()
  let called = false
  assert.throws(
    () =>
      withTransaction(closed, () => {
        called = true
      }),
    /not open|closed/i,
  )
  assert.equal(called, false)
})

test('migrations 054 and 055 preserve a published fork 054 database and do not replay on reopen', () => {
  const src = path.resolve('src/lib/db/migrations')
  const oldDir = path.join(tmp, 'before055')
  fs.mkdirSync(oldDir)
  for (const file of fs.readdirSync(src)) {
    if (file.endsWith('.sql') && file < '054') fs.copyFileSync(path.join(src, file), path.join(oldDir, file))
  }
  fs.copyFileSync(
    path.join(src, '055_api_endpoint_risk_review.sql'),
    path.join(oldDir, '054_api_endpoint_risk_review.sql'),
  )
  const dbPath = path.join(tmp, 'risk054.db')
  let db = new DatabaseSync(dbPath)
  try {
    applyMigrations(db, { migrationsDir: oldDir })
    assert.equal(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version, '054')
    db.prepare(`INSERT INTO api_endpoints (id, name, base_url, created_at, updated_at)
      VALUES ('legacy', 'Legacy', 'https://api.anthropic.com', '2026-11-01', '2026-11-01')`).run()
    const { risk_review_enabled: beforeRisk, ...before } = db
      .prepare('SELECT * FROM api_endpoints WHERE id = ?')
      .get('legacy')
    assert.equal(beforeRisk, 0)
    const legacyMigration = db.prepare("SELECT checksum, applied_at FROM schema_migrations WHERE version = '054'").get()
    assert.deepEqual(applyMigrations(db, { migrationsDir: src }), [
      '054_api_keys_allowed_models.sql',
      '056_cloakbrowser_web_sessions.sql',
      '057_shardbrowser_web_sessions.sql',
      '058_usage_logs_failure_diagnostics.sql',
      '059_account_lifetime_usage.sql',
      '060_crag_shop_orders.sql',
      '061_crag_shop_commerce.sql',
      '062_crag_shop_activation.sql',
      '063_api_key_endpoint.sql',
      '064_risk_audit_bans.sql',
      '065_crag_shop_order_dispatch.sql',
      '066_refusal_session_blocks.sql',
      '067_crag_shop_order_closed.sql',
      '068_api_endpoint_body_policy.sql',
      '069_proxy_dns_disable_svcb_https.sql',
      '070_crag_shop_redemption.sql',
      '071_crag_shop_device_host.sql',
      '072_crag_shop_activation_error.sql',
      '073_multi_tier_key_permissions.sql',
      '074_log_error_details_and_hop_correlation.sql',
      '075_usage_logs_advisor_billing.sql',
      '076_scheduler_center.sql',
      '077_scheduler_pool_prompt_default.sql',
      '078_api_endpoint_body_policy_backfill.sql',
      '079_openai_session_queue_timeout.sql',
      '080_siwc_completed_billing_tier.sql',
      '081_siwc_allowance_pricing.sql',
    ])
    const { risk_review_enabled, body_policy, owner_user_id, ...after } = db
      .prepare('SELECT * FROM api_endpoints WHERE id = ?')
      .get('legacy')
    assert.equal(risk_review_enabled, 0)
    assert.equal(body_policy, 'caller')
    assert.equal(owner_user_id, null)
    assert.deepEqual(after, before)
    assert.throws(() => db.prepare('UPDATE api_endpoints SET risk_review_enabled = 2').run(), /CHECK/)
    assert.throws(() => db.prepare('UPDATE api_endpoints SET risk_review_enabled = NULL').run(), /NOT NULL/)
    assert.equal(
      db.prepare("SELECT name FROM schema_migrations WHERE version = '054'").get().name,
      '054_api_keys_allowed_models.sql',
    )
    assert.equal(
      db.prepare("SELECT name FROM schema_migrations WHERE version = '055'").get().name,
      '055_api_endpoint_risk_review.sql',
    )
    assert.deepEqual(
      db.prepare("SELECT checksum, applied_at FROM schema_migrations WHERE version = '055'").get(),
      legacyMigration,
    )
    db.prepare('UPDATE api_endpoints SET risk_review_enabled = 1 WHERE id = ?').run('legacy')
    db.close()
    db = new DatabaseSync(dbPath)
    assert.deepEqual(applyMigrations(db, { migrationsDir: src }), [])
    assert.equal(
      db.prepare('SELECT risk_review_enabled FROM api_endpoints WHERE id = ?').get('legacy').risk_review_enabled,
      1,
    )
  } finally {
    db.close()
  }
})

test('migration 054 gives existing API keys an empty model allowlist (no limit)', () => {
  const src = path.resolve('src/lib/db/migrations')
  const oldDir = path.join(tmp, 'before054')
  fs.mkdirSync(oldDir)
  for (const file of fs.readdirSync(src)) {
    if (file.endsWith('.sql') && file < '054') fs.copyFileSync(path.join(src, file), path.join(oldDir, file))
  }
  const db = new DatabaseSync(':memory:')
  try {
    applyMigrations(db, { migrationsDir: oldDir })
    db.prepare(
      `INSERT INTO api_keys (id, name, key, created_at) VALUES ('legacy', 'Legacy', 'hmac:x', '2026-11-01')`,
    ).run()
    applyMigrations(db, { migrationsDir: src })
    assert.equal(db.prepare('SELECT allowed_models FROM api_keys WHERE id = ?').get('legacy').allowed_models, '[]')
    assert.throws(() => db.prepare('UPDATE api_keys SET allowed_models = NULL').run(), /NOT NULL/)
    assert.doesNotThrow(() => applyMigrations(db, { migrationsDir: src }))
  } finally {
    db.close()
  }
})

test('migration 042 adds image generation columns; old rows and prompt totals stay the same', () => {
  const src = path.join(process.cwd(), 'src/lib/db/migrations')
  const migSrc = path.join(tmp, 'mig042')
  fs.mkdirSync(migSrc, { recursive: true })
  for (const f of fs.readdirSync(src)) {
    if (f.endsWith('.sql') && f < '042') fs.copyFileSync(path.join(src, f), path.join(migSrc, f))
  }
  const db = new DatabaseSync(path.join(tmp, 'mig042.db'))
  applyMigrations(db, { migrationsDir: migSrc })
  db.prepare(`
    INSERT INTO usage_logs (id, request_id, created_at, model, input_tokens, cache_read_tokens, output_tokens, total_cost)
    VALUES ('old', 'r-old', '2026-10-01T00:00:00.000Z', 'gpt-6-luna', 100, 20, 5, 0.5)
  `).run()
  const prompt =
    'SELECT SUM(IFNULL(input_tokens, 0) + IFNULL(cache_read_tokens, 0) + IFNULL(cache_creation_tokens, 0)) AS n FROM usage_logs'
  const before = db.prepare(prompt).get().n
  fs.copyFileSync(
    path.join(src, '042_usage_logs_image_generation.sql'),
    path.join(migSrc, '042_usage_logs_image_generation.sql'),
  )
  applyMigrations(db, { migrationsDir: migSrc })
  assert.equal(db.prepare(prompt).get().n, before)
  const row = db
    .prepare(
      'SELECT image_model, image_usage, image_input_tokens, image_output_tokens, image_cost, total_cost FROM usage_logs WHERE id = ?',
    )
    .get('old')
  assert.deepEqual(
    { ...row },
    {
      image_model: null,
      image_usage: null,
      image_input_tokens: 0,
      image_output_tokens: 0,
      image_cost: null,
      total_cost: 0.5,
    },
  )
  db.close()
})

test('migration 072 upgrades pre-072 crag_shop_orders in place with NULL activation failure columns and idempotent checksums', () => {
  const src = path.resolve('src/lib/db/migrations')
  const oldDir = path.join(tmp, 'before072')
  fs.mkdirSync(oldDir)
  for (const file of fs.readdirSync(src)) {
    if (file.endsWith('.sql') && file < '072') fs.copyFileSync(path.join(src, file), path.join(oldDir, file))
  }
  const db = new DatabaseSync(':memory:')
  try {
    applyMigrations(db, { migrationsDir: oldDir })
    db.prepare(`INSERT INTO crag_shop_orders
      (order_id, owner, request_id, sku, payment_method, reserved_at, status, created_at, term, amount_minor, slot_limit,
       activation_vm_id, activation_fingerprint)
      VALUES ('legacy-pinned', 'panel:admin', 'req-072', 'quarter', 'alipay', 1, 'fulfilled', 1, '3m', 59900, 10,
              'vm-1', ?)`).run('a'.repeat(64))
    const applied = applyMigrations(db, { migrationsDir: src })
    assert.deepEqual(applied, [
      '072_crag_shop_activation_error.sql',
      '073_multi_tier_key_permissions.sql',
      '074_log_error_details_and_hop_correlation.sql',
      '075_usage_logs_advisor_billing.sql',
      '076_scheduler_center.sql',
      '077_scheduler_pool_prompt_default.sql',
      '078_api_endpoint_body_policy_backfill.sql',
      '079_openai_session_queue_timeout.sql',
      '080_siwc_completed_billing_tier.sql',
      '081_siwc_allowance_pricing.sql',
    ])
    assert.deepEqual(applyMigrations(db, { migrationsDir: src }), [])
    const row = db
      .prepare(
        'SELECT activation_error_code, activation_error_recovery, activation_request_id FROM crag_shop_orders WHERE order_id = ?',
      )
      .get('legacy-pinned')
    assert.deepEqual(
      { ...row },
      { activation_error_code: null, activation_error_recovery: null, activation_request_id: null },
    )
  } finally {
    db.close()
  }
})

test('migration 078 updates existing endpoint policies once and allows rollback of the application', () => {
  const src = path.resolve('src/lib/db/migrations')
  const pg010 = path.resolve('src/lib/db/pg/pg-migrations/010_api_endpoint_body_policy_default.sql')
  const oldDir = path.join(tmp, 'before078')
  fs.mkdirSync(oldDir, { recursive: true })
  for (const file of fs.readdirSync(src)) {
    if (file.endsWith('.sql') && file < '078') fs.copyFileSync(path.join(src, file), path.join(oldDir, file))
  }
  const db = new DatabaseSync(':memory:')
  try {
    applyMigrations(db, { migrationsDir: oldDir })
    const insert = db.prepare(`INSERT INTO api_endpoints (id, name, base_url, created_at, updated_at, body_policy)
      VALUES (?, ?, 'https://api.anthropic.com', '2026-11-27', '2026-11-27', ?)`)
    insert.run('ep_caller', 'Caller', 'caller')
    insert.run('ep_persona', 'Persona', 'persona')

    assert.deepEqual(applyMigrations(db, { migrationsDir: src }), [
      '078_api_endpoint_body_policy_backfill.sql',
      '079_openai_session_queue_timeout.sql',
      '080_siwc_completed_billing_tier.sql',
      '081_siwc_allowance_pricing.sql',
    ])
    const policy = db.prepare('SELECT body_policy FROM api_endpoints WHERE id = ?')
    assert.equal(policy.get('ep_caller').body_policy, 'caller')
    assert.equal(policy.get('ep_persona').body_policy, 'caller')

    db.prepare("UPDATE api_endpoints SET body_policy = 'persona' WHERE id = 'ep_persona'").run()
    assert.deepEqual(applyMigrations(db, { migrationsDir: src }), [])
    assert.deepEqual(applyMigrations(db, { migrationsDir: oldDir }), [])
    assert.equal(policy.get('ep_persona').body_policy, 'persona')

    const pg010Sql = fs.readFileSync(pg010, 'utf8')
    assert.match(pg010Sql, /ALTER TABLE api_endpoints[\s\S]*ALTER COLUMN body_policy SET DEFAULT 'caller'/i)
    assert.doesNotMatch(pg010Sql, /UPDATE api_endpoints/i)
    const pg012 = path.resolve('src/lib/db/pg/pg-migrations/012_api_endpoint_body_policy_backfill.sql')
    assert.equal(fs.readFileSync(pg012, 'utf8'), fs.readFileSync(path.join(src, '078_api_endpoint_body_policy_backfill.sql'), 'utf8'))
  } finally {
    db.close()
  }
})

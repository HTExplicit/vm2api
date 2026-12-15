import assert from 'node:assert/strict'

export const HOUR = 3_600_000
export const DAY = 24 * HOUR
export const iso = (ms) => new Date(ms).toISOString()
export const vmId = (slot) => 'vm-' + String(slot).padStart(2, '0')
const accountId = (slot) => 'account-' + String(slot).padStart(2, '0')

export function billingWindows(count, now) {
  return Array.from({ length: count }, (_, slot) => ({
    vm_id: vmId(slot),
    account_id: accountId(slot),
    reset_5h: iso(now + (1 + (slot % 4)) * HOUR),
    reset_7d: iso(now + (1 + (slot % 5)) * DAY),
    reset_7d_oi: iso(now + (1 + (slot % 3)) * DAY),
  }))
}

// PostgreSQL and legacy SQLite use the same synthetic distribution. Bound
// memory for large --rows inputs and keep all inserts outside the timer.
export async function seedBilling({ db, pgPool }, rows, slots, now, { includeUnpriced = false } = {}) {
  const insert =
    `INSERT INTO usage_logs (
      id, request_id, created_at, log_mode, method, path, protocol, model, upstream_model,
      status, error_code, account_id, vm_id, input_tokens, output_tokens, cache_read_tokens,
      cache_creation_tokens, input_cost, output_cost, cache_read_cost, cache_creation_cost, total_cost, pricing_model)
    SELECT 'row-' || i, 'request-' || i, stamp, 'summary', 'POST', '/v1/responses', 'openai-responses',
      model, upstream, status, code, account, vm, 100+i%2048, 20+i%512, i%256, i%64,
      0.01010101, 0.02020202, 0.0030303, 0.0040404, 0.03737373,
      CASE WHEN i%101=0 AND ` +
    (includeUnpriced ? 'TRUE' : 'FALSE') +
    " THEN 'unpriced' ELSE 'fixture-priced' END"
  const fields = 'fixture(i, stamp, model, upstream, status, code, account, vm)'
  const stmt = pgPool
    ? null
    : db.prepare('WITH ' + fields + ' AS (VALUES (?, ?, ?, ?, ?, ?, ?, ?)) ' + insert + ' FROM fixture')
  const expectedHealth = new Map()
  if (!pgPool) db.exec('BEGIN')
  try {
    const batchSize = 10000
    for (let start = 0; start < rows; start += batchSize) {
      const input = []
      for (let i = start; i < Math.min(rows, start + batchSize); i++) {
        const slot = i % slots
        const age = i % 10 < 8 ? (i * 15_485_863) % (7 * DAY) : 7 * DAY + ((i * 32_452_843) % (14 * DAY))
        const fable = i % 3 === 0
        const status = i % 19 === 0 ? 500 : i % 17 === 0 ? 429 : 200
        if (age <= DAY) {
          const key = accountId(slot) + '\0' + vmId(slot)
          if (!expectedHealth.has(key))
            expectedHealth.set(
              key,
              Array.from({ length: 48 }, () => [0, 0]),
            )
          const bucket = Math.min(47, Math.floor((DAY - age) / (HOUR / 2)))
          expectedHealth.get(key)[bucket][status === 500 ? 1 : 0]++
        }
        const data = [
          i,
          iso(now - age),
          fable ? 'Fable-fixture' : 'gpt-fixture',
          fable && i % 2 === 0 ? '\t\u00a0\ufeff' : null,
          status,
          status === 500 ? 'upstream_error' : null,
          accountId(slot),
          vmId(slot),
        ]
        if (pgPool) input.push(data)
        else stmt.run(...data)
      }
      if (pgPool) {
        const sql =
          insert +
          ' FROM unnest($1::int[], $2::text[], $3::text[], $4::text[], $5::int[], $6::text[], $7::text[], $8::text[]) AS ' +
          fields
        await pgPool.query(
          sql,
          input[0].map((_, i) => input.map((row) => row[i])),
        )
      }
    }
    if (!pgPool) db.exec('COMMIT')
  } catch (err) {
    if (!pgPool) db.exec('ROLLBACK')
    throw err
  }
  if (pgPool) await pgPool.query('ANALYZE usage_logs')
  else assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM usage_logs').get().n), rows)
  return expectedHealth
}

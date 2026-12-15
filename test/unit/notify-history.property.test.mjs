import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import fc from 'fast-check'
import { createNoiseEngine } from '../../src/lib/admin/notify/noise-engine.mjs'
import { queryPeriodStats } from '../../src/lib/admin/notify/snapshot.mjs'

// Fork a59b4f759 and upstream 34f4b8d29 both corrected the written timestamp used by period reports.
test('notification periods count receipts on and after the stored creation instant', () => {
  const now = Date.parse('2026-06-07T12:00:00Z')
  const stamp = (offset) => new Date(now + offset).toISOString()
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(
      'CREATE TABLE slot_identities(slot_id TEXT, provider TEXT); CREATE TABLE usage_logs(created_at TEXT, vm_id TEXT, model TEXT, total_cost REAL, status INTEGER, error_code TEXT, final_state TEXT, upstream_status INTEGER)',
    )
    const insert = db.prepare('INSERT INTO usage_logs VALUES (?,?,?,?,?,?,?,?)')
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(fc.integer({ min: -2, max: 2 }), fc.constantFrom(200, 429, 503), fc.integer({ min: 0, max: 10 })),
          { minLength: 1, maxLength: 24 },
        ),
        (entries) => {
          db.exec('DELETE FROM usage_logs')
          for (const [offset, status, cost] of entries)
            insert.run(stamp(offset), 'local-test', 'claude-test', cost, status, null, null, null)
          const want = entries.filter(([offset]) => offset >= 0)
          const out = queryPeriodStats({ db, sinceIso: stamp(0) })
          assert.equal(out.requests_total, want.length)
          assert.equal(out.requests_by_platform.anthropic, want.length)
          assert.equal(
            out.cost_total,
            want.reduce((n, [, , cost]) => n + cost, 0),
          )
          assert.equal(out.status_429, want.filter(([, status]) => status === 429).length)
          assert.equal(out.status_5xx, want.filter(([, status]) => status >= 500).length)
        },
      ),
      {
        seed: 35131,
        numRuns: 48,
        examples: [
          [
            [
              [-1, 503, 9],
              [0, 200, 7],
              [1, 429, 2],
            ],
          ],
        ],
      },
    )
  } finally {
    db.close()
  }
})

test('upstream 311d3ba47 a persistent incident held during quiet hours is eligible once after quiet hours', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 50 }), fc.integer({ min: 1, max: 25 }), (insideMinutes, afterMinutes) => {
      const engine = createNoiseEngine()
      const cfg = {
        timezone: 'UTC',
        cooldown_sec: 1800,
        anti_noise: {
          debounce_sec: 0,
          escalation_multiplier: 1.5,
          quiet_hours: { enabled: true, start: '23:00', end: '07:00', allow_p0: true },
        },
      }
      const sig = {
        fingerprint: 'fixture-disk',
        event_type: 'host_disk',
        severity: 'p1',
        platform: 'all',
        debounce_sec: 0,
        value: 42,
      }
      const boundary = Date.parse('2026-06-07T07:00:00Z')
      for (const at of [boundary - (insideMinutes + 1) * 60000, boundary - insideMinutes * 60000]) {
        const quiet = engine.evaluate([sig], { cfg, now: at })
        assert.equal(quiet.sendBatches.length, 0)
      }
      assert.equal(engine.evaluate([sig], { cfg, now: boundary + afterMinutes * 60000 }).sendBatches.length, 1)
      assert.equal(engine.evaluate([sig], { cfg, now: boundary + (afterMinutes + 1) * 60000 }).sendBatches.length, 0)
    }),
    { seed: 35132, numRuns: 32 },
  )
})

test('upstream 3ea6aebbb date-only expiry is inclusive in the notification time zone', async () => {
  const { parseExpiryTimestampMs } = await import('../../src/lib/admin/notify/snapshot.mjs')
  fc.assert(
    fc.property(
      fc.constantFrom(['UTC', 0], ['Asia/Shanghai', 8], ['Asia/Kathmandu', 5.75]),
      fc.integer({ min: 1, max: 28 }),
      ([zone, offset], day) => {
        const stamp = '2028-02-' + String(day).padStart(2, '0')
        const expected = Date.parse(stamp + 'T23:59:59.999Z') - offset * 3600000
        assert.equal(parseExpiryTimestampMs(stamp, zone), expected)
        assert.equal(parseExpiryTimestampMs('2027-02-29', zone), null)
      },
    ),
    { seed: 35133, numRuns: 30, examples: [[['Asia/Kathmandu', 5.75], 8]] },
  )
})

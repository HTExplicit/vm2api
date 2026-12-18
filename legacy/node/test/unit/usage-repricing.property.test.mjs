import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { costColumnsFromUsage } from '../../src/lib/admin/pricing.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

const stamp = '2026-11-06T12:00:00.000Z'
const model = 'gpt-6.2-sol'
const rate = fc.constantFrom(0, 0.125, 1, 1.5, 2)
const tier = fc.constantFrom(null, 'default', 'priority', 'ultrafast')
const snapshot = fc.record({
  completed_billing_tier: tier,
  subscription_billing_tier: tier,
  subscription_allowance_multiplier: fc.constantFrom(null, 1, 2.5, 6),
  siwc_allowance_multiplier: fc.constantFrom(null, 1, 2, 6),
  cache_write_12h_tokens: fc.constantFrom(null, 0, 4000, 7000),
})

test('async backfill uses the receipt tier, allowance and write lifetime exactly as synchronous pricing does', async (t) => {
  const { db, pgPool } = await openTestConnections(t, 'price_snapshot')
  const repo = new UsageLogsRepo(db, { pgPool })
  const insert =
    db.prepare(`INSERT INTO usage_logs(id, created_at, model, via, service_tier, input_tokens, output_tokens,
    cache_read_tokens, cache_creation_tokens, completed_billing_tier, subscription_billing_tier,
    subscription_allowance_multiplier, siwc_allowance_multiplier, cache_write_12h_tokens, rate_multiplier)
    VALUES ('one', ?, ?, 'codex-siwc', 'ultrafast', ?, 1000, 4000, 7000, ?, ?, ?, ?, ?, ?)`)
  const read = db.prepare(`SELECT total_cost, actual_cost, pricing_model, input_cost, cache_creation_cost,
    price_source, price_version, long_context FROM usage_logs WHERE id = 'one'`)
  const reset = db.prepare(
    "UPDATE usage_logs SET total_cost = NULL, actual_cost = NULL, pricing_model = NULL WHERE id = 'one'",
  )
  await fc.assert(
    fc.asyncProperty(snapshot, rate, fc.constantFrom(1000, 270000), async (saved, multiplier, input) => {
      db.exec('DELETE FROM usage_logs')
      insert.run(
        stamp,
        model,
        input,
        saved.completed_billing_tier,
        saved.subscription_billing_tier,
        saved.subscription_allowance_multiplier,
        saved.siwc_allowance_multiplier,
        saved.cache_write_12h_tokens,
        multiplier,
      )
      const expected = costColumnsFromUsage(
        {
          service_tier: 'ultrafast',
          input_tokens: input,
          output_tokens: 1000,
          cache_read_tokens: 4000,
          cache_creation_tokens: 7000,
          cache_write_12h_tokens: saved.cache_write_12h_tokens,
        },
        model,
        null,
        Date.parse(stamp),
        { ...saved, via: 'codex-siwc' },
      )
      assert.equal(repo.backfillMissingCosts(), 1)
      const sync = { ...read.get() }
      assert.equal(sync.total_cost, expected.total_cost)
      assert.equal(sync.actual_cost, expected.total_cost == null ? null : expected.total_cost * multiplier)
      reset.run()
      assert.equal(await repo.backfillMissingCostsAsync(), 1)
      assert.deepEqual({ ...read.get() }, sync)
      assert.equal(await repo.backfillMissingCostsAsync(), 0)
    }),
    {
      seed: 1250701,
      numRuns: 22,
      examples: [
        [
          {
            completed_billing_tier: 'default',
            subscription_billing_tier: null,
            subscription_allowance_multiplier: null,
            siwc_allowance_multiplier: null,
            cache_write_12h_tokens: null,
          },
          1.5,
          1000,
        ],
      ],
    },
  )
})

test('synchronous backfill preserves a price committed after its read', async (t) => {
  const { db, writer } = await openTestConnections(t, 'price_race', { withWriter: true })
  const repo = new UsageLogsRepo(db)
  const insert = db.prepare(
    'INSERT INTO usage_logs(id,created_at,model,input_tokens,rate_multiplier) VALUES (?, ?, ?, 1000, 2)',
  )
  const commit = writer.prepare(
    "UPDATE usage_logs SET pricing_model = 'recorded', total_cost = ?, actual_cost = ? WHERE id = 'later'",
  )
  const read = db.prepare("SELECT pricing_model, total_cost, actual_cost FROM usage_logs WHERE id = 'later'")
  const compute = repo._computeRepriceBatch.bind(repo)
  let amount
  t.mock.method(repo, '_computeRepriceBatch', (rows, opts) => {
    const batch = compute(rows, opts)
    assert.equal(batch.updates.length, 2)
    commit.run(amount, amount * 2)
    return batch
  })
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 4096 }), (n) => {
      amount = n / 8
      db.exec('DELETE FROM usage_logs')
      insert.run('later', stamp, model)
      insert.run('unchanged', stamp, model)
      assert.equal(repo.backfillMissingCosts(), 2)
      assert.deepEqual({ ...read.get() }, { pricing_model: 'recorded', total_cost: amount, actual_cost: amount * 2 })
      assert.equal(db.prepare("SELECT pricing_model FROM usage_logs WHERE id = 'unchanged'").get().pricing_model, model)
    }),
    { seed: 1250702, numRuns: 12 },
  )
})

for (const backend of ['sqlite', 'postgres']) {
  test(backend + ' range repricing includes the first key and preserves actual charges', async (t) => {
    const db =
      backend === 'sqlite' ? createFrozenSqliteDatabase(':memory:') : (await openTestConnections(t, 'price_range')).db
    if (backend === 'sqlite') t.after(() => db.close())
    const repo = new UsageLogsRepo(db)
    const key = backend === 'sqlite' ? 'rowid, ' : ''
    const insert =
      db.prepare(`INSERT INTO usage_logs(${key}id,created_at,model,input_tokens,actual_cost,rate_multiplier)
      VALUES (${key ? '?, ' : ''}?, ?, ?, 1000, ?, ?)`)
    const read = db.prepare('SELECT id, actual_cost, rate_multiplier, pricing_model FROM usage_logs ORDER BY id')
    fc.assert(
      fc.property(fc.integer({ min: -50, max: 0 }), rate, fc.boolean(), (rowid, multiplier, bounded) => {
        db.exec('DELETE FROM usage_logs')
        insert.run(...(key ? [rowid] : []), '', stamp, model, 12.5, multiplier)
        insert.run(...(key ? [1] : []), 'next', stamp, model, 6.25, multiplier)
        const opts = bounded ? { since: stamp, until: stamp } : {}
        const report = repo.repriceRange(opts)
        assert.equal(report.rows, 2)
        assert.equal(report.changed, 2)
        assert.equal(repo.repriceRange(opts).changed, 0)
        assert.deepEqual(
          read.all().map((row) => ({ ...row })),
          [
            { id: '', actual_cost: 12.5, rate_multiplier: multiplier, pricing_model: model },
            { id: 'next', actual_cost: 6.25, rate_multiplier: multiplier, pricing_model: model },
          ],
        )
      }),
      {
        seed: 1250703,
        numRuns: 8,
        examples: [
          [0, 0, true],
          [-1, 1, false],
        ],
      },
    )
  })
}

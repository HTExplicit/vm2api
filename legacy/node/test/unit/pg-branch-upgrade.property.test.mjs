import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import pg from 'pg'
import { withPgTestSchema } from '../lib/pg-test-db.mjs'
import { PG_MIGRATIONS_DIR, applyPgMigrations, listPgMigrationFiles } from '../../src/lib/db/pg/migrations-runner.mjs'

const files = listPgMigrationFiles()
const branch = files.filter((file) => file.startsWith('041p'))
const released = files.filter((file) => file < '041p')
const version = (file) => file.split('_')[0]
const source = (file) => path.join(PG_MIGRATIONS_DIR, file)
const columns = 'version, name, checksum, applied_at'
const checksums = (file) =>
  createHash('sha256')
    .update(fs.readFileSync(source(file), 'utf8').replace(/\r\n/g, '\n'))
    .digest('hex')

function fixture(t, names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-upgrade-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  for (const file of names) fs.copyFileSync(source(file), path.join(dir, file))
  return dir
}

test('migration prefixes stay distinct across released, local and future numeric versions', (t) => {
  assert.deepEqual(branch.map(version), ['041p01', '041p02', '041p03', '041p04', '041p05', '041p06', '041p07'])
  assert.equal(branch.at(-1), '041p07_preheader_outcomes_notx.sql')
  assert.equal(version(released.at(-1)), '041')
  const dir = fixture(t, branch)
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 999 }), (n) => {
      const file = String(n).padStart(3, '0') + '_future.sql'
      const temp = path.join(dir, file)
      fs.writeFileSync(temp, 'SELECT 1', { flag: 'wx' })
      try {
        assert.deepEqual(listPgMigrationFiles(dir), [...branch, file].sort())
      } finally {
        fs.unlinkSync(temp)
      }
    }),
    { seed: 18301, numRuns: 60, examples: [[37], [38], [39], [40], [41], [42]] },
  )
  fs.writeFileSync(path.join(dir, version(branch[0]) + '_another.sql'), 'SELECT 1')
  assert.throws(() => listPgMigrationFiles(dir), /duplicate pg migration version prefix/)
})

test('apply once from empty, 041, 041p06, 041p07, 044 or 048, preserve existing data and checksums, reject tampering', async (t) => {
  const prior = [...released, ...branch.slice(0, -1)]
  const expected = files.map((name) => ({ version: version(name), name, checksum: checksums(name) }))
  for (const installed of [[], released, prior, [...released, ...branch], files.filter((name) => name < '045_'), files.filter((name) => name < '049_')]) {
    await withPgTestSchema(
      async (schemaUrl) => {
        const pool = new pg.Pool({ connectionString: schemaUrl, max: 2 })
        const ledger = async () =>
          (await pool.query('SELECT ' + columns + ' FROM schema_migrations ORDER BY version COLLATE "C"')).rows
        try {
          let before = []
          const values = fc.sample(fc.string(), { seed: 18301, numRuns: 20 }).map((value) => JSON.stringify({ value }))
          if (installed.length) {
            assert.deepEqual(await applyPgMigrations(pool, { migrationsDir: fixture(t, installed) }), installed)
            before = await ledger()
            if (/^04[48]_/.test(installed.at(-1))) {
              await pool.query(`INSERT INTO api_keys (id, name, key, key_hash, allowed_models, quota_used)
                VALUES ('pre-upgrade', 'fixture', 'old', 'old-hash', 'legacy-model-list', 1.25)`)
            }
            await pool.query(
              'INSERT INTO codex_slot_runtime (vm_id, extra_json, updated_at) SELECT ord::text, v, now()::text FROM unnest($1::text[]) WITH ORDINALITY AS x(v, ord)',
              [values],
            )
          }
          assert.deepEqual(await applyPgMigrations(pool), files.slice(installed.length))
          const after = await ledger()
          assert.deepEqual(after.slice(-25).map((r) => r.version), Array.from({ length: 25 }, (_, i) => String(i + 42).padStart(3, '0')))
          if (['044', '048'].includes(before.at(-1)?.version)) {
            const keys = await pool.query("SELECT key_mode, image_billing, allowed_models, quota_used FROM api_keys WHERE id = 'pre-upgrade'")
            assert.deepEqual(keys.rows, [{ key_mode: 'standard', image_billing: null, allowed_models: 'legacy-model-list', quota_used: 1.25 }])
            const indexes = await pool.query(`SELECT indexrelid FROM pg_index WHERE indisvalid AND indisready AND indexrelid IN
              (to_regclass('idx_usage_dash_hr_acct_negative'), to_regclass('idx_sched_penalties_cooldown_until'))`)
            assert.equal(indexes.rowCount, 2)
          }
          const overload = await pool.query(`SELECT indisvalid, indisready FROM pg_index
            WHERE indexrelid = to_regclass('idx_request_attempt_codex_overload_end')`)
          assert.deepEqual(overload.rows, [{ indisvalid: true, indisready: true }])
          const index = await pool.query(`SELECT indisvalid, indisready, pg_get_expr(indpred, indrelid) AS predicate
          FROM pg_index WHERE indexrelid = to_regclass('idx_usage_logs_preheader_created')`)
          assert.equal(index.rowCount, 1)
          assert.ok(index.rows[0].indisvalid && index.rows[0].indisready)
          assert.match(index.rows[0].predicate, /status IS NULL/)
          assert.match(index.rows[0].predicate, /siwc-prewarm/)
          assert.match(index.rows[0].predicate, /cancelled/)
          assert.deepEqual(after.slice(0, before.length), before)
          assert.deepEqual(
            after.map(({ version, name, checksum }) => ({ version, name, checksum })),
            expected,
          )
          if (installed.length) {
            const result = await pool.query(
              'SELECT extra_json, quota_sample_json FROM codex_slot_runtime ORDER BY vm_id::int',
            )
            assert.deepEqual(
              result.rows,
              values.map((extra_json) => ({ extra_json, quota_sample_json: null })),
            )
          }
          assert.deepEqual(await applyPgMigrations(pool), [])
          assert.deepEqual(await ledger(), after)
          const corrupt = fixture(t, [branch[0]])
          fs.appendFileSync(path.join(corrupt, branch[0]), '\n-- changed\n')
          await assert.rejects(applyPgMigrations(pool, { migrationsDir: corrupt }), /checksum mismatch/)
          assert.deepEqual(await ledger(), after)
        } finally {
          await pool.end()
        }
      },
      { prefix: 'migration_branch', closeGlobalDb: false },
    )
  }
})

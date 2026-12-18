import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { NotifyAuditRepo } from '../../src/lib/db/repos/notify-audit-repo.mjs'
import { getTestPgUrl, openTestDatabase } from '../lib/pg-test-db.mjs'

// Upstream 095520ba5. The reader and the writer may use different drivers.
// The first observation survives omitted fields until an explicit correction.
test('first observation survives alternating writers and blank fingerprints never create incidents', {
  skip: !getTestPgUrl(),
}, async (t) => {
  const { db, close, pgPool } = await openTestDatabase({ prefix: 'notify_first_observed' })
  t.after(close)
  const repo = new NotifyAuditRepo(db, { pgPool })
  const stamp = (n) => new Date(Date.UTC(2022, 0, 1) + n * 1000).toISOString()
  const correction = fc.option(fc.nat(4095), { nil: null })
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.array(correction, { minLength: 1, maxLength: 10 }),
      async (asyncFirst, changes) => {
        db.exec('DELETE FROM notify_incident_state')
        let first = stamp(0)
        for (const [i, seen] of [0, ...changes].entries()) {
          const entry = { fingerprint: 'incident', sent_count: i, meta: { i } }
          if (seen !== null) entry.first_seen_at = first = stamp(seen)
          const native = asyncFirst === (i % 2 === 0)
          const written = native ? await repo.upsertIncidentStateAsync(entry) : repo.upsertIncidentState(entry)
          const read = native ? repo.getIncidentState('incident') : await repo.getIncidentStateAsync('incident')
          assert.equal(written.first_seen_at, first)
          assert.deepEqual(read, written)
          assert.equal(read.sent_count, i)
        }
        for (const fingerprint of ['', null, undefined, ' \t']) {
          assert.equal(repo.upsertIncidentState({ fingerprint }), null)
          assert.equal(await repo.upsertIncidentStateAsync({ fingerprint }), null)
        }
        assert.equal((await repo.listIncidentStatesAsync()).length, 1)
      },
    ),
    {
      seed: 183511,
      numRuns: 20,
      examples: [
        [true, [null]],
        [false, [5, null, 0, null]],
      ],
    },
  )
})

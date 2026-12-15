import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { SlotBrowserRepo } from '../../src/lib/db/repos/slot-browser-repo.mjs'
import { openTestConnections } from '../lib/pg-test-db.mjs'

test('a concurrent profile rebind tests ownership at the write and preserves first-binding and partial-update semantics', async (t) => {
  const { db, writer: other } = await openTestConnections(t, 'profile_rebind', { withWriter: true })
  const committed = new SlotBrowserRepo(other)
  let atWrite
  const writer = new SlotBrowserRepo({
    prepare(sql) {
      const statement = db.prepare(sql)
      if (!/^\s*INSERT\s+INTO\s+slot_browser_profiles\b/i.test(sql)) return statement
      return {
        run(...params) {
          atWrite()
          return statement.run(...params)
        },
      }
    },
  })
  const owner = fc.constantFrom(null, '', 'a', 'b')
  const observation = fc.record({ value: fc.integer(), nested: fc.array(fc.boolean(), { maxLength: 3 }) })
  fc.assert(
    fc.property(owner, owner, owner, observation, fc.boolean(), (initial, current, next, mark, writeBilling) => {
      const id = 'slot'
      committed.remove(id)
      committed.upsert(id, { account_id: initial })
      committed.upsert(id, { storage_state: { stage: 'initial' }, billing_session: { stage: 'initial' } })
      atWrite = () => {
        committed.upsert(id, { account_id: current })
        committed.upsert(id, { storage_state: { stage: 'latest' }, billing_session: { stage: 'latest' } })
      }
      const updated = writer.upsert(id, {
        account_id: next,
        storage_state: mark,
        ...(writeBilling ? { billing_session: mark } : {}),
      })
      const clear = !!current && current !== next
      const savedMark = JSON.parse(JSON.stringify(mark))
      assert.equal(updated.account_id, next)
      assert.deepEqual(updated.storage_state, clear ? null : savedMark)
      assert.deepEqual(updated.billing_session, clear ? null : writeBilling ? savedMark : { stage: 'latest' })
      assert.deepEqual(committed.get(id), updated)
    }),
    {
      seed: 1262204,
      numRuns: 28,
      includeErrorInReport: true,
      examples: [
        ['a', 'b', 'a', { value: 1, nested: [] }, true],
        ['a', '', 'a', { value: 0, nested: [] }, false],
        [null, 'b', 'b', { value: 2, nested: [true] }, false],
      ],
    },
  )
})

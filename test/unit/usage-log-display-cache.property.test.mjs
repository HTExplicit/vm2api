import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import fc from 'fast-check'
import { closeCacheRuntime, getCacheRuntime, notifyDbTablesMutated } from '../../src/lib/cache/index.mjs'
import { lookupNames, lookupNamesAsync } from '../../src/lib/db/repos/usage-logs-view.mjs'

test('log display names follow renames, unbinding and rebinding after the corresponding table notifications', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  t.after(closeCacheRuntime)
  db.exec(`
    CREATE TABLE accounts(id TEXT PRIMARY KEY, email TEXT, name TEXT);
    CREATE TABLE api_endpoints(id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE api_endpoint_keys(id TEXT PRIMARY KEY, endpoint_id TEXT, source_account_id TEXT);
    INSERT INTO api_endpoints VALUES ('local', 'initial');
    INSERT INTO api_endpoint_keys VALUES ('display-bound', 'local', 'source')
  `)
  const cache = getCacheRuntime()
  const ids = { accountIds: ['display-bound'] }
  const rename = db.prepare("UPDATE api_endpoints SET name=? WHERE id='local'")
  const bind = db.prepare("UPDATE api_endpoint_keys SET source_account_id=? WHERE id='display-bound'")
  const operations = fc.array(
    fc.record({
      rename: fc.boolean(),
      label: fc.constantFrom('A', 'B', '猫', 'A B'),
      bound: fc.boolean(),
    }),
    { minLength: 1, maxLength: 10 },
  )
  await fc.assert(
    fc.asyncProperty(operations, async (steps) => {
      let name = 'initial',
        bound = true
      rename.run(name)
      bind.run('source')
      notifyDbTablesMutated(['accounts'])
      assert.equal(lookupNames(db, ids, { cache }).accounts.get('display-bound'), name)
      for (const step of steps) {
        if (step.rename) {
          name = step.label
          rename.run(name)
          notifyDbTablesMutated(['api_endpoints'])
        } else {
          bound = step.bound
          bind.run(bound ? 'source' : '')
          notifyDbTablesMutated(['api_endpoint_keys'])
        }
        const expected = bound ? name : undefined
        assert.equal(lookupNames(db, ids, { cache }).accounts.get('display-bound'), expected)
        assert.equal((await lookupNamesAsync(db, ids, { cache })).accounts.get('display-bound'), expected)
      }
    }),
    { seed: 35131, numRuns: 20, examples: [[[{ rename: true, label: 'B', bound: true }]]] },
  )
})

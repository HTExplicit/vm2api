import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { getTestPgUrl, openTestDatabase } from '../lib/pg-test-db.mjs'

async function open(t) {
  const fixture = await openTestDatabase({ prefix: 'suggestions' })
  t.after(() => fixture.close())
  return fixture
}

const iso = (index) => new Date(Date.UTC(2031, 0, 1) + index).toISOString()
const ids = [
  null,
  '',
  'p1',
  'p2',
  'p%',
  'p_',
  'p\\0',
  'P',
  'x',
  '中',
  'é',
  'e\u0301',
  '\ud7ff',
  '\ue000',
  '\u{10ffff}a',
]
const ownerCases = [null, 'mine', 'other']

async function exercise(t, open) {
  const { db, pgPool } = await open(t)
  const view = new UsageLogsView(db, { pgPool })
  db.exec(
    "INSERT INTO users (id, email, username, password_hash) VALUES ('mine','m@fixture.test','mine','x'),('other','o@fixture.test','other','x')",
  )
  db.exec(
    "INSERT INTO api_keys (id, key, name, user_id) VALUES ('m-key','m-value','fixture','mine'),('old-key','old-value','retired','mine')",
  )
  db.prepare('UPDATE api_keys SET deleted_at=? WHERE id=?').run(iso(0), 'old-key')
  const put = db.prepare(
    'INSERT INTO usage_logs (id, created_at, outbound_session_id, user_id, api_key_id, vm_owner_user_id) VALUES (?, ?, ?, ?, ?, ?)',
  )
  async function check(opts, expected) {
    assert.deepEqual(view.sessionSuggestions(opts), expected)
    if (typeof view.sessionSuggestionsAsync === 'function') {
      assert.deepEqual(await view.sessionSuggestionsAsync(opts), expected)
    }
  }
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.tuple(fc.constantFrom(...ids), fc.integer({ min: 0, max: 4 })), { maxLength: 85 }),
      fc.constantFrom(...ownerCases),
      fc.constantFrom('', 'p', '%', 'p_', '  中  ', '\ue000', '\u{10ffff}', 'no-match'),
      fc.integer({ min: -2, max: 55 }),
      async (entries, owner_user_id, q, limit) => {
        db.exec('DELETE FROM usage_logs')
        entries.forEach(([sid, scope], i) =>
          put.run(
            'r' + i,
            iso(i),
            sid,
            scope === 0 ? 'mine' : 'other',
            scope === 1 ? 'm-key' : scope === 4 ? 'old-key' : null,
            scope === 2 ? 'mine' : null,
          ),
        )
        const visible = entries.filter(
          ([sid, scope]) =>
            sid !== null &&
            sid.startsWith(q.trim()) &&
            (owner_user_id === null || (owner_user_id === 'mine' ? scope <= 2 : scope !== 0)),
        )
        const expected = [...new Set(visible.reverse().map(([sid]) => sid))].slice(0, Math.min(50, Math.max(1, limit)))
        await check({ q, limit, owner_user_id }, expected)
      },
    ),
    {
      seed: 35130,
      numRuns: 32,
      examples: [
        [Array.from({ length: 60 }, (_, i) => [i < 25 ? 'p1' : 'x', i % 5]), 'mine', 'p', 2],
        [ids.map((id) => [id, 1]), 'mine', '', 50],
        [
          [
            ['p1', 4],
            ['p2', 1],
            ['p2', 2],
          ],
          'mine',
          'p',
          5,
        ],
      ],
    },
  )
  db.exec('DELETE FROM usage_logs')
  for (let i = 0; i < 80; i++) put.run('hot' + i, iso(i), 'p' + i, 'mine', null, null)
  const observed = []
  const watched = new UsageLogsView({
    engine: db.engine,
    prepare(sql) {
      const stmt = db.prepare(sql)
      return {
        all(...params) {
          observed.push(sql)
          return stmt.all(...params)
        },
      }
    },
  })
  assert.deepEqual(watched.sessionSuggestions({ limit: 3 }), ['p79', 'p78', 'p77'])
  assert.equal(observed.length, 1)
  assert.doesNotMatch(observed[0], /LIMIT\s+5000\b/i, 'distinct recent winners need no full 5000-row aggregation')
  if (db.engine === 'postgres') await check({ q: '\0' }, [])

  // The probe encounters equal maxima. Publish a newer row between the two
  // reads. The result must come entirely from the second statement's snapshot.
  db.exec('DELETE FROM usage_logs')
  put.run('a', iso(1), 'p-a', 'mine', null, null)
  put.run('b', iso(1), 'p-b', 'mine', null, null)
  let queries = 0
  const changing = new UsageLogsView({
    engine: db.engine,
    prepare(sql) {
      const stmt = db.prepare(sql)
      return {
        all(...params) {
          const rows = stmt.all(...params)
          if (++queries === 1) put.run('new', iso(2), 'p-new', 'mine', null, null)
          return rows
        },
      }
    },
  })
  assert.deepEqual(changing.sessionSuggestions({ q: '', limit: 1, owner_user_id: 'mine' }), ['p-new'])
  assert.equal(queries, 2)
}

test(
  'recent session suggestions agree with the scoped history and discard uncertain samples on PostgreSQL',
  { skip: !getTestPgUrl() },
  (t) => exercise(t, open),
)

test('session prefixes use literal case-sensitive matching on the frozen SQLite reference', async (t) => {
  await exercise(t, () => {
    const db = createFrozenSqliteDatabase(':memory:')
    t.after(() => db.close())
    return { db }
  })
})

test('source filters and dropdowns agree at millisecond boundaries on both databases', async (t) => {
  const sqlite = createFrozenSqliteDatabase(':memory:')
  t.after(() => sqlite.close())
  const { db, pgPool } = await open(t)
  const views = [new UsageLogsView(sqlite), new UsageLogsView(db, { pgPool })]
  for (const handle of [sqlite, db]) {
    handle
      .prepare('INSERT INTO usage_logs (id, request_id, created_at, status, duration_ms) VALUES (?, ?, ?, ?, ?)')
      .run('log', 'req', iso(0), 200, 125)
    handle
      .prepare(
        'INSERT INTO request_attempts (request_id, attempt_no, started_at, source_account_id) VALUES (?, ?, ?, ?)',
      )
      .run('req', 1, iso(0), 'retry')
  }
  const filters = { source_account_id: 'retry' }
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: -1300, max: 1400 }), async (elapsed) => {
      const visible = elapsed >= -1000 && elapsed <= 1125
      for (const view of views) {
        view.db.prepare('UPDATE request_attempts SET started_at = ?').run(iso(-elapsed))
        const options = view.filterOptions({ _rawRows: true })
        assert.deepEqual(
          options.sourceAccounts.map((r) => r.id),
          visible ? ['retry'] : [],
        )
        assert.equal(view.summary(filters).totalRequests, Number(visible))
        assert.equal(view.exportRows(filters).total, Number(visible))
        assert.equal((await view.summaryAsync(filters)).totalRequests, Number(visible))
      }
    }),
    { seed: 18328, numRuns: 18, examples: [[-1001], [-1000], [1125], [1126]] },
  )
})

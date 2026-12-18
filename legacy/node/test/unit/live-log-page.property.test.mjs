import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'
import { getTestPgUrl, openTestDatabase } from '../lib/pg-test-db.mjs'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'
import { modelMismatch } from '../../src/lib/protocol/log-fields.mjs'

async function openFixture(t) {
  const fixture = await openTestDatabase({ prefix: 'log_projection', global: true })
  t.after(() => fixture.close())
  return fixture.db
}

const now = Date.UTC(2031, 0, 1)
const iso = (delta) => new Date(now + delta).toISOString()
const ids = fc.uniqueArray(fc.constantFrom('a', 'A', 'Å', 'aa', 'Z', 'z', 'ß', '01', '名'), { minLength: 2 })
const liveCache = (entries) => ({ liveLogs: { listLiveAndRecent: async () => entries } })

test('live and completed log timestamps accept epoch zero and use one start time for ordering and elapsed time', {
  skip: !getTestPgUrl(),
}, async (t) => {
  const db = await openFixture(t)
  const view = new UsageLogsView(db)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: -300, max: 300 }), fc.boolean(), fc.boolean(), async (clock, inFlight, text) => {
      const raw = text ? String(clock) : clock
      const cache = liveCache([
        inFlight
          ? { request_id: 'r', in_flight: true, _live: { started_at: raw } }
          : { request_id: 'r', completed_at: raw, status: 200 },
      ])
      const now = 1234
      const row = (await view.listBatchAsync({ limit: 1, include_muted: true }, { now, cache })).logs[0]
      assert.equal(row.createdAt, new Date(clock).toISOString())
      if (inFlight) {
        assert.equal(row._live.started_at, clock)
        assert.equal(row.durationMs, now - clock)
      }
    }),
    {
      seed: 14508,
      numRuns: 22,
      examples: [
        [0, true, false],
        [0, false, true],
      ],
    },
  )
})

test('model comparison is unknown without two model names and the original observations remain readable', {
  skip: !getTestPgUrl(),
}, async (t) => {
  const db = await openFixture(t)
  const logs = new RequestLogStore({ db, jsonlMirror: false, forceSyncWrite: true })
  t.after(() => logs.close())
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(null, '', '/', '///', '   ', 'models/[1m]'),
      fc.boolean(),
      async (empty, first) => {
        const requested = first ? empty : 'real-model'
        const upstream = first ? 'real-model' : empty
        assert.equal(modelMismatch(requested, upstream), null)
        const ctx = logs.start({ method: 'POST', headers: {}, socket: {} }, { pathName: '/v1/responses' })
        logs.finish(ctx, {
          status: 200,
          requested_model: requested,
          upstream_model: upstream,
          sent_model: 'sent-model',
          upstream_response_model: 'returned-model',
        })
        const page = await new UsageLogsView(db).listBatchAsync(
          { request_id: ctx.request_id },
          { cache: liveCache([]), now },
        )
        assert.equal(page.logs.length, 1)
        assert.equal(page.logs[0].modelMismatch, null)
        assert.deepEqual(
          [page.logs[0].originalModel, page.logs[0].sentModel, page.logs[0].actualResponseModel],
          [requested || null, 'sent-model', 'returned-model'],
        )
      },
    ),
    {
      seed: 14504,
      numRuns: 18,
      examples: [
        ['/', true],
        [' ', false],
      ],
    },
  )
})

async function checkPages(db, options = {}) {
  const view = new UsageLogsView(db)
  const put = db.prepare(
    'INSERT INTO usage_logs(id, request_id, created_at, status, requested_model, sent_model, upstream_response_model) VALUES (?, ?, ?, 200, ?, ?, ?)',
  )
  await fc.assert(
    fc.asyncProperty(
      ids,
      fc.integer({ min: 1, max: 5 }),
      fc.integer({ min: 1, max: 5 }),
      async (keys, limit, liveCount) => {
        db.exec('DELETE FROM usage_logs')
        for (const id of keys) put.run(id, 'db-' + id, iso(0), 'asked-' + id, 'sent-' + id, 'returned-' + id)
        const expected = db
          .prepare('SELECT id FROM usage_logs ORDER BY created_at DESC, id DESC')
          .all()
          .map((row) => row.id)
        const entries = Array.from({ length: liveCount }, (_, i) => ({
          request_id: 'live-' + i,
          created_at: iso(i + 1),
          in_flight: true,
          model: 'pending',
          _live: { phase: 'routing' },
        }))
        entries.unshift({ request_id: 'db-' + expected[0], in_flight: true, created_at: iso(1000) })
        const cache = liveCache(entries)
        const filter = { include_muted: true, limit }
        let page = await view.listBatchAsync(filter, { ...options, now, cache })
        const settled = page.logs.filter((row) => !row.inFlight)
        assert.deepEqual(
          settled.map((row) => row.id),
          expected.slice(0, Math.max(0, limit - liveCount)),
          'persisted rows on the merged first page must be a database-ordered prefix',
        )
        assert.deepEqual(
          page.logs.filter((row) => row.inFlight).map((row) => row.requestId),
          entries
            .slice(1)
            .reverse()
            .slice(0, limit)
            .map((entry) => entry.request_id),
        )
        const seenCursors = new Set()
        while (page.hasMore) {
          assert.ok(page.nextCursor?.id)
          const key = JSON.stringify(page.nextCursor)
          assert.ok(!seenCursors.has(key), 'cursor must advance')
          seenCursors.add(key)
          page = await view.listBatchAsync(
            { ...filter, cursor_created_at: page.nextCursor.createdAt, cursor_id: page.nextCursor.id },
            { ...options, cache, now },
          )
          assert.ok(page.logs.every((row) => !row.inFlight))
          settled.push(...page.logs)
        }
        assert.deepEqual(
          settled.map((row) => row.id),
          expected,
        )
        for (const row of settled) {
          assert.deepEqual(
            [row.originalModel, row.sentModel, row.actualResponseModel],
            ['asked-' + row.id, 'sent-' + row.id, 'returned-' + row.id],
          )
        }
      },
    ),
    {
      seed: 14501,
      numRuns: 32,
      examples: [
        [['A', 'a', 'z'], 2, 1],
        [['A', 'a'], 2, 1],
        [['a', 'Z', 'Å'], 1, 3],
      ],
    },
  )
}

test('a live first page preserves every stored row across database collation ties and page boundaries', {
  skip: !getTestPgUrl(),
}, async (t) => {
  const db = await openFixture(t)
  await checkPages(db)
})

async function checkLegacyCursor(db, options = {}) {
  const view = new UsageLogsView(db)
  const put = db.prepare('INSERT INTO usage_logs(id, request_id, created_at, status) VALUES (?, ?, ?, 200)')
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(iso(0), '2031-01-01T04:30:00+04:30', '+275760-09-13T00:00:00.000Z', 'not-an-iso-date'),
      async (created) => {
        db.exec('DELETE FROM usage_logs')
        put.run('row', 'stored', created)
        const cache = liveCache([{ request_id: 'new', in_flight: true, created_at: created }])
        const filters = { include_muted: true, limit: 1 }
        const page = await view.listBatchAsync(filters, { ...options, now, cache })
        assert.deepEqual(
          page.logs.map((r) => r.requestId),
          ['new'],
        )
        const rest = await view.listBatchAsync(
          { ...filters, cursor_created_at: page.nextCursor.createdAt, cursor_id: page.nextCursor.id },
          { ...options, now, cache },
        )
        assert.deepEqual(
          rest.logs.map((r) => r.requestId),
          ['stored'],
        )
        assert.equal(rest.hasMore, false)
      },
    ),
    { seed: 14502, numRuns: 12, examples: [['2031-01-01T04:30:00+04:30'], ['+275760-09-13T00:00:00.000Z']] },
  )
}

test('a fully displaced first page can resume at the first stored row for legacy timestamp formats', {
  skip: !getTestPgUrl(),
}, async (t) => {
  const db = await openFixture(t)
  await checkLegacyCursor(db)
})

test('only visible live and database rows resolve names, including the attempts of visible stored rows', {
  skip: !getTestPgUrl(),
}, async (t) => {
  const db = await openFixture(t)
  const view = new UsageLogsView(db)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.boolean(), async (limit, hydrated) => {
      const stored = Array.from({ length: 4 }, (_, i) => ({
        id: 's' + i,
        request_id: 'r' + i,
        created_at: iso(-2 * i),
        status: 200,
        user_id: 'u' + i,
        vm_id: 'v' + i,
      }))
      const attempts = stored.map((r, i) => ({
        request_id: r.request_id,
        vm_id: 'attempt' + i,
        started_at: r.created_at,
        attempt_no: 1,
      }))
      const live = Array.from({ length: 7 }, (_, i) => ({
        request_id: 'new' + i,
        in_flight: true,
        created_at: iso(1 - 2 * i),
        user_id: 'l' + i,
      }))
      const fetched = new Map()
      const cache = {
        ...liveCache(live),
        entity: {
          async getEntityNames(table, values) {
            fetched.set(table, values)
            return new Map(values.map((id) => [id, 'name-' + id]))
          },
        },
      }
      const result = await view.listBatchAsync(
        { include_muted: true, limit },
        {
          cache,
          now,
          baseLoader: async () =>
            hydrated
              ? {
                  logs: stored.map((r) => ({
                    id: r.id,
                    requestId: r.request_id,
                    createdAt: r.created_at,
                    userId: r.user_id,
                    vmId: r.vm_id,
                  })),
                }
              : { _rawRows: true, rows: stored, attempts },
        },
      )
      const visible = result.logs.filter((r) => !hydrated || r.inFlight)
      assert.deepEqual((fetched.get('users') || []).toSorted(), visible.map((r) => r.userId).toSorted())
      const dbRows = visible.filter((r) => !r.inFlight)
      assert.deepEqual(
        (fetched.get('vms') || []).toSorted(),
        dbRows.flatMap((r) => [r.vmId, 'attempt' + r.id.slice(1)]).toSorted(),
      )
      for (const row of dbRows) assert.equal(row.providerChain[0].vmName, 'name-attempt' + row.id.slice(1))
    }),
    {
      seed: 14503,
      numRuns: 16,
      examples: [
        [1, false],
        [4, false],
        [2, true],
      ],
    },
  )
})

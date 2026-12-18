import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createFrozenSqliteDatabase } from '../../../scripts/seed-mock-sqlite.mjs'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'

// Upstream 6de9710a5. Only Gemini parent receipts can contain local tool drains.
// A tool flag on another route cannot justify loading its debug record.
test('continuation reads stay confined to Gemini parents with a matching debug record', (t) => {
  const db = createFrozenSqliteDatabase(':memory:')
  t.after(() => db.close())
  const touched = []
  const view = new UsageLogsView({
    prepare(sql) {
      const stmt = db.prepare(sql)
      if (!sql.includes('FROM request_log_debug')) return stmt
      return {
        all(...params) {
          const rows = stmt.all(...params)
          touched.push(...rows.map((r) => r.request_id))
          return rows
        },
      }
    },
  })
  const log = db.prepare(
    'INSERT INTO usage_logs (id, request_id, created_at, via, has_tools, status) VALUES (?, ?, ?, ?, ?, 200)',
  )
  const detail = db.prepare('INSERT INTO request_log_debug (request_id, ts, record_json) VALUES (?, ?, ?)')
  const row = fc.tuple(fc.boolean(), fc.boolean(), fc.boolean())
  fc.assert(
    fc.property(fc.array(row, { minLength: 1, maxLength: 24 }), (entries) => {
      db.exec('DELETE FROM usage_logs; DELETE FROM request_log_debug')
      touched.length = 0
      const expected = []
      entries.forEach(([gemini, tools, drained], i) => {
        const at = new Date(Date.UTC(2031, 0, 1) + i).toISOString()
        const id = 'receipt-' + i
        log.run(id, id, at, gemini ? 'craggemini' : 'local', Number(tools))
        const record = drained
          ? { hop_meta: { tool_continuations: [{ request_id: id + '-tool', tools: ['read'] }] } }
          : { body: 'ordinary' }
        detail.run(id, at, JSON.stringify(record))
        if (gemini && drained) expected.push(id)
      })
      const { logs } = view.listBatch({ limit: 50, include_muted: true })
      assert.deepEqual(touched.sort(), [...expected].sort())
      assert.deepEqual(
        logs.filter((r) => r.toolContinuations?.length).map((r) => r.requestId),
        expected.reverse(),
      )
    }),
    { seed: 183601, numRuns: 52, examples: [[[[false, true, true]]], [[[true, false, false]]]] },
  )
})

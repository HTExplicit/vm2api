import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import fc from 'fast-check'
import pg from 'pg'
import { FAILED_REQUEST_STATES, SLA_OK_ERROR_CODES, isErrorRow } from '../../src/lib/admin/error-class.mjs'
import {
  allowsSiwcCompletion,
  ERROR_PRED,
  SUCCESS_PRED,
  SLA_ERROR_PRED,
  SLA_SUCCESS_PRED,
} from '../../src/lib/db/repos/usage-log-preds.mjs'

const statuses = [null, 0, 100, 199, 200, 299, 300, 302, 399, 400, 401, 429, 499, 500, 503]
const codes = [null, '', 'internal', 'ECONNRESET', ...SLA_OK_ERROR_CODES]
const states = [null, '', 'verified', 'cancelled', 'siwc-prewarm', ...FAILED_REQUEST_STATES]
const row = fc.record({
  via: fc.constantFrom(null, 'codex-kernel', 'codex-siwc', 'siwc-prewarm'),
  status: fc.constantFrom(...statuses),
  error_code: fc.constantFrom(...codes),
  final_state: fc.constantFrom(...states),
})

async function classifiers(t) {
  const connectionString = process.env.VM2API_TEST_PG_URL
  assert.ok(connectionString, 'set VM2API_TEST_PG_URL to an isolated test database')
  const db = new pg.Client({ connectionString })
  await db.connect()
  t.after(() => db.end())
  const sqlite = new DatabaseSync(':memory:')
  t.after(() => sqlite.close())
  const fields = [ERROR_PRED, SUCCESS_PRED, SLA_ERROR_PRED, SLA_SUCCESS_PRED]
    .map((sql, i) => `CASE WHEN ${sql} THEN 1 ELSE 0 END AS f${i}`)
    .join(', ')
  const one = sqlite.prepare(
    `WITH u(status, error_code, final_state, via) AS (VALUES (?, ?, ?, ?)) SELECT ${fields} FROM u`,
  )
  one.setReturnArrays(true)
  return async (rows) => {
    const input = rows.map((r) => [r.status, r.error_code, r.final_state, r.via ?? null])
    const local = input.map((args) => one.get(...args))
    const result = await db.query({
      text: `SELECT ${fields} FROM unnest($1::int[], $2::text[], $3::text[], $4::text[])
        WITH ORDINALITY AS u(status, error_code, final_state, via, pos) ORDER BY pos`,
      rowMode: 'array',
      values: [0, 1, 2, 3].map((i) => input.map((args) => args[i])),
    })
    assert.deepEqual(result.rows, local)
    return local
  }
}

test('d6bac37b1 SQLite and PostgreSQL agree with request outcomes, including cancellation and prewarm', async (t) => {
  const classify = await classifiers(t)
  await fc.assert(
    fc.asyncProperty(fc.array(row, { minLength: 1, maxLength: 48 }), async (rows) => {
      const actual = await classify(rows)
      for (const [i, r] of rows.entries()) {
        const error = isErrorRow(r)
        const known = r.via === 'codex-siwc' && Boolean(r.final_state)
        const delivered = r.final_state === 'verified' && !r.error_code && r.status >= 200 && r.status < 300
        const eligible = r.final_state !== 'siwc-prewarm' && r.via !== 'siwc-prewarm' && (!known || delivered)
        assert.equal(allowsSiwcCompletion(r), eligible, JSON.stringify(r))
        const success = r.status != null && r.status < 400 && !error && eligible
        assert.deepEqual(actual[i].slice(0, 2), [Number(error), Number(success)], JSON.stringify(r))
        assert.ok(actual[i][2] + actual[i][3] <= 1)
      }
    }),
    {
      seed: 351612,
      numRuns: 72,
      examples: [
        [
          statuses.flatMap((status) =>
            states.flatMap((final_state) =>
              [null, '', 'client_cancelled', 'internal'].map((error_code) => ({
                via: 'codex-siwc',
                status,
                final_state,
                error_code,
              })),
            ),
          ),
        ],
      ],
    },
  )
})

test('SLA counts explicit terminal errors before headers without treating missing status as HTTP 429', async (t) => {
  const classify = await classifiers(t)
  const combinations = statuses.flatMap((status) =>
    codes.flatMap((error_code) => states.map((final_state) => ({ status, error_code, final_state }))),
  )
  await fc.assert(
    fc.asyncProperty(fc.array(row, { minLength: 1, maxLength: 48 }), async (rows) => {
      const actual = await classify(rows)
      for (const [i, r] of rows.entries()) {
        const exempt = r.status === 429 || SLA_OK_ERROR_CODES.has(r.error_code)
        const failure = isErrorRow(r) && !exempt
        const success =
          exempt || (r.status != null && r.status < 400 && !isErrorRow(r) && r.final_state !== 'siwc-prewarm')
        assert.deepEqual(actual[i].slice(2), [Number(failure), Number(success)], JSON.stringify(r))
        if (failure || success) continue
        assert.ok(
          r.status == null || r.final_state === 'siwc-prewarm' || (r.status === 499 && r.final_state === 'cancelled'),
          'every neutral row must match the partial index',
        )
      }
    }),
    {
      seed: 126890,
      numRuns: 96,
      examples: [
        [combinations],
        [
          [
            { status: null, error_code: null, final_state: 'transport_error' },
            { status: null, error_code: 'ECONNRESET', final_state: null },
            { status: null, error_code: 'client_cancelled', final_state: 'cancelled' },
            { status: null, error_code: null, final_state: null },
          ],
        ],
      ],
    },
  )
})

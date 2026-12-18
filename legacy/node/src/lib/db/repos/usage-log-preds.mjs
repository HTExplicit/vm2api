/**
 * SQL predicates over `usage_logs` shared by every reader (legacy request-log
 * repo, scrolling log view, statistics). Columns are unqualified: callers query
 * `usage_logs` without joins and resolve display names separately.
 */

import { FAILED_REQUEST_STATES, ignoredErrorSqlList, slaOkErrorSqlList } from '../../admin/error-class.mjs'

const IGNORED_CODES_SQL = ignoredErrorSqlList()
const SLA_OK_CODES_SQL = slaOkErrorSqlList()

export const UNPRICED_MODEL = 'unpriced'

const CANCEL_PRED = `((status IS NULL OR status < 400 OR status = 499) AND (final_state = 'cancelled' OR error_code IN (${IGNORED_CODES_SQL})))`
const FAILED_STATE_PRED = `final_state IN (${FAILED_REQUEST_STATES.map((state) => `'${state}'`).join(', ')})`
export const ERROR_PRED = `(NOT COALESCE(${CANCEL_PRED}, FALSE) AND (status >= 400 OR (error_code IS NOT NULL AND error_code != '') OR ${FAILED_STATE_PRED}))`
export const SIWC_PREWARM_PRED = "(COALESCE(final_state, '') = 'siwc-prewarm')"
// Preserve each reader's existing HTTP rules for legacy rows and other providers.
// A known SIWC terminal state, however, requires a verified, error-free 2xx.
export const SIWC_COMPLETION_PRED = `(NOT ${SIWC_PREWARM_PRED} AND COALESCE(via, '') <> 'siwc-prewarm' AND (
  COALESCE(via, '') <> 'codex-siwc' OR COALESCE(final_state, '') = '' OR
  (final_state = 'verified' AND status BETWEEN 200 AND 299 AND COALESCE(error_code, '') = '')
))`

export function allowsSiwcCompletion(row) {
  if (row.final_state === 'siwc-prewarm' || row.via === 'siwc-prewarm') return false
  if (row.via !== 'codex-siwc' || !row.final_state) return true
  return row.final_state === 'verified' && row.status >= 200 && row.status < 300 && !row.error_code
}

const HTTP_SUCCESS_PRED = `(status < 400 AND NOT ${SIWC_PREWARM_PRED} AND NOT COALESCE(${ERROR_PRED}, FALSE))`
export const SUCCESS_PRED = `(${HTTP_SUCCESS_PRED} AND ${SIWC_COMPLETION_PRED})`
// A transport failure can precede HTTP headers. NULL must not turn NOT exempt into UNKNOWN.
const SLA_OK_PRED = `(COALESCE(status = 429, FALSE) OR (error_code IS NOT NULL AND error_code != '' AND error_code IN (${SLA_OK_CODES_SQL})))`
export const SLA_SUCCESS_PRED = `(${HTTP_SUCCESS_PRED} OR ${SLA_OK_PRED})`
export const SLA_ERROR_PRED = `(${ERROR_PRED} AND NOT (${SLA_OK_PRED}))`

// After migration 037 every row stores disjoint input. Prompt (cache hit
// denominator) is the input-side total; total tokens also include output.
export const PROMPT_TOKENS_SQL =
  'COALESCE(input_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_creation_tokens, 0)'
export const TOTAL_TOKENS_SQL =
  'COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_creation_tokens, 0)'

export function totalTokens(row = {}) {
  return (
    (Number(row.input_tokens) || 0) +
    (Number(row.output_tokens) || 0) +
    (Number(row.cache_read_tokens) || 0) +
    (Number(row.cache_creation_tokens) || 0)
  )
}

/** Rows a panel `user` owns: own user_id, one of their live keys, or served by a slot they owned at the time. */
export function ownerPred(ownerUserId) {
  const id = String(ownerUserId || '').trim()
  if (!id) return { sql: '', params: [] }
  return {
    sql: `(user_id = ? OR api_key_id IN (SELECT id FROM api_keys WHERE user_id = ? AND deleted_at IS NULL) OR vm_owner_user_id = ?)`,
    params: [id, id, id],
  }
}

/** PostgreSQL `$N`-parameterized variant of `ownerPred` for native async `pg.Pool` queries. */
export function ownerPredPg(ownerUserId, startIndex = 1) {
  const id = String(ownerUserId || '').trim()
  if (!id) return { sql: '', params: [] }
  const p = `$${startIndex}`
  return {
    sql: `(user_id = ${p} OR api_key_id IN (SELECT id FROM api_keys WHERE user_id = ${p} AND deleted_at IS NULL) OR vm_owner_user_id = ${p})`,
    params: [id],
  }
}

/** Milliseconds from the start of an attempt to the completion of its receipt. */
export function attemptElapsedMsSql(attempt, receipt, postgres) {
  const start = `${attempt}.started_at`
  const end = `${receipt}.created_at`
  // SQLite exposes Julian days as doubles. Compare the elapsed time at its stored millisecond precision.
  return postgres
    ? `(EXTRACT(EPOCH FROM (CAST(${end} AS timestamptz) - CAST(${start} AS timestamptz))) * 1000)`
    : `ROUND((julianday(${end}) - julianday(${start})) * 86400000)`
}

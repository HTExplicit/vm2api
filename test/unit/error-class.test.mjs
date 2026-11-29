import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyRequestError,
  collectErrors,
  enrichLogRow,
  excludeErrorClassSql,
  resolveMutedErrorClasses,
} from '../../src/lib/admin/error-class.mjs'

test('classifyRequestError maps known codes and statuses', () => {
  assert.equal(classifyRequestError({ status: 200 }), null)
  assert.equal(classifyRequestError({ status: 503, error_code: 'server_overloaded' }).error_class, 'overloaded')
  assert.equal(classifyRequestError({ status: 429, error_code: 'upstream_rate_limit' }).error_class, 'rate_limit')
  assert.equal(classifyRequestError({ status: 429, error_code: 'session_queue_timeout' }).error_owner, 'platform')
  assert.equal(classifyRequestError({ status: 429, error_code: 'subscription_sharing_usage_limit_exceeded' }).error_owner, 'provider')
  assert.equal(classifyRequestError({ status: 400, error_code: 'invalid_json' }).error_class, 'request')
  assert.equal(classifyRequestError({ status: 400, error_code: 'api_key_model_not_allowed' }).error_class, 'request')
  assert.equal(
    classifyRequestError({ status: 400, error_message: 'thinking signature invalid' }).error_class,
    'signature',
  )
  assert.equal(classifyRequestError({ status: 401, error_code: 'invalid_api_key' }).error_class, 'auth')
  assert.equal(
    classifyRequestError({
      status: 401,
      error_code: 'auth_failed',
      error_message: 'missing or invalid credentials',
    }).error_class,
    'auth',
  )
  assert.equal(
    classifyRequestError({
      status: 401,
      error_message: 'Invalid credentials',
    }).error_class,
    'auth',
  )
  assert.equal(classifyRequestError({ status: 403, error_code: 'api_key_expired' }).error_class, 'auth')
  assert.equal(classifyRequestError({ status: 403, error_code: 'distill_blocked' }).error_class, 'distill')
  assert.equal(classifyRequestError({ status: 400, error_code: 'refusal_guard' }).error_class, 'refusal')
  assert.equal(classifyRequestError({ status: 403, error_code: 'refusal_guard' }).error_class, 'refusal')
  assert.equal(classifyRequestError({ status: 500, error_code: 'refusal_guard' }).error_class, 'refusal')
  assert.equal(classifyRequestError({ status: 503, error_code: 'refusal_guard' }).error_class, 'refusal')
  assert.equal(classifyRequestError({ status: 401, error_code: 'upstream_auth_error' }).error_class, 'credential')
  assert.equal(
    classifyRequestError({
      status: 401,
      error_code: 'upstream_auth_error',
      error_message: 'OAuth access token has been revoked',
      vm_id: 'vm-05',
    }).error_class,
    'credential',
  )
  assert.equal(classifyRequestError({ status: 504, error_code: 'upstream_timeout' }).error_class, 'timeout')
  assert.equal(classifyRequestError({ status: 503, error_code: 'slot_busy' }).error_class, 'overloaded')
  assert.equal(classifyRequestError({ status: 503, error_code: 'wrap_connection_error' }).error_class, 'other')
  assert.equal(classifyRequestError({ status: 503 }).error_class, 'unavailable')
  assert.equal(classifyRequestError({ status: 529 }).error_class, 'overloaded')
  assert.equal(classifyRequestError({ status: 503, error_code: 'kernel_unavailable' }).error_class, 'other')
  assert.equal(classifyRequestError({ status: 529, error_code: 'pool_overload_cooldown' }).error_class, 'overloaded')
  assert.equal(classifyRequestError({ status: 429, error_code: 'pool_rate_limited' }).error_class, 'rate_limit')
  assert.equal(classifyRequestError({ status: 403, error_message: 'Just a moment Cloudflare' }).error_class, 'proxy')
  assert.equal(
    classifyRequestError({
      status: 400,
      error_code: 'upstream_invalid_request',
      error_message: 'Invalid `signature` in thinking block',
    }).error_class,
    'signature',
  )
  assert.equal(
    classifyRequestError({
      status: 400,
      error_code: 'upstream_invalid_request',
      error_message:
        'API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy',
    }).error_class,
    'refusal',
  )
  assert.equal(
    classifyRequestError({
      status: 400,
      error_code: 'upstream_invalid_request',
      error_message: 'HTTP 400: Third-party apps now draw from your extra usage, not your plan limits.',
      vm_id: 'vm-billing',
    }).error_class,
    'request',
  )
  assert.equal(
    classifyRequestError({
      status: 400,
      error_code: 'refusal_guard',
      error_message:
        'Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage and keep going.',
    }).error_class,
    'request',
  )
  assert.equal(
    classifyRequestError({
      status: 400,
      error_code: 'third_party_client',
      error_message: 'Anthropic 将此请求识别为第三方客户端',
    }).error_class,
    'request',
  )
  assert.equal(
    classifyRequestError({
      status: 503,
      error_code: 'upstream_error',
      error_message: 'no third-party apps allowed on this subscription',
    }).error_class,
    'request',
  )
  assert.equal(classifyRequestError({ status: 400, error_code: 'entitlement_required' }).error_class, 'quota')
  assert.equal(
    classifyRequestError({
      status: 400,
      error_code: 'upstream_invalid_request',
      error_message: 'max_tokens: 1 is too small',
    }).error_class,
    'request',
  )
  for (const row of [
    {
      status: 400,
      error_code: 'upstream_invalid_request',
      error_message: 'tools.0.advisor_20260301.input_schema: Extra inputs are not permitted',
    },
    {
      status: 400,
      error_code: 'upstream_invalid_request',
      error_message:
        "tools.0: Input tag 'advisor_20260301' found using 'type' does not match any of the expected tags: 'bash_20250124'",
    },
    {
      status: 400,
      error_code: 'gateway_protocol_error',
      error_message: 'synthetic protocol mismatch',
    },
  ]) {
    const cls = classifyRequestError(row)
    assert.equal(cls.error_class, 'gateway_protocol', row.error_message)
    assert.equal(cls.error_owner, 'platform', row.error_message)
  }
  assert.equal(
    classifyRequestError({
      status: 401,
      error_code: 'upstream_auth_error',
      vm_id: 'slot',
      error_message: 'Usage Policy quoted inside an auth failure',
    }).error_class,
    'credential',
  )
  assert.equal(
    classifyRequestError({
      status: 503,
      error_code: 'upstream_error',
      error_message: '服务器负载过高稍后重试',
    }).error_class,
    'overloaded',
  )
  assert.equal(classifyRequestError({ status: 200, error_code: 'client_cancelled' }), null)
  assert.equal(classifyRequestError({ status: 499, error_code: 'client_cancelled' }), null)
  assert.equal(classifyRequestError({ status: 502, error_code: 'ECONNRESET' }).error_class, 'transport')
  assert.equal(classifyRequestError({ status: 200, error_code: 'stream_incomplete' }).error_class, 'incomplete')
  assert.equal(classifyRequestError({ status: 200, error_message: 'stream first-byte timeout' }), null)
})

test('committed stream errors remain classified and collected while client cancellations stay ignored', () => {
  const failed = { status: 200, error_code: 'ECONNRESET', final_state: 'incomplete', error_message: '' }
  assert.equal(enrichLogRow({ status: 200, error_code: 'ECONNRESET', final_state: null }).final_state, 'incomplete')
  assert.equal(
    enrichLogRow({ status: 200, error_code: 'client_cancelled', final_state: null }).final_state,
    'cancelled',
  )
  assert.equal(enrichLogRow({ status: 200, final_state: 'verified' }).final_state, 'verified')
  assert.equal(classifyRequestError(failed).error_class, 'transport')
  assert.equal(classifyRequestError({ status: 200, error_code: 'upstream_error' }).error_class, 'upstream')
  const bag = collectErrors([
    { ...failed, request_id: 'reset-one' },
    { ...failed, request_id: 'reset-two' },
    { status: 200 },
    { status: 200, error_code: 'client_cancelled' },
    { status: 499, error_code: 'client_cancelled' },
  ])
  assert.equal(bag.total, 2)
  assert.equal(bag.by_class[0].id, 'transport')
  assert.equal(bag.by_class[0].count, 2)
  assert.equal(bag.by_code[0].error_code, 'ECONNRESET')
})

test('collectErrors groups by class and code', () => {
  const bag = collectErrors([
    {
      ts: '2026-08-20T01:00:00Z',
      request_id: 'a',
      status: 503,
      error_code: 'server_overloaded',
      error_message: '负载过高',
    },
    {
      ts: '2026-08-20T01:01:00Z',
      request_id: 'b',
      status: 503,
      error_code: 'server_overloaded',
      error_message: '负载过高',
    },
    { ts: '2026-08-20T01:02:00Z', request_id: 'c', status: 429, error_code: 'upstream_rate_limit' },
    { ts: '2026-08-20T01:03:00Z', request_id: 'd', status: 200 },
  ])
  assert.equal(bag.total, 3)
  assert.equal(bag.by_class[0].id, 'overloaded')
  assert.equal(bag.by_class[0].count, 2)
  assert.equal(bag.by_code[0].error_code, 'server_overloaded')
  assert.equal(bag.recent.length, 3)
  assert.equal(enrichLogRow({ status: 503, error_code: 'server_overloaded' }).error_label, '过载排队')
})

test('transport, explicit deadlines, incomplete protocol and cancellation describe different facts', () => {
  assert.equal(
    classifyRequestError({
      status: 200,
      error_code: 'codex_upstream',
      error_message: 'OAuth token revoked',
      vm_id: 'test-slot',
      final_state: 'incomplete',
    }).error_class,
    'credential',
  )
  assert.equal(
    classifyRequestError({
      status: 200,
      error_code: 'codex_upstream',
      error_message: 'SOCKS proxy refused connection',
      final_state: 'incomplete',
    }).error_class,
    'proxy',
  )
  for (const error_code of ['ECONNRESET', 'aborted', 'ERR_STREAM_PREMATURE_CLOSE']) {
    const result = classifyRequestError({
      status: 200,
      error_code,
      error_message: 'aborted',
      final_state: 'incomplete',
    })
    assert.equal(result.error_class, 'transport')
    assert.equal(result.error_owner, null)
  }
  assert.equal(classifyRequestError({ status: 200, error_code: 'worker_timeout' }).error_class, 'timeout')
  assert.equal(
    classifyRequestError({ status: 200, error_code: 'stream_incomplete', error_message: 'max_output_tokens' })
      .error_class,
    'incomplete',
  )
  assert.equal(
    classifyRequestError({ status: 200, error_code: 'upstream_stream_incomplete', error_message: 'job idle timeout' })
      .error_class,
    'timeout',
  )
  assert.equal(classifyRequestError({ status: 200, final_state: 'incomplete' }).error_class, 'incomplete')
  assert.equal(classifyRequestError({ status: 499, final_state: 'cancelled' }), null)
  assert.equal(classifyRequestError({ status: 500, final_state: 'cancelled' }).error_class, 'upstream')
})

test('resolveMutedErrorClasses defaults to auth and accepts an empty list', () => {
  assert.deepEqual(resolveMutedErrorClasses(null), ['auth'])
  assert.deepEqual(resolveMutedErrorClasses(undefined), ['auth'])
  assert.deepEqual(resolveMutedErrorClasses([]), [])
  assert.deepEqual(resolveMutedErrorClasses(['auth', 'nope']), ['auth'])
})

test('excludeErrorClassSql hides ingress auth without dropping oauth credential 401s', () => {
  const sql = excludeErrorClassSql('auth')
  assert.match(sql, /invalid_api_key/)
  assert.match(sql, /NOT \(/)
  assert.match(sql, /IFNULL\(error_code/)
  assert.match(sql, /upstream_auth_error/)
})

test('default auth mute keeps policy 403s that already name a non-auth class', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE logs (status INTEGER, error_code TEXT, vm_id TEXT)')
  const insert = db.prepare('INSERT INTO logs VALUES (?, ?, ?)')
  for (const row of [
    [401, 'invalid_api_key', null],
    [403, null, null],
    [403, 'claude_code_only', null],
    [403, 'key_group_mismatch', null],
    [403, 'distill_blocked', null],
    [401, 'upstream_auth_error', null],
  ]) {
    insert.run(...row)
  }
  const kept = db
    .prepare(`SELECT error_code FROM logs WHERE ${excludeErrorClassSql('auth')}`)
    .all()
    .map((r) => r.error_code)
  assert.deepEqual(kept.sort(), ['claude_code_only', 'distill_blocked', 'key_group_mismatch', 'upstream_auth_error'])
})

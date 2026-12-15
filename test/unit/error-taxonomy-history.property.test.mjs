import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { classifyRequestError } from '../../src/lib/admin/error-class.mjs'

const options = { numRuns: 32, includeErrorInReport: true }
const classify = (status, error_code, error_message) => classifyRequestError({ status, error_code, error_message })

test('fork 1ec7209e6 keeps terminal stream errors after HTTP headers were sent', () => {
  const cases = [
    ['ECONNRESET', 'transport'],
    ['EPIPE', 'transport'],
    ['worker_timeout', 'timeout'],
    ['stream_incomplete', 'incomplete'],
    ['upstream_stream_incomplete', 'incomplete'],
  ]
  fc.assert(
    fc.property(fc.integer({ min: 200, max: 299 }), fc.constantFrom(...cases), (status, [code, expected]) => {
      assert.equal(classify(status, code)?.error_class, expected)
      assert.equal(classify(status, 'stream_incomplete', 'deadline exceeded')?.error_class, 'timeout')
      assert.equal(classify(status, null), null)
    }),
    { ...options, seed: 183701 },
  )
})

test('upstream 4084b0da5 attributes extra-usage client restrictions to the request', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('refusal_guard', 'upstream_invalid_request', 'third_party_client'),
      fc.constantFrom('Third-party', 'third party', 'THIRDPARTY'),
      fc.nat(9000),
      (code, prefix, detail) => {
        const text = prefix + ' apps now draw from your extra usage (' + detail + ')'
        assert.equal(classify(400, code, text)?.error_class, 'request')
        assert.equal(classify(401, 'invalid_api_key', text)?.error_class, 'auth')
        assert.equal(classify(401, 'upstream_auth_error', text)?.error_class, 'credential')
      },
    ),
    { ...options, seed: 183702, examples: [['refusal_guard', 'Third-party', 0]] },
  )
})

test('upstream 548fef33d attributes oversized image responses to the request', () => {
  fc.assert(
    fc.property(fc.constantFrom(413, 400, 422), fc.nat(1_000_000), (status, bytes) => {
      assert.equal(classify(status, 'image_too_large', 'size=' + bytes)?.error_class, 'request')
    }),
    { ...options, seed: 183703, examples: [[413, 1]] },
  )
})

test('upstream 289895c29 ignores explicit inference cancellations but retains server failures', () => {
  fc.assert(
    fc.property(fc.constantFrom(499, 200, null, 204), fc.integer({ min: 500, max: 599 }), (status, failed) => {
      assert.equal(classify(status, 'gemini_inference_cancelled'), null)
      assert.ok(classify(failed, 'gemini_inference_cancelled'))
    }),
    { ...options, seed: 183704, examples: [[499, 500]] },
  )
})

test('upstream 0596a1b80 separates advisor schema errors from ordinary malformed input', () => {
  fc.assert(
    fc.property(fc.nat(4096), fc.nat(1000), fc.boolean(), (index, suffix, schema) => {
      const tag = 'advisor_' + suffix
      const text = schema
        ? 'tools.' + index + '.' + tag + '.input_schema: Extra inputs are not permitted'
        : "Input tag '" + tag + "' found using 'type' does not match"
      const problem = classify(400, 'upstream_invalid_request', text)
      assert.equal(problem?.error_class, 'gateway_protocol')
      assert.equal(problem?.error_owner, 'platform')
      assert.equal(classify(400, 'upstream_invalid_request', 'bad input')?.error_class, 'request')
    }),
    { ...options, seed: 183705 },
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { classifyRequestError } from '../../src/lib/admin/error-class.mjs'

test('fork 83d97bdf8 classifies a committed HTTP 200 with an explicit stream failure code', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('ECONNRESET', 'EPIPE', 'upstream_timeout', 'stream_incomplete'),
      fc.option(fc.string({ maxLength: 16 }), { nil: null }),
      (code, request_id) => {
        assert.ok(classifyRequestError({ status: 200, error_code: code, request_id }), 'committed stream failure')
        assert.equal(classifyRequestError({ status: 200, error_code: 'client_cancelled', request_id }), null)
      },
    ),
    { seed: 99002 },
  )
})

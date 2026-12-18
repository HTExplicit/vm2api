import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { mapUpstreamError, rewritePoolErrorForClient } from '../../src/lib/core/errors.mjs'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'

test('fork e801da794: only a local API catalog miss overrides the normal client error code', () => {
  const { mapProtocolClientError } = createHandleProtocol({ routingConfig: {} })
  fc.assert(
    fc.property(
      fc.constantFrom(404, 400, 422),
      fc.constantFrom('api-kernel', 'pool'),
      fc.constantFrom('model_not_found', 'resource_missing', undefined),
      fc.constantFrom(undefined, null, '', 'endpoint-a'),
      fc.nat(),
      (status, via, code, endpointId, id) => {
        const body = { error: { code, message: 'Catalog lookup ' + id } }
        const expected = rewritePoolErrorForClient(mapUpstreamError(status, body, {}), body)
        const isLocalMiss = status === 404 && via === 'api-kernel' && !endpointId && code === 'model_not_found'
        if (isLocalMiss) expected.body.error.code = 'model_not_found'
        const log = {}
        const mapped = mapProtocolClientError({ status, via, endpointId, body }, log, 'api_error')
        assert.equal(mapped.status, expected.status)
        assert.deepEqual(mapped.body, expected.body)
        if (isLocalMiss) assert.equal(log.error_code, 'model_not_found')
      },
    ),
    {
      seed: 1250301,
      numRuns: 160,
      examples: [
        [404, 'api-kernel', 'model_not_found', undefined, 0],
        [404, 'api-kernel', 'model_not_found', 'endpoint-a', 0],
      ],
    },
  )
})

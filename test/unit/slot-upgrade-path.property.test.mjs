import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { SlotBrowserManager } from '../../src/lib/browser/slot-browser-manager.mjs'

// 70485a21c. No listener, live browser or valid grant is needed to reject bad encoding.
test('70485a21c rejects undecodable slot names before accessing any browser state', () => {
  const part = fc
    .array(fc.constantFrom('a', '9', '_', '-', '%20', '%C3%A9', '%25'), { maxLength: 10 })
    .map((xs) => xs.join(''))
  fc.assert(
    fc.property(
      part,
      fc.constantFrom('%', '%0', '%ZZ', '%80', '%C0%AF', '%E2%82', '%F4%90%80%80'),
      part,
      fc.boolean(),
      (prefix, broken, suffix, legacy) => {
        // Keep bare/truncated escapes at the end so suffix hex digits cannot repair them.
        const id = prefix + suffix + broken
        const url = '/api/panel/vms/' + id + (legacy ? '/openai-api' : '') + '/browser'
        const responses = []
        const socket = { end: (response) => responses.push(response) }
        const upgrade = SlotBrowserManager.prototype.handleUpgrade
        assert.equal(upgrade.call({}, { url }, socket, Buffer.alloc(0)), true)
        assert.deepEqual(responses, ['HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'])
        assert.equal(upgrade.call({}, { url: url + '/extra' }, socket, Buffer.alloc(0)), false)
        assert.equal(responses.length, 1)
      },
    ),
    {
      seed: 18321,
      numRuns: 120,
      examples: [
        ['', '%', '', false],
        ['a', '%ZZ', 'b', true],
      ],
    },
  )
})

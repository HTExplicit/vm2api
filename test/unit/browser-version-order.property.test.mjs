import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { browserUpdateStatus, compareBrowserVersions } from '../../src/lib/browser/account-browser-runtime.mjs'

test('decimal builds are ordered exactly even beyond floating point precision', () => {
  const components = { browser: 'a', fingerprints: 'b', widevine: 'c' }
  const release = (build) => ({ installed: true, minSdkVersion: '1', version: '157.0.0.1', build, components })
  const build = fc.bigInt({ min: 0n, max: 10n ** 80n })
  fc.assert(
    fc.property(build, fc.nat(8), (a, zeros) => {
      const prefix = '0'.repeat(zeros)
      const older = '2.' + prefix + a
      const newer = '2.' + (a + 1n)
      assert.equal(compareBrowserVersions(older, newer), -1)
      assert.equal(compareBrowserVersions(newer, older), 1)
      assert.equal(compareBrowserVersions(older, '02.' + a + '.00'), 0)
      assert.equal(browserUpdateStatus(release(newer), release(older), { retry: true }), 'newer_installed')
      assert.equal(browserUpdateStatus(release(older), release(newer)), 'update_available')
    }),
    {
      seed: 18326,
      numRuns: 120,
      examples: [
        [9007199254740992n, 0],
        [9n, 3],
        [0n, 2],
      ],
    },
  )
})

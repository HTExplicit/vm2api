import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { verifyLocalBrowserPage } from '../../src/lib/browser/local-browser-fixture.mjs'

// b9a3dcc6f. Model a page without a working console sentinel. Both browser
// drivers must finish a local navigation before the input and screenshot checks.
test('b9a3dcc6f the local browser check depends on load, input and image bytes, never console events', async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.integer({ min: 0, max: 128 }), async (echo, size) => {
      const calls = []
      let input, output
      const click = async () => {
        calls.push('click')
        output = echo ? input : ''
      }
      const page = {
        setContent: () => assert.fail('console sentinel unavailable'),
        async goto(url, { waitUntil }) {
          assert.match(url, /^data:text\/html;charset=utf-8,/)
          assert.equal(waitUntil, 'load')
          await Promise.resolve()
          calls.push('load')
        },
        locator(name) {
          if (name === '#name')
            return {
              fill(value) {
                calls.push('fill')
                input = value
              },
            }
          if (name === 'output') return { textContent: () => output }
          assert.equal(name, 'aria/Check[role="button"]')
          return { click }
        },
        getByRole: () => ({ click }),
        $eval: (name, read) => read({ textContent: output }),
        screenshot({ type }) {
          assert.equal(type, 'png')
          calls.push('screenshot')
          return Buffer.alloc(size)
        },
      }
      if (!echo) await assert.rejects(verifyLocalBrowserPage(page), /输入验证失败/)
      else if (!size) await assert.rejects(verifyLocalBrowserPage(page), /截图验证失败/)
      else await verifyLocalBrowserPage(page)
      assert.deepEqual(calls, ['load', 'fill', 'click', ...(echo ? ['screenshot'] : [])])
    }),
    {
      seed: 18327,
      numRuns: 20,
      examples: [
        [true, 1],
        [true, 0],
        [false, 1],
      ],
    },
  )
})

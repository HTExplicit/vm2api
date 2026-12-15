import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { transform } from 'esbuild'
import fc from 'fast-check'
import { chromium } from 'playwright-core'

test('clearing Pelican history deletes exactly one scope, including adjacent UTF-16 keys', async (t) => {
  assert.ok(process.env.UI_BROWSER_EXE, 'UI_BROWSER_EXE must point to an installed test Chromium')
  const browser = await chromium.launch({ executablePath: process.env.UI_BROWSER_EXE, headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const source = await readFile(new URL('../../web/src/features/pelican/storage.ts', import.meta.url), 'utf8')
  const { code } = await transform(source, { loader: 'ts', format: 'esm' })
  await page.route('http://127.0.0.1/**', (route) =>
    route.request().url().endsWith('/storage.js')
      ? route.fulfill({ contentType: 'text/javascript', body: code })
      : route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>History fixture</title>' }),
  )
  await page.goto('http://127.0.0.1/')
  const key = fc
    .array(fc.constantFrom('a', '中', '\0', '\uffff', '🙃', '\ud800', '\udfff'), { maxLength: 6 })
    .map((parts) => parts.join(''))
  await fc.assert(
    fc.asyncProperty(key, key, key, async (scope, other, id) => {
      const actual = await page.evaluate(
        async ({ scope, other, id }) => {
          const storage = await import('/storage.js')
          const scopes = [...new Set([scope, scope + '\0', scope + '\0x', scope + '\uffff', scope.slice(0, -1), other])]
          const before = []
          for (const [i, owner] of scopes.entries()) {
            for (const [j, key] of [id, id + '\uffff'].entries()) {
              await storage.savePelicanBatch(owner, {
                id: key,
                createdAt: j,
                model: String(i),
                reasoningEffort: 'high',
                results: [],
              })
            }
            before.push(await storage.loadPelicanBatches(owner))
          }
          await storage.clearPelicanBatches(scope)
          await storage.clearPelicanBatches(scope)
          const after = await Promise.all(scopes.map((owner) => storage.loadPelicanBatches(owner)))
          // Clear this trial's fixture only after recording what survived on disk.
          await Promise.all(scopes.map((owner) => storage.clearPelicanBatches(owner)))
          return { before, after }
        },
        { scope, other, id },
      )
      assert.deepEqual(
        actual.before[0].map((batch) => batch.id),
        [id + '\uffff', id],
      )
      assert.deepEqual(actual.after, [[], ...actual.before.slice(1)])
    }),
    {
      seed: 12503,
      numRuns: 32,
      examples: [
        ['', 'x', ''],
        ['a\0', 'a', '\uffff'],
      ],
    },
  )
})

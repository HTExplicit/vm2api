// Run from the repository root with UI_BROWSER_EXE and local historical objects.
import assert from 'node:assert/strict'
import { file as source } from './local-git.mjs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import fc from 'fast-check'

const { chromium } = createRequire(path.resolve('package.json'))('playwright-core')
const smoke = 'scripts/smoke-openai-apikey-ui.mjs'
let browser
test.before(async () => {
  assert.ok(process.env.UI_BROWSER_EXE)
  browser = await chromium.launch({
    executablePath: process.env.UI_BROWSER_EXE,
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--no-default-browser-check'],
  })
})
test.after(() => browser?.close())
async function offline(t) {
  const page = await browser.newPage({ offline: true })
  const requests = []
  page.on('request', (req) => requests.push(req.url()))
  page.setDefaultTimeout(1500)
  t.after(async () => {
    await page.close()
    assert.deepEqual(requests, [])
  })
  return page
}

test('653cb42ce header lookup follows the button when the accessible header has additional text', async (t) => {
  const page = await offline(t)
  function setup(rev, hash) {
    const script = source(rev, smoke)
    const start = script.indexOf('await vmSearch.clear()') + 'await vmSearch.clear()'.length
    const code = script.slice(start, script.indexOf('  const vmRow =', start)).trim()
    assert.equal(createHash('sha256').update(code).digest('hex'), hash)
    return runInNewContext(
      '(async (page,vmTable)=>{' + code + '})',
      { assert },
      { timeout: 500, contextCodeGeneration: { strings: false, wasm: false } },
    )
  }
  const old = setup('653cb42ce^', '880d01872685641ed72371fa2f3eb362dbd329245a9304c5de8de5a8be72d8ac')
  const fixed = setup('653cb42ce', 'b5a11f6f954111d69235defb2e5732e27a4a3026f223039a9d752d538984a669')
  const view = source('653cb42ce', 'web/src/features/vm/vm-list-table.tsx')
  assert.ok(view.includes("role='columnheader'"))
  const table = page.locator('#vm')
  const render = async (amount, position) => {
    const cells = Array.from({ length: amount }, (_, i) => '<th>' + (i + 1) + '</th>')
    cells.splice(
      position,
      0,
      '<th role="columnheader" aria-sort="none">Usage <button onclick="this.parentNode.setAttribute(\'aria-sort\',\'descending\')">5H</button></th>',
    )
    await page.setContent('<button>5H</button><table id="vm"><thead><tr>' + cells.join('') + '</tr></thead></table>')
  }
  // A single unscoped th lacks a column-header role. Preserve this
  // counterexample and match the actual component's explicit role above.
  await page.setContent('<table id="vm"><thead><tr><th>Usage <button>5H</button></th></tr></thead></table>')
  assert.equal(await table.getByRole('columnheader').count(), 0)
  await render(1, 1)
  page.setDefaultTimeout(200)
  await assert.rejects(old(page, table), (e) => e.name === 'TimeoutError' && e.message.includes('getAttribute'))
  page.setDefaultTimeout(1500)
  await fc.assert(
    fc.asyncProperty(fc.nat(20), fc.boolean(), async (width, first) => {
      await render(width, first ? 0 : Math.floor(width / 2))
      await fixed(page, table)
      assert.equal(await table.locator('th[aria-sort="descending"]').count(), 1)
    }),
    {
      includeErrorInReport: true,
      seed: 512072,
      numRuns: 14,
      examples: [
        [0, true],
        [12, false],
      ],
    },
  )
})

test('34a0ccadd 14400e451 list smoke locators match their own revision of the search and weekly labels', async (t) => {
  const page = await offline(t)
  const vm = 'web/src/features/vm/'
  const placeholder = (ref) => source(ref, smoke).match(/const vmSearch = page\.getByPlaceholder\('([^']+)'\)/)[1]
  const current = placeholder('34a0ccadd'),
    old = placeholder('34a0ccadd^')
  assert.ok(source('34a0ccadd', vm + 'list-page.tsx').includes(current))
  const scheduling = 'test/browser/scheduling.test.mjs'
  const earlier = source('14400e451^', scheduling)
  const now = source('14400e451', scheduling)
  const columns = ['今日请求数', '7 天窗口花费']
  const button = '近 7 天'
  for (const name of columns) {
    assert.ok(source('14400e451', vm + 'vm-list-table.tsx').includes(name))
    assert.ok(now.includes("'" + name + "'") && !earlier.includes("'" + name + "'"))
  }
  assert.ok(source('14400e451', vm + 'vm-row-detail.tsx').includes(button))
  assert.ok(now.includes("name: '" + button + "', exact: true"))
  for (const order of [columns, columns.toReversed()]) {
    await page.setContent(
      '<input><input placeholder="other"><table><tr>' +
        order.map((s) => '<th>' + s + '</th>').join('') +
        '</tr></table><button>' +
        button +
        '</button>',
    )
    await page
      .locator('input')
      .first()
      .evaluate((el, text) => (el.placeholder = text), current)
    assert.equal(await page.getByPlaceholder(current).count(), 1)
    assert.equal(await page.getByPlaceholder(old).count(), 0)
    for (const name of columns) assert.equal(await page.getByRole('columnheader', { name, exact: true }).count(), 1)
    assert.equal(await page.getByRole('button', { name: button, exact: true }).count(), 1)
    assert.equal(await page.getByRole('button', { name: '7D', exact: true }).count(), 0)
  }
})

test('2ed1c3e6f priority tracks keep ten distinct controls inside one or two rows', async (t) => {
  const page = await offline(t)
  const css = source('2ed1c3e6f', 'web/src/features/vm/vm-list-table.css')
  const start = css.indexOf('.vm-priority-track {')
  const body = css.slice(start, css.indexOf('.vm-priority-auto {', start))
  assert.ok(start > 0 && body.includes('@container window-tools'))
  assert.doesNotMatch(body, /url\(|@import/i)
  await page.setContent(
    '<style>*{box-sizing:border-box}main{container:window-tools / inline-size}' +
      body +
      '</style>' +
      '<main><div class="vm-priority-track">' +
      Array.from(
        { length: 10 },
        (_, i) => '<label><button class="vm-priority-option">' + (i + 1) + '</button></label>',
      ).join('') +
      '</div></main>',
  )
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 150, max: 1080 }), async (width) => {
      const rects = await page.locator('main').evaluate((main, w) => {
        main.style.width = w + 'px'
        const x = main.getBoundingClientRect().left
        return [...main.querySelectorAll('button')].map((button) => {
          const b = button.getBoundingClientRect()
          return [b.left - x, b.right - x, b.top, b.width, b.height]
        })
      }, width)
      assert.equal(rects.length, 10)
      assert.equal(new Set(rects.map((r) => r[2])).size, width < 272 ? 2 : 1)
      for (const [i, [start, end, y, w, h]] of rects.entries()) {
        assert.ok(start >= 0 && end <= width && w > 0 && w <= 22 && h >= 20)
        if (i && rects[i - 1][2] === y) assert.ok(rects[i - 1][1] < start)
      }
    }),
    { seed: 512073, numRuns: 36, examples: [[150], [271], [272], [273], [900]] },
  )
})

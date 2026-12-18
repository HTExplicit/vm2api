import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { buildUiFixture } from '../../legacy/node/test/helpers/build-ui-fixture.mjs'

test('Pelican preserves selection, result views, downloads and scoped history across reloads', {
  timeout: 60_000,
}, async (t) => {
  const web = path.resolve(import.meta.dirname, '../../web')
  const { js, css } = await buildUiFixture(web, path.join(import.meta.dirname, 'pelican-results-fixture.tsx'))
  assert.ok(process.env.UI_BROWSER_EXE, 'UI_BROWSER_EXE must point to an installed test Chromium')
  const browser = await chromium.launch({ executablePath: process.env.UI_BROWSER_EXE, headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.addInitScript(() => {
    if (location.origin === 'http://127.0.0.1') localStorage.setItem('kin_console_token', 'offline-fixture')
  })
  const errors = [],
    requests = []
  const html = '<html><body><svg><title>local fixture</title></svg></body></html>'
  const source = 'fixture reply\n```html\n' + html + '\n```'
  const accounts = ['slot-a', 'slot-b'].map((id) => ({
    id,
    name: id,
    family: 'codex',
    platform: 'openai',
    status: 'running',
    has_token: true,
    schedulable: true,
    schedule_state: 'on',
  }))
  let user = 'first'
  page.on('pageerror', (error) => errors.push(error.message))
  const unexpected = []
  await page.route('**/*', async (route) => {
    const req = route.request(),
      url = new URL(req.url())
    if (url.origin === 'http://127.0.0.1') {
      switch (url.pathname) {
        case '/':
          return route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><html lang="zh-CN"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script></html>',
          })
        case '/fixture.js':
          return route.fulfill({ contentType: 'text/javascript', body: js })
        case '/fixture.css':
          return route.fulfill({ contentType: 'text/css', body: css })
        case '/api/panel/me':
          return route.fulfill({ json: { role: 'admin', user } })
        case '/api/panel/vms':
          return route.fulfill({ json: { items: accounts } })
        case '/api/panel/test-models':
          return route.fulfill({
            json: {
              items: [
                { id: 'm1', label: '' },
                {
                  id: 'm2',
                  label: 'Second model',
                  supported_reasoning_levels: ['low', 'high'],
                  default_reasoning_level: 'high',
                },
              ],
            },
          })
        case '/api/panel/vms/slot-a/pelican-test': {
          const { model, reasoning_effort } = req.postDataJSON()
          requests.push([req.method(), model, reasoning_effort])
          return route.fulfill({
            json: { vm_id: 'slot-a', model, reasoning_effort, ok: true, duration_ms: 2, text: source },
          })
        }
      }
    }
    unexpected.push(url.pathname)
    return route.abort()
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const empty = page.getByRole('heading', { name: '把每个账号的动画放在一起看' })
  await page.goto('http://127.0.0.1/')
  await empty.waitFor()
  await button('选择测试账号，已选 0 个').click()
  const search = page.getByRole('textbox', { name: '搜索账号、邮箱或槽位' })
  await search.fill('SLOT-A')
  await button('全选搜索结果').click()
  await page.keyboard.press('Escape')
  await button('选择测试账号，已选 1 个').click()
  assert.equal(await search.inputValue(), 'SLOT-A')
  assert.equal(await page.getByRole('checkbox', { name: '选择 slot-a' }).getAttribute('aria-checked'), 'true')
  await page.keyboard.press('Escape')
  await page.getByLabel('统一模型', { exact: true }).click()
  assert.deepEqual(await page.getByRole('option').allTextContents(), ['m1', 'Second model'])
  await page.getByRole('option', { name: 'Second model', exact: true }).click()
  await page.getByLabel('推理强度', { exact: true }).click()
  await page.getByRole('option', { name: 'low', exact: true }).click()
  await button('标准').click()
  assert.equal(await button('标准').getAttribute('aria-pressed'), 'true')
  await button('开始测试 · 1').click()
  const summary = page.getByText('1 / 1 已完成', { exact: true })
  await summary.waitFor()
  await button('查看 slot-a 的源码').click()
  const dialog = page.getByRole('dialog')
  assert.equal(await dialog.locator('pre code').textContent(), source)
  await button('动画').click()
  const preview = dialog.locator('iframe')
  assert.equal(await preview.getAttribute('sandbox'), 'allow-scripts')
  assert.equal(await preview.getAttribute('referrerpolicy'), 'no-referrer')
  const pending = page.waitForEvent('download')
  await button('下载 HTML').click()
  const download = await pending
  assert.match(download.suggestedFilename(), /^pelican-slot-a-.+\.html$/)
  assert.equal(await readFile(await download.path(), 'utf8'), html)
  await page.keyboard.press('Escape')
  await page.reload()
  await summary.waitFor()
  user = 'second'
  await page.reload()
  await empty.waitFor()
  user = 'first'
  await page.reload()
  await summary.waitFor()
  await button('清理结果').click()
  await empty.waitFor()
  await page.reload()
  await empty.waitFor()
  assert.deepEqual(requests, [['POST', 'm2', 'low']])
  assert.deepEqual(unexpected, [])
  assert.deepEqual(errors, [])
})

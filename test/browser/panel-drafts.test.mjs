import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { buildUiFixture } from '../../legacy/node/test/helpers/build-ui-fixture.mjs'

test('account and pool forms keep operator input across inventory refreshes', { timeout: 100_000 }, async (t) => {
  assert.ok(process.env.UI_BROWSER_EXE, 'UI_BROWSER_EXE must point to the test Chromium binary')
  const assets = await buildUiFixture(
    path.resolve(import.meta.dirname, '../../web'),
    path.join(import.meta.dirname, 'panel-drafts-fixture.tsx'),
  )
  const browser = await chromium.launch({
    executablePath: process.env.UI_BROWSER_EXE,
    headless: true,
    args: ['--disable-background-networking'],
  })
  t.after(() => browser.close())

  async function fixture(t) {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.addInitScript(() => localStorage.setItem('kin_console_token', 'fixture'))
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/*', (r) => {
      const u = new URL(r.request().url())
      if (u.origin === 'http://127.0.0.1') {
        if (r.request().method() === 'GET') {
          if (u.pathname === '/api/panel/vms')
            return r.fulfill({ json: { ok: true, data: { items: [{ id: 'candidate', name: 'Candidate' }] } } })
          if (u.pathname === '/api/panel/api-endpoints') return r.fulfill({ json: { ok: true, data: { items: [] } } })
          if (u.pathname === '/api/panel/gemini') return r.fulfill({ json: { ok: true, data: { environments: [] } } })
        }
        if (u.pathname === '/')
          return r.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/app.js"></script></html>',
          })
        if (u.pathname === '/app.js') return r.fulfill({ contentType: 'text/javascript', body: assets.js })
        if (u.pathname === '/app.css') return r.fulfill({ contentType: 'text/css', body: assets.css })
      }
      errors.push('Unexpected request: ' + u.pathname)
      return r.abort()
    })
    await page.goto('http://127.0.0.1/')
    await page.waitForFunction(() => Boolean(window.panelFixture))
    t.after(async () => {
      await page.close()
      assert.deepEqual(errors, [])
    })
    return {
      page,
      render: (patch) => page.evaluate((p) => window.panelFixture.render(p), patch),
      result: () => page.evaluate(() => window.panelFixture.result()),
    }
  }
  const changeProvider = async (page, name) => {
    await page.locator('#pool-form-provider').click()
    await page.getByRole('option', { name, exact: true }).click()
  }

  await t.test(
    'provider defaults, explicit equal values, and a cleared numeric field submit the displayed policy',
    async (t) => {
      const { page, render, result } = await fixture(t)
      await render({ kind: 'pool', open: true, mode: 'create' })
      await page.locator('#pool-form-name').fill('draft')
      const timeout = page.locator('#pool-form-gate-timeout')
      assert.equal(await timeout.inputValue(), '60000')
      await changeProvider(page, 'OpenAI')
      assert.equal(await timeout.inputValue(), '300000')
      assert.match(await page.locator('label[for="pool-form-gate-timeout"]').textContent(), /300000/)
      await timeout.fill('')
      await timeout.fill('300000')
      await changeProvider(page, 'Anthropic')
      assert.equal(await timeout.inputValue(), '300000')
      await timeout.fill('')
      assert.equal(await timeout.inputValue(), '')
      await page.getByRole('button', { name: '创建分组池', exact: true }).click()
      assert.equal((await result()).session_queue_timeout_ms, 60000)
      await changeProvider(page, 'OpenAI')
      await page.getByRole('button', { name: '创建分组池', exact: true }).click()
      assert.equal((await result()).session_queue_timeout_ms, 300000)
    },
  )

  await t.test(
    'same-record refresh preserves local edits, adopts clean fields and starts fresh for another pool',
    async (t) => {
      const { page, render, result } = await fixture(t)
      const pool = {
        id: 'p1',
        name: 'first',
        slug: 'first',
        provider_scope: 'openai',
        session_queue_timeout_ms: 60000,
        description: 'before',
        plan_tags: [],
      }
      await render({ kind: 'pool', open: true, mode: 'edit', pool })
      const name = page.locator('#pool-form-name'),
        timeout = page.locator('#pool-form-gate-timeout')
      await name.fill('operator edit')
      await timeout.fill('45000')
      await render({ pool: null })
      assert.equal(await page.getByRole('button', { name: '保存修改', exact: true }).isDisabled(), true)
      assert.equal(await name.inputValue(), 'operator edit')
      await render({
        pool: {
          ...pool,
          description: 'remote description',
          session_queue_timeout_ms: 90000,
          metrics: { inflight: 4 },
        },
      })
      assert.equal(await name.inputValue(), 'operator edit')
      assert.equal(await timeout.inputValue(), '45000')
      await page.getByRole('button', { name: '保存修改', exact: true }).click()
      assert.equal((await result()).description, 'remote description')
      assert.equal((await result()).name, 'operator edit')
      assert.equal((await result()).session_queue_timeout_ms, 45000)
      await render({ pool: { ...pool, id: 'p2', name: 'second', session_queue_timeout_ms: 73000 } })
      assert.equal(await name.inputValue(), 'second')
      assert.equal(await timeout.inputValue(), '73000')
      await name.fill('unsaved')
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'hidden' })
      await render({ open: true })
      assert.equal(await name.inputValue(), 'second')
    },
  )

  await t.test('a member edit preserves a concurrent addition, removal and the new override', async (t) => {
    const { page, render, result } = await fixture(t)
    const member = (node_id) => ({ node_id, node_type: 'claude_vm', enabled: true, member_role: 'active' })
    const pool = { id: 'p1', name: 'first', slug: 'first', provider_scope: 'anthropic', members: [member('gone')] }
    await render({ kind: 'pool', mode: 'edit', open: true, pool })
    await page.getByRole('button', { name: '全选当前平台', exact: true }).click()
    await render({ pool: { ...pool, members: [{ ...member('remote'), prompt_mask_override: 'off' }] } })
    await page.getByRole('button', { name: '保存修改', exact: true }).click()
    assert.deepEqual(
      (await result()).members.map((m) => [m.node_id, m.prompt_mask_override, m.member_order]),
      [
        ['remote', 'off', 0],
        ['candidate', null, 1],
      ],
    )
  })

  await t.test('changing a budget or a default pool retains the saved binding and secondary memberships', async (t) => {
    const { page, render, result } = await fixture(t)
    const key = {
      id: 'scoped',
      name: 'scoped',
      category: 'oauth',
      group_type: 'all',
      default_pool_id: 'p1',
      vm_pool_id: 'p1',
      allowed_pool_ids: ['p2', 'p1'],
      pool_binding_mode: 'strict_pool',
    }
    await render({ kind: 'key', mode: 'edit', open: true, key })
    await page.getByRole('spinbutton').fill('4.50')
    const save = page.getByRole('button', { name: '保存', exact: true })
    await save.click()
    assert.equal((await result()).quota_usd, 4.5)
    assert.equal((await result()).pool_binding_mode, 'strict_pool')
    assert.deepEqual((await result()).allowed_pool_ids, ['p2', 'p1'])
    await page.getByRole('combobox', { name: '账号池', exact: true }).click()
    await page.getByRole('option', { name: 'Pool two · Anthropic · 尾部追加 · 指定 2 个模型', exact: true }).click()
    await render({ key: { ...key, allowed_pool_ids: ['p3', 'p2', 'p1'] } })
    await save.click()
    assert.equal((await result()).default_pool_id, 'p2')
    assert.deepEqual((await result()).allowed_pool_ids, ['p3', 'p2', 'p1'])
    await page.getByRole('combobox', { name: '平台 / 分组', exact: true }).click()
    await page.getByRole('option', { name: 'all · 全局可调度', exact: true }).click()
    await save.click()
    assert.equal((await result()).pool_binding_mode, 'legacy_scope')
    assert.deepEqual((await result()).allowed_pool_ids, [])
  })

  await t.test(
    'same-key refresh keeps a typed budget and model list while remote limits and inventory stay current',
    async (t) => {
      const { page, render, result } = await fixture(t)
      const key = {
        id: 'k1',
        name: 'initial',
        group_type: 'anthropic',
        category: 'oauth',
        allowed_vms: ['a', 'b'],
        allowed_models: ['old'],
        max_concurrency: 2,
      }
      const vms = ['a', 'b', 'c'].map((id) => ({
        id,
        email: id + '@example.test',
        platform: 'anthropic',
        has_token: true,
      }))
      await render({ kind: 'key', open: true, mode: 'edit', key, vms })
      const budget = page.getByRole('spinbutton'),
        models = page.getByPlaceholder(/留空不限/)
      await budget.fill('12.34')
      await models.fill('local-model')
      await render({
        key: {
          ...key,
          name: 'remote',
          quota_usd: 19,
          allowed_models: ['server-model'],
          max_concurrency: 8,
        },
        vms: [vms[0], vms[2]],
      })
      assert.equal(await budget.inputValue(), '12.34')
      assert.equal(await models.inputValue(), 'local-model')
      assert.equal(await page.getByRole('checkbox').count(), 2)
      await page.getByRole('button', { name: '保存', exact: true }).click()
      const payload = await result()
      assert.equal(payload.quota_usd, 12.34)
      assert.deepEqual(payload.allowed_models, ['local-model'])
      assert.equal(payload.max_concurrency, 8)
      assert.deepEqual(payload.allowed_vms, ['a'])
      await render({ key: { ...key, id: 'k2', name: 'another', quota_usd: 7, allowed_models: ['next'] } })
      assert.equal(await budget.inputValue(), '7')
      assert.equal(await models.inputValue(), 'next')
      await render({ key: null })
      assert.equal(await page.getByRole('button', { name: '保存', exact: true }).isDisabled(), true)
    },
  )
})

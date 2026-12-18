import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { chromium } from 'playwright-core'
import { checkPriorityLayout } from '../../legacy/node/test/helpers/priority-layout.mjs'
import { checkOnboardSelection } from '../../legacy/node/test/helpers/onboard-selection.mjs'
import { buildUiFixture } from '../../legacy/node/test/helpers/build-ui-fixture.mjs'

const origin = 'http://127.0.0.1'
const poolPath = '/api/panel/pools/a'
const keyPath = '/api/panel/api-keys/example'
const pool = {
  id: 'a',
  name: 'Alpha',
  slug: 'alpha',
  description: 'before',
  provider_scope: 'anthropic',
  system_prompt_mode: 'append',
  system_prompt_text: 'initial text',
}
const key = {
  id: 'example',
  name: 'Example key',
  status: 'active',
  category: 'oauth',
  group_type: 'all',
  default_pool_id: 'a',
  allowed_pool_ids: ['b', 'a'],
  pool_binding_mode: 'strict_pool',
  rpm: 30,
}

async function refresh(page) {
  await page.evaluate(async () => {
    await window.refetchPanel()
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
}

test('management pages save the local draft against the latest record', { timeout: 150000 }, async (t) => {
  assert.ok(process.env.UI_BROWSER_EXE, 'UI_BROWSER_EXE must point to the test Chromium binary')
  const assets = await buildUiFixture(
    path.resolve(import.meta.dirname, '../../web'),
    path.join(import.meta.dirname, 'editor-pages-fixture.tsx'),
  )
  const browser = await chromium.launch({
    executablePath: process.env.UI_BROWSER_EXE,
    headless: true,
    args: ['--disable-background-networking'],
  })
  t.after(() => browser.close())

  async function open(t, pathname, inventory = {}, hasTouch = false) {
    const page = await browser.newPage({ hasTouch, viewport: { width: 960, height: 720 } })
    page.setDefaultTimeout(5000)
    await page.addInitScript(() => localStorage.setItem('kin_console_token', 'fixture'))
    const state = { pools: [{ ...pool }], key: { ...key }, vms: [], channels: [], ...inventory, writes: [] }
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.route('**/*', (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const p = url.pathname
      if (url.origin === origin) {
        if (p === pathname)
          return route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/app.js"></script></html>',
          })
        if (p === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: assets.js })
        if (p === '/app.css') return route.fulfill({ contentType: 'text/css', body: assets.css })
        const ok = (data) => route.fulfill({ json: { ok: true, data } })
        if (request.method() === 'GET') {
          if (p === '/api/panel/dashboard') return ok({ vms: state.vms })
          if (p === '/api/panel/vms/create-options') return ok({})
          if (p === '/api/panel/proxies' || p === '/api/panel/cluster/nodes') return ok({ items: [] })
          if (p === '/api/panel/me') return ok({ role: 'admin', username: 'operator' })
          if (p === '/api/panel/pools') return ok({ pools: state.pools })
          if (p === poolPath) return ok({ pool: state.pools.find((item) => item.id === 'a') })
          if (p === '/api/panel/api-keys') return ok({ keys: [state.key] })
          if (p === '/api/panel/gemini') return ok({ environments: [] })
          if (p === '/api/panel/routing') return ok({})
          if (p === '/api/panel/vms') return ok({ items: state.vms })
          if (p === '/api/panel/api-endpoints') return ok({ items: state.channels })
          if (p === '/api/panel/scheduler/sticky') return ok({ items: [] })
        }
        if (request.method() === 'POST' && p === '/api/panel/api-keys') {
          const body = request.postDataJSON()
          state.writes.push({ path: p, body })
          return ok({ id: 'created', name: body.name })
        }
        if (request.method() === 'PATCH' && (p === poolPath || p === keyPath)) {
          const body = request.postDataJSON()
          state.writes.push({ path: p, body })
          if (p === keyPath) {
            state.key = { ...state.key, ...body }
            return ok(state.key)
          }
          state.pools = state.pools.map((item) => (item.id === 'a' ? { ...item, ...body } : item))
          return ok({ pool: state.pools.find((item) => item.id === 'a') })
        }
      }
      errors.push(request.method() + ' ' + url.pathname)
      return route.abort()
    })
    t.after(async () => {
      await page.close()
      assert.deepEqual(errors, [])
    })
    await page.goto(origin + pathname)
    return { page, state }
  }

  for (const touch of [false, true]) {
    await t.test('priority widths stay compact with ' + (touch ? 'touch' : 'mouse'), async (t) => {
      const { page } = await open(t, '/priority', {}, touch)
      await page.getByRole('button', { name: '调度配置', exact: true }).click()
      const group = page.getByRole('radiogroup', { name: '调度优先级', exact: true })
      await checkPriorityLayout(group)
      const option = (n) => group.getByRole('radio', { name: String(n), exact: true })
      if (touch) await option(2).tap()
      else await option(2).click()
      assert.equal(await option(2).isChecked(), true)
      await option(5).focus()
      await page.keyboard.press('ArrowRight')
      assert.equal(await option(6).isChecked(), true)
      const keys = fc.array(fc.constantFrom('ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown'), {
        minLength: 1,
        maxLength: 9,
      })
      await fc.assert(
        fc.asyncProperty(keys, async (actions) => {
          await option(5).click()
          let index = 5
          for (const key of actions) {
            await page.keyboard.press(key)
            index = (index + (key === 'ArrowRight' || key === 'ArrowDown' ? 1 : 10)) % 11
          }
          const target = group.getByRole('radio').nth(index)
          assert.equal(await target.isChecked(), true)
          assert.equal(await target.evaluate((el) => el === document.activeElement), true)
        }),
        { seed: 18307, numRuns: 8, examples: [[Array(7).fill('ArrowRight')]] },
      )
    })
  }

  await t.test('dashboard refresh keeps the chosen onboarding slot until removal', async (t) => {
    const selected = { id: 'target', name: 'Target slot', platform: 'openai', family: 'codex', has_token: false }
    const { page, state } = await open(t, '/onboard', { vms: [selected] })
    await page.getByRole('radio', { name: /已有空槽/ }).click()
    await checkOnboardSelection({
      page,
      selectSlot: () => page.getByRole('radio', { name: /Target slot/ }).click(),
      publish: async ({ present, saved, otherSlots, targetFirst }) => {
        const rows = Array.from({ length: otherSlots }, (_, i) => ({
          ...selected,
          name: 'Other ' + i,
          id: 'other-' + i,
        }))
        if (present) rows.splice(targetFirst ? 0 : rows.length, 0, { ...selected, has_token: saved })
        state.vms = rows
        await refresh(page)
      },
    })
    assert.deepEqual(state.writes, [])
  })

  await t.test('pool list follows its selected ID across refetch, removal and reorder', async (t) => {
    const { page, state } = await open(t, '/pools')
    await page.getByRole('button', { name: '编辑', exact: true }).click()
    const save = page.getByRole('button', { name: '保存修改', exact: true })
    const name = page.getByLabel('名称 *', { exact: true })
    await name.fill('local change')
    const other = { ...pool, id: 'b', name: 'Other' }
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.boolean(), fc.nat(1000), async (present, reversed, rev) => {
        const current = { ...pool, description: 'revision ' + rev }
        state.pools = present ? [other, current] : [other]
        if (reversed) state.pools.reverse()
        await refresh(page)
        assert.equal(await save.isEnabled(), present, 'only the selected row can enable Save')
        assert.equal(await name.inputValue(), 'local change')
        if (present) assert.equal(await page.getByLabel('说明', { exact: true }).inputValue(), current.description)
      }),
      {
        seed: 14812,
        numRuns: 8,
        examples: [
          [false, false, 0],
          [true, true, 1],
        ],
      },
    )
    state.pools = [other, { ...pool, description: 'remote change', session_queue_timeout_ms: 75000 }]
    await refresh(page)
    assert.equal(await page.getByLabel('说明', { exact: true }).inputValue(), 'remote change')
    assert.equal(await name.inputValue(), 'local change')
    await save.focus()
    await save.press('Enter')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    assert.equal(state.writes.length, 1)
    const [{ path, body }] = state.writes
    assert.deepEqual(
      [path, body.name, body.description, body.session_queue_timeout_ms],
      [poolPath, 'local change', 'remote change', 75000],
    )
  })

  await t.test(
    'pool detail distinguishes missing, null and explicitly saved queue durations from the API',
    async (t) => {
      const { page, state } = await open(t, '/pools/a')
      const edit = page.getByRole('button', { name: '编辑基础', exact: true })
      await edit.waitFor()
      await fc.assert(
        fc.asyncProperty(
          fc.oneof(fc.constantFrom(undefined, null, 60000, 300000), fc.integer({ min: 1000, max: 300000 })),
          async (duration) => {
            state.pools = [{ ...pool, ...(duration === undefined ? {} : { session_queue_timeout_ms: duration }) }]
            await refresh(page)
            await edit.click()
            await page.locator('#pool-form-provider').click()
            await page.getByRole('option', { name: 'OpenAI', exact: true }).click()
            const expected = duration ?? 300000
            assert.equal(await page.locator('#pool-form-gate-timeout').inputValue(), String(expected))
            const before = state.writes.length
            await page.getByRole('button', { name: '保存修改', exact: true }).click()
            await page.getByRole('dialog').waitFor({ state: 'hidden' })
            assert.equal(state.writes.length, before + 1)
            const last = state.writes.at(-1)
            assert.deepEqual(
              [last.path, last.body.provider_scope, last.body.session_queue_timeout_ms],
              [poolPath, 'openai', expected],
            )
          },
        ),
        { seed: 14811, numRuns: 8, examples: [[undefined], [null], [60000], [300000]] },
      )
    },
  )

  await t.test(
    'creating a direct key uses the named field and rechecks the selected channel after a refresh',
    async (t) => {
      const channel = { id: 'first', name: 'First', protocol: 'openai', base_url: 'https://example.test', models: [] }
      const other = { ...channel, id: 'second', name: 'Second' }
      const { page, state } = await open(t, '/keys', { channels: [channel, { ...other, disabled: true }] })
      await page.getByRole('button', { name: '生成', exact: true }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('textbox', { name: '名称', exact: true }).fill('catalog selection')
      await dialog.getByRole('combobox', { name: '分类' }).click()
      await page.getByRole('option', { name: 'API 直连' }).click()
      const choose = dialog.getByRole('combobox', { name: 'API 渠道' })
      await choose.click()
      assert.equal(await page.getByRole('option', { name: /Second/ }).count(), 0)
      await page.getByRole('option', { name: /First/ }).click()
      const submit = dialog.getByRole('button', { name: '生成', exact: true })
      assert.equal(await submit.isEnabled(), true)
      state.channels = [other]
      await refresh(page)
      assert.equal(await submit.isDisabled(), true)
      await choose.click()
      await page.getByRole('option', { name: /Second/ }).click()
      await submit.click()
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(state.writes.length, 1)
      const [{ path, body }] = state.writes
      assert.deepEqual(
        [path, body.name, body.category, body.api_endpoint_id, body.allowed_vms],
        ['/api/panel/api-keys', 'catalog selection', 'api', 'second', []],
      )
    },
  )

  await t.test(
    'editing an account selection preserves a live dormant binding and drops a disappeared one',
    async (t) => {
      const vm = (id, eligible) => ({
        id,
        name: id,
        platform: 'openai',
        family: 'codex',
        openai_api: { has_key: eligible, enabled: true },
      })
      const { page, state } = await open(t, '/keys', {
        key: {
          id: 'example',
          name: 'Fixture',
          status: 'active',
          category: 'api',
          group_type: 'openai_apikey',
          allowed_vms: ['held', 'gone', 'active'],
          pool_binding_mode: 'legacy_scope',
        },
        vms: [vm('active', true), vm('held', false), vm('gone', true), vm('new', true)],
      })
      await page.getByRole('button', { name: '编辑', exact: true }).click()
      const dialog = page.getByRole('dialog')
      const held = dialog.getByRole('checkbox', { name: /^held/ })
      await held.waitFor()
      assert.equal(await held.isChecked(), true)
      await dialog.getByRole('checkbox', { name: /^new/ }).check()
      state.vms = state.vms.filter((row) => row.id !== 'gone')
      await refresh(page)
      assert.match(await dialog.getByRole('status').textContent(), /gone/)
      await dialog.getByRole('button', { name: '保存', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(state.writes.length, 1)
      assert.deepEqual(state.writes[0].body.allowed_vms, ['held', 'active', 'new'])
    },
  )

  await t.test('an API key budget edit preserves all current pool memberships in the PATCH', async (t) => {
    const { page, state } = await open(t, '/keys')
    await page.getByRole('button', { name: '编辑', exact: true }).click()
    const budget = page.getByRole('spinbutton')
    await budget.fill('4.50')
    state.key = { ...state.key, rpm: 120, allowed_pool_ids: ['c', 'b', 'a'] }
    await refresh(page)
    assert.equal(await budget.inputValue(), '4.50')
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    assert.equal(state.writes.length, 1)
    const [{ path, body }] = state.writes
    assert.deepEqual(
      [path, body.quota_usd, body.rpm, body.pool_binding_mode, body.default_pool_id, body.allowed_pool_ids],
      [keyPath, 4.5, 120, 'strict_pool', 'a', ['c', 'b', 'a']],
    )
  })

  await t.test('policy tabs retain a pending edit while polling adopts untouched fields', async (t) => {
    const { page, state } = await open(t, '/pools/a')
    await page.getByRole('tab', { name: '粘性与溢出策略' }).click()
    const depth = page.locator('#pool-session-queue-max')
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 17, max: 128 }),
        fc.integer({ min: 1, max: 300 }),
        async (localDepth, seconds) => {
          await depth.fill(String(localDepth))
          state.pools = [{ ...pool, session_queue_timeout_ms: seconds * 1000 }]
          await refresh(page)
          assert.equal(await depth.inputValue(), String(localDepth))
          assert.equal(await page.locator('#pool-session-queue-timeout').inputValue(), String(seconds * 1000))
        },
      ),
      { seed: 14813, numRuns: 6, examples: [[37, 81]] },
    )
    const lastDepth = Number(await depth.inputValue())
    const lastTimeout = state.pools[0].session_queue_timeout_ms
    const saved = page.waitForResponse((r) => r.url() === origin + poolPath && r.request().method() === 'PATCH')
    await page.getByRole('button', { name: '保存策略更改' }).click()
    await saved
    assert.equal(state.writes[0].body.session_queue_max, lastDepth)
    assert.equal(state.writes[0].body.session_queue_timeout_ms, lastTimeout)
  })

  await t.test('prompt edits and the independently changed client policy reach the same PATCH', async (t) => {
    const { page, state } = await open(t, '/pools/a')
    await page.getByRole('tab', { name: '模型与提示词策略', exact: true }).click()
    const prompt = page.locator('#prompt-body-textarea')
    const preview = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: '生效 Anthropic 成员预览' }) })
    const member = fc.record({
      kind: fc.constantFrom('claude_vm', 'codex_vm', 'api_endpoint'),
      provider: fc.boolean(),
      protocol: fc.boolean(),
      enabled: fc.boolean(),
    })
    await fc.assert(
      fc.asyncProperty(fc.array(member, { maxLength: 14 }), fc.nat(1000), async (members, rev) => {
        const rows = members.map((m, i) => ({
          node_type: m.kind,
          node_id: 'id-' + i,
          name: 'member-' + i,
          enabled: m.enabled,
          provider: m.provider ? 'anthropic' : 'openai',
          protocol: m.protocol ? 'anthropic' : 'openai',
        }))
        const text = 'draft ' + rev
        await prompt.fill(text)
        state.pools = [
          {
            ...pool,
            members: rows,
            system_prompt_text: 'remote ' + rev,
            client_system_policy: 'append_pool',
            prompt_mask_mode: 'on',
            allowed_models: ['new-' + rev],
          },
        ]
        await refresh(page)
        assert.equal(await prompt.inputValue(), text)
        const enabled = rows.filter((m) => m.enabled)
        const expected = enabled.filter(
          (m) =>
            m.node_type === 'claude_vm' ||
            (m.node_type === 'api_endpoint' && [m.provider, m.protocol].includes('anthropic')),
        )
        assert.deepEqual(
          await preview.locator('[data-slot="badge"]').allTextContents(),
          expected.map((m) => m.name),
        )
        const others = enabled.filter((m) => !expected.includes(m))
        const info = preview.locator('p').filter({ hasText: '池内另有' })
        if (others.length) {
          const content = await info.textContent()
          assert.ok(content.includes('另有 ' + others.length + ' 个'))
          assert.deepEqual(
            content.match(/member-\d+/g),
            others.slice(0, 5).map((m) => m.name),
          )
        } else assert.equal(await info.count(), 0)
      }),
      { seed: 14814, numRuns: 10 },
    )
    const lastText = await prompt.inputValue()
    const posted = page.waitForResponse((r) => r.url() === origin + poolPath && r.request().method() === 'PATCH')
    await page.getByRole('button', { name: '保存模型与 Prompt 策略', exact: true }).click()
    await posted
    assert.equal(state.writes.length, 1)
    assert.equal(state.writes[0].body.system_prompt_text, lastText)
    assert.equal(state.writes[0].body.client_system_policy, 'append_pool')
    assert.equal(state.writes[0].body.prompt_mask_mode, 'on')
    assert.deepEqual(state.writes[0].body.allowed_models, ['new-' + lastText.slice(6)])
  })
})

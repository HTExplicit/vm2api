import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  persistCodexCredentialState,
  persistCodexQuotaSnapshot,
  upsertCodexAccount,
  writeCodexAccounts,
} from '../../src/lib/vm/codex-slot.mjs'
import {
  buildOpenaiQuotaHeaders,
  queryOpenaiQuota,
  resetOpenaiQuota,
  CHATGPT_USAGE_URL,
  CHATGPT_RESET_CREDITS_URL,
  CHATGPT_RESET_CONSUME_URL,
} from '../../src/lib/oauth/openai-quota.mjs'
import { CODEX_OAUTH_TOKEN_URL, CODEX_USER_AGENT } from '../../src/lib/protocol/codex-models.mjs'
import { captureOpenaiAuth, recordOpenaiAuthResult } from '../../src/lib/oauth/openai-auth-state.mjs'
import {
  CodexRuntimeRepo,
  listAllCodexRuntimeAsync,
  normalizeCodexRuntimeRecord,
  upsertCodexRuntimeBatchPgAsync,
} from '../../src/lib/db/repos/codex-runtime-repo.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

function makeProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-cred-state-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const vmId = 'vm-cred-1'
  fs.mkdirSync(path.join(root, 'vms', vmId), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'vms', `${vmId}.json`),
    JSON.stringify({ id: vmId, name: 'cred-state', platform: 'codex', status: 'normal', schedulable: true }),
  )
  writeCodexAccounts(root, vmId, [
    { id: 'user@example.com', access_token: 'at-1', refresh_token: 'rt-1', chatgpt_account_id: 'org-1' },
  ])
  return { root, vmId, auth: () => captureOpenaiAuth(root, vmId), read: () => readVm(root, vmId) }
}

function readVm(root, vmId) {
  return JSON.parse(fs.readFileSync(path.join(root, 'vms', `${vmId}.json`), 'utf8'))
}

function jsonResponse(status, payload) {
  return { status, json: async () => payload }
}

function markRefresh(slot, error = 'refresh_rejected') {
  return recordOpenaiAuthResult(slot.auth(), { error, source: 'oauth_refresh', status: 403 })
}

test('structural refresh failures share the revision-aware auth verdict and panel projection', (t) => {
  for (const error of ['refresh_rejected', 'refresh_empty', 'missing_refresh_token', 'invalid_grant']) {
    const slot = makeProject(t)
    assert.equal(markRefresh(slot, error), true)
    const vm = slot.read()
    assert.equal(vm.refresh_error, error)
    assert.equal(vm.codex.refresh_error, error)
    assert.equal(vm.codex.auth_block.reason, error)
    assert.ok(vm.codex.refresh_error_at)
    assert.equal(vm.schedulable, true, 'the authentication verdict does not change operator intent')
  }
})

test('a quota snapshot alone cannot erase the auth owner; an authenticated current result can', (t) => {
  const slot = makeProject(t)
  markRefresh(slot)
  persistCodexQuotaSnapshot(slot.root, slot.vmId, { extra: { codex_5h_used_percent: 10 } })
  assert.equal(slot.read().refresh_error, 'refresh_rejected')
  recordOpenaiAuthResult(slot.auth(), { authenticated: true, source: 'quota' })
  const vm = slot.read()
  assert.equal(vm.refresh_error, undefined)
  assert.equal(vm.codex.refresh_error, undefined)
  assert.equal(vm.codex.refresh_error_at, undefined)
  assert.equal(vm.codex.auth_block, undefined)
})

test('replacing credentials invalidates old structural failures and clears the prior projection', (t) => {
  const slot = makeProject(t)
  const old = slot.auth()
  markRefresh(slot)
  upsertCodexAccount(
    slot.root,
    slot.vmId,
    { access_token: 'at-2', refresh_token: 'rt-2', chatgpt_account_id: 'org-1' },
    { replaceCredentials: true },
  )
  assert.equal(recordOpenaiAuthResult(old, { error: 'refresh_empty', source: 'oauth_refresh' }), false)
  assert.equal(slot.read().refresh_error, undefined)
  assert.equal(slot.read().codex.auth_block, undefined)
})

test('quota rotation persists structured failures while retaining the provider error identity', async (t) => {
  for (const [status, payload, error] of [
    [403, {}, 'refresh_rejected'],
    [200, {}, 'refresh_empty'],
    [400, { error: 'invalid_grant' }, 'invalid_grant'],
  ]) {
    const slot = makeProject(t)
    const res = await queryOpenaiQuota({
      projectRoot: slot.root,
      vmId: slot.vmId,
      fetchImpl: async (url) => {
        if (url === CHATGPT_USAGE_URL) return jsonResponse(401, {})
        if (url === CODEX_OAUTH_TOKEN_URL) return jsonResponse(status, payload)
        throw new Error(`unexpected url ${url}`)
      },
    })
    assert.equal(res.ok, false)
    assert.equal(res.error, error)
    const vm = slot.read()
    assert.equal(vm.refresh_error, error)
    assert.equal(vm.codex.refresh_error, error)
    assert.equal(vm.codex.auth_block.reason, error)
  }
})

test('quota rotation leaves refresh health unmarked on transient and ambiguous failures', async (t) => {
  for (const response of [null, jsonResponse(500, {})]) {
    const slot = makeProject(t)
    const res = await queryOpenaiQuota({
      projectRoot: slot.root,
      vmId: slot.vmId,
      fetchImpl: async (url) => {
        if (url === CHATGPT_USAGE_URL) return jsonResponse(401, {})
        if (url === CODEX_OAUTH_TOKEN_URL) {
          if (!response) throw new Error('ECONNRESET')
          return response
        }
        throw new Error(`unexpected url ${url}`)
      },
    })
    assert.equal(res.ok, false)
    assert.equal(res.error, response ? 'refresh_failed' : 'fetch_failed')
    assert.equal(slot.read().refresh_error, undefined)
    assert.equal(slot.read().codex.refresh_error, undefined)
    assert.equal(slot.read().codex.auth_block.reason, 'upstream_401')
  }
})

test('a successful current quota query clears the structural failure', async (t) => {
  const slot = makeProject(t)
  markRefresh(slot)
  const res = await queryOpenaiQuota({
    projectRoot: slot.root,
    vmId: slot.vmId,
    fetchImpl: async (url) => {
      if (url === CHATGPT_USAGE_URL) return jsonResponse(200, { rate_limit: { primary_window: { used_percent: 10 } } })
      if (url === CHATGPT_RESET_CREDITS_URL) return jsonResponse(200, {})
      return jsonResponse(403, {})
    },
  })
  assert.equal(res.ok, true)
  assert.equal(slot.read().refresh_error, undefined)
  assert.equal(slot.read().codex.refresh_error, undefined)
  assert.equal(slot.read().codex.auth_block, undefined)
})

test('a delayed quota success cannot clear a newer structured failure or store its sample', async (t) => {
  const slot = makeProject(t)
  const res = await queryOpenaiQuota({
    projectRoot: slot.root,
    vmId: slot.vmId,
    fetchImpl: async (url) => {
      if (url === CHATGPT_USAGE_URL) {
        markRefresh(slot, 'refresh_empty')
        return jsonResponse(200, { rate_limit: { primary_window: { used_percent: 10 } } })
      }
      if (url === CHATGPT_RESET_CREDITS_URL) return jsonResponse(200, {})
      throw new Error(`unexpected url ${url}`)
    },
  })
  assert.equal(res.error, 'credential_changed')
  assert.equal(slot.read().refresh_error, 'refresh_empty')
  assert.equal(slot.read().codex.extra, undefined)
})

test('a delayed refresh failure cannot mark replacement credentials', async (t) => {
  const slot = makeProject(t)
  const res = await queryOpenaiQuota({
    projectRoot: slot.root,
    vmId: slot.vmId,
    fetchImpl: async (url) => {
      if (url === CHATGPT_USAGE_URL) return jsonResponse(401, {})
      if (url === CODEX_OAUTH_TOKEN_URL) {
        upsertCodexAccount(
          slot.root,
          slot.vmId,
          { access_token: 'replacement', refresh_token: 'replacement-refresh', chatgpt_account_id: 'org-new' },
          { replaceCredentials: true },
        )
        return jsonResponse(403, {})
      }
      throw new Error(`unexpected url ${url}`)
    },
  })
  assert.equal(res.error, 'refresh_rejected')
  assert.equal(slot.read().refresh_error, undefined)
  assert.equal(slot.read().codex.auth_block, undefined)
})

test('quota headers carry the panel User-Agent only when one is given', () => {
  assert.equal(buildOpenaiQuotaHeaders({ accessToken: 'tok' })['user-agent'], undefined)
  assert.equal(buildOpenaiQuotaHeaders({ accessToken: 'tok', userAgent: '' })['user-agent'], undefined)
  assert.equal(
    buildOpenaiQuotaHeaders({ accessToken: 'tok', userAgent: 'panel-ua/9.9.9' })['user-agent'],
    'panel-ua/9.9.9',
  )
})

test('queryOpenaiQuota sends the panel User-Agent on the probes and on the 401 token refresh, and none by default', async (t) => {
  const run = async (userAgent) => {
    const { root, vmId } = makeProject(t)
    const seen = []
    let usageCalls = 0
    const fetchImpl = async (url, init = {}) => {
      seen.push({ url: String(url), ua: init.headers?.['user-agent'] })
      if (url === CODEX_OAUTH_TOKEN_URL) {
        return jsonResponse(200, { access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600 })
      }
      if (String(url).startsWith(CHATGPT_USAGE_URL)) {
        usageCalls += 1
        return usageCalls === 1 ? jsonResponse(401, {}) : jsonResponse(200, { rate_limit: { primary_window: { used_percent: 10 } } })
      }
      if (String(url).startsWith(CHATGPT_RESET_CREDITS_URL)) return jsonResponse(200, {})
      throw new Error(`unexpected url ${url}`)
    }
    const res = await queryOpenaiQuota({
      projectRoot: root,
      vmId,
      fetchImpl,
      ...(userAgent === undefined ? {} : { userAgent }),
    })
    assert.equal(res.ok, true)
    return seen
  }
  const custom = await run('panel-ua/9.9.9')
  const token = custom.filter((c) => c.url === CODEX_OAUTH_TOKEN_URL)
  const probes = custom.filter((c) => c.url.startsWith(CHATGPT_USAGE_URL))
  assert.equal(token.length, 1)
  assert.equal(probes.length, 2)
  assert.deepEqual(
    [...token, ...probes].map((c) => c.ua),
    Array(3).fill('panel-ua/9.9.9'),
  )
  const dflt = await run(undefined)
  assert.deepEqual(
    dflt.filter((c) => c.url.startsWith(CHATGPT_USAGE_URL)).map((c) => c.ua),
    [undefined, undefined],
  )
  assert.equal(dflt.find((c) => c.url === CODEX_OAUTH_TOKEN_URL).ua, CODEX_USER_AGENT)
})

test('resetOpenaiQuota sends the panel User-Agent on consume, on its 401 token refresh and on the re-query, and none by default', async (t) => {
  const run = async (userAgent) => {
    const { root, vmId } = makeProject(t)
    const seen = []
    let consumeCalls = 0
    const fetchImpl = async (url, init = {}) => {
      const target = String(url)
      seen.push({ url: target, ua: init.headers?.['user-agent'] })
      if (target === CODEX_OAUTH_TOKEN_URL) {
        return jsonResponse(200, { access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600 })
      }
      // The consume URL is a sub-path of the credits URL: match it first.
      if (target === CHATGPT_RESET_CONSUME_URL) {
        consumeCalls += 1
        return consumeCalls === 1 ? jsonResponse(401, {}) : jsonResponse(200, { code: 'ok', windows_reset: 1 })
      }
      if (target.startsWith(CHATGPT_USAGE_URL)) return jsonResponse(200, { rate_limit: { primary_window: { used_percent: 10 } } })
      if (target.startsWith(CHATGPT_RESET_CREDITS_URL)) return jsonResponse(200, {})
      throw new Error(`unexpected url ${url}`)
    }
    const res = await resetOpenaiQuota({
      projectRoot: root,
      vmId,
      fetchImpl,
      ...(userAgent === undefined ? {} : { userAgent }),
    })
    assert.equal(res.ok, true)
    return seen
  }
  const custom = await run('panel-ua/9.9.9')
  assert.equal(custom.filter((c) => c.url === CHATGPT_RESET_CONSUME_URL).length, 2)
  assert.equal(custom.filter((c) => c.url === CODEX_OAUTH_TOKEN_URL).length, 1)
  assert.ok(
    custom.some((c) => c.url.startsWith(CHATGPT_USAGE_URL)),
    're-query after the reset must run',
  )
  assert.deepEqual([...new Set(custom.map((c) => c.ua))], ['panel-ua/9.9.9'])
  const dflt = await run(undefined)
  assert.deepEqual(
    dflt.filter((c) => c.url !== CODEX_OAUTH_TOKEN_URL).map((c) => c.ua),
    Array(dflt.length - 1).fill(undefined),
  )
  assert.equal(dflt.find((c) => c.url === CODEX_OAUTH_TOKEN_URL).ua, CODEX_USER_AGENT)
})

// buildProbeOne 的 codex 分支必须把探测结果写回账号行 unified.last_probe
// （面板 last_probe/「未探测」判定读的就是这个字段）。成功/失败都记。
test('buildProbeOne records unified.last_probe for codex slots on success and failure', async (t) => {
  const { root, vmId } = makeProject(t)
  const { buildProbeOne } = await import('../../src/lib/admin/panel-api.mjs')
  const calls = []
  for (const ok of [true, false]) {
    await buildProbeOne({
      cfg: { paths: { project: root } },
      accountQuota: { recordLastProbe: (accountId, probe) => calls.push({ accountId, probe }) },
      id: vmId,
      codexQuotaQuery: async () => ok ? { ok } : { ok, status: 502, error: 'usage_failed', message: 'Sample failed' },
    })
  }
  assert.deepEqual(calls.map(({ accountId, probe }) => ({
    accountId, ok: probe.ok, source: probe.source, error: probe.error,
  })), [
    { accountId: vmId, ok: true, source: 'vm-oauth-usage', error: undefined },
    { accountId: vmId, ok: false, source: 'vm-oauth-usage', error: 'Sample failed' },
  ])
  assert.ok(calls.every(({ probe }) => Number.isFinite(Date.parse(probe.at))))
})

// 流量随路轮换成功后，凭证文件的 expires_at 真值必须镜像回 vm.json 的
// codex.expires_at——否则面板与 needsScheduledRefresh 读导入时的陈旧快照，
// 显示「过期 14 天」的假死票（生产 vm-08/09 实测形态）。
test('a traffic-side rotation mirrors the fresh expires_at back onto vm.json', async (t) => {
  const { root, vmId } = makeProject(t)
  const stale = 1_700_000_000_000
  // 槽 json 先落一个陈旧快照（模拟导入后从未更新）
  const vmFile = path.join(root, 'vms', `${vmId}.json`)
  const vm = JSON.parse(fs.readFileSync(vmFile, 'utf8'))
  vm.codex = { ...(vm.codex || {}), expires_at: stale }
  fs.writeFileSync(vmFile, JSON.stringify(vm))
  const fresh = Date.now() + 240 * 3600_000
  // usage 401 → rotate → token 端点 200 回新 AT（带 240h TTL）
  const fetchImpl = async (url) => {
    if (url === CHATGPT_USAGE_URL) {
      // 第一次 401 触发轮换；轮换后 run(current.access) 重打由外层模拟——
      // 这里直接给 401 后走 token 端点再给成功 usage
      return jsonResponse(401, {})
    }
    if (url === CODEX_OAUTH_TOKEN_URL) {
      return jsonResponse(200, { access_token: 'at-new', expires_in: Math.floor((fresh - Date.now()) / 1000) })
    }
    throw new Error(`unexpected url ${url}`)
  }
  await queryOpenaiQuota({ projectRoot: root, vmId, fetchImpl })
  // 轮换本身可能成功或后续 usage 再失败——都无关；断言镜像发生在轮换成功时
  const accounts = JSON.parse(fs.readFileSync(path.join(root, 'vms', vmId, 'codex-credentials.json'), 'utf8'))
  const onDisk = JSON.parse(fs.readFileSync(vmFile, 'utf8'))
  assert.equal(accounts.accounts?.[0]?.access_token, 'at-new')
  assert.ok(onDisk.codex.expires_at > stale, 'mirror must replace the stale snapshot')
})

test('CodexRuntimeRepo strips nested OAuth tokens, preserves newer updated_at in PG18 UNNEST dedup, and wraps upsertBatch in a transaction', async (t) => {
  const sharedMeta = { tier: 'pro', access_token: 'nested-secret-shared' }
  const norm = normalizeCodexRuntimeRecord({
    vm_id: 'codex-sec-1',
    used_5h_pct: true,
    limited_until_ms: true,
    extra: JSON.stringify({
      rate_limit: 'ok',
      auth: {
        access_token: 'nested-at',
        refreshToken: 'nested-rt',
        snapshots: [{ id_token: 'nested-id', ok: true }],
      },
      __proto__: { polluted: true },
      constructor: { prototype: { bad: 1 } },
    }),
    credits: {
      balance: '10.00',
      first: sharedMeta,
      second: sharedMeta,
      tokens: {
        idToken: 'credit-id-secret',
        refresh_token: 'credit-rt-secret',
      },
    },
  })

  assert.equal(norm.used_5h_pct, null, 'boolean must not coerce to 1% utilization')
  assert.equal(norm.limited_until_ms, null, 'boolean must not coerce to 1ms epoch')
  assert.equal(norm.extra.rate_limit, 'ok')
  assert.deepEqual(norm.extra.auth, { snapshots: [{ ok: true }] })
  assert.equal(Object.hasOwn(norm.extra, 'constructor'), false)
  assert.equal(norm.extra.polluted, undefined)
  assert.deepEqual(norm.credits, {
    balance: '10.00',
    first: { tier: 'pro' },
    second: { tier: 'pro' },
    tokens: {},
  })
  assert.equal(
    /nested-at|nested-rt|nested-id|credit-id-secret|credit-rt-secret|nested-secret-shared/.test(norm.extra_json),
    false,
  )
  assert.equal(/credit-id-secret|credit-rt-secret|nested-secret-shared/.test(norm.credits_json), false)

  // Real PG18 UNNEST batch dedup preserves newer updated_at when [newer, older] arrive in one batch
  const testDb = await openTestDatabase({
    prefix: 'codex_rt_repo',
    global: false,
  })
  t.after(async () => {
    await testDb.close()
  })
  const count = await upsertCodexRuntimeBatchPgAsync(testDb.pgPool, [
    {
      vm_id: 'codex-dup',
      plan_type: 'pro',
      used_5h_pct: 64,
      limited_until_ms: 1765245600000,
      extra: { nested: { refresh_token: 'must-not-persist', keep: 'yes' } },
      updated_at: '2026-12-09T02:00:00.000Z',
    },
    {
      vm_id: 'codex-dup',
      plan_type: 'plus',
      used_5h_pct: 12,
      limited_until_ms: 1765242000000,
      updated_at: '2026-12-09T01:00:00.000Z',
    },
  ])
  assert.equal(count, 1)
  const loadedMap = await listAllCodexRuntimeAsync(testDb.pgPool)
  const loaded = loadedMap.get('codex-dup')
  assert.equal(loaded?.plan_type, 'pro')
  assert.equal(loaded?.used_5h_pct, 64)
  assert.equal(loaded?.limited_until_ms, 1765245600000)
  assert.deepEqual(loaded?.extra, { nested: { keep: 'yes' } })
  assert.equal(loaded?.updated_at, '2026-12-09T02:00:00.000Z')

  // CodexRuntimeRepo.upsertBatch executes inside a transaction and rolls back on failure
  const events = []
  let failSecond = false
  let runCalls = 0
  const stubDb = {
    isTransaction: false,
    exec(sql) {
      const s = String(sql).trim()
      events.push(s)
      if (s === 'BEGIN') this.isTransaction = true
      else if (s === 'COMMIT' || s === 'ROLLBACK') this.isTransaction = false
    },
    prepare() {
      return {
        all: () => [],
        get: () => null,
        run: (...args) => {
          runCalls += 1
          if (failSecond && runCalls === 2) throw new Error('boom_second_row')
          events.push(`UPSERT:${args[0]}`)
          return { changes: 1 }
        },
      }
    },
  }
  const repo = new CodexRuntimeRepo(stubDb)
  assert.equal(
    repo.upsertBatch([
      { vm_id: 'c-1', plan_type: 'plus' },
      { vm_id: 'c-2', plan_type: 'pro' },
    ]),
    2,
  )
  assert.deepEqual(events, ['BEGIN', 'UPSERT:c-1', 'UPSERT:c-2', 'COMMIT'])

  events.length = 0
  runCalls = 0
  failSecond = true
  assert.throws(() => {
    repo.upsertBatch([
      { vm_id: 'c-1', plan_type: 'plus' },
      { vm_id: 'c-2', plan_type: 'pro' },
    ])
  }, /boom_second_row/)
  assert.deepEqual(events, ['BEGIN', 'UPSERT:c-1', 'ROLLBACK'])
  const syncRepo = new CodexRuntimeRepo(testDb.db)
  assert.equal(
    syncRepo.upsertBatch([
      { vm_id: 'codex-sync-1', plan_type: 'pro', updated_at: '2026-12-09T03:00:00.000Z' },
      { vm_id: 'codex-sync-1', plan_type: 'plus', updated_at: '2026-12-09T02:00:00.000Z' },
    ]),
    2,
  )
  assert.equal(syncRepo.get('codex-sync-1')?.plan_type, 'pro')
})

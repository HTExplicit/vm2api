import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { AccountBrowserRuntime } from '../../src/lib/browser/account-browser-runtime.mjs'

// 0b95c4f19. The version service changed its manifest shape. Supply both fields
// so the same property exercises the original check and its replacement.
test('0b95c4f19 a failed check clears stale release data until the next successful check', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-state-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true }))
  const action = fc.constantFrom('ok', 'unavailable', 'invalid', 'offline')
  await fc.assert(
    fc.asyncProperty(fc.array(action, { minLength: 1, maxLength: 14 }), async (actions) => {
      let current, version, now
      const runtime = new AccountBrowserRuntime({
        dataDir,
        settingsRepo: { get: () => null },
        now: () => now,
        fetch: async () => {
          if (current === 'offline') throw new Error('offline')
          if (current === 'unavailable') return { ok: false, status: 503 }
          if (current === 'invalid') return { ok: true, json: async () => ({}) }
          return {
            ok: true,
            json: async () => ({
              version,
              chromium_version: version,
              engine_build: '1',
              min_sdk_version: '1.0',
              archives: {
                'ShardX-Linux.zip': 'main',
                'ShardX-Fingerprints.zip': 'data',
                'ShardX-Widevine-Linux.zip': 'media',
              },
            }),
          }
        },
      })
      for (const [i, step] of actions.entries()) {
        current = step
        now = Date.UTC(2026, 0, 1) + i * 1000
        version = '157.0.10.' + i
        if (step === 'ok') await runtime.check()
        else await assert.rejects(runtime.check())
        const status = runtime.status()
        assert.equal(status.phase, step === 'ok' ? 'idle' : 'failed')
        assert.equal(status.latest_version, step === 'ok' ? version : null)
        assert.equal(status.checked_at, step === 'ok' ? new Date(now).toISOString() : null)
        if (step === 'ok') assert.equal(status.last_error, null)
        else assert.equal(status.last_error.code, 'browser_update_check_failed')
      }
    }),
    { seed: 18322, numRuns: 42, examples: [[['ok', 'unavailable']], [['ok', 'offline', 'invalid', 'ok']]] },
  )
})

test('7e4210c5b failed version checks return the same public error as the panel', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-error-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true }))
  await fc.assert(
    fc.asyncProperty(fc.nat(), fc.boolean(), async (id, wrapped) => {
      const message = 'offline ' + id
      const runtime = new AccountBrowserRuntime({
        dataDir,
        settingsRepo: { get: () => null },
        fetch: async () => {
          const error = new Error(message)
          if (wrapped) error.code = 'e_network'
          throw error
        },
      })
      const code = 'browser_update_check_failed'
      await assert.rejects(runtime.check(), { status: 502, code, message, publicMessage: message })
      assert.deepEqual(runtime.status().last_error, { code, message })
      assert.equal(runtime.status().checked_at, null)
    }),
    { seed: 328641, numRuns: 40 },
  )
})

test('ced7d9f3f checks and skipped downgrades preserve unresolved installation failures', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-receipt-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true }))
  const boot = new AccountBrowserRuntime({ dataDir })
  const folder = path.join(boot.cacheDir, 'ShardX-Linux')
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, 'chrome'), 'fixture')
  fs.writeFileSync(
    path.join(boot.cacheDir, 'manifest.json'),
    JSON.stringify({
      installed_chromium_version: '157.0.10.2',
      installed_engine_build: '1',
    }),
  )
  const action = fc.constantFrom('offline', 'check', 'older', 'restart', 'reject')
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.array(action, { maxLength: 10 }), async (pending, actions) => {
      const failure = { code: 'browser_install_incomplete', message: 'missing file' }
      boot.receipt = { pending, verified: null, last_error: pending ? null : failure }
      boot.saveReceipt()
      const original = fs.readFileSync(boot.receiptFile, 'utf8')
      let current,
        updates = 0
      const restart = () =>
        new AccountBrowserRuntime({
          dataDir,
          now: () => 1700000000000,
          runUpdate: () => {
            updates++
          },
          fetch: async () => ({
            ok: current !== 'offline' && current !== 'reject',
            status: 503,
            json: async () => ({
              chromium_version: current === 'older' ? '157.0.10.1' : '157.0.10.2',
              engine_build: '1',
              min_sdk_version: '1.0',
              archives: {
                'ShardX-Linux.zip': 'main',
                'ShardX-Fingerprints.zip': 'data',
                'ShardX-Widevine-Linux.zip': 'media',
              },
            }),
          }),
        })
      let runtime = restart()
      const expected = pending ? 'browser_install_interrupted' : failure.code
      for (const step of [...actions, 'offline', 'check', 'older']) {
        current = step
        if (step === 'restart') runtime = restart()
        else if (step === 'offline') await assert.rejects(runtime.check(), { code: 'browser_update_check_failed' })
        else if (step === 'check') await runtime.check()
        else {
          runtime.install()
          await runtime.task
        }
        const state = runtime.status()
        const unavailable = step === 'offline' || step === 'reject'
        assert.equal(state.installing, false)
        assert.equal(state.phase, 'failed')
        assert.equal(state.last_error?.code, unavailable ? 'browser_update_check_failed' : expected)
        assert.equal(
          state.update_status,
          unavailable ? 'check_failed' : step === 'older' ? 'newer_installed' : 'retry_required',
        )
        assert.equal(state.checked_at, unavailable || step === 'restart' ? null : '2023-11-14T22:13:20.000Z')
        assert.throws(() => runtime.launchConfig(), { code: 'browser_install_unverified' })
        assert.equal(updates, 0)
        assert.equal(fs.readFileSync(boot.receiptFile, 'utf8'), original)
      }
    }),
    {
      seed: 99914,
      numRuns: 80,
      examples: [
        [true, []],
        [false, ['older']],
      ],
    },
  )
})

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import {
  GITHUB_REPO,
  buildUpdateStatus,
  changelogSince,
  clearReleaseCache,
  fetchLatestRelease,
  keepSqliteUpgradeCommand,
  loadChangelog,
  migratePgUpgradeCommand,
  parseChangelog,
  upgradeCommand,
} from '../../src/lib/admin/release.mjs'

const ok = (tag_name) => ({ ok: true, json: async () => ({ tag_name }) })
const latest = 'v2.0.10'
const previous = 'v2.0.9'

test('overlapping release checks share one lookup, including forced refreshes and transient failures', async (t) => {
  t.after(clearReleaseCache)
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 2, max: 128 }), fc.boolean(), fc.boolean(), async (n, fail, refresh) => {
      clearReleaseCache()
      const ready = Promise.withResolvers()
      let calls = 0
      const fetchImpl = async () => {
        calls++
        await ready.promise
        if (fail && calls === 1) throw new Error('offline')
        return ok(latest)
      }
      const requests = Array.from({ length: n }, () => fetchLatestRelease({ fetchImpl, cacheMs: refresh ? 0 : 5000 }))
      ready.resolve()
      const results = await Promise.all(requests)
      assert.equal(calls, 1)
      for (const result of results) {
        assert.equal(result.error, fail ? 'offline' : null)
        assert.equal(result.release?.tag, fail ? undefined : latest)
      }
      const next = await fetchLatestRelease({ fetchImpl })
      assert.equal(next.release.tag, latest)
      assert.equal(next.cached, !fail)
      assert.equal(calls, fail ? 2 : 1)
    }),
    {
      seed: 1930405,
      numRuns: 48,
      examples: [
        [2, false, false],
        [100, true, true],
      ],
    },
  )
})

test('a late response cannot overwrite a cleared cache or a newer release observation', async (t) => {
  t.after(clearReleaseCache)
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), fc.boolean(), async (clear, oldFails, completeOldFirst) => {
      clearReleaseCache()
      const old = Promise.withResolvers()
      const current = Promise.withResolvers()
      const pending = fetchLatestRelease({ fetchImpl: () => old.promise })
      if (clear) clearReleaseCache()
      let calls = 0
      const fetchImpl = () => {
        calls++
        return current.promise
      }
      const refresh = fetchLatestRelease({ fetchImpl })
      const finish = async () => {
        old.resolve(oldFails ? { ok: false, status: 503 } : ok(previous))
        assert.equal((await pending).release?.tag, oldFails ? undefined : previous)
      }
      if (completeOldFirst) await finish()
      current.resolve(ok(latest))
      assert.equal((await refresh).release.tag, latest)
      if (!completeOldFirst) await finish()
      assert.equal((await fetchLatestRelease({ fetchImpl })).release.tag, latest)
      assert.equal(calls, 1)
    }),
    {
      seed: 1930406,
      numRuns: 28,
      examples: [
        [true, false, false],
        [false, true, false],
      ],
    },
  )
})

test('a rate limit keeps the last known release but no success, until the latest explicit retry boundary', async (t) => {
  t.after(clearReleaseCache)
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 5400 }),
      fc.constantFrom('seconds', 'date', 'reset', 'both', 'plain', 'bad'),
      fc.boolean(),
      async (seconds, mode, refresh) => {
        clearReleaseCache()
        let clock = 1760000000000
        let calls = 0
        const options = { now: () => clock, cacheMs: refresh ? 0 : 300000 }
        const headers = new Headers()
        if (mode === 'seconds' || mode === 'both') headers.set('retry-after', String(seconds))
        if (mode === 'date') headers.set('retry-after', new Date(clock + seconds * 1000).toUTCString())
        if (mode === 'bad') headers.set('retry-after', 'no delay specified')
        if (mode === 'reset' || mode === 'both') {
          headers.set('x-ratelimit-remaining', '0')
          headers.set('x-ratelimit-reset', String(clock / 1000 + seconds + 9))
        }
        const status = mode === 'reset' ? 403 : 429
        const fetchImpl = async () => (++calls === 1 ? { ok: false, status, headers } : ok(latest))
        await fetchLatestRelease({ ...options, fetchImpl: () => ok(previous) })
        const limited = await fetchLatestRelease({ ...options, fetchImpl, cacheMs: 0 })
        assert.equal(limited.error, 'github_http_' + status)
        const delay = mode === 'plain' || mode === 'bad' ? 60 : seconds + (headers.has('x-ratelimit-reset') ? 9 : 0)
        clock += delay * 1000 - 1
        const blocked = await fetchLatestRelease({ ...options, fetchImpl })
        assert.equal(calls, 1)
        assert.equal(blocked.error, limited.error)
        assert.equal(blocked.release.tag, previous)
        clock++
        assert.equal((await fetchLatestRelease({ ...options, fetchImpl })).release.tag, latest)
        assert.equal(calls, 2)
      },
    ),
    {
      seed: 1930407,
      numRuns: 72,
      examples: [
        [3, 'seconds', true],
        [2, 'reset', true],
        [1, 'both', false],
      ],
    },
  )
})

test('equal-sized changelog rewrites and edits to returned rows cannot corrupt later status reads', async (t) => {
  const parent = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(parent, 'release-log-'))
  const file = path.join(root, 'CHANGELOG.md')
  const fixed = new Date(1760000000000)
  t.after(() => {
    clearReleaseCache()
    assert.equal(path.dirname(fs.realpathSync(root)), parent)
    fs.rmSync(root, { recursive: true })
  })
  await fc.assert(
    fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }), fc.boolean(), async (edits, crlf) => {
      for (const swap of edits) {
        const version = swap ? '2.0.9' : '2.0.8'
        const text = [
          '## Unreleased',
          '- next',
          '## 2.0.10 — 2026-03-01',
          '',
          swap ? '- new' : '- old',
          '## 2.0.9 -',
          'more',
          '- wrap-cli/sync',
        ].join(crlf ? '\r\n' : '\n')
        fs.writeFileSync(file, text)
        fs.utimesSync(file, fixed, fixed)
        const expected = parseChangelog(text)
        const all = loadChangelog(root)
        assert.deepEqual(all, expected)
        all[1].bullets.push('edited')
        all[1].version = '0.0.0'
        const get = () => buildUpdateStatus({ projectRoot: root, currentVersion: version, fetchImpl: () => ok(latest) })
        const status = await get()
        assert.deepEqual(status.changelog, changelogSince(expected, version))
        status.changelog[0].bullets.pop()
        assert.deepEqual((await get()).changelog, changelogSince(expected, version))
        assert.deepEqual(loadChangelog(root), expected)
      }
    }),
    { seed: 1930408, numRuns: 20, examples: [[[false, true, false], true]] },
  )
})

test('f69a69085 every installer variant stays on main independently of the version and CPU suffix', () => {
  const url = 'https://raw.githubusercontent.com/' + GITHUB_REPO + '/main/deploy/install.sh'
  const prefix = 'curl -sSL ' + url + ' | sudo bash -s -- upgrade'
  fc.assert(
    fc.property(
      fc.nat(90000),
      fc.boolean(),
      fc.constantFrom('', '-amd64', '-arm64', '-x86_64', '-aarch64'),
      (n, v, arch) => {
        const version = '2.0.' + n
        const target = ' ' + (v ? 'v' : '') + version + arch + ' '
        assert.equal(upgradeCommand(target), prefix + ' --version v' + version)
        assert.equal(migratePgUpgradeCommand(target), prefix + ' --migrate-pg --version v' + version)
        assert.equal(keepSqliteUpgradeCommand(), prefix + ' --keep-sqlite')
      },
    ),
    { seed: 1930409, numRuns: 40 },
  )
})

test('only an actual throttle delays retries, measured from the response and never turned into success', async (t) => {
  t.after(clearReleaseCache)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-wait-'))
  fs.writeFileSync(path.join(root, 'CHANGELOG.md'), '')
  t.after(() => fs.rmSync(root, { recursive: true }))
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 5000 }),
      fc.constantFrom(403, 429, 502),
      fc.boolean(),
      async (latency, status, explicit) => {
        clearReleaseCache()
        let calls = 0
        let now = 1760000000000
        const options = { projectRoot: root, currentVersion: previous, now: () => now }
        await buildUpdateStatus({ ...options, fetchImpl: () => ok(previous) })
        const fetchImpl = async () => {
          if (++calls > 1) return ok(latest)
          now += latency
          const headers = new Headers(explicit ? { 'retry-after': '5' } : { 'x-ratelimit-remaining': '20' })
          return { ok: false, status, headers }
        }
        const check = () => buildUpdateStatus({ ...options, fetchImpl, cacheMs: 0 })
        const failed = await check()
        assert.equal(failed.latest, null)
        assert.equal(failed.update_available, null)
        assert.equal(failed.check_status, 'failed')
        if (status === 429 || (explicit && status === 403)) {
          now += (explicit ? 5000 : 60000) - 1
          assert.deepEqual(await check(), failed)
          assert.equal(calls, 1)
          now++
        }
        assert.equal((await check()).latest_tag, latest)
        assert.equal(calls, 2)
      },
    ),
    {
      seed: 1930410,
      numRuns: 32,
      examples: [
        [1234, 403, false],
        [4040, 429, true],
        [300, 502, true],
      ],
    },
  )
})

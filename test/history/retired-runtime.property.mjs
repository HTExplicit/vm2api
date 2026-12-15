// Run from the repository root with node --test test/history/retired-runtime.property.mjs.
// Read only the pinned Git blobs. No entry point, browser, shell, files or container is launched.
import assert from 'node:assert/strict'
import { file as historicalFile } from './local-git.mjs'
import { createHash } from 'node:crypto'
import { posix as path } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import fc from 'fast-check'

const revisions = {
  d3f6b4271: [
    'browser/account-browser-runtime',
    'd3f6b427178f1854cd483065e21a5c447917beb7',
    'ddb623f6506f8f00a0058a2335653af5c413248aef71109684979c2c8a2b5faf',
    'e1b02c79799354fc32cca3de4521704f1a73d1ec6b2b7677d2ec123bfee9c79a',
  ],
  '25dc0687f': [
    'browser/temp-cleanup',
    '25dc0687f4af8c785759081eabdf9875c830edac',
    'd180347d59c0e3918ec06b913137f5a30db498ed3aaff8b3c08e224abc73e019',
    'db238dcfbef9aa5c522a7447b3879394b5aa5d0fbe1d1f6abde4bf5ff5f3da6e',
  ],
  '8b12f859b': [
    'vm/slot-shell',
    '8b12f859ba33530aa188d0ef3d93ae928442c824',
    '2500516b2a4cdcf3a75aac790e78a6019a5e3d4b70e2c9dcadd6dc63deae0734',
    '0e5515ca6eddd6cf4c7461b005fb07c0cbc22cd5b18105c42a2098b18ea2694e',
  ],
  b6b9a7a29: [
    'oauth/claude-auth-login',
    'b6b9a7a297ebcb02877147050383ec1eb391d0b1',
    '8b1c3e207eaf1301ac0661ef62ee8d73c51b444191d672e81c67d15fb2cda05d',
    '79e5bc1dba34681e0871a48faad169f40bfbfb7df9a364488658d910e5cdf2b7',
  ],
  bd2130cca: [
    'oauth/claude-auth-login',
    'bd2130cca7fab8027d7b02985333a507b9416297',
    '79e5bc1dba34681e0871a48faad169f40bfbfb7df9a364488658d910e5cdf2b7',
    'f514f6b680340e941cfb5dc15c306a00e9ef665bfb546b6570250912d21f9182',
  ],
  '5e9edd6eb': [
    'oauth/claude-auth-diagnostics',
    '5e9edd6ebb84098e302e662622505b10b870a5e8',
    null,
    '77e45d1dfae2cdd0a14b7d327c327728ec7bbeff181843267b88605cb5b7ebc4',
  ],
}

function historical(id, parent = false) {
  const [file, commit, prior, fixed] = revisions[id]
  const ref = commit + (parent ? '^' : '')
  const source = historicalFile(ref, 'src/lib/' + file + '.mjs')
  assert.equal(createHash('sha256').update(source).digest('hex'), parent ? prior : fixed)
  return source
}

function declaration(text, name) {
  const match = text.match(new RegExp('^(?:export )?((?:async )?function ' + name + '\\([\\s\\S]*?^})', 'm'))
  assert.ok(match, name)
  return match[1]
}

function evaluate(source, doubles = {}) {
  return runInNewContext(source, doubles, { timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } })
}

test('d3f6b4271 the headed fixture waits for two frame callbacks before capture, then closes on either outcome', async () => {
  function fixture(parent) {
    return '(' + declaration(historical('d3f6b4271', parent), 'runLocalBrowserFixture') + ')'
  }
  async function trace(source, existing, empty, delay) {
    const events = []
    const page = {
      bringToFront() {
        events.push('front')
      },
      evaluate: (fn) => fn(),
      setContent() {
        events.push('content')
      },
      locator: () => ({ fill() {}, textContent: () => 'vm2api fixture' }),
      getByRole: () => ({ click() {} }),
      screenshot() {
        events.push('capture')
        return new Uint8Array(empty ? 0 : 1)
      },
    }
    const run = evaluate(source, {
      path,
      process: { env: { CLOAKBROWSER_CACHE_DIR: '/fake' } },
      fs: { mkdtempSync: () => '/fake/fixture', rmSync: () => events.push('dispose') },
      requestAnimationFrame: async (fn) => {
        for (let i = 0; i < delay; i++) await Promise.resolve()
        events.push('frame')
        fn()
      },
      createHeadedDisplay: () => ({ close: () => events.push('display') }),
      launchPersistentContext: () => ({
        route() {},
        pages: () => (existing ? [page] : []),
        newPage: () => page,
        async close() {
          events.push('context')
        },
      }),
      licenseDenial: () => null,
    })
    if (empty) await assert.rejects(run(), /截图/)
    else await run()
    return events
  }
  const suffix = ['content', 'capture', 'context', 'display', 'dispose']
  const fixed = fixture(false)
  const prior = fixture(true)
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), fc.nat(8), async (existing, empty, delay) => {
      assert.deepEqual(await trace(prior, existing, empty, delay), suffix)
      assert.deepEqual(await trace(fixed, existing, empty, delay), ['front', 'frame', 'frame', ...suffix])
    }),
    { seed: 924918, numRuns: 32 },
  )
})

test('25dc0687f temporary artifact and browser basename predicates retain exact boundaries', () => {
  function selectors(parent) {
    const file = historical('25dc0687f', parent)
    const constants = file.match(/^const (?:TEMP_NAME|BROWSER_NAME) = .+$/gm)
    assert.equal(constants.length, 2)
    return evaluate(
      constants.join('\n') +
        '\n' +
        declaration(file, 'isBrowserExecutable') +
        '\n({ artifact: name => TEMP_NAME.test(name), browser: isBrowserExecutable })',
      { path },
    )
  }
  const old = selectors(true)
  const next = selectors(false)
  const suffix = fc.stringMatching(/^[a-zA-Z0-9]{6}$/)
  fc.assert(
    fc.property(suffix, fc.boolean(), fc.constantFrom('chrome', 'chromium', 'cloakbrowser'), (id, exe, name) => {
      const artifact = 'playwright-artifacts-' + id
      const retired = 'playwright_firefoxdev_profile-' + id
      const bin = '/mock/' + id + '/' + name + (exe ? '.exe' : '')
      assert.ok(old.artifact(retired) && old.artifact(artifact))
      assert.ok(next.artifact(artifact) && !next.artifact(retired))
      assert.ok(!old.browser(bin) && next.browser(bin))
      for (const extra of ['-', 'x', '.', ' ']) {
        assert.equal(next.browser(bin + extra), false)
        assert.equal(next.artifact(artifact + extra), false)
      }
      assert.equal(next.artifact(artifact.slice(0, -1)), false)
      assert.equal(next.browser('/mock/firefox-bin'), false)
    }),
    { seed: 805315, numRuns: 64 },
  )
})

test('8b12f859b only one guarded login command appears in the generated terminal configuration', () => {
  function launcher(parent) {
    const body = declaration(historical('8b12f859b', parent), 'panelShellLaunch')
    return evaluate('(' + body + ')', { OFFICIAL_CLI_VERSION: 'fixture', SYSTEM_FACTS_RC: '', RC_ENV: 'fixture' })
  }
  const before = launcher(true)
  const after = launcher(false)
  const guarded = 'if [ -n "' + '$' + '{KIN_PANEL_LOGIN:-}" ]; then printf "\\n"; '
  fc.assert(
    fc.property(fc.uuid(), fc.constantFrom('', 'space here', "quote'"), (id, prefix) => {
      const bin = '/mock/' + prefix + id
      const rc = after(bin).rc
      const previous = before(bin).rc
      assert.deepEqual(
        rc.split('\n').filter((line) => line.includes('auth login')),
        [guarded + 'claude auth login; fi'],
      )
      assert.equal(rc, previous.replace(guarded + 'claude; fi', guarded + 'claude auth login; fi'))
      assert.throws(() => after(bin + '\n'), /invalid/)
    }),
    { seed: 364809, numRuns: 32 },
  )
})

// A file map and a call recorder stand in for every effect. Only the reviewed
// stop routine is evaluated; neither host session files nor processes exist here.
function cleanup(id, parent) {
  const file = historical(id, parent)
  const home = file.includes('function isolatedLoginHome(') ? declaration(file, 'isolatedLoginHome') : ''
  const stop = declaration(file, 'stopClaudeAuthLoginSession')
  return async (sessionId, current, isolation) => {
    const calls = []
    const deleted = []
    const files = { 'status.json': { session_id: current }, 'isolation.json': { session_id: isolation } }
    const run = evaluate(home + '\n(' + stop + ')', {
      path,
      authLoginSessionDir: () => '/mock',
      readJson: (name) => files[path.basename(name)],
      readPidFile: () => null,
      getVm: () => null,
      CONTAINER_CLI_NODE_BIN: 'fixture',
      slotHost: () => ({ dockerApi() {}, dockerEnv() {}, execUser() {}, bins: { cli: 'fixture' } }),
      slotExecCmd: () => ({}),
      containerName: () => 'fixture',
      slotExecArgv: (_, args) => args.at(-1),
      fs: { unlinkSync: (name) => deleted.push(path.basename(name)) },
    })
    const answer = await run('/mock', 'slot', {
      sessionId,
      execDetach: () => calls.push('manual'),
      runDocker: (dir) => {
        calls.push(dir)
        return { code: 0 }
      },
    })
    assert.equal(answer.ok, true)
    return { skipped: answer.skipped === true, calls, deleted }
  }
}

const session = fc.uuid().map((id) => id.replaceAll('-', ''))
test('b6b9a7a29 a stale browser session cannot stop or clean the newer owner', async () => {
  const previous = cleanup('b6b9a7a29', true)
  const next = cleanup('b6b9a7a29', false)
  await fc.assert(
    fc.asyncProperty(session, session, async (old, owner) => {
      fc.pre(owner !== old)
      assert.deepEqual(await next(old, owner, old), { skipped: true, calls: [], deleted: [] })
      assert.deepEqual(await next(old, null, owner), { skipped: true, calls: [], deleted: [] })
      const prior = await previous(old, owner, old)
      assert.ok(prior.deleted.includes('status.json') && !prior.skipped)
      const matching = await next(owner, owner, owner)
      assert.deepEqual(matching.calls, ['/home/kincli/.cache/oauth-browser/' + owner])
      assert.ok(matching.deleted.includes('isolation.json'))
    }),
    { seed: 479335, numRuns: 32 },
  )
})

test('bd2130cca retired isolation metadata is cleared without a cleanup request for the old home', async () => {
  const before = cleanup('bd2130cca', true)
  const after = cleanup('bd2130cca', false)
  await fc.assert(
    fc.asyncProperty(session, session, async (old, owner) => {
      fc.pre(owner !== old)
      assert.deepEqual(await after(old, owner, old), { skipped: true, calls: [], deleted: [] })
      assert.deepEqual((await before(owner, owner, old)).calls, ['/home/kincli/.cache/oauth-browser/' + old])
      const result = await after(owner, owner, old)
      assert.deepEqual(result.calls, ['manual'])
      assert.ok(result.deleted.includes('isolation.json') && result.deleted.includes('status.json'))
    }),
    { seed: 579412, numRuns: 32 },
  )
})

test('5e9edd6eb diagnostics only publish short identifiers and never revive an outdated response', async () => {
  const file = historical('5e9edd6eb')
  const create = evaluate(file.replace('export function ', 'function ') + '\ncreateClaudeAuthDiagnostics', { URL })
  const safe = fc.stringMatching(/^[A-Za-z0-9_-]{1,100}$/)
  const unsafe = fc.oneof(
    fc.uuid().map((id) => 'private text ' + id),
    fc.constant('a'.repeat(101)),
    fc.constant(null),
  )
  await fc.assert(
    fc.asyncProperty(safe, unsafe, fc.boolean(), async (id, raw, close) => {
      const handlers = new Map()
      const published = []
      const page = { on: (k, fn) => handlers.set(k, fn), off: (k) => handlers.delete(k) }
      const listener = create({ page, onDiagnostic: (v) => published.push(v), now: () => 0 })
      const send = handlers.get('response')
      const endpoint = '/api/auth/verify_magic_link'
      function event(time, status, json) {
        const request = { url: () => 'https://claude.ai' + endpoint + '?ignored', timing: () => ({ startTime: time }) }
        return { request: () => request, status: () => status, json, headerValue: () => id }
      }
      await send(
        event(0, 400, () => ({ request_id: raw, error: { type: id, message: raw, details: { error_code: raw } } })),
      )
      assert.deepEqual(
        { ...listener.current() },
        {
          endpoint,
          status: 400,
          errorType: id,
          errorCode: null,
          requestId: id,
          timestamp: new Date(0).toISOString(),
          transportFailure: false,
        },
      )
      let complete
      const old = send(
        event(
          1,
          500,
          () =>
            new Promise((resolve) => {
              complete = resolve
            }),
        ),
      )
      if (close) listener.stop()
      else await send(event(2, 200))
      complete({ request_id: id })
      await old
      assert.equal(listener.current(), null)
      assert.equal(published.length, 2)
      if (!close) {
        // DiagnosticPublicationOrder.smt2: equal start times cannot distinguish
        // request age. A late response with a strictly older timestamp is ignored.
        await send(event(1, 503, () => ({ request_id: id })))
        assert.equal(listener.current(), null)
        await send(event(2, 503, () => ({ request_id: id })))
        assert.equal(listener.current().status, 503)
      }
      listener.stop()
      assert.equal(handlers.size, 0)
    }),
    { seed: 345246, numRuns: 48 },
  )
})

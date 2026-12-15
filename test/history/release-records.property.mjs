// Run in a local checkout with the historical Git objects and web dev dependencies.
// Fixtures use pinned inputs. No installer or workflow runs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import fc from 'fast-check'
import { file, git } from './local-git.mjs'

const browser = 'test/browser/proxy-kvm.test.mjs'

test('6bb670380 2c8d733c2 reformatted browser fixtures have identical ordered syntax trees', () => {
  const ts = createRequire(new URL('../../web/package.json', import.meta.url))('typescript')
  function structure(text, name) {
    const script = ts.createSourceFile(
      name,
      text,
      ts.ScriptTarget.Latest,
      true,
      name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.JS,
    )
    assert.equal(script.parseDiagnostics.length, 0)
    function visit(node) {
      if (ts.isJsxText(node) && !node.text.trim()) return null
      const children = []
      ts.forEachChild(node, (child) => {
        const part = visit(child)
        if (part) children.push(part)
      })
      return children.length ? [node.kind, children] : [node.kind, node.text ?? node.getText(script)]
    }
    return visit(script)
  }
  for (const [rev, name] of [
    ['6bb670380', browser],
    ['2c8d733c2', 'test/browser/scheduling-fixture.tsx'],
  ]) {
    const before = file(rev + '^', name)
    const after = file(rev, name)
    assert.notEqual(before, after)
    const expected = structure(before, name)
    assert.deepEqual(structure(after, name), expected)
    // The comparison must detect semantic changes even inside the reformatted blocks.
    const marker = name === browser ? '已确认保存次数' : 'onZoomChange'
    assert.ok(after.includes(marker))
    assert.notDeepEqual(structure(after.replace(marker, 'unrelated'), name), expected)
  }
})

test('63542a40b offline fixture preserves every existing key status and the request organization', () => {
  const script = file('63542a40b', 'scripts/smoke-platform-setup.mjs')
  const start = script.indexOf('function fixturePage(')
  const source = script.slice(start, script.indexOf('\n}', start) + 2)
  assert.equal(
    createHash('sha256').update(source).digest('hex'),
    'b793501b52d3df0c5049a0de4e9aee6fb8c713919f4096ea785fc5d6f863cf48',
  )
  // Only render the fixture text. No script from the generated HTML is evaluated.
  const render = runInNewContext(
    '(' + source + ')',
    {
      KEY_NAME: 'UNIQUE_LABEL',
      PROJECT_ID: 'fixture',
      ORGANIZATION_ID: 'LOCAL_ORG',
    },
    { timeout: 500, contextCodeGeneration: { strings: false, wasm: false } },
  )
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom('Active', 'Revoked', 'Unknown'), { maxLength: 14 }),
      fc.boolean(),
      (existing, duplicate) => {
        const html = render({ existing, duplicate })
        const rows = [...html.matchAll(/<tr data-existing-key><td>UNIQUE_LABEL<\/td><td>([^<]*)<\/td><\/tr>/g)]
        assert.deepEqual(
          rows.map((m) => m[1]),
          existing,
        )
        assert.match(html, /'openai-organization': 'LOCAL_ORG'/)
        assert.equal(html.split("fetch('/dashboard/api_keys'").length - 1, 1)
      },
    ),
    {
      seed: 8902163,
      numRuns: 52,
      examples: [
        [[], false],
        [['Active', 'Revoked'], true],
      ],
    },
  )
})

test('75267568c asset verification accepts permutations and rejects changes of identity, size or content', () => {
  const source = file('75267568c', 'scripts/release-assets.mjs')
  const body = source
    .slice(source.indexOf('export function verifyDraft'), source.indexOf('function main()'))
    .replaceAll('export function', 'function')
    .trim()
  assert.equal(
    createHash('sha256').update(body).digest('hex'),
    'b41f789f05fd0b8ab17c3eb483d0f7d0dc6f050fcf95dbab897232e3a8fcce74',
  )
  const verify = runInNewContext(
    body + '\nverifyReleaseAssets',
    { assert },
    { timeout: 500, contextCodeGeneration: { strings: false, wasm: false } },
  )
  const asset = fc.record({ size: fc.nat(9000000), digest: fc.uuid() })
  fc.assert(
    fc.property(fc.array(asset, { minLength: 1, maxLength: 14 }), fc.nat(200), fc.nat(200), (rows, at, offset) => {
      const expected = rows.map((entry, i) => ({ ...entry, name: 'item' + i }))
      const k = offset % expected.length
      const assets = [...expected.slice(k), ...expected.slice(0, k)].map((x) => ({ ...x }))
      const draft = { draft: true, tag_name: 'fixture', assets }
      verify(draft, 'fixture', expected)
      for (const changed of [
        { draft: false },
        { tag_name: 'other' },
        { assets: assets.slice(1) },
        { assets: [...assets, assets[0]] },
      ])
        assert.throws(() => verify({ ...draft, ...changed }, 'fixture', expected))
      for (const field of ['digest', 'size', 'name']) {
        const copy = structuredClone(draft)
        const current = copy.assets[at % assets.length]
        current[field] = field === 'size' ? current[field] + 1 : current[field] + 'x'
        assert.throws(() => verify(copy, 'fixture', expected))
      }
      verify(draft, 'fixture', expected)
    }),
    { seed: 8902164, numRuns: 40 },
  )
})

test('d8e330744 historical recovery requires three exact identifiers and stays exclusive of normal publishing', () => {
  const yaml = file('d8e330744', '.github/workflows/release.yml')
  assert.match(yaml, /if: github\.event_name != 'workflow_dispatch' \|\| inputs\.recovery_tag == ''/)
  assert.match(yaml, /if: github\.event_name == 'workflow_dispatch' && inputs\.recovery_tag != ''/)
  const validators = new Map(
    [...yaml.matchAll(/"\$RECOVERY_(\w+)" =~ (\S+) \]\]/g)].map(([, name, pattern]) => [name, new RegExp(pattern)]),
  )
  assert.equal(validators.size, 3)
  const digits = fc.integer({ min: 0, max: 999999 })
  fc.assert(
    fc.property(
      digits,
      digits,
      digits,
      fc.uuid(),
      fc.constantFrom('!', ' ', '/', 'Z', '.'),
      (x, y, z, token, extra) => {
        const digest = 'sha256:' + token.replaceAll('-', '').repeat(2)
        for (const [name, value] of [
          ['TAG', 'v' + x + '.' + y + '.' + z],
          ['DIGEST', digest],
          ['RUN_ID', String(z)],
        ]) {
          const regex = validators.get(name)
          assert.ok(regex.test(value))
          assert.ok(!regex.test(value + extra))
          assert.ok(!regex.test(extra + value))
          assert.ok(!regex.test(''))
        }
        assert.ok(!validators.get('DIGEST').test(digest.slice(0, -1)))
        assert.ok(!validators.get('DIGEST').test(digest + '0'))
      },
    ),
    { seed: 8902165, numRuns: 48 },
  )
})

test('79b078ad5 2f8eb143b installer fixtures isolate host setup and preserve only fleet exit codes', () => {
  const bash = process.platform === 'win32' ? path.resolve(git('--exec-path').trim(), '../../../bin/bash.exe') : 'bash'
  function fixture(ref, hash) {
    const source = file(ref, 'test/deploy/test_install_schedule.py')
    const pivot = source.indexOf('sync_wrap_cli() { echo unexpected-second-sync')
    const body = source.slice(source.lastIndexOf("mock = r'''", pivot) + 11, source.indexOf("'''", pivot))
    assert.equal(createHash('sha256').update(body).digest('hex'), hash)
    // The pinned mock contains only shell functions. No production installer,
    // service, Docker daemon or workflow is invoked. Capture its trace in memory.
    return body.replaceAll(' >> "$TRACE"', '')
  }
  const commands = fc.sample(fc.integer({ min: 1, max: 125 }), { seed: 8902166, numRuns: 24 })
  const cases = [
    [
      fixture('79b078ad5', '6b561e3db88311bc7274ca671d30d1577035f2267b85a3d5dc671f55b0bfcbd4'),
      'prepare_docker_crag_apparmor\nprepare_gemini_host\n',
    ],
    [
      fixture('2f8eb143b', '09b3ead1d4ebd0955abc4304401929b9788101ce71134e9eb9b4c2061dcea2d3'),
      'prepare_docker_crag_apparmor\nif is_local_port_busy; then exit 240; fi\ndocker info\n',
    ],
  ]
  for (const [mock, preflight] of cases) {
    const check = 'docker exec test -f local\nif docker exec service refresh; then exit 241; else echo "$?"; fi\n'
    const input = 'set -eu\n' + mock + commands.map((n) => 'FLEET_EXIT=' + n + '\n' + preflight + check).join('')
    const lines = execFileSync(bash, ['--noprofile', '--norc', '-s'], {
      input,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      env: { ...process.env, BASH_ENV: '', ENV: '', PATH: '' },
    })
      .trim()
      .split(/\r?\n/)
    assert.deepEqual(
      lines,
      commands.flatMap((n) => ['exec service refresh', String(n)]),
    )
  }
})

// The following are document and release invariants. They make no claim
// about runtime coverage of the features described by a changelog entry.
test('historical release bumps keep the version, first changelog heading and any updated README in sync', () => {
  const versions = [
    'cc5c3ed70',
    'a04982e65',
    '44f7fe44d',
    '7cc003557',
    '40266d7b0',
    '81b7f7c88',
    'b9f71dc0f',
    '54b139863',
    '0e6c03e07',
    'ae6e1d36a',
    '4f2fafb35',
    '4fd9c073e',
    'd8966de27',
    '640917aa6',
    '24bbe1d05',
    'ccb4ad075',
  ]
  // Read only the headings and the changed release lines in two offline
  // Git calls. Some of these changelogs exceed the child-process buffer.
  const refs = [...versions, 'e57c2d839^', 'e57c2d839']
  const headings = git('grep', '-Eo', '^## v?[0-9]+[.][0-9]+[.][0-9]+', ...refs, '--', 'CHANGELOG.md')
    .trim()
    .split('\n')
  const history = git(
    'log',
    '--no-walk=unsorted',
    '--format=REV %H',
    '--no-color',
    '--no-ext-diff',
    '-U0',
    ...versions,
    '--',
    'VERSION',
    'README.md',
  )
  const patches = new Map(
    history
      .split(/^REV /m)
      .filter(Boolean)
      .map((block) => [block.slice(0, 9), block]),
  )
  const entries = (ref) =>
    headings.filter((x) => x.startsWith(ref + ':CHANGELOG.md:')).map((x) => x.replace(/^.+:## v?/, ''))
  assert.equal(patches.size, versions.length)
  for (const ref of versions) {
    const patch = patches.get(ref)
    const [, old, version] = patch.match(/^-([0-9]+\.[0-9]+\.[0-9]+)\n\+([0-9]+\.[0-9]+\.[0-9]+)$/m)
    const previous = old.split('.').map(Number)
    assert.deepEqual(version.split('.').map(Number), [previous[0], previous[1], previous[2] + 1], ref)
    const releases = entries(ref)
    assert.equal(releases[0], version, ref)
    assert.equal(releases.filter((x) => x === version).length, 1, ref)
    if (patch.includes('+++ b/README.md'))
      assert.ok(
        patch.split('\n').some((x) => x.startsWith('+') && x.includes('\x60v' + version + '\x60')),
        ref,
      )
  }
  const occurrences = (ref) => entries(ref).filter((x) => x === '1.4.5401' || x === '1.4.054')
  assert.deepEqual(occurrences('e57c2d839^'), ['1.4.5401', '1.4.5401'])
  assert.deepEqual(occurrences('e57c2d839'), ['1.4.5401', '1.4.054'])
})

test('73d2a092a 683fbe6e2 repository guidance retains attribution, local destinations and a resolvable release anchor', () => {
  for (const ref of ['73d2a092a', '683fbe6e2']) {
    const readme = file(ref, 'README.md')
    assert.match(readme, /github\.com\/dofastted\/vm2api\/tree\/[a-f0-9]{40}/)
    const paths = ['LICENSE', 'CHANGELOG.md', 'docs/DEPLOY.md', 'docs/benchmarks/README.md']
    assert.deepEqual(
      git('ls-tree', '-r', '--name-only', ref, '--', ...paths)
        .trim()
        .split('\n')
        .sort(),
      paths.slice().sort(),
    )
    for (const name of paths) assert.ok(readme.includes('](' + name + ')'), name)
    const title = readme.match(/^## (本 fork 的发布来源)$/m)[1]
    if (ref === '683fbe6e2') assert.ok(readme.includes('](#' + title.replaceAll(' ', '-') + ')'))
  }
})

test('e0d6b09f5 c1fd96441 release records distinguish the launcher digest, archived assets and the build receipt', () => {
  const pins = (ref) => JSON.parse(file(ref, 'deploy/payload.json'))
  const observed = JSON.parse(file('e0d6b09f5', 'docs/releases/v1.4.156-binaries.json'))
  const old = pins('e0d6b09f5')
  const records = new Map(observed.assets.map((row) => [row.name, row]))
  assert.equal(records.size, observed.assets.length)
  assert.equal(records.size, new Set(old.files.map((row) => row.asset)).size)
  for (const { asset, size, sha256 } of old.files) assert.deepEqual(records.get(asset), { name: asset, size, sha256 })
  assert.equal(observed.native.release, old.crag_release)
  for (const [name, sha] of Object.entries(observed.native.assets)) assert.equal(sha, records.get(name).sha256)
  const launcher = 'crag-v2-amd64-v' + observed.native.version + '-crag-v2'
  assert.equal(observed.native.supplier_reported_core_sha256, records.get(launcher).sha256)
  assert.match(observed.native.core_plaintext_sha256, /^[a-f0-9]{64}$/)
  assert.notEqual(observed.native.core_plaintext_sha256, records.get(launcher).sha256)
  assert.equal(
    observed.native.manifest_sha256,
    records.get('crag-v2-amd64-v' + observed.native.version + '-manifest.json').sha256,
  )
  // Cross-check recorded metadata only. No download or signature verification.
  const docs = file('c1fd96441', 'docs/BUILD.md')
  const script = file('c1fd96441', 'scripts/release-assets.mjs')
  const files = pins('c1fd96441').files
  const [, pinned, total] = docs.match(/(\d+) 个上游固定资产.*?共 (\d+) 个附件/)
  const names = new Set(files.map((x) => x.asset))
  assert.equal(names.size, Number(pinned))
  assert.ok(script.includes('assert.equal(assets.size, ' + pinned + ','))
  for (const name of ['kin-egress', 'build-provenance.json']) {
    assert.match(script, new RegExp(name.replaceAll('.', '\\.')))
    names.add(name)
  }
  assert.equal(names.size, Number(total))
})

test('1d2f7d6f7 WebSocket route examples cover precisely the documented paths for a single slot or node', () => {
  function routes(ref, doc) {
    const source = file(ref, 'docs/' + doc)
    return [...source.matchAll(/^location ~ (\^\/api\/panel\/\S+)\s*\{([^}]+)\}/gm)].map(([, expression, body]) => {
      assert.match(body, /proxy_set_header\s+Upgrade\s+\$http_upgrade;/)
      assert.match(body, /proxy_set_header\s+Connection\s+"?upgrade"?;/i)
      return new RegExp(expression)
    })
  }
  const previous = routes('1d2f7d6f7^', 'DEPLOY.md')
  const routesNow = [...routes('1d2f7d6f7', 'DEPLOY.md'), ...routes('1d2f7d6f7', 'nginx-shell.md')]
  assert.equal(routesNow.length, 3)
  assert.equal(previous.length, 1)
  assert.equal(previous[0].test('/api/panel/vms/a/openai-api/browser'), false)
  assert.ok(file('1d2f7d6f7', 'docs/PANEL_API.md').includes('/browser?ticket='))
  const id = fc.stringMatching(/^[a-zA-Z0-9_-]{1,25}$/)
  fc.assert(
    fc.property(id, (key) => {
      for (const regex of routesNow) {
        for (const prefix of ['cluster/nodes', 'vms'])
          assert.equal(regex.test('/api/panel/' + prefix + '/' + key + '/shell'), true)
        assert.equal(regex.test('/api/panel/vms/' + key + '/openai-api/browser'), true)
        for (const wrong of [
          'vms//shell',
          'vms/' + key + '/other/shell',
          'cluster/nodes/' + key + '/openai-api/browser',
          'vms/' + key + '/openai-api/browser-ticket',
        ])
          assert.equal(regex.test('/api/panel/' + wrong), false)
      }
    }),
    { seed: 8902168, numRuns: 60 },
  )
})

test('0839f67fe the historical tool choice contract preserves valid requests and distinguishes 400 errors', () => {
  const api = file('0839f67fe', 'docs/API.md')
  for (const code of ['tool_choice_incompatible', 'invalid_tool_choice']) assert.ok(api.includes(code))
  const script = file('0839f67fe', 'src/lib/protocol/model-policy.mjs')
  const start = script.indexOf('export function validateToolChoice')
  const body = script.slice(start + 7, script.indexOf('\n}', start) + 2)
  assert.equal(
    createHash('sha256').update(body).digest('hex'),
    '93d2ede88f6d52c2c55dd4cd960baaad0d5fb0dea648ecf4e04c98cd3231e7fe',
  )
  const validate = runInNewContext(
    '(' + body + ')',
    { getModelEntry: (id) => ({ capabilities: { requires_adaptive: id === 'adaptive' } }) },
    { timeout: 500, contextCodeGeneration: { strings: false, wasm: false } },
  )
  const check = fc.property(
    fc.constantFrom('tool', 'any', 'none', 'auto', 'bad'),
    fc.boolean(),
    fc.boolean(),
    fc.boolean(),
    fc.boolean(),
    (type, adaptive, thinking, exists, strict) => {
      const request = {
        model: adaptive ? 'adaptive' : 'regular',
        tool_choice: { type, name: 'a' },
        tools: exists ? [{ name: 'a', strict }] : [],
        thinking: { type: thinking ? 'enabled' : 'disabled' },
      }
      const before = structuredClone(request)
      const invalid = type === 'bad' || (!exists && type !== 'none')
      const forced = type === 'tool' || type === 'any'
      const code = invalid
        ? 'invalid_tool_choice'
        : forced && (adaptive || thinking)
          ? 'tool_choice_incompatible'
          : null
      if (code)
        assert.throws(
          () => validate(request),
          (e) => e.status === 400 && e.body.error.code === code,
        )
      else validate(request)
      assert.deepEqual(request, before)
    },
  )
  fc.assert(check, { seed: 8902169, numRuns: 128 })
})

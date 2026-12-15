// Replay narrowly scoped fixture logic against pinned local objects. No
// workflow, installer, browser, network service or external database is used.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import fc from 'fast-check'

import { checkMigrationSequence, file, git, migrations } from './local-git.mjs'

const browser = 'test/browser/proxy-kvm.test.mjs'
const smoke = 'scripts/smoke-openai-apikey-ui.mjs'
const workflow = '.github/workflows/test.yml'
function pinned(body, hash, params, env = {}) {
  assert.equal(createHash('sha256').update(body).digest('hex'), hash)
  return runInNewContext('(' + params + ')=>{' + body + '}', env, {
    timeout: 500,
    contextCodeGeneration: { strings: false, wasm: false },
  })
}

test('2f3535e84 4a36e1ac2 9fb080f21 c3e736160 e6651d891 resumed fixtures apply exactly the remaining historical migrations', () => {
  const directory = 'src/lib/db/migrations'
  for (const [ref, prefix] of [
    ['2f3535e84', 0],
    ['4a36e1ac2', 0],
    ['9fb080f21', 58],
    ['c3e736160', 58],
    ['e6651d891', 58],
  ]) {
    const changes = migrations(ref, directory)
    const names = [...changes.keys()]
    const fixture = (rev) => {
      if (!prefix)
        return Number(file(rev, 'test/unit/billing-aggregation.test.mjs').match(/applied\.length,\s*(\d+)/)[1])
      const text = file(rev, 'test/unit/database.test.mjs')
      const start = text.indexOf("'059_account_lifetime_usage.sql'")
      assert.ok(start > 0)
      return [...text.slice(start, text.indexOf(']', start)).matchAll(/'(\d{3}_[\w]+\.sql)'/g)].map((m) => m[1])
    }
    const before = fixture(ref + '^')
    const after = fixture(ref)
    assert.notDeepEqual(before, after)
    if (prefix) {
      assert.deepEqual(before, names.slice(prefix, prefix + before.length))
      assert.deepEqual(after, names.slice(prefix))
    } else {
      assert.ok(before < names.length)
      assert.equal(after, names.length)
    }
    checkMigrationSequence(changes.values())
    // Exhaust every possible checkpoint, including the empty remaining suffix.
    for (let i = prefix; i <= names.length; i++) {
      const remaining = names.slice(i)
      if (prefix) assert.deepEqual(after.slice(i - prefix), remaining)
      else assert.equal(after - i, remaining.length)
    }
  }
})

test('b122f8bf7 the original rolling health reference agrees with a separate half-hour partition', () => {
  const text = file('b122f8bf7', 'scripts/benchmark-billing-aggregation.mjs')
  const start = text.indexOf('if (age <= DAY) {')
  const body = text.slice(start, text.indexOf('\n    }', start) + 6)
  const HOUR = 3600000,
    DAY = 24 * HOUR,
    width = HOUR / 2
  const visit = pinned(
    body,
    'e29830519ac98ab95961bfd02f9e2291573cb397c11799949ba4b94cf53af8a7',
    'age,status,slot,expectedHealth',
    { DAY, HOUR, accountId: (i) => 'a' + i, vmId: (i) => 's' + i },
  )
  const entry = fc.record({
    age: fc.integer({ min: 0, max: DAY * 2 }),
    status: fc.constantFrom(200, 429, 500),
    slot: fc.nat(6),
  })
  const boundaries = Array.from({ length: 49 }, (_, i) =>
    [0, 1, -1].map((delta) => ({
      age: Math.max(0, i * width + delta),
      status: [200, 429, 500][1 + delta],
      slot: i % 7,
    })),
  ).flat()
  fc.assert(
    fc.property(fc.array(entry, { maxLength: 100 }), (events) => {
      const got = new Map()
      for (const { age, status, slot } of events) visit(age, status, slot, got)
      for (let k = 0; k < 7; k++) {
        const matches = events.filter((r) => r.slot === k && r.age <= DAY)
        const buckets = got.get('a' + k + '\0s' + k)
        if (!matches.length) {
          assert.equal(buckets, undefined)
          continue
        }
        assert.equal(buckets.length, 48)
        for (let b = 0; b < 48; b++) {
          const sample = matches.filter((r) => r.age <= DAY - b * width && (b === 47 || r.age > DAY - (b + 1) * width))
          const errors = sample.filter((r) => r.status === 500).length
          assert.deepEqual([...buckets[b]], [sample.length - errors, errors])
        }
      }
    }),
    { seed: 7546021, numRuns: 72, examples: [[boundaries]] },
  )
})

test('9a46e7871 2db47c721 48b816492 059ca63f0 offline read fixtures neither consume unrelated paths nor perform writes', () => {
  const maintenance = '/api/panel/gemini/maintenance',
    gemini = '/api/panel/gemini',
    pools = '/api/panel/pools'
  const orders = '/api/panel/crag-subscription/orders'
  const entries = [
    ['9a46e7871', browser, [maintenance], '816c80d726b9d9250d0a8cfb108434476ca8d04e9e8c8e3bf792b58f8332ea8a'],
    ['2db47c721', browser, [maintenance, gemini], '0a55d5fed9060b09ef4516ce3ff1b4efd7791f6f9356b2a2a3ba8fcc499246bf'],
    ['48b816492', smoke, [pools], '8ada0b2f8c1481b5307c4d01707e5895ee9bc6b2b3af083de6d1fa70f9991dcc'],
    ['059ca63f0', browser, [orders], '057be984cb7673d300cd1ec4f72dd851c332eb8437d2fda2f9e49d5b6cf77ceb'],
  ]
  for (const [ref, name, accepted, hash] of entries) {
    const text = file(ref, name)
    const index = text.indexOf("'" + accepted[0] + "'")
    const start = text.lastIndexOf('if (', index)
    const order = accepted[0] === orders
    const end = order
      ? text.indexOf('})', text.indexOf('return respond(', index)) + 2
      : text.indexOf('\n', text.indexOf('\n', text.indexOf('return ', index)) + 1)
    const route = pinned(text.slice(start, end), hash, 'url,req,request,view,pathname', {
      res: {},
      json: (_, status, result) => ({ status, result }),
      route: { fulfill: ({ json }) => json },
      respond: (r) => r,
    })
    for (const path of [maintenance, gemini, pools, orders, '/other'])
      for (const suffix of ['', '/', '/extra'])
        for (const method of order ? ['GET'] : ['GET', 'POST', 'DELETE'])
          for (const view of ['kvm', 'other']) {
            const pathname = path + suffix
            const result = route({ pathname }, { method }, { method: () => method }, view, pathname)
            const ok = accepted.includes(pathname) && method === 'GET' && (path === pools || order || view === 'kvm')
            assert.equal(result != null, ok)
            if (!result) continue
            if (order) assert.deepEqual([result.total, result.orders.length, result.vouchers.length], [0, 0, 0])
            else if (path === pools) assert.deepEqual([result.status, result.result.data.pools.length], [200, 0])
            else assert.equal(result.data.available, false)
          }
  }
})

test('3a168695e arbitrary polling histories preserve one background submission and its original target', () => {
  const text = file('3a168695e', browser)
  const start = text.indexOf('function replyToKernelInstall(')
  const body = text.slice(start, text.indexOf('\n}', start) + 2)
  assert.equal(
    createHash('sha256').update(body).digest('hex'),
    'd116889d112352a2dddbd50d403fd05e487fd6709f2adf8f0e2daaa1bfbc8785',
  )
  const call = runInNewContext(
    '(' + body + ')',
    { URL, assert },
    { timeout: 500, contextCodeGeneration: { strings: false, wasm: false } },
  )
  const route = { fulfill: (result) => result }
  fc.assert(
    fc.property(fc.uuid(), fc.integer({ min: 1, max: 32 }), (id, polls) => {
      const history = []
      const target = { id }
      const submit = call(
        route,
        { method: () => 'POST', postDataJSON: () => ({ background: true, targets: [target] }) },
        history,
      )
      assert.equal(submit.status, 202)
      const poll = (job) =>
        call(route, { method: () => 'GET', url: () => 'http://localhost/jobs?job_id=' + job }, history, (x) => x)
      for (let i = 0; i < polls; i++) {
        const result = poll(submit.json.data.job_id)
        assert.equal(result.json.data.state, 'completed')
        assert.equal(result.json.data.report.items[0], target)
      }
      assert.throws(() => poll(id), assert.AssertionError)
      assert.equal(history.length, 1)
    }),
    { seed: 7546022, numRuns: 48 },
  )
})

test('c303e5933 cooldown fixtures close each database before removing its directory', () => {
  const raw = file('c303e5933', 'test/unit/panel-node-cooldown.test.mjs')
  const i = raw.indexOf('apiKeyStore.db.close()')
  const setup = pinned(
    raw.slice(raw.lastIndexOf('t.after(', i), raw.indexOf('  })', i) + 4),
    'a63977ec453f4712c562625a30df5043e04fdc2c8f7b5ff785803719d48db96a',
    't,apiKeyStore,fs,dir',
  )
  fc.assert(
    fc.property(fc.uniqueArray(fc.uuid(), { minLength: 1, maxLength: 20 }), (dirs) => {
      const events = [],
        jobs = [],
        live = new Set(dirs)
      for (const key of dirs)
        setup(
          { after: (fn) => jobs.push(fn) },
          { db: { close: () => assert.ok(live.delete(key)) } },
          {
            rmSync: (dir, opts) => {
              assert.equal(live.has(dir), false)
              assert.equal(opts.recursive, true)
              events.push(dir)
            },
          },
          key,
        )
      for (const job of jobs.reverse()) job()
      assert.deepEqual(events, dirs.toReversed())
      assert.equal(live.size, 0)
    }),
    { seed: 7546023, numRuns: 40 },
  )
})

test('2c73e149a 52eae5e52 75fbe8962 workflow fixtures resolve their dependencies and retain the intended time budget', () => {
  const text = (rev) => file(rev, workflow)
  const install = text('2c73e149a').match(
    /working-directory: (test\/deploy)\s+run: python3 -m unittest (test_install_schedule\.\S+ .*)/,
  )
  assert.ok(install)
  for (const name of install[2].trim().split(/\s+/)) {
    const [module, cls, method] = name.split('.')
    const suite = file('2c73e149a', install[1] + '/' + module + '.py')
    assert.ok(suite.includes('class ' + cls + '(') && suite.includes('def ' + method + '('))
  }
  const action = 'test/browser/claude-reset-actions.test.mjs'
  const step = (rev) =>
    text(rev)
      .split(/^\s*- name:/m)
      .find((s) => s.includes('node --test ' + action))
  assert.match(file('52eae5e52', action), /executablePath: process\.env\.UI_BROWSER_EXE/)
  assert.doesNotMatch(step('52eae5e52^'), /UI_BROWSER_EXE:/)
  assert.match(step('52eae5e52'), /UI_BROWSER_EXE: \/usr\/bin\/google-chrome/)
  const timeout = (rev) =>
    Number(text(rev).match(/timeout-minutes: (\d+)\s+services:\s+postgres:\s+image: postgres:18-alpine/)[1])
  const before = timeout('75fbe8962^') * 60,
    after = timeout('75fbe8962') * 60
  for (let seconds = 0; seconds <= 1800; seconds++) {
    assert.equal(seconds <= after, seconds <= 1500)
    assert.equal(seconds > before && seconds <= after, seconds > 900 && seconds <= 1500)
  }
})

test('bb7752a90 2631e467c catalog fixtures distinguish the two subscription tiers and the native control', () => {
  const versions = [
    ['bb7752a90', '305551d646b2b6246e20966786c7b89eb6dbd4c290761e0ab612011e65ca4ad7'],
    ['2631e467c', '0d32505311a8e54980537f85bf7e112e74df6f7482ae5eee2a7f8784506642a0'],
  ]
  for (const [ref, hash] of versions) {
    const text = file(ref, 'test/e2e/health.e2e.test.mjs')
    const start = text.indexOf("for (const [id, plan] of [['vm-catalog-siwc'")
    const read = pinned(
      text.slice(start, text.indexOf('\n    }', start) + 6),
      hash,
      'base,writeCodexAccounts,writeCodexSiwc,Date',
      {
        project: 'fixture',
        path: { join: (...parts) => parts.join('/') },
        fs: { mkdirSync() {}, writeFileSync() {} },
        Buffer,
      },
    )
    fc.assert(
      fc.property(fc.uuid(), fc.nat(2147483647), (base, now) => {
        const plans = new Map(),
          slots = new Map()
        read(
          base,
          (_, id, [account]) => plans.set(id, account.chatgpt_plan_type),
          (_, id, s) => slots.set(id, s),
          { now: () => now },
        )
        assert.deepEqual([...plans.values()].sort(), ['plus', 'pro', 'prolite'])
        assert.equal(slots.size, 2)
        for (const [id, plan] of plans) {
          const slot = slots.get(id)
          if (plan === 'plus') {
            assert.equal(slot, undefined)
            continue
          }
          assert.equal(slot.owner.subject, id)
          assert.equal(slot.expires_at - now, 3600000)
          const [model] = slot.models
          assert.equal(model.id, base)
          if (ref === '2631e467c') {
            assert.equal(slot.models_fetched_at, now)
            assert.equal(model.catalog.supported_in_api, true)
            assert.deepEqual(
              Array.from(model.catalog.service_tiers, (t) => t.id),
              plan === 'pro' ? ['ultrafast'] : [],
            )
          }
        }
      }),
      { seed: 7546024, numRuns: 48 },
    )
  }
})

test('b489308dc panel menu fixtures enumerate every declared view exactly once', () => {
  const keys = (rev, name) => {
    const source = file(rev, name)
    const list = source.match(/const PANEL_VIEWS[^=]*=\s*\[([^\]]*)\]/)[1]
    return [...list.matchAll(/'([^']+)'/g)].map((m) => m[1])
  }
  const ref = 'b489308dc'
  const actual = keys(ref, 'src/lib/admin/panel-acl.mjs')
  const fixture = 'web/src/config/nav.test.ts'
  const before = keys(ref + '^', fixture)
  const after = keys(ref, fixture)
  assert.deepEqual(
    actual.filter((k) => !before.includes(k)),
    ['pelican'],
  )
  assert.deepEqual([...new Set(after)], actual)
  fc.assert(
    fc.property(fc.shuffledSubarray(actual), (subset) => {
      const allowed = new Set(subset)
      assert.deepEqual(
        after.filter((k) => allowed.has(k)),
        actual.filter((k) => allowed.has(k)),
      )
    }),
    { seed: 7546025, numRuns: 80, examples: [[['pelican']], [actual]] },
  )
})

test('2f1aa4d6e the health assertion accepts the reported kernel and egress description', () => {
  const rev = '2f1aa4d6e',
    source = 'test/e2e/health.e2e.test.mjs'
  const message = file(rev, 'src/server.mjs').match(/forward: '(Rust kernel uses slot egress[^']+)'/)[1]
  function check(ref) {
    const pattern = file(ref, source).match(/assert\.match\(r\.json\.limitations\.forward, \/(.+)\/i\)/)[1]
    return new RegExp(pattern, 'i')
  }
  assert.doesNotMatch(message, check(rev + '^'))
  const current = check(rev)
  fc.assert(
    fc.property(fc.string(), fc.string(), fc.boolean(), (a, b, upper) => {
      assert.match(a + (upper ? message.toUpperCase() : message.toLowerCase()) + b, current)
    }),
    { seed: 7546026, numRuns: 40 },
  )
})

test('3d1c37d95 the diagnostic checks only the selected installation or runtime copy', () => {
  const ref = '3d1c37d95',
    filename = 'scripts/gemini-maintenance.py'
  function program(rev, hash) {
    const source = file(rev, filename)
    const i = source.indexOf(rev.endsWith('^') ? 'egress_ok = hash_pin(' : 'egress_ok = egress in (installed, private)')
    const code = source.slice(source.lastIndexOf('        try:', i), source.indexOf('egress_ok = False', i) + 17)
    assert.equal(createHash('sha256').update(code).digest('hex'), hash)
    return code
  }
  const before = program(ref + '^', 'bd4a02e47cd75e142f8e327cce072bc1813f76189337295a0ad7e2a2a7a18528')
  const current = 'ff89d62a97076be39ba90ff685bae27400b9d5f2b5a9736874896498c19527a6'
  const after = program(ref, current)
  assert.equal(program('98fee5697', current), after)
  // Compile only the two digest-pinned decision blocks. Both hash and
  // executable tests are in-memory observations with no filesystem access.
  const runner = [
    'import itertools, json, sys, textwrap',
    'from pathlib import PurePosixPath as Path',
    'from types import SimpleNamespace',
    'class Failure(Exception): pass',
    'old,new=(compile(textwrap.dedent(s),"fixture","exec") for s in json.load(sys.stdin))',
    'a,b=Path("installed"),Path("runtime")',
    'left,right=a/"bin/kin-egress",b/"bin/kin-egress"',
    'def run(block):',
    '    calls=[]',
    '    def args():',
    '        if selection=="invalid": raise Failure()',
    '        return {"--egress":selection}',
    '    def pin(path, _, trusted=True):',
    '        calls.append((path,trusted))',
    '        return valid.get(path,False)',
    '    slot=SimpleNamespace(install=a,runtime=b,egress_pin={},unit_args=lambda x:x,unit_bytes=args)',
    '    env=dict(self=slot,Path=Path,Failure=Failure,hash_pin=pin,os=SimpleNamespace(X_OK=1,access=lambda p,_:ready[p]))',
    '    exec(block,env)',
    '    return env["egress_ok"],calls',
    'bad=0',
    'for selection in [None,left,right,Path("other"),"invalid"]:',
    '    for x,y,z,w in itertools.product([False,True],repeat=4):',
    '        valid={left:x,right:y}; ready={left:z,right:w}',
    '        target=selection or right',
    '        want=valid.get(target,False) and ready[target]',
    '        ok,calls=run(new)',
    '        if ok!=want or calls!=([(target,target==right)] if target in valid else []): raise ValueError("wrong copy")',
    '        bad+=run(old)[0]!=want',
    'print(bad)',
  ].join('\n')
  const mismatch = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', runner], {
    windowsHide: true,
    input: JSON.stringify([before, after]),
    encoding: 'utf8',
  })
  assert.ok(Number(mismatch) > 0)
})

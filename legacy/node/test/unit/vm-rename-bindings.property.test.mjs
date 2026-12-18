import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { retargetVmId, retargetVmIdAsync } from '../../src/lib/vm/vm-rename.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

const to = 'dst-2'
const other = 'srcX1'

function bindings(from) {
  const escaped =
    '["' +
    String.fromCharCode(92) +
    'u' +
    from.charCodeAt(0).toString(16).padStart(4, '0') +
    from.slice(1) +
    '","' +
    other +
    '"]'
  const combined = JSON.stringify([to, other])
  return {
    proxies: [
      [null, null],
      [from, to],
      [to, to],
      [other, other],
      [' ' + from + ' ', to],
      [[from, other, to, from].join(', '), combined],
      [escaped, combined],
      ['[broken', '[broken'],
      [from + '-long', from + '-long'],
      ['[1e3]', from === '1000' ? to : '[1e3]'],
    ],
    keys: [
      [' ', ' '],
      ['[]', '[]'],
      [JSON.stringify([from]), JSON.stringify([to])],
      [escaped, combined],
      ['[broken', '[broken'],
      [from, from],
      ['{"id":"src_1"}', '{"id":"src_1"}'],
      [JSON.stringify([other, from, other, false, null, to]), JSON.stringify([other, to, false, null])],
      ['[ "src_1-long" ]', '[ "src_1-long" ]'],
      ['[1e3]', '[1e3]'],
    ],
  }
}

async function verifyLists(db, retarget) {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.nat(9), { maxLength: 28 }),
      fc.constantFrom(0, 128, 257),
      fc.constantFrom('src_1', '1000'),
      async (draws, copies, from) => {
        const cases = bindings(from)
        db.exec('DELETE FROM proxies; DELETE FROM api_keys; DELETE FROM slot_browser_profiles')
        const picks = [...cases.keys.keys(), ...draws, ...Array(copies).fill(3)]
        const proxy = picks.map((i) => cases.proxies[i])
        const key = picks.map((i) => cases.keys[i])
        const ids = picks.map((_, i) => 'local-' + String(i).padStart(4, '0'))
        const insert = (statement, pairs) => {
          for (let i = 0; i < pairs.length; i += 128) {
            const chunk = pairs.slice(i, i + 128)
            const values = chunk.flatMap(([value], j) => [ids[i + j], ids[i + j], value])
            db.prepare(statement + chunk.map(() => '(?,?,?)').join(',')).run(...values)
          }
        }
        insert('INSERT INTO proxies(id,name,bound_vm_id) VALUES ', proxy)
        insert('INSERT INTO api_keys(id,key,allowed_vms) VALUES ', key)
        db.prepare(
          'INSERT INTO slot_browser_profiles(vm_id, storage_state_enc, created_at, updated_at) VALUES (?,?,?,?)',
        ).run(from, 'opaque-fixture-bytes', 't', 't')
        const notifications = []
        const proxyPool = {
          db,
          adoptRenamedVmId(oldId, newId) {
            notifications.push([oldId, newId])
          },
        }
        await retarget(from, to, proxyPool)
        assert.deepEqual(
          db
            .prepare('SELECT bound_vm_id AS v FROM proxies ORDER BY id')
            .all()
            .map((row) => row.v),
          proxy.map((p) => p[1]),
        )
        assert.deepEqual(
          db
            .prepare('SELECT allowed_vms AS v FROM api_keys ORDER BY id')
            .all()
            .map((row) => row.v),
          key.map((p) => p[1]),
        )
        const profile = db.prepare('SELECT vm_id,storage_state_enc FROM slot_browser_profiles').get()
        assert.equal(profile.vm_id, to)
        assert.equal(profile.storage_state_enc, 'opaque-fixture-bytes')
        assert.deepEqual(notifications, [[from, to]])
      },
    ),
    {
      seed: 1263002,
      numRuns: 7,
      examples: [
        [[], 257, 'src_1'],
        [[], 0, '1000'],
      ],
      includeErrorInReport: true,
    },
  )
}

for (const native of [false, true]) {
  const mode = native ? 'native' : 'sync'
  test(mode + ' PostgreSQL rename preserves opaque profile data, decoded references, and their order', async (t) => {
    const { db, pgPool, close } = await openTestDatabase({ prefix: 'rename_lists' })
    t.after(close)
    await verifyLists(db, (from, to, proxyPool) =>
      native ? retargetVmIdAsync(from, to, { db, pgPool, proxyPool }) : retargetVmId(from, to, { db, proxyPool }),
    )
  })
}

test('a rename bumps each affected pool once and preserves non-slot members sharing either name', async (t) => {
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'rename_members' })
  t.after(close)
  const source = 'old'
  const target = 'new'
  const members = fc.subarray([
    ['codex_vm', source],
    ['codex_vm', target],
    ['claude_vm', source],
    ['claude_vm', target],
    ['codex_vm', 'other'],
    ['api_endpoint', source],
    ['api_endpoint', target],
  ])
  const overlap = [
    ['codex_vm', source],
    ['codex_vm', target],
    ['api_endpoint', target],
  ]
  const examples = [false, true].map((native) => [
    [overlap, [['claude_vm', target]], [['api_endpoint', source]], []],
    native,
  ])
  await fc.assert(
    fc.asyncProperty(fc.array(members, { minLength: 1, maxLength: 6 }), fc.boolean(), async (groups, native) => {
      await pgPool.query('DELETE FROM scheduler_pool_members; DELETE FROM scheduler_pools')
      const expected = []
      const versions = []
      for (const [i, members] of groups.entries()) {
        const pool = 'pool-' + i
        await pgPool.query(
          `INSERT INTO scheduler_pools(id,slug,name,created_at,updated_at,config_version)
        VALUES ($1,$1,$1,'then','then',8)`,
          [pool],
        )
        let affected = false
        for (const [order, [type, id]] of members.entries()) {
          await pgPool.query(
            `INSERT INTO scheduler_pool_members(pool_id,node_type,node_id,member_order,created_at,updated_at)
          VALUES ($1,$2,$3,$4,'then','then')`,
            [pool, type, id, order],
          )
          const slot = type !== 'api_endpoint'
          if (slot && (id === source || id === target)) affected = true
          if (slot && id === target) continue
          expected.push({
            pool_id: pool,
            node_type: type,
            node_id: slot && id === source ? target : id,
            member_order: order,
          })
        }
        versions.push(affected ? 9 : 8)
      }
      if (native) await retargetVmIdAsync(source, target, { db, pgPool })
      else retargetVmId(source, target, { db })
      const actual = await pgPool.query(
        'SELECT pool_id,node_type,node_id,member_order FROM scheduler_pool_members ORDER BY pool_id,member_order',
      )
      assert.deepEqual(actual.rows, expected)
      const pools = await pgPool.query('SELECT config_version::int AS version FROM scheduler_pools ORDER BY id')
      assert.deepEqual(
        pools.rows.map((row) => row.version),
        versions,
      )
    }),
    { seed: 1263008, numRuns: 14, examples, includeErrorInReport: true },
  )
})

test('a writable view with a retired table name keeps its underlying metadata', async (t) => {
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'rename_view' })
  t.after(close)
  await pgPool.query(
    'ALTER TABLE proxies RENAME TO previous_proxies; CREATE VIEW proxies AS SELECT * FROM previous_proxies',
  )
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 100 }), async (native, suffix) => {
      const from = 'source-' + suffix
      await pgPool.query('DELETE FROM previous_proxies')
      await pgPool.query("INSERT INTO previous_proxies(id,name,bound_vm_id) VALUES ('p','example',$1)", [from])
      if (native) await retargetVmIdAsync(from, 'dest', { db, pgPool })
      else retargetVmId(from, 'dest', { db })
      assert.equal((await pgPool.query('SELECT bound_vm_id FROM previous_proxies')).rows[0].bound_vm_id, from)
    }),
    {
      seed: 1263006,
      numRuns: 6,
      examples: [
        [true, 1],
        [false, 1],
      ],
    },
  )
})

test('retargeting the same ID leaves both database and cached references alone', async (t) => {
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'rename_same' })
  t.after(close)
  await fc.assert(
    fc.asyncProperty(fc.constantFrom('src_1', 'ABC', 'id-2'), fc.boolean(), async (id, native) => {
      db.prepare(
        'INSERT INTO codex_slot_runtime(vm_id,updated_at,plan_type) VALUES (?,?,?) ON CONFLICT(vm_id) DO NOTHING',
      ).run(id, 'test', 'original')
      const proxyPool = {
        db,
        adoptRenamedVmId() {
          assert.fail('an unchanged ID cannot replace cached bindings')
        },
      }
      if (native) await retargetVmIdAsync(id, id, { db, pgPool, proxyPool })
      else retargetVmId(id, id, { db, proxyPool })
      assert.equal(db.prepare('SELECT plan_type FROM codex_slot_runtime WHERE vm_id=?').get(id)?.plan_type, 'original')
    }),
    {
      seed: 1263003,
      numRuns: 8,
      examples: [
        ['src_1', true],
        ['ABC', false],
      ],
    },
  )
})

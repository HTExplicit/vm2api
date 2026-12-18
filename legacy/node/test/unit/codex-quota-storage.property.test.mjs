import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import {
  CodexRuntimeStore,
  mergeCodexRuntimeIntoVm,
  setActiveCodexRuntimeStore,
} from '../../src/lib/pool/codex-runtime-store.mjs'
import {
  CodexRuntimeRepo,
  decodeCodexRuntimeRow,
  normalizeCodexRuntimeRecord,
  upsertCodexRuntimeBatchPgAsync,
} from '../../src/lib/db/repos/codex-runtime-repo.mjs'
import { markCodexQuotaRefreshPending, persistCodexQuotaSnapshot } from '../../src/lib/vm/codex-slot.mjs'
import { listVms, persistCodexUsage } from '../../src/lib/vm/vm-registry.mjs'
import { invalidateReadCache, setVmWriteHook } from '../../src/lib/vm/vm-file.mjs'
import { codexUsageWithSample } from '../../src/lib/protocol/codex-usage.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

test('runtime encoding preserves existing extra fields and separates display-only measurements', () => {
  const extension = fc.oneof(
    fc.string(),
    fc.integer(),
    fc.boolean(),
    fc.constant(null),
    fc.record({ note: fc.string() }),
  )
  fc.assert(
    fc.property(extension, fc.boolean(), fc.integer({ min: 0, max: 100 }), (value, pending, used) => {
      const extra = JSON.parse(JSON.stringify({ codex_primary_used_percent: null, codex_quota_sample_v1: value }))
      const original = structuredClone(extra)
      const snapshot = { primary_used_percent: used, primary_window_minutes: 1440 }
      const sample = pending ? { reason: 'quota_sample_missing', at: '2030-01-02T03:04:05Z', snapshot } : null
      const input = { vm_id: 'slot', extra, quota_sample: sample }
      const packed = normalizeCodexRuntimeRecord(input)
      const decoded = decodeCodexRuntimeRow({
        vm_id: 'slot',
        extra_json: packed.extra_json,
        quota_sample_json: packed.quota_sample_json,
        updated_at: packed.updated_at,
      })
      assert.deepEqual(decoded.extra, extra)
      assert.deepEqual(decoded.quota_sample ?? null, sample)
      assert.deepEqual(JSON.parse(packed.extra_json), extra)
      const changed = sample ? null : { reason: 'quota_sample_missing', snapshot, at: null }
      const updated = normalizeCodexRuntimeRecord({ ...packed, quota_sample: changed })
      assert.deepEqual(JSON.parse(updated.quota_sample_json), changed)
      assert.deepEqual(decodeCodexRuntimeRow(JSON.parse(JSON.stringify(decoded))), decoded)
      assert.deepEqual(extra, original)
    }),
    {
      seed: 1262609,
      numRuns: 80,
      examples: [
        [{ format: 'vm2api/quota-sample/1', sample: 'legacy' }, false, 0],
        [{ format: 'vm2api/quota-sample/1', sample: 'legacy' }, true, 0],
      ],
    },
  )
})

test('display history omits nested credential fields when the runtime record is serialized', () => {
  const secretKey = fc.constantFrom(
    'access_token',
    'refresh_token',
    'id_token',
    'accessToken',
    'refreshToken',
    'idToken',
  )
  fc.assert(
    fc.property(secretKey, fc.string(), (key, annotation) => {
      const quota_sample = {
        reason: 'quota_sample_missing',
        snapshot: { notes: [{ [key]: 'fixture-secret', annotation }] },
      }
      const packed = normalizeCodexRuntimeRecord({ vm_id: 'slot', quota_sample })
      const expected = { reason: 'quota_sample_missing', snapshot: { notes: [{ annotation }] } }
      assert.deepEqual(packed.quota_sample, expected)
      assert.deepEqual(JSON.parse(packed.quota_sample_json), expected)
      assert.deepEqual(
        decodeCodexRuntimeRow({ vm_id: 'slot', quota_sample_json: JSON.stringify(quota_sample) }).quota_sample,
        expected,
      )
    }),
    { seed: 1262617 },
  )
})

test('a pre-upgrade database row keeps arbitrary extension data even if it resembles a sample', () => {
  const marker = fc.record({
    format: fc.constant('vm2api/quota-sample/1'),
    sample: fc.record({ reason: fc.string(), at: fc.string() }),
    original: fc.oneof(fc.string(), fc.constant(null)),
  })
  fc.assert(
    fc.property(marker, (extension) => {
      const extra_json = JSON.stringify({ codex_quota_sample_v1: extension })
      const decoded = decodeCodexRuntimeRow({ vm_id: 'legacy', extra_json })
      assert.deepEqual(decoded.extra, JSON.parse(extra_json))
      assert.equal(Object.hasOwn(decoded, 'quota_sample'), false)
    }),
    { seed: 1262610 },
  )
})

test('only a legacy row matching the static measurement can inherit its pending history', () => {
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 100 }), fc.constantFrom(45, 300, 1440, 10080), (used, minutes) => {
      const at = '2030-01-02T03:04:05.000Z'
      const extra = {
        codex_primary_window_minutes: minutes,
        codex_primary_used_percent: used,
        codex_usage_updated_at: at,
      }
      const seen = codexUsageWithSample(extra, {}, { sampledAt: at })
      const usage = codexUsageWithSample(extra, seen, { pendingReason: 'quota_sample_missing' })
      const vm = { id: 'legacy', platform: 'openai', family: 'codex', codex: { extra, usage } }
      const row = { vm_id: vm.id, extra_json: JSON.stringify(extra), updated_at: at }
      const overlay = (fields) => mergeCodexRuntimeIntoVm(vm, decodeCodexRuntimeRow({ ...row, ...fields })).codex.usage
      const legacy = overlay({ quota_sample_json: null })
      assert.equal(legacy.pending_refresh, true)
      assert.equal(legacy.last_success.windows.find((w) => w.window_minutes === minutes).used_percent, used)
      const compact = normalizeCodexRuntimeRecord({ vm_id: vm.id, extra, quota_sample: null })
      assert.equal(Boolean(overlay({ quota_sample_json: compact.quota_sample_json }).pending_refresh), false)
      assert.equal(
        Boolean(
          overlay({ extra_json: JSON.stringify({ ...extra, codex_usage_updated_at: '2031-02-01' }) }).pending_refresh,
        ),
        false,
      )
      assert.equal(
        Boolean(
          overlay({ extra_json: JSON.stringify({ ...extra, codex_primary_used_percent: (used + 1) % 101 }) })
            .pending_refresh,
        ),
        false,
      )
    }),
    { seed: 1262611 },
  )
})

async function verifyStorage(t, database = null) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-history-'))
  t.after(() => fs.rmSync(parent, { recursive: true }))
  const writes = []
  setVmWriteHook((file) => writes.push(file))
  t.after(() => setVmWriteHook(null))
  let serial = 0
  const property = fc.asyncProperty(
    fc.constantFrom(45, 120, 1440, 10080),
    fc.nat(99),
    fc.boolean(),
    async (minutes, used, swap) => {
      const id = 'observed-' + ++serial
      const root = path.join(parent, id)
      const file = path.join(root, 'vms', id + '.json')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const initial =
        JSON.stringify({
          id,
          platform: 'openai',
          family: 'codex',
          status: 'stopped',
          codex: { note: 'kept' },
          operator_note: id,
        }) + '\n'
      fs.writeFileSync(file, initial)
      const sampleTime = '2030-01-02T03:04:05.000Z'
      const role = swap ? 'secondary' : 'primary'
      const other = swap ? 'primary' : 'secondary'
      const extra = {
        ['codex_' + role + '_window_minutes']: minutes,
        ['codex_' + role + '_used_percent']: used,
        ['codex_' + other + '_window_minutes']: 0,
        codex_usage_updated_at: sampleTime,
      }
      const summary = () => listVms(root)[0].codex_usage
      const observed = (usage) => usage.windows.find((w) => w.window_minutes === minutes)?.used_percent
      let store = database ? new CodexRuntimeStore(database) : null
      setActiveCodexRuntimeStore(store)
      try {
        persistCodexQuotaSnapshot(root, id, { extra, sampledAt: sampleTime })
        assert.equal(observed(summary()), used)
        const interim = (used + 1) % 100
        persistCodexQuotaSnapshot(root, id, { extra: { ['codex_' + role + '_used_percent']: interim } })
        assert.equal(observed(summary()), interim)
        assert.equal(observed(summary().last_success), used, 'an undated update cannot replace the last dated sample')
        persistCodexUsage(root, id, { quotaExceeded: true })
        const before = summary()
        assert.equal(observed(before), null)
        assert.equal(observed(before.last_success), used)
        assert.equal(before.last_success_at, sampleTime)
        assert.equal(before.pending_refresh, true)

        markCodexQuotaRefreshPending(root, id, { reason: 'quota_sample_missing' })
        const modified = fs.readFileSync(file, 'utf8')
        const count = writes.length
        const revisions = store?.stats().critical_broadcasts
        const runtimeTime = store?.get(id)?.updated_at
        markCodexQuotaRefreshPending(root, id, { reason: 'quota_sample_missing' })
        assert.equal(writes.length, count)
        assert.equal(store?.stats().critical_broadcasts, revisions)
        assert.equal(store?.get(id)?.updated_at, runtimeTime)
        assert.equal(fs.readFileSync(file, 'utf8'), modified)
        if (database?.pgPool) assert.equal(modified, initial)
        if (store) {
          await store.close()
          const disk = new CodexRuntimeRepo(database.db).get(id)
          assert.ok(disk, 'the runtime row was actually flushed')
          assert.equal(disk.extra['codex_' + role + '_used_percent'], null)
          assert.equal(Object.hasOwn(disk.extra, 'codex_quota_sample_v1'), false)
          store = new CodexRuntimeStore(database)
          setActiveCodexRuntimeStore(store)
          await store.hydrateAndBackfill(root)
        }
        invalidateReadCache(file)
        const cold = summary()
        assert.equal(observed(cold), null)
        assert.equal(observed(cold.last_success), used)
        assert.equal(cold.last_success_at, sampleTime)
        assert.equal(cold.pending_reason, 'quota_sample_missing')

        persistCodexQuotaSnapshot(root, id, {
          extra: { ...extra, ['codex_' + role + '_used_percent']: 0 },
          sampledAt: sampleTime,
        })
        const recovered = summary()
        assert.equal(observed(recovered), 0)
        assert.equal(observed(recovered.last_success), 0)
        assert.equal(recovered.pending_refresh, false)
        if (store) {
          await store.close()
          const row = new CodexRuntimeRepo(database.db).get(id)
          assert.equal(row.quota_sample ?? null, null, 'a matching healthy reading fits in the live columns')
          store = new CodexRuntimeStore(database)
          setActiveCodexRuntimeStore(store)
          await store.hydrateAndBackfill(root)
        }
        invalidateReadCache(file)
        const reloaded = summary()
        assert.equal(reloaded.pending_refresh, false)
        assert.equal(observed(reloaded), 0)
        assert.equal(observed(reloaded.last_success), 0)
        assert.equal(reloaded.last_success_at, sampleTime)
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
        assert.equal(raw.operator_note, id)
        assert.equal(raw.codex.note, 'kept')
      } finally {
        setActiveCodexRuntimeStore(null)
        if (store) await store.close()
      }
    },
  )
  await fc.assert(property, {
    seed: 1262607,
    numRuns: 10,
    examples: [
      [1440, 73, false],
      [120, 0, true],
    ],
  })
  if (database) {
    await verifyRevisionOrder(database)
    verifyLegacyMigration(database)
  }
}

async function verifyRevisionOrder({ db, pgPool }) {
  const repo = new CodexRuntimeRepo(db)
  let serial = 0
  await fc.assert(
    fc.asyncProperty(fc.nat(99), fc.boolean(), fc.boolean(), async (used, reverse, tie) => {
      const vm_id = 'quota-revision-' + ++serial
      const t1 = '2030-01-02T03:04:05.000Z'
      const t2 = '2030-01-02T03:04:06.000Z'
      const first = { vm_id, extra: { used }, quota_sample: { reason: 'quota_sample_missing', at: t1 }, updated_at: t1 }
      const second = { vm_id, extra: { used: used + 1 }, quota_sample: null, updated_at: tie ? t1 : t2 }
      const batch = reverse ? [second, first] : [first, second]
      const expected = tie ? batch.at(-1) : second
      if (pgPool) await upsertCodexRuntimeBatchPgAsync(pgPool, batch)
      else repo.upsertBatch(batch)
      const kept = repo.get(vm_id)
      assert.deepEqual(kept.extra, expected.extra)
      assert.deepEqual(kept.quota_sample, expected.quota_sample)
      assert.equal(kept.updated_at, expected.updated_at)
      const retry = { ...first, updated_at: '2030-01-01T00:00:00.000Z' }
      assert.deepEqual(repo.upsert(retry), kept, 'a stale write returns the row actually retained')
      assert.deepEqual(repo.get(vm_id), kept)
    }),
    {
      seed: 1262613,
      numRuns: 10,
      examples: [
        [0, true, false],
        [0, true, true],
      ],
    },
  )
}

function verifyLegacyMigration({ db }) {
  // The sync test connection owns this temporary table until it closes.
  db.exec('CREATE TEMP TABLE codex_slot_runtime (vm_id TEXT PRIMARY KEY, extra_json TEXT NOT NULL)')
  const put = db.prepare('INSERT INTO codex_slot_runtime (vm_id, extra_json) VALUES (?, ?)')
  const values = fc.sample(fc.string(), { seed: 1262612, numRuns: 20 }).map((note, i) => {
    const raw = JSON.stringify({ codex_quota_sample_v1: { format: 'vm2api/quota-sample/1', sample: note } }, null, 2)
    const id = String(i).padStart(2, '0')
    put.run(id, raw)
    return raw
  })
  const migration = '../../src/lib/db/pg/pg-migrations/041p05_codex_runtime_quota_sample.sql'
  db.exec(fs.readFileSync(new URL(migration, import.meta.url), 'utf8'))
  const rows = db.prepare('SELECT vm_id, extra_json, quota_sample_json FROM codex_slot_runtime ORDER BY vm_id').all()
  assert.deepEqual(
    rows.map((row) => row.extra_json),
    values,
  )
  for (const row of rows) {
    assert.equal(row.quota_sample_json, null)
    assert.deepEqual(decodeCodexRuntimeRow(row).extra, JSON.parse(row.extra_json))
  }
}

test('quota history and idempotent pending updates survive a file-only reload', (t) => verifyStorage(t))

test('quota history survives a PostgreSQL store restart with zero writes to the static slot', async (t) => {
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'quota_history' })
  t.after(close)
  await verifyStorage(t, { db, pgPool })
})

test('a late local quota write cannot replace a newer snapshot before or after a flush', async () => {
  const samples = fc.array(fc.integer({ min: -3, max: 3 }), { minLength: 2, maxLength: 12 })
  await fc.assert(
    fc.asyncProperty(samples, fc.boolean(), async (offsets, immediate) => {
      const writes = []
      const published = []
      const pgPool = {
        async query(sql, params) {
          assert.match(sql, /^INSERT INTO codex_slot_runtime/)
          writes.push(params[0])
          return { rowCount: 1 }
        },
      }
      const client = {
        hasRedis: true,
        async setRaw(_, data) {
          published.push(JSON.parse(data).extra.index)
        },
      }
      const store = new CodexRuntimeStore({ pgPool, cacheRuntime: { client } })
      try {
        const base = Date.parse('2030-01-02T03:04:05Z')
        const expected = []
        for (const [index, offset] of offsets.entries()) {
          const now = base + offset
          const update = { extra: { index } }
          const row = store.put('v', update, { now })
          if (index === 0 || offset >= offsets[expected.at(-1)]) expected.push(index)
          assert.equal(row.extra.index, expected.at(-1))
          assert.equal(store.get('v').extra.index, expected.at(-1))
          if (immediate) await store.flush()
        }
        await store.flush()
        assert.deepEqual(published, expected)
        assert.equal(writes.length, immediate ? expected.length : 1)
        assert.equal(store.stats().flush_errors, 0)
      } finally {
        await store.close()
      }
    }),
    {
      seed: 1930226,
      numRuns: 72,
      examples: [
        [[0, -1], true],
        [[0, 0, -1], false],
      ],
    },
  )
})

test('a local patch keeps independent fields across backward clock steps and a restart', async (t) => {
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'quota_patch', global: false })
  t.after(close)
  let serial = 0
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 60000 }), fc.boolean(), async (gap, flushFirst) => {
      const id = 'patch-' + ++serial
      const now = Date.parse('2030-01-02T03:04:05Z')
      const store = new CodexRuntimeStore({ db, pgPool, cacheRuntime: {} })
      try {
        const sample = store.put(id, { used_5h_pct: 95 }, { now: now + gap })
        if (flushFirst) await store.flush()
        const updated = store.patch(
          id,
          null,
          (draft) => {
            draft.refresh_error = 'refresh_rejected'
            draft.refresh_error_at = new Date(now).toISOString()
          },
          { now, critical: true },
        )
        assert.equal(updated.refresh_error, 'refresh_rejected')
        assert.equal(updated.refresh_error_at, new Date(now).toISOString())
        assert.equal(updated.updated_at, sample.updated_at)
        assert.equal(updated.used_5h_pct, 95)
        await store.flush()
        assert.equal(store.stats().flush_errors, 0)
        assert.deepEqual(new CodexRuntimeRepo(db).get(id), updated)
      } finally {
        await store.close()
      }
      const reloaded = new CodexRuntimeStore({ db, pgPool, cacheRuntime: {} })
      try {
        await reloaded.hydrateAndBackfill()
        assert.equal(reloaded.get(id).refresh_error, 'refresh_rejected')
        assert.equal(reloaded.get(id).used_5h_pct, 95)
      } finally {
        await reloaded.close()
      }
    }),
    {
      seed: 1930231,
      numRuns: 14,
      examples: [
        [1, true],
        [100, false],
      ],
    },
  )
})

test('PostgreSQL quota conflicts count only accepted rows and restore the retained values', async (t) => {
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'quota_order', global: false })
  t.after(close)
  const repo = new CodexRuntimeRepo(db)
  let serial = 0
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: -3, max: 3 }), fc.boolean(), async (offset, mixed) => {
      const id = 'order-' + ++serial
      const base = Date.parse('2030-01-02T03:04:05Z')
      const saved = repo.upsert({ vm_id: id, extra: { tag: 'database' }, updated_at: new Date(base).toISOString() })
      const queries = []
      const mirror = new Map()
      const client = {
        hasRedis: true,
        async setRaw(_, data) {
          const row = JSON.parse(data)
          mirror.set(row.vm_id, row)
        },
      }
      const store = new CodexRuntimeStore({
        db,
        cacheRuntime: { client },
        pgPool: {
          query(sql, params) {
            queries.push({ sql, params })
            return pgPool.query(sql, params)
          },
        },
      })
      try {
        const submitted = store.put(id, { extra: { tag: 'submitted' } }, { now: base + offset })
        if (mixed) store.put(id + '-next', { extra: { tag: 'new' } }, { now: base })
        const expected = offset < 0 ? saved : submitted
        const accepted = Number(offset >= 0) + Number(mixed)
        assert.equal((await store.flush()).flushed, accepted)
        assert.equal(store.stats().flushed_rows, accepted)
        assert.equal(store.stats().flush_errors, 0)
        assert.equal(queries.length, offset < 0 ? 2 : 1)
        if (offset < 0) assert.deepEqual(queries[1].params, [mixed ? [id, id + '-next'] : [id]])
        assert.deepEqual(repo.get(id), expected)
        assert.deepEqual(store.get(id), expected)
        assert.deepEqual(mirror.get(id), expected)
        if (mixed) assert.deepEqual(store.get(id + '-next'), repo.get(id + '-next'))
      } finally {
        await store.close()
      }
    }),
    {
      seed: 1930227,
      numRuns: 16,
      examples: [
        [-1, true],
        [-1, false],
        [0, true],
        [1, false],
      ],
    },
  )
})

test('a quota conflict readback cannot undo an intervening replacement, move or deletion', async () => {
  const actions = ['replace', 'move', 'delete']
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(...actions), fc.integer({ min: 1, max: 60000 }), async (action, gap) => {
      const now = Date.parse('2030-01-02T03:04:05Z')
      let reads = 0
      const pgPool = {
        async query(sql) {
          if (sql.startsWith('DELETE')) return { rowCount: 1 }
          if (sql.startsWith('INSERT')) return { rowCount: reads ? 1 : 0 }
          reads++
          if (action === 'replace') store.put('v', { extra: { tag: 'replacement' } }, { now: now + 2 * gap })
          else if (action === 'move') store.retargetVmId('v', 'moved')
          else await store.delete('v')
          return { rows: [{ vm_id: 'v', extra_json: '{}', updated_at: new Date(now + gap).toISOString() }] }
        },
      }
      const store = new CodexRuntimeStore({ pgPool, cacheRuntime: {} })
      try {
        store.put('v', { extra: { tag: 'original' } }, { now })
        await store.flush()
        assert.equal(reads, 1)
        assert.equal(store.stats().flush_errors, 0)
        assert.equal(store.stats().dirty_count, 0)
        if (action === 'replace') assert.equal(store.get('v').extra.tag, 'replacement')
        else assert.equal(store.get('v'), null)
        if (action === 'move') assert.equal(store.get('moved').extra.tag, 'original')
      } finally {
        await store.close()
      }
    }),
    { seed: 1930228, numRuns: 30, examples: actions.map((action) => [action, 1]) },
  )
})

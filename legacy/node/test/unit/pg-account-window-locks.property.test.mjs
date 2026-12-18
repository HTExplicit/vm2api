import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import pg from 'pg'
import { AccountQuota } from '../../src/lib/pool/account-quota.mjs'
import { RateLimitService } from '../../src/lib/pool/rate-limit-service.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

test('overlapping quota and rate-limit batches acquire account rows in the same order', {
  skip: !process.env.VM2API_TEST_PG_URL,
}, async (t) => {
  const fixture = await openTestDatabase({ prefix: 'account_window_locks' })
  t.after(() => fixture.close())
  const { pgPool: pool } = fixture
  // The last two IDs reverse order between JavaScript UTF-16 and PostgreSQL's UTF-8 C collation.
  const ids = ['10', '2', 'A', 'Z', 'a', 'ß', 'æ', '\uE000', '🙂'].map((id) => 'window-' + id)
  const at = '2026-01-02T03:04:05.000Z'
  const snapshots = ids.map((id, i) => ({ account_id: id, requests: i, updated_at: at }))
  const windows = ids.map((id, i) => ({
    accountId: id,
    vmId: 'vm-' + i,
    sessionWindowStatus: 'allowed',
    sessionWindowStart: Date.parse(at) + i * 1000,
    updatedAt: at,
  }))
  const limits = windows.map(({ accountId, vmId, sessionWindowStart }) => ({
    accountId,
    vmId,
    overloadUntil: sessionWindowStart + 60_000,
    updatedAt: at,
  }))
  const quota = AccountQuota.prototype
  const rate = RateLimitService.prototype
  await quota._applyQuotaBatchToPg(pool, snapshots, [], [])
  await rate._applyWindowBatchToPg(pool, windows)

  // Widen the interleaving after each locked row, including ON CONFLICT updates.
  await pool.query(`CREATE FUNCTION slow_window_row() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(0.003); RETURN NEW; END $$`)
  for (const table of ['accounts', 'account_runtime']) {
    await pool.query(
      `CREATE TRIGGER slow_window BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION slow_window_row()`,
    )
  }
  for (const plan of ['nestloop', 'hashjoin']) {
    const clients = await Promise.all([pool.connect(), pool.connect()])
    try {
      for (const client of clients) {
        await client.query(`SET enable_hashjoin = ${plan === 'hashjoin' ? 'on' : 'off'}`)
        await client.query(`SET enable_nestloop = ${plan === 'nestloop' ? 'on' : 'off'}`)
        await client.query('SET enable_mergejoin = off')
      }
      for (const offset of [0, 3, 6]) {
        const permuted = [...windows.slice(offset), ...windows.slice(0, offset)].reverse()
        const statuses = await Promise.allSettled([
          quota._applyQuotaBatchToPg(clients[0], [...snapshots].reverse(), permuted, []),
          rate._applyWindowBatchToPg(clients[1], limits),
        ])
        for (const result of statuses) if (result.status === 'rejected') throw result.reason
      }
    } finally {
      for (const client of clients) client.release()
    }
  }
  const { rows } = await pool.query(`SELECT a.id, a.requests, a.session_window_status, a.session_window_start,
    a.overload_until, a.vm_id, r.vm_id AS runtime_vm
    FROM accounts a JOIN account_runtime r ON r.account_id = a.id ORDER BY a.id COLLATE "C"`)
  assert.deepEqual(
    rows.map((row) => [row.id, Number(row.requests), row.session_window_status, row.vm_id, row.runtime_vm]),
    ids.map((id, i) => [id, i, 'allowed', 'vm-' + i, 'vm-' + i]),
  )
  assert.deepEqual(
    rows.map((row) => Date.parse(row.session_window_start)),
    windows.map((row) => row.sessionWindowStart),
  )
  assert.deepEqual(
    rows.map((row) => Date.parse(row.overload_until)),
    limits.map((row) => row.overloadUntil),
  )
  await quota._applyQuotaBatchToPg(
    pool,
    [],
    windows.map((row) => ({ ...row, vmId: null })),
    [],
  )
  const after = await pool.query('SELECT vm_id FROM account_runtime ORDER BY account_id COLLATE "C"')
  assert.deepEqual(
    after.rows.map((row) => row.vm_id),
    windows.map((row) => row.vmId),
  )
})

test('window writers publish both bindings together, including a rejected runtime update', {
  skip: !process.env.VM2API_TEST_PG_URL,
}, async (t) => {
  const fixture = await openTestDatabase({ prefix: 'window_publication' })
  t.after(() => fixture.close())
  const { pgPool: pool } = fixture
  const accountId = 'window-owner'
  const bind = (vmId) => ({ accountId, vmId, sessionWindowStatus: 'allowed' })
  const quota = (db, vmId) => AccountQuota.prototype._applyQuotaBatchToPg(db, [], [bind(vmId)], [])
  const rate = (db, vmId) => RateLimitService.prototype._applyWindowBatchToPg(db, [bind(vmId)])
  const check = async (id) => {
    const { rows } = await pool.query(
      'SELECT a.vm_id, r.vm_id AS runtime FROM accounts a JOIN account_runtime r ON a.id = r.account_id WHERE a.id = $1',
      [accountId],
    )
    assert.deepEqual(rows, [{ vm_id: id, runtime: id }])
  }
  await rate(pool, 'initial')
  await pool.query("ALTER TABLE account_runtime ADD CONSTRAINT reject_sample CHECK (vm_id <> 'rejected')")
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.uuid(), async (quotaFirst, suffix) => {
      const [first, second] = quotaFirst ? [quota, rate] : [rate, quota]
      const last = 'last-' + suffix
      let switches = 0
      // Publish through the other writer as soon as the account update commits.
      const interleaved = {
        async query(sql, params) {
          const result = await pool.query(sql, params)
          if (sql.includes('UPDATE accounts AS a')) {
            switches++
            await second(pool, last)
          }
          return result
        },
      }
      await first(interleaved, 'first-' + suffix)
      assert.equal(switches, 1)
      await check(last)
      await assert.rejects(first(pool, 'rejected'), (error) => error.code === '23514')
      await check(last)
      await second(pool, null)
      await check(last)
    }),
    {
      seed: 1930415,
      numRuns: 40,
      examples: [
        [true, 'a'],
        [false, 'b'],
      ],
    },
  )
})

test('a rejected allocation trim rolls back the insert and retry keeps exactly the newest history', {
  skip: !process.env.VM2API_TEST_PG_URL,
}, async (t) => {
  const fixture = await openTestDatabase({ prefix: 'quota_retry' })
  t.after(() => fixture.close())
  const { db, pgPool } = fixture
  await pgPool.query(
    "CREATE FUNCTION deny_trim() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test rejected trim' USING ERRCODE = '23514'; END $$",
  )
  let example = 0
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 9 }), fc.integer({ min: 1, max: 80 }), async (pending, size) => {
      const accountId = 'retry-' + example++
      const quota = new AccountQuota({ db, pgPool, writeBehindQuota: true })
      const rows = Array.from({ length: 50 + pending + Math.max(size, 10 - pending) }, (_, index) => ({
        accountId,
        alloc: { at: '2026-01-02T03:04:05.000Z', claim: String(index), tokens_in: index },
      }))
      const readClaims = async () => {
        const { rows } = await pgPool.query('SELECT claim FROM account_allocations WHERE account_id = $1 ORDER BY id', [
          accountId,
        ])
        return rows.map(({ claim }) => claim)
      }
      const batch = rows.slice(50 + pending)
      await quota._applyQuotaBatchToPg(pgPool, [], [], rows.slice(0, 50))
      await quota._applyQuotaBatchToPg(pgPool, [], [], rows.slice(50, 50 + pending))
      const before = await readClaims()
      assert.deepEqual(
        before,
        rows.slice(0, 50 + pending).map((r) => r.alloc.claim),
      )
      await pgPool.query(
        'CREATE TRIGGER fail_trim BEFORE DELETE ON account_allocations FOR EACH STATEMENT EXECUTE FUNCTION deny_trim()',
      )
      quota._pendingAllocs.push(...batch)
      try {
        const attempt = await quota.flushQuota()
        assert.match(attempt.error, /test rejected trim/)
        assert.equal(attempt.failed, batch.length)
        assert.equal(quota.quotaFlushStats().pendingAllocs, batch.length)
        assert.deepEqual(await readClaims(), before)
        assert.equal(quota._allocInsertCounts.get(accountId), pending)
      } finally {
        await pgPool.query('DROP TRIGGER fail_trim ON account_allocations')
      }
      const replay = await quota.flushQuota()
      assert.equal(replay.failed, 0)
      assert.equal(replay.flushedAllocs, batch.length)
      assert.equal(quota.quotaFlushStats().pendingAllocs, 0)
      assert.deepEqual(
        await readClaims(),
        rows.slice(-50).map((r) => r.alloc.claim),
      )
    }),
    {
      seed: 1930423,
      numRuns: 32,
      examples: [
        [9, 1],
        [0, 10],
        [0, 51],
      ],
    },
  )
})

test('failed quota flush counts every queued window and retains a newer write during retry', {
  skip: !process.env.VM2API_TEST_PG_URL,
}, async (t) => {
  const fixture = await openTestDatabase({ prefix: 'quota_windows' })
  t.after(() => fixture.close())
  const { db, pgPool } = fixture
  await pgPool.query("ALTER TABLE account_runtime ADD CONSTRAINT accepted_binding CHECK (vm_id <> 'rejected')")
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 16 }), fc.boolean(), async (size, mixed) => {
      let quota
      const put = (id, vmId) => quota._writeSessionWindow({ account_id: id, vm_id: vmId, unified: {} }, { defer: true })
      const ids = Array.from({ length: size }, (_, i) => 'pending-' + i)
      const writer = {
        async query(...args) {
          try {
            return await pgPool.query(...args)
          } catch (error) {
            assert.equal(error.code, '23514')
            put(ids[0], 'newest')
            throw error
          }
        },
      }
      quota = new AccountQuota({ db, pgPool: writer, writeBehindQuota: true })
      const accounts = ids.map((account_id) => ({ account_id }))
      await quota._applyQuotaBatchToPg(pgPool, accounts, [], [])
      if (mixed) {
        quota._dirtyAccounts.set(ids[0], accounts[0])
        quota._pendingAllocs.push({ accountId: ids[0], alloc: { claim: 'pending' } })
      }
      for (const id of ids) put(id, id === ids[0] ? 'rejected' : 'retained')
      const attempt = await quota.flushQuota()
      assert.match(attempt.error, /accepted_binding/)
      assert.equal(attempt.failed, size + (mixed ? 2 : 0))
      assert.equal(quota.quotaFlushStats().pendingWindows, size)
      const retried = await quota.close()
      assert.equal(retried.failed, 0)
      assert.equal(retried.flushedWindows, size)
      assert.equal(retried.flushedAllocs, mixed ? 1 : 0)
      assert.equal(quota.quotaFlushStats().pendingWindows, 0)
      const { rows } = await pgPool.query(
        'SELECT a.id, a.vm_id, r.vm_id AS runtime FROM accounts a JOIN account_runtime r ON r.account_id = a.id WHERE a.id = ANY($1::text[])',
        [ids],
      )
      assert.equal(rows.length, size)
      for (const row of rows) {
        assert.equal(row.vm_id, row.id === ids[0] ? 'newest' : 'retained')
        assert.equal(row.runtime, row.vm_id)
      }
    }),
    {
      seed: 1930424,
      numRuns: 32,
      examples: [
        [1, false],
        [3, true],
      ],
    },
  )
})

test('allocation trims leave the caller in control of a borrowed or direct transaction', {
  skip: !process.env.VM2API_TEST_PG_URL,
}, async (t) => {
  const fixture = await openTestDatabase({ prefix: 'quota_client' })
  const { db, pgPool, schemaUrl } = fixture
  let borrowed
  const direct = new pg.Client({ connectionString: schemaUrl })
  t.after(async () => {
    borrowed?.release(true)
    try {
      await direct.end()
    } finally {
      await fixture.close()
    }
  })
  borrowed = await pgPool.connect()
  await direct.connect()
  const count = async (client) =>
    Number((await client.query('SELECT COUNT(*) AS n FROM account_allocations')).rows[0].n)
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('direct', 'borrowed', 'adapter'),
      fc.integer({ min: 10, max: 80 }),
      async (mode, size) => {
        const client = mode === 'direct' ? direct : borrowed
        const executor = mode === 'adapter' ? { query: (...args) => client.query(...args) } : client
        const quota = new AccountQuota({ db, pgPool: executor, writeBehindQuota: true })
        await client.query('BEGIN')
        try {
          for (let i = 0; i < size; i++) quota._pendingAllocs.push({ accountId: 'owner', alloc: { claim: String(i) } })
          const result = await quota.flushQuota()
          assert.equal(result.failed, 0)
          assert.equal(result.flushedAllocs, size)
          assert.equal(await count(client), Math.min(50, size))
          assert.equal(await count(pgPool), 0)
        } finally {
          await client.query('ROLLBACK')
        }
        assert.equal(await count(pgPool), 0)
      },
    ),
    {
      seed: 1930426,
      numRuns: 24,
      examples: [
        ['direct', 10],
        ['borrowed', 51],
        ['adapter', 17],
      ],
    },
  )
})

test('a lost allocation commit reply resolves before replay, including writes arriving during recovery', {
  skip: !process.env.VM2API_TEST_PG_URL,
}, async (t) => {
  const fixture = await openTestDatabase({ prefix: 'quota_commit' })
  t.after(() => fixture.close())
  const { db, pgPool } = fixture
  let example = 0
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 49 }), fc.boolean(), async (committed, size, busy) => {
      const accountId = 'outcome-' + example++
      let lost = false
      let checks = 0
      const uncertain = {
        get totalCount() {
          return pgPool.totalCount
        },
        async connect() {
          const client = await pgPool.connect()
          return {
            async query(sql, params) {
              if (sql === 'COMMIT' && !lost) {
                lost = true
                if (committed) await client.query(sql)
                throw new Error('test lost commit response')
              }
              return client.query(sql, params)
            },
            release(error) {
              client.release(error)
            },
          }
        },
        async query(sql, params) {
          if (sql.includes('pg_xact_status') && ++checks === 1 && busy) return { rows: [{ state: 'in progress' }] }
          if (sql.includes('INSERT INTO account_allocations') && !lost) {
            lost = true
            if (committed) await pgPool.query(sql, params)
            throw new Error('test lost commit response')
          }
          return pgPool.query(sql, params)
        },
      }
      const quota = new AccountQuota({ db, pgPool: uncertain, writeBehindQuota: true })
      const add = (index) => quota._pendingAllocs.push({ accountId, alloc: { claim: String(index) } })
      const claims = async () => {
        const { rows } = await pgPool.query('SELECT claim FROM account_allocations WHERE account_id=$1 ORDER BY id', [
          accountId,
        ])
        return rows.map((r) => Number(r.claim))
      }
      const entries = Array.from({ length: size }, (_, i) => i)
      for (const i of entries) add(i)
      const failed = await quota.flushQuota()
      assert.equal(failed.failed, size)
      assert.match(failed.error, /test lost commit response/)
      assert.deepEqual(await claims(), committed ? entries : [])
      add(size)
      if (busy) {
        const account = { account_id: accountId, vm_id: 'incoming', unified: {} }
        quota._dirtyAccounts.set(accountId, account)
        quota._writeSessionWindow(account, { defer: true })
        const pending = await quota.flushQuota()
        assert.equal(pending.failed, size + 1)
        assert.equal(pending.flushedAccounts, 1)
        assert.equal(pending.flushedWindows, 1)
        const { rows } = await pgPool.query('SELECT vm_id FROM account_runtime WHERE account_id=$1', [accountId])
        assert.deepEqual(rows, [{ vm_id: 'incoming' }])
        assert.equal(quota.quotaFlushStats().pendingAllocs, size + 1)
        assert.deepEqual(await claims(), committed ? entries : [])
      }
      const replay = await quota.close()
      assert.equal(replay.failed, 0)
      assert.equal(replay.flushedAllocs, size + 1)
      assert.deepEqual(await claims(), [...entries, size])
      assert.equal(quota._allocInsertCounts.get(accountId), (size + 1) % 10)
      assert.equal(quota.quotaFlushStats().pendingAllocs, 0)
    }),
    {
      seed: 1930431,
      numRuns: 32,
      examples: [
        [true, 1, false],
        [true, 10, true],
        [false, 49, false],
        [false, 1, true],
      ],
    },
  )
})

test('quota close drains every admitted allocation up to queue capacity in order', {
  skip: !process.env.VM2API_TEST_PG_URL,
}, async (t) => {
  const fixture = await openTestDatabase({ prefix: 'quota_capacity' })
  t.after(() => fixture.close())
  const seen = []
  const writer = {
    async query(sql, params) {
      if (sql.includes('INSERT INTO account_allocations')) {
        assert.ok(params[0].length <= 500)
        seen.push(...params[7])
      }
    },
  }
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 10_000 }), async (size) => {
      const quota = new AccountQuota({ db: fixture.db, pgPool: writer, writeBehindQuota: true })
      const claims = Array.from({ length: size }, (_, i) => String(i))
      seen.length = 0
      quota._pendingAllocs.push(...claims.map((claim) => ({ accountId: 'queue', alloc: { claim } })))
      const result = await quota.close()
      assert.equal(result.failed, 0)
      assert.equal(result.flushedAllocs, size)
      assert.equal(quota.quotaFlushStats().pendingAllocs, 0)
      assert.deepEqual(seen, claims)
    }),
    { seed: 1930432, numRuns: 48, examples: [[8001], [8000], [10_000], [0], [499], [500], [501]] },
  )
})

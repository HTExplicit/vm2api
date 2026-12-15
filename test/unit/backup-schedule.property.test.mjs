import assert from 'node:assert/strict'
import os from 'node:os'
import test from 'node:test'
import fc from 'fast-check'
import { BackupRepo } from '../../src/lib/db/repos/backup-repo.mjs'
import { BackupService } from '../../src/lib/admin/backup-service.mjs'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

async function verifyLedger(db, pgPool = null) {
  const repo = new BackupRepo(db, { pgPool })
  const svc = new BackupService({ dataDir: os.tmpdir() })
  const cfg = { enabled: true, interval_hours: 24 }
  svc._repo = () => repo
  svc.getSchedule = () => cfg
  svc.getScheduleAsync = async () => cfg
  const base = Date.now()
  const status = fc.constantFrom('ok', 'failed', 'cancelled')
  const kind = fc.constantFrom(null, '', 'manual', 'pre_restore', 'scheduled', 'custom_%')
  const history = fc.array(fc.tuple(kind, status, fc.integer({ min: 0, max: 4 })), { maxLength: 18 })
  await fc.assert(
    fc.asyncProperty(history, fc.constantFrom(0, 199, 200, 501), async (items, failures) => {
      const rows = [...items, ...Array.from({ length: failures }, () => ['manual', 'failed', 5])].map(
        ([kind, status, offset], i) => ({
          id: 'bak-' + String(i).padStart(4, '0'),
          kind,
          status,
          created_at: new Date(base + offset * 1000).toISOString(),
        }),
      )
      db.exec('DELETE FROM backup_records')
      if (rows.length) {
        const insert = db.prepare(
          'INSERT INTO backup_records(id,kind,status,created_at,includes_json) VALUES ' +
            rows.map(() => '(?,?,?,?,?)').join(','),
        )
        insert.run(...rows.flatMap((r) => [r.id, r.kind, r.status, r.created_at, JSON.stringify([r.id])]))
      }
      const successes = rows
        .filter((r) => r.status === 'ok')
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      const latest = successes[0]
      const due = latest ? Date.parse(latest.created_at) + 24 * 3600_000 : base
      for (const kinds of [
        null,
        [],
        [null],
        ['manual'],
        ['custom_%', 'scheduled'],
        'manual scheduled null',
        [true, 0, ''],
      ]) {
        const expected = successes.find((r) => !kinds || kinds.includes(r.kind))
        const sync = repo.lastSuccessful({ kinds })
        assert.equal(sync?.id, expected?.id)
        if (sync) assert.deepEqual(sync.includes, [expected.id])
        if (repo.lastSuccessfulAsync) assert.deepEqual(await repo.lastSuccessfulAsync({ kinds }), sync)
      }
      assert.equal(svc.shouldRunScheduled(due - 1), !latest)
      assert.equal(svc.shouldRunScheduled(due), true)
      if (svc.shouldRunScheduledAsync) assert.equal(await svc.shouldRunScheduledAsync(due - 1), !latest)
      if (latest) {
        assert.equal(svc.nextAutoAt(), new Date(due).toISOString())
        if (svc.nextAutoAtAsync) assert.equal(await svc.nextAutoAtAsync(), new Date(due).toISOString())
      }
    }),
    {
      seed: 1262901,
      numRuns: 18,
      examples: [
        [[['manual', 'ok', 0]], 200],
        [
          [
            [null, 'ok', 1],
            ['custom_%', 'ok', 1],
          ],
          0,
        ],
        [[], 501],
      ],
    },
  )
}

test('backup due time and latest matching record consider the complete PostgreSQL history', async (t) => {
  const { db, pgPool, close } = await openTestDatabase({ prefix: 'backup_due' })
  t.after(close)
  await verifyLedger(db, pgPool)
})

test('a backup or restore starting during the asynchronous ledger read keeps the scheduler idle', async () => {
  for (const flag of ['_running', 'isRestoring']) {
    const service = new BackupService({ dataDir: os.tmpdir() })
    service.getScheduleAsync = async () => ({ enabled: true, interval_hours: 1 })
    const read = async () => {
      service[flag] = true
      return null
    }
    service._repo = () => ({ lastSuccessfulAsync: read, lastSuccessfulAtAsync: read })
    assert.equal(await service.shouldRunScheduledAsync(), false)
  }
})

test('the backup list, config read and config update display a deadline for the same configuration', async () => {
  const choices = fc.constantFrom(
    ['GET', '/api/panel/backups'],
    ['GET', '/api/panel/backups/config'],
    ['PUT', '/api/panel/backups/config'],
  )
  await fc.assert(
    fc.asyncProperty(
      choices,
      fc.boolean(),
      fc.integer({ min: 1, max: 720 }),
      async ([method, route], enabled, hours) => {
        const cfg = { enabled, interval_hours: hours, retention: 7 }
        const later = { ...cfg, enabled: !enabled }
        const stamp = Date.parse('2030-01-02T03:04:05Z')
        let reads = 0
        const read = () => (++reads === 1 ? cfg : later)
        const due = (c = read()) => (c.enabled ? new Date(stamp + c.interval_hours * 3600_000).toISOString() : null)
        const service = { list: () => [], getSchedule: read, updateSchedule: read, nextAutoAt: due, isRestoring: false }
        service.listAsync = async () => []
        service.getScheduleAsync = async () => read()
        service.updateScheduleAsync = async () => read()
        service.nextAutoAtAsync = async (c) => due(c)
        let reply
        const handler = createPanelHandler({
          cfg: { paths: { project: os.tmpdir() } },
          backupService: service,
          readBody: async () => cfg,
          requireAuth(req) {
            req.panelUser = 'admin'
            req.panelRole = 'admin'
            return true
          },
          json(_res, status, body) {
            assert.equal(status, 200)
            reply = body
          },
        })
        await handler({ method, headers: {} }, {}, new URL(route, 'http://localhost'))
        assert.deepEqual(reply.config, cfg)
        assert.equal(reply.next_auto_at, due(cfg))
        assert.equal(reads, 1)
      },
    ),
    { seed: 1262902, numRuns: 18 },
  )
})

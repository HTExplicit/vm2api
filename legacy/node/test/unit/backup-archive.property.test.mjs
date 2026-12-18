import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { BackupRepo } from '../../src/lib/db/repos/backup-repo.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'
import { BackupService } from '../../src/lib/admin/backup-service.mjs'
import { buildPgToolInvocation } from '../../src/lib/admin/backup-core.mjs'

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

function temporaryRoot(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-archive-test-'))
  t.after(() => fs.rmSync(tmp, { recursive: true }))
  return tmp
}

function writeTar(root, files) {
  const source = fs.mkdtempSync(path.join(root, 'members-'))
  const archive = path.join(root, 'selected.tar.gz')
  for (const [name, data] of Object.entries(files)) {
    const file = path.join(source, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, data)
  }
  execFileSync('tar', ['-czf', archive, '-C', source, '.'])
  return archive
}

function restoreService(root, file, postgres) {
  const service = new BackupService({
    dataDir: root,
    projectRoot: root,
    getEngine: () => (postgres ? 'postgres' : 'sqlite'),
    isPgRestoreAvailable: () => true,
  })
  const record = {
    id: 'selected',
    file_path: file,
    file_name: path.basename(file),
    sha256: digest(fs.readFileSync(file)),
    status: 'ok',
  }
  service._repo = () => ({ get: () => record, getAsync: async () => record })
  return service
}

test('SIWC receipt backups validate checksums, journal paths and format before restoration', async (t) => {
  const root = temporaryRoot(t)
  const member = 'db/kin.pg.ndjson.gz'
  const journal = 'vms/.siwc-renewals/' + 'a'.repeat(64) + '.json'
  const good = JSON.stringify({ version: 1, state: 'pending', at: 1 })
  for (const [key, value, valid] of [
    [journal, good, true],
    [journal, good + ' ', false],
    ['vms/.siwc-renewals/unknown.json', good, false],
    [journal, '{}', false],
  ]) {
    const hashes = { [member]: digest('pg'), [key]: digest(value === '{}' ? value : good) }
    const archive = writeTar(root, {
      [member]: 'pg', [key]: value, 'manifest.json': JSON.stringify({ version: 2, sha256s: hashes }),
    })
    const service = restoreService(root, archive, true)
    const tmp = fs.mkdtempSync(path.join(root, 'staging-'))
    const checked = service._prepareRestoreArchive(service._repo().get(), tmp)
    if (valid) assert.equal((await checked).vmFiles.get(key).state, 'pending')
    else await assert.rejects(checked, { code: 'backup_corrupt' })
  }
})

test('fork 00eaf71a8 an incomplete manifest is rejected before creating the safety backup', async (t) => {
  const root = temporaryRoot(t)
  const postgres = Number(fs.readFileSync(new URL('../../../../VERSION', import.meta.url), 'utf8').split('.')[0]) >= 2
  const member = postgres ? 'db/kin.pg.ndjson.gz' : 'db/kin.db'
  const snapshot = Buffer.from('snapshot fixture')
  const stamp = digest(snapshot)
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('absent file', 'extra file', 'different bytes'),
      fc.uint8Array({ minLength: 1, maxLength: 120 }),
      async (problem, bytes) => {
        const hashes = { [member]: stamp }
        const files = { [member]: snapshot }
        if (problem !== 'extra file') hashes['config/report.json'] = digest(bytes)
        if (problem !== 'absent file') files['config/report.json'] = Buffer.concat([bytes, Buffer.from('!')])
        files['manifest.json'] = JSON.stringify({ version: postgres ? 2 : 1, sha256s: hashes })
        const service = restoreService(root, writeTar(root, files), postgres)
        let backups = 0
        service.createBackup = () => {
          backups++
          throw new Error('unexpected safety backup')
        }
        const error = await service.restoreBackup('selected').then(
          () => null,
          (err) => err,
        )
        assert.equal(backups, 0)
        assert.equal(error?.code, 'backup_corrupt')
        assert.match(error.message, /sha256/)
        assert.equal(service.isRestoring, false)
      },
    ),
    {
      seed: 0x00eaf71,
      numRuns: 6,
      examples: ['absent file', 'extra file', 'different bytes'].map((p) => [p, Uint8Array.of(42)]),
    },
  )
})

test('fork d48423651 the backup URI preserves ordered libpq parameters including spaces and literal plus', () => {
  const value = fc.array(fc.constantFrom('a', ' ', '+', '%', '&', '=', '中'), { maxLength: 15 }).map((a) => a.join(''))
  fc.assert(
    fc.property(fc.array(value, { minLength: 1, maxLength: 5 }), (labels) => {
      const options = [['options', '-c search_path=fixture'], ...labels.map((s) => ['application_name', s])]
      const query = new URLSearchParams(options)
      const { uri } = buildPgToolInvocation('postgresql://localhost/fixture?' + query)
      const pairs = new URL(uri).search
        .slice(1)
        .split('&')
        .map((pair) => pair.split('=').map(decodeURIComponent))
      assert.deepEqual(pairs, options)
    }),
    { seed: 0xd48423, numRuns: 100, examples: [[[' +', '+ ', '']]] },
  )
})

test('standalone PostgreSQL restore consumes the verified image after the selected filename changes', async (t) => {
  const root = temporaryRoot(t)
  const observe = new Error('observed selected database image')
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('.pgdump', '.pg.ndjson.gz'),
      fc.boolean(),
      fc.uint8Array({ minLength: 1, maxLength: 2048 }),
      async (suffix, replace, bytes) => {
        const published = path.join(root, 'selected' + suffix)
        fs.writeFileSync(published, bytes)
        const service = restoreService(root, published, true)
        let snapshots = 0
        service.createBackup = ({ kind }) => {
          assert.equal(kind, 'pre_restore')
          snapshots++
          if (replace) fs.writeFileSync(published, 'a newer backup')
          else fs.unlinkSync(published)
          return { id: 'safety' }
        }
        service._restorePostgresSnapshot = (staged) => {
          assert.deepEqual(fs.readFileSync(staged), Buffer.from(bytes))
          assert.ok(staged.endsWith(suffix))
          assert.notEqual(staged, published)
          throw observe
        }
        await assert.rejects(service.restoreBackup('selected'), (err) => err === observe)
        assert.equal(snapshots, 1)
        assert.deepEqual(fs.readdirSync(service.tmpDir), [])
      },
    ),
    {
      seed: 0x51ec7,
      numRuns: 6,
      examples: ['.pgdump', '.pg.ndjson.gz'].flatMap((s) => [true, false].map((b) => [s, b, Uint8Array.of(0, 255)])),
    },
  )
})

test('an explicitly conflicting manifest engine is rejected before a safety snapshot', async (t) => {
  const root = temporaryRoot(t)
  await fc.assert(
    fc.asyncProperty(fc.uint8Array({ minLength: 1, maxLength: 1024 }), async (snapshot) => {
      const file = 'db/kin.pg.ndjson.gz'
      const manifest = {
        version: 2,
        engine: 'sqlite',
        format: 'pg_logical_ndjson_gz',
        sha256s: { [file]: digest(snapshot) },
      }
      const service = restoreService(
        root,
        writeTar(root, { [file]: snapshot, 'manifest.json': JSON.stringify(manifest) }),
        true,
      )
      service.createBackup = () => {
        throw new Error('a backup from another engine passed preflight')
      }
      await assert.rejects(service.restoreBackup('selected'), { code: 'backup_incompatible' })
      assert.equal(service.isRestoring, false)
    }),
    { seed: 0xe119, numRuns: 4 },
  )
})

test('post-restore archive registration is idempotent beyond the displayed ledger page', async (t) => {
  const root = temporaryRoot(t)
  const service = new BackupService({ dataDir: root })
  fs.mkdirSync(service.backupDir, { recursive: true })
  const fixture = await openTestDatabase({ prefix: 'archive_names' })
  t.after(() => fixture.close())
  const { db, pgPool } = fixture
  const repo = new BackupRepo(db, { pgPool })
  service._repo = () => repo
  const old = 'kin-backup-earliest.tar.gz'
  const imported = 'kin-backup-new.pg.ndjson.gz'
  for (const name of [old, imported]) fs.writeFileSync(path.join(service.backupDir, name), name)
  fs.writeFileSync(path.join(service.backupDir, 'unrelated.txt'), 'preserve')
  const filler = Array.from({ length: 510 }, (_, i) => [String(i), 'archived-' + i])
  db.prepare(
    'INSERT INTO backup_records(id,file_name,created_at,status) VALUES ' +
      filler.map(() => "(?,?,'2026-01-02','ok')").join(','),
  ).run(...filler.flat())
  repo.insert({ id: 'early', file_name: old, file_path: 'previous-volume', created_at: '2021', status: 'ok' })
  const importedLabel = Array.from({ length: 256 }, (_, i) => digest('receipt ' + i)).join('')
  repo.insert({ id: 'long-label', file_name: importedLabel, created_at: '2021', status: 'ok' })
  const known = {
    id: 'retained',
    created_at: '2025',
    status: 'ok',
    kind: 'pre_restore',
    file_name: 'external.pgdump',
    file_path: path.join(root, 'external.pgdump'),
    note: 'keep original receipt',
  }
  fs.writeFileSync(known.file_path, 'retained')
  const records = db.prepare('SELECT id,kind,file_name,sha256,note FROM backup_records ORDER BY id')
  const readers = [
    (rows) => service._registerOrphanArchives(rows),
    (rows) => service._registerOrphanArchivesAsync(rows),
  ]
  for (const register of readers) {
    db.prepare("DELETE FROM backup_records WHERE id = 'retained' OR kind = 'imported'").run()
    // The first known row conflicts on its ID. Later evidence for its file must still be admitted.
    const knownRows = [{ ...known, id: 'early' }, known, { ...known, id: 'duplicate' }]
    await register(knownRows)
    const snapshot = records.all()
    assert.equal(snapshot.length, filler.length + 4)
    assert.equal(snapshot.filter((row) => row.file_name === old).length, 1)
    assert.equal(snapshot.find((row) => row.id === 'retained').note, known.note)
    assert.equal(snapshot.find((row) => row.file_name === imported).sha256, digest(imported))
    await register(knownRows)
    assert.deepEqual(records.all(), snapshot)
  }
  const name = fc.constantFrom(
    old,
    imported,
    importedLabel,
    'external.pgdump',
    'archived-27',
    'unrelated.txt',
    'absent',
  )
  await fc.assert(
    fc.asyncProperty(fc.array(name, { maxLength: 25 }), async (names) => {
      const expected = new Set(names.filter((value) => !['absent', 'unrelated.txt'].includes(value)))
      assert.deepEqual(repo.archiveNames(names), expected)
      assert.deepEqual(await repo.archiveNamesAsync(names), expected)
    }),
    { seed: 0x5ca4, numRuns: 32, examples: [[[]], [[old, old, 'absent']]] },
  )
})

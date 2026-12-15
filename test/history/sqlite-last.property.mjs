// The last SQLite release still has the original migration runner, ledger,
// backfills and CLI. Keep its regression cases executable with their real inputs.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { archive } from './local-git.mjs'

const sqliteRelease = 'c55875edfa98fb60333bfd3c5a5b90035b1cec00'
const cases = [
  'scheduler-m0-migrations',
  'browser-data-migration',
  'database-130-upgrade',
  'proxy-dns-per-proxy-migration',
].map((name) => 'test/unit/' + name + '.test.mjs')

test('SQLite migration history preserves published ledgers, slot state, DNS settings and manual pool edits', (t) => {
  // A sibling of node_modules resolves the same pinned JavaScript dependencies.
  const parent = fs.realpathSync(process.cwd())
  const root = fs.mkdtempSync(path.join(parent, '.sqlite-history-'))
  t.after(() => {
    assert.equal(fs.realpathSync(root), root)
    assert.equal(path.dirname(root), parent)
    fs.rmSync(root, { recursive: true })
  })
  const input = archive(sqliteRelease, [
    'package.json',
    'src/lib',
    'src/server.mjs',
    'deploy/bluegreen/migration-guard.mjs',
    'scripts/migrate-sqlite-to-pg.mjs',
    'scripts/seed-mock-sqlite.mjs',
    ...cases,
  ])
  execFileSync('tar', ['-xf', '-'], { input, cwd: root, windowsHide: true })
  const dns = '069_proxy_dns_disable_svcb_https.sql'
  assert.deepEqual(
    fs.readFileSync(path.join(parent, 'test/fixtures', dns)),
    fs.readFileSync(path.join(root, 'src/lib/db/migrations', dns)),
  )
  // Windows cannot remove an open database. Keep every original assertion
  // and defer cleaning the 077 database to the outer fixture after child exit.
  const entry = path.join(root, cases[0])
  const text = fs.readFileSync(entry, 'utf8')
  const cleanup = /('vm2api-m0-072-'\)\)\r?\n)  t\.after\(\(\) => fs\.rmSync\(tmpDir, .*\r?\n/
  assert.match(text, cleanup)
  fs.writeFileSync(entry, text.replace(cleanup, '$1'))
  const env = { TEMP: root, TMP: root, TMPDIR: root }
  for (const key of ['PATH', 'SystemRoot', 'WINDIR']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const prefix = [
    '090 SQLite',
    '079 SQLite',
    'SQLite 076 ',
    '076_scheduler_center',
    '077 SQLite',
    'SQL migration clears',
    '136 appends',
    'the fork appends',
    'the pool-level switch',
    'a pool with the switch',
  ].join('|')
  const result = spawnSync(
    process.execPath,
    ['--test', '--test-reporter=tap', '--test-concurrency=1', '--test-name-pattern=^(' + prefix + ')', ...cases],
    { cwd: root, env, windowsHide: true, encoding: 'utf8', timeout: 90_000 },
  )
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /^# tests 11\r?$/m)
  assert.match(result.stdout, /^# pass 11\r?$/m)
  for (const [i, title] of [...result.stdout.matchAll(/^ok \d+ - (.+)$/gm)].entries()) {
    t.diagnostic('SQLite ' + (i + 1) + ' · ' + title[1].trim())
  }
})

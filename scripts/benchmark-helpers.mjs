import assert from 'node:assert/strict'
import fs, { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export function median(values) {
  const ordered = [...values]
  assert.ok(ordered.length && ordered.every(Number.isFinite), 'expected a nonempty finite sample')
  ordered.sort((a, b) => a - b)
  const middle = Math.floor(ordered.length / 2)
  if (ordered.length % 2) return ordered[middle]
  const a = ordered[middle - 1]
  const b = ordered[middle]
  return Number.isFinite(a + b) ? (a + b) / 2 : a / 2 + b / 2
}

export function localTestUrl(value = process.env.VM2API_TEST_PG_URL) {
  const hint = 'Set VM2API_TEST_PG_URL to a disposable local PostgreSQL test server'
  assert.ok(value && URL.canParse(value), hint)
  const url = new URL(value)
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol), hint)
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), hint)
  assert.ok(![...url.searchParams.keys()].some((k) => /^(host|hostaddr|service)$/i.test(k)), hint)
  return value
}

// Always load the selected checkout's own database singleton and migrations.
// Legacy 1.x comparisons can still use their private in-memory or WAL database.
export async function benchmarkDatabase(root, prefix, global = false) {
  const load = (file) => import(pathToFileURL(path.resolve(root, file)).href)
  const api = await load('legacy/node/src/lib/db/database.mjs')
  if (typeof api.createDatabase !== 'function') {
    const baseUrl = localTestUrl()
    const { openTestDatabase } = await load('test/lib/pg-test-db.mjs')
    return openTestDatabase({ baseUrl, prefix, global })
  }
  if (global) {
    const db = api.openDatabase({ dbPath: ':memory:' })
    return { db, close: api.closeDatabase }
  }
  const parent = realpathSync(tmpdir())
  const dir = mkdtempSync(path.join(parent, 'vm2api-billing-worker-bench-'))
  const dbPath = path.join(dir, 'kin.db')
  let db
  function close() {
    try {
      db?.close()
    } finally {
      assert.equal(path.dirname(realpathSync(dir)), parent)
      assert.equal(realpathSync(dir), dir)
      rmSync(dir, { recursive: true, maxRetries: 10, retryDelay: 100 })
    }
  }
  try {
    db = api.createDatabase({ dbPath })
    assert.equal(String(db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal')
    return { db, dbPath, close }
  } catch (error) {
    close()
    throw error
  }
}

// Count API calls under the fixture only. Atomic writes use file descriptors,
// which are reusable: forget the association as soon as the handle closes.
export function observeSlotFiles(dir, record) {
  const handles = new Map()
  const originals = new Map()
  const names = [
    'readFileSync',
    'statSync',
    'readdirSync',
    'existsSync',
    'writeFileSync',
    'renameSync',
    'openSync',
    'closeSync',
    'fstatSync',
  ]
  const prefix = dir + path.sep
  for (const name of names) {
    const original = fs[name]
    originals.set(name, original)
    fs[name] = function (target, ...args) {
      const file =
        typeof target === 'number'
          ? handles.get(target)
          : target instanceof URL
            ? fileURLToPath(target)
            : String(target)
      if (file !== dir && !file?.startsWith(prefix)) return original.call(this, target, ...args)
      if (name === 'closeSync') handles.delete(target)
      record(name, file)
      const result = original.call(this, target, ...args)
      if (name === 'openSync') handles.set(result, file)
      return result
    }
  }
  syncBuiltinESMExports()
  function restore() {
    for (const [name, original] of originals) fs[name] = original
    handles.clear()
    syncBuiltinESMExports()
  }
  return Object.assign(restore, { names })
}

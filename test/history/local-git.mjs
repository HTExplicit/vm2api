// Historical checks use local objects only. Keep blob framing in bytes so
// non-ASCII SQL and a missing final newline cannot shift the next record.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

function run(args, input) {
  return execFileSync('git', args, {
    windowsHide: true,
    input,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_NO_LAZY_FETCH: '1',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_ALLOW_PROTOCOL: 'file',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
}
export const git = (...args) => run(args).toString('utf8')
export const file = (ref, path) => git('show', ref + ':' + path)
export const archive = (ref, paths) => run(['archive', '--format=tar', ref, '--', ...paths])

export function migrations(ref, directory) {
  const entries = git('ls-tree', ref + ':' + directory)
    .trimEnd()
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([, name]) => name?.endsWith('.sql'))
    .map(([metadata, name]) => [name, metadata.split(' ')[2]])
  assert.ok(entries.length)
  const ids = [...new Set(entries.map(([, oid]) => oid))]
  for (const id of ids) assert.match(id, /^[a-f0-9]{40}$/)
  const data = run(['cat-file', '--batch'], ids.join('\n') + '\n')
  let pos = 0
  const blobs = new Map()
  for (const expected of ids) {
    const lf = data.indexOf(10, pos)
    assert.ok(lf >= pos)
    const [, id, len] = data.toString('ascii', pos, lf).match(/^([a-f0-9]{40}) blob (\d+)$/) ?? []
    assert.equal(id, expected)
    const end = lf + 1 + Number(len)
    assert.equal(data[end], 10)
    const body = data.toString('utf8', lf + 1, end)
    assert.doesNotMatch(body, /\b(?:ATTACH|DETACH|load_extension|writefile|readfile|VACUUM\s+INTO)\b/i)
    blobs.set(id, body)
    pos = end + 1
  }
  assert.equal(pos, data.length)
  return new Map(entries.map(([name, oid]) => [name, blobs.get(oid)]))
}

export function checkMigrationSequence(sequence) {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON')
    for (const sql of sequence) db.exec(sql)
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally {
    db.close()
  }
}

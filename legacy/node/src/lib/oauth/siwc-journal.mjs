import fs from 'node:fs'
import path from 'node:path'
import { createHash, createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { withVmLock, writeJsonNoHook, isValidVmId } from '../vm/vm-file.mjs'
import { sameSiwcOwner, readCodexSiwc } from '../vm/codex-siwc-store.mjs'

export const JOURNAL_DIR = '.siwc-renewals'
export const JOURNAL_NAME = /^[a-f0-9]{64}\.json$/
const durable = { mode: 0o600, durable: true }

function fingerprint(record) {
  return createHash('sha256').update(JSON.stringify([record.client_id, record.refresh_token])).digest('hex')
}

function directory(root) {
  const parent = path.join(root, 'vms')
  const dir = path.join(parent, JOURNAL_DIR)
  if (!fs.lstatSync(parent).isDirectory()) throw new Error('Invalid slot directory')
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    if (process.platform !== 'win32') {
      const fd = fs.openSync(parent, 'r')
      try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    }
  }
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory()) throw new Error('Invalid SIWC journal directory')
  if (process.platform !== 'win32' && (stat.mode & 0o077)) fs.chmodSync(dir, 0o700)
  return dir
}

export function validJournalEntry(entry) {
  if (entry?.version !== 1 || !Number.isSafeInteger(entry.at)) return false
  if (entry.state === 'complete') return typeof entry.data === 'string' && /^[A-Za-z0-9_-]{40,}$/.test(entry.data)
  if (entry.state === 'deferred') return Number.isSafeInteger(entry.retry_at)
  return ['pending', 'spent'].includes(entry.state)
}

function readEntry(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!st) return null
  if (!st.isFile() || st.nlink !== 1) throw new Error('Invalid SIWC journal file')
  const entry = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!validJournalEntry(entry)) throw new Error('Invalid SIWC journal entry')
  return entry
}

// A receipt is only readable by a holder of the original grant. Neither the
// filename nor the key can be used to reconstruct a token from a log.
function keyFor(record) {
  return hkdfSync('sha256', record.refresh_token, record.client_id, 'vm2api/siwc-receipt/v1', 32)
}

function seal(record, vmId, fields) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', keyFor(record), iv)
  const body = JSON.stringify({ owner: record.owner, vmId, revision: record.revision, fields })
  return Buffer.concat([iv, cipher.update(body), cipher.final(), cipher.getAuthTag()]).toString('base64url')
}

function open(record, vmId, data) {
  const raw = Buffer.from(data, 'base64url')
  const cipher = createDecipheriv('aes-256-gcm', keyFor(record), raw.subarray(0, 12))
  cipher.setAuthTag(raw.subarray(-16))
  const value = JSON.parse(Buffer.concat([cipher.update(raw.subarray(12, -16)), cipher.final()]).toString())
  if (!sameSiwcOwner(record.owner, value.owner) || (value.vmId === vmId && value.revision !== record.revision)) {
    throw new Error('Mismatched SIWC receipt')
  }
  return value.fields
}

function followReceipts(root, original, vmId, entry) {
  let record = original
  let fields
  const seen = new Set()
  while (entry?.state === 'complete') {
    const id = fingerprint(record)
    if (seen.has(id) || seen.size >= 1024) throw new Error('Invalid SIWC rotation chain')
    seen.add(id)
    // Receipts are patches. An uncertain result changes renewal state only,
    // so replay it on top of the last access grant just as a live slot would.
    fields = { ...fields, ...open(record, vmId, entry.data) }
    if (!fields.refresh_token || fields.state !== 'ready') return fields
    record = { ...record, ...fields }
    const next = fingerprint(record)
    if (next === id) return fields
    entry = readEntry(path.join(directory(root), next + '.json'))
  }
  if (entry?.state === 'pending') return { ...fields, state: 'refresh_pending' }
  if (entry?.state === 'spent') throw new Error('Retired SIWC receipt')
  if (entry?.state === 'deferred') return { ...fields, retry_at: entry.retry_at }
  return fields
}

// Serialize only this credential. The file claim survives connection loss,
// process death and database restoration. Never expire an uncertain claim.
export async function withGrantLock(root, record, pool, task) {
  const hash = fingerprint(record)
  const file = path.join(directory(root), hash + '.json')
  return withVmLock(file, async () => {
    const client = pool && await pool.connect()
    const lock = BigInt.asIntN(64, BigInt('0x' + hash.slice(0, 16))).toString()
    let acquired = false
    let broken = false
    const lost = () => { broken = true }
    client?.on('error', lost)
    try {
      if (client) {
        const deadline = Date.now() + 16_000
        do {
          const result = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [lock])
          acquired = result.rows[0].locked
          if (acquired) break
          if (Date.now() >= deadline) return
          await delay(100)
        } while (!broken)
        if (!acquired) return
      }
      const entry = readEntry(file)
      await task({
        entry, id: hash,
        claim(at) {
          if (broken) throw new Error('SIWC grant lock lost')
          writeJsonNoHook(file, { version: 1, state: 'pending', at }, { ...durable, exclusive: !entry })
        },
        receipt(vmId, fields, at) {
          if (fields.state === 'ready' && fields.retry_at) {
            return { version: 1, state: 'deferred', retry_at: fields.retry_at, at }
          }
          return { version: 1, state: 'complete', at, data: seal(record, vmId, fields) }
        },
        save(value) { writeJsonNoHook(file, value, durable) },
        recover(vmId, saved = entry) { return followReceipts(root, record, vmId, saved) },
      })
    } finally {
      if (client) {
        if (acquired && !broken) {
          try { await client.query('SELECT pg_advisory_unlock($1::bigint)', [lock]) } catch { broken = true }
        }
        client.off('error', lost)
        client.release(broken || !acquired)
      }
    }
  })
}

// Retain the full forward chain for any lagging slot. Never delete the
// anti-replay marker. Cleanup only runs on the active controller.
export function compactReceipts(root, now) {
  const dir = directory(root)
  const retained = new Set()
  for (const slot of fs.readdirSync(path.join(root, 'vms'), { withFileTypes: true })) {
    if (!slot.isDirectory() || !isValidVmId(slot.name)) continue
    let record = readCodexSiwc(root, slot.name)
    const chain = new Set()
    while (record?.client_id && record.refresh_token) {
      const hash = fingerprint(record)
      if (chain.has(hash)) break
      chain.add(hash)
      retained.add(hash)
      const entry = readEntry(path.join(dir, hash + '.json'))
      if (entry?.state !== 'complete') break
      record = { ...record, ...open(record, slot.name, entry.data) }
    }
  }
  for (const name of fs.readdirSync(dir)) {
    if (!JOURNAL_NAME.test(name) || retained.has(name.slice(0, -5))) continue
    const file = path.join(dir, name)
    const entry = readEntry(file)
    if (entry?.state === 'complete' && now - entry.at > 86_400_000) {
      writeJsonNoHook(file, { version: 1, state: 'spent', at: entry.at }, durable)
    }
  }
}

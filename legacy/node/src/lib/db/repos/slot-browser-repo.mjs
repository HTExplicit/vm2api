import { upsertTimestampedRow } from '../timestamped-row.mjs'
import { getDb } from '../database.mjs'
import { maybeDecrypt, maybeEncrypt } from '../secure.mjs'

const FIELDS = {
  account_id: 'account_id',
  storage_state: 'storage_state_enc',
  billing_session: 'billing_session_enc',
}

function decode(value) {
  return value == null ? null : JSON.parse(maybeDecrypt(value))
}

function profile(row) {
  if (!row) return null
  return {
    vm_id: row.vm_id,
    account_id: row.account_id,
    storage_state: decode(row.storage_state_enc),
    billing_session: decode(row.billing_session_enc),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

/** Shared web credentials for the browser and the Billing HTTP client.
 * The persistent browser directory owns the device identity. */
export class SlotBrowserRepo {
  constructor(db = getDb()) {
    this.rebind(db)
  }

  rebind(db) {
    this.db = db
    this._billing = db.prepare('SELECT account_id, billing_session_enc FROM slot_browser_profiles WHERE vm_id = ?')
    this._get = db.prepare('SELECT * FROM slot_browser_profiles WHERE vm_id = ?')
    this._list = db.prepare('SELECT * FROM slot_browser_profiles ORDER BY vm_id')
    this._remove = db.prepare('DELETE FROM slot_browser_profiles WHERE vm_id = ?')
    return this
  }

  get(vmId, projection) {
    if (projection === 'billing') {
      const row = this._billing.get(vmId)
      return row ? { account_id: row.account_id, billing_session: decode(row.billing_session_enc) } : null
    }
    return profile(this._get.get(vmId))
  }

  list() {
    return this._list.all().map(profile)
  }

  upsert(vmId, patch = {}) {
    if (!vmId) throw new Error('vm_id is required')
    const values = {}
    for (const [key, column] of Object.entries(FIELDS)) {
      if (!Object.hasOwn(patch, key) || patch[key] === undefined) continue
      const value = patch[key]
      values[column] = key === 'account_id' || value == null ? value : maybeEncrypt(JSON.stringify(value))
    }
    const updates = {}
    if (Object.hasOwn(values, 'account_id')) {
      // The owner that exists at the UPSERT decides whether either session may carry over.
      const changed =
        typeof values.account_id === 'string' ? 'slot_browser_profiles.account_id <> excluded.account_id' : 'TRUE'
      for (const column of ['storage_state_enc', 'billing_session_enc']) {
        const keep = Object.hasOwn(values, column) ? 'excluded.' + column : 'slot_browser_profiles.' + column
        updates[column] = `CASE WHEN slot_browser_profiles.account_id <> '' AND ${changed} THEN NULL ELSE ${keep} END`
      }
    }
    upsertTimestampedRow(this.db, 'slot_browser_profiles', 'vm_id', vmId, Object.entries(values), updates)
    return this.get(vmId)
  }

  remove(vmId) {
    return this._remove.run(vmId).changes > 0
  }
}

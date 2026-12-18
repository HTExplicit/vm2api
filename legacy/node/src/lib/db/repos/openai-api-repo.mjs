import { upsertTimestampedRow } from '../timestamped-row.mjs'
import { getDb, withTransaction } from '../database.mjs'
import { maybeDecrypt } from '../secure.mjs'
import { matchesApiKeyOwner } from '../../openai-api/key-state.mjs'

const JSON_FIELDS = new Set(['offer', 'benefit', 'destinations', 'delivery', 'grants', 'call_error'])
const MONEY_FIELDS = new Set(['balance', 'paid_balance', 'next_expiring_amount'])

function columns(...keys) {
  return Object.fromEntries(keys.map((key) => [key, JSON_FIELDS.has(key) ? key + '_json' : key]))
}

const ACCOUNT_FIELDS = columns(
  'vm_id',
  'organization_id',
  'key_id',
  'enabled',
  'claim_status',
  'ineligibility_reason',
  'operation_id',
  'destination_account_id',
  'offer',
  'offer_checked_at',
  'link_checked_at',
  'benefit',
  'destinations',
  'delivery',
  'setup_status',
  'last_error',
  'call_error',
)
const ORG_FIELDS = columns(
  'display_name',
  'project_id',
  'endpoint_id',
  'balance',
  'paid_balance',
  'grants',
  'next_expiring_amount',
  'next_expiring_at',
  'balance_checked_at',
  'balance_error',
)

// The field mapping is immutable within this module. Reuse it for every account row.
const accountColumns = Object.entries(ACCOUNT_FIELDS)

function encode(key, value) {
  if (key === 'enabled') return value ? 1 : 0
  if (JSON_FIELDS.has(key)) return value == null ? null : JSON.stringify(value)
  if (MONEY_FIELDS.has(key)) return value == null ? null : String(value)
  return value
}

function orgRow(row) {
  if (!row) return null
  const { grants_json, ...value } = row
  return { ...value, grants: grants_json == null ? [] : JSON.parse(grants_json) }
}

function keyRow(row) {
  return row ? { ...row, api_key: maybeDecrypt(row.api_key), disabled: !!row.disabled } : null
}

function accountRow(row) {
  if (!row) return null
  const value = { account_id: row.account_id, created_at: row.created_at, updated_at: row.updated_at }
  for (const [key, column] of accountColumns) {
    if (key === 'enabled') value[key] = !!row[column]
    else if (JSON_FIELDS.has(key)) value[key] = row[column] == null ? null : JSON.parse(row[column])
    else value[key] = row[column]
  }
  return value
}

/** Account credentials are stored once; organization balance/project state is shared. */
export class OpenaiApiRepo {
  constructor(db = getDb()) {
    this.rebind(db)
  }

  rebind(db) {
    this.db = db
    this._getAccount = db.prepare('SELECT * FROM openai_api_accounts WHERE account_id = ?')
    this._getOrg = db.prepare('SELECT * FROM openai_api_orgs WHERE organization_id = ?')
    this._listAccounts = db.prepare('SELECT * FROM openai_api_accounts ORDER BY created_at, account_id')
    this._listOrgs = db.prepare('SELECT * FROM openai_api_orgs ORDER BY created_at, organization_id')
    this._getKey = db.prepare('SELECT * FROM api_endpoint_keys WHERE id = ?')
    return this
  }

  getAccount(accountId) {
    return accountRow(this._getAccount.get(accountId))
  }

  upsertAccount(accountId, patch = {}) {
    this.upsert('openai_api_accounts', 'account_id', accountId, ACCOUNT_FIELDS, patch)
    return this.getAccount(accountId)
  }

  getOrg(organizationId) {
    return orgRow(this._getOrg.get(organizationId))
  }

  upsertOrg(organizationId, patch = {}) {
    this.upsert('openai_api_orgs', 'organization_id', organizationId, ORG_FIELDS, patch)
    return this.getOrg(organizationId)
  }

  listAccounts() {
    return this._listAccounts.all().map(accountRow)
  }

  // Only scheduling metadata crosses the synchronous bridge. Pending observations
  // are independent of the balance switch, including for disabled accounts.
  listRefreshCandidates(includeBalance) {
    return this.db
      .prepare(`
      SELECT a.account_id, a.vm_id, a.organization_id, a.key_id, a.enabled, a.setup_status,
             a.claim_status, a.operation_id, COALESCE(NULLIF(o.balance_checked_at, ''), o.updated_at) AS checked_at
      FROM openai_api_accounts a LEFT JOIN openai_api_orgs o ON o.organization_id = a.organization_id
      WHERE (a.claim_status = 'pending' AND a.operation_id <> '')
         OR (? = 1 AND a.enabled <> 0 AND a.key_id <> '' AND a.organization_id <> '' AND a.setup_status <> 'needs_login')
      ORDER BY a.created_at, a.account_id
    `)
      .all(includeBalance ? 1 : 0)
  }

  listOrgs() {
    return this._listOrgs.all().map(orgRow)
  }

  getKey(keyId) {
    if (!keyId) return null
    return keyRow(this._getKey.get(keyId))
  }

  listMetadata(slots, bindings) {
    const orgs = new Map()
    const orgIds = [...new Set(bindings.map((b) => b?.record?.organization_id).filter(Boolean))]
    if (orgIds.length) {
      const placeholders = orgIds.map(() => '?').join(',')
      const rows = this.db
        .prepare(`SELECT * FROM openai_api_orgs WHERE organization_id IN (${placeholders})`)
        .all(...orgIds)
      for (const row of rows) orgs.set(row.organization_id, row)
    }

    // Match all three identity fields before reading related endpoint flags or billing data.
    const wanted = bindings.flatMap((b, i) => (b?.record?.key_id ? [[b.record.key_id, slots[i].id, b.accountId]] : []))
    const selected = new Map()
    if (wanted.length) {
      const values = wanted.map(() => '(?,?,?)').join(',')
      const rows = this.db
        .prepare(`WITH wanted(key_id, slot_id, account_id) AS (VALUES ${values})
        SELECT k.id, k.source_vm_id, k.source_account_id, k.api_key, k.disabled, k.cooldown_until, k.endpoint_id,
          e.id AS found_endpoint, e.disabled AS endpoint_disabled, e.disable_cooling,
          p.account_id AS billing_owner, p.billing_session_enc
        FROM api_endpoint_keys k JOIN wanted w
          ON k.id = w.key_id AND k.source_vm_id = w.slot_id AND k.source_account_id = w.account_id
        LEFT JOIN api_endpoints e ON e.id = k.endpoint_id
        LEFT JOIN slot_browser_profiles p ON p.vm_id = w.slot_id`)
        .all(...wanted.flat())
      for (const {
        found_endpoint,
        endpoint_disabled,
        disable_cooling,
        billing_owner,
        billing_session_enc,
        ...key
      } of rows) {
        selected.set(key.id, {
          key: keyRow(key),
          readEndpoint: () =>
            found_endpoint == null ? null : { disabled: !!endpoint_disabled, disable_cooling: !!disable_cooling },
          readBilling: () => ({
            account_id: billing_owner,
            billing_session: billing_session_enc == null ? null : JSON.parse(maybeDecrypt(billing_session_enc)),
          }),
        })
      }
    }
    return bindings.map((context, i) => {
      const entry = selected.get(context?.record?.key_id)
      // Another requested slot can select the same key ID.
      const owned = matchesApiKeyOwner(entry?.key, slots[i].id, context?.accountId) ? entry : null
      return {
        details: { context, org: orgRow(orgs.get(context?.record?.organization_id)), key: owned?.key },
        readEndpoint: owned?.readEndpoint,
        readBilling: owned?.readBilling,
      }
    })
  }

  /** Detach one local credential, keeping the account's claim and organization history. */
  detachKey(accountId, keyId) {
    return withTransaction(this.db, () => {
      const key = this.getKey(keyId)
      this.upsertAccount(accountId, {
        key_id: '',
        enabled: false,
        setup_status: 'idle',
        last_error: null,
        call_error: null,
      })
      if (!key) return { keys: 0, endpoints: 0 }
      const keys = this.db.prepare('DELETE FROM api_endpoint_keys WHERE id = ?').run(key.id).changes
      let endpoints = 0
      if (!this.db.prepare('SELECT 1 FROM api_endpoint_keys WHERE endpoint_id = ? LIMIT 1').get(key.endpoint_id)) {
        this.db.prepare('DELETE FROM api_endpoint_models WHERE endpoint_id = ?').run(key.endpoint_id)
        endpoints = this.db.prepare('DELETE FROM api_endpoints WHERE id = ?').run(key.endpoint_id).changes
        this.db.prepare("UPDATE openai_api_orgs SET endpoint_id = '' WHERE endpoint_id = ?").run(key.endpoint_id)
      }
      return { keys, endpoints }
    })
  }

  /** Remove only this slot's live API material. Claim receipts and shared
   * organization balances remain available for future account synchronization. */
  cleanupForVm(vmId) {
    if (!vmId) throw new Error('vm_id is required')
    return withTransaction(this.db, () => {
      const keys = this.db.prepare('SELECT id, endpoint_id FROM api_endpoint_keys WHERE source_vm_id = ?').all(vmId)
      const stamp = new Date().toISOString()
      const detachKey = this.db.prepare(
        "UPDATE openai_api_accounts SET key_id = '', enabled = 0, setup_status = 'idle', call_error_json = NULL, updated_at = ? WHERE key_id = ?",
      )
      const deleteKey = this.db.prepare('DELETE FROM api_endpoint_keys WHERE id = ?')
      for (const key of keys) {
        detachKey.run(stamp, key.id)
        deleteKey.run(key.id)
      }
      const accounts = this.db
        .prepare(`UPDATE openai_api_accounts SET vm_id = '', key_id = '', enabled = 0,
          setup_status = 'idle', last_error = NULL, call_error_json = NULL,
          updated_at = ? WHERE vm_id = ?`)
        .run(stamp, vmId).changes
      let endpoints = 0
      for (const endpointId of new Set(keys.map((key) => key.endpoint_id))) {
        if (this.db.prepare('SELECT 1 FROM api_endpoint_keys WHERE endpoint_id = ? LIMIT 1').get(endpointId)) continue
        this.db.prepare('DELETE FROM api_endpoint_models WHERE endpoint_id = ?').run(endpointId)
        endpoints += this.db.prepare('DELETE FROM api_endpoints WHERE id = ?').run(endpointId).changes
        this.db
          .prepare("UPDATE openai_api_orgs SET endpoint_id = '', updated_at = ? WHERE endpoint_id = ?")
          .run(stamp, endpointId)
      }
      return { accounts, keys: keys.length, endpoints }
    })
  }

  upsert(table, idColumn, id, fields, patch) {
    if (!id) throw new Error(`${idColumn} is required`)
    const entries = Object.keys(fields)
      .filter((key) => Object.hasOwn(patch, key) && patch[key] !== undefined)
      .map((key) => [fields[key], encode(key, patch[key])])
    upsertTimestampedRow(this.db, table, idColumn, id, entries)
  }
}

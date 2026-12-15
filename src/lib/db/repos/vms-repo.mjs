/**
 * vms repository — VM records + OAuth credential mirror.
 *
 * The `vms/*.json` files remain the runtime metadata surface.
 * Live OAuth secrets stay in the slot worker credentials.json.
 * This table mirrors identity / expiry / presence flags only.
 */

import { getDb } from '../database.mjs'
import { notifyPrimaryTablesMutated, resolveRepoPgPool } from '../pg/repo-helper.mjs'
import { SettingsRepo } from './settings-repo.mjs'
import { maybeEncrypt, maybeDecrypt, encryptionEnabled } from '../secure.mjs'
import { hasAccessPresence, hasRefreshPresence, stripCredentialSecrets } from '../../oauth/oauth-credentials.mjs'
import { normalizeOwnerId, vmOriginOf } from '../../admin/resource-owner.mjs'
import { isCodexVm } from '../../vm/vm-kind.mjs'

const ACTIVE_VM_KEY = 'active_vm'
const LIVE_VM_COLUMNS = `id, name, status, schedulable, email, account_uuid, org_uuid,
  oauth_expires_at, oauth_source, proxy_id, claude_code_version, timezone, locale,
  owner_user_id, origin, vm_json, encrypted, file_mtime_ms, synced_at, created_at, updated_at,
  prompt_mask_override`

const CODEX_SECRET_KEYS = new Set([
  'access_token',
  'refresh_token',
  'id_token',
  'accessToken',
  'refreshToken',
  'idToken',
  'OPENAI_API_KEY',
  'openai_api_key',
  'api_key',
  'apiKey',
])
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_SANITIZE_DEPTH = 16

function nonEmptySecret(val) {
  return typeof val === 'string' && val.trim().length > 0
}

function sanitizeCodexNode(val, flags, active, depth) {
  if (depth > MAX_SANITIZE_DEPTH) return null
  if (val == null || typeof val !== 'object') return val
  if (active.has(val)) return null
  active.add(val)
  try {
    if (Array.isArray(val)) {
      return val.map((item) => sanitizeCodexNode(item, flags, active, depth + 1))
    }
    const out = {}
    for (const [k, v] of Object.entries(val)) {
      if (PROTOTYPE_KEYS.has(k)) continue
      if (k === 'access_token' || k === 'accessToken') {
        if (nonEmptySecret(v)) flags.hasAccess = true
        continue
      }
      if (k === 'refresh_token' || k === 'refreshToken') {
        if (nonEmptySecret(v)) flags.hasRefresh = true
        continue
      }
      if (CODEX_SECRET_KEYS.has(k)) continue
      out[k] = sanitizeCodexNode(v, flags, active, depth + 1)
    }
    return out
  } finally {
    active.delete(val)
  }
}

function stripCodexSecrets(codex) {
  if (!codex || typeof codex !== 'object' || Array.isArray(codex)) return codex
  const flags = {
    hasAccess: Boolean(codex.has_access),
    hasRefresh: Boolean(codex.has_refresh),
  }
  const sanitized = sanitizeCodexNode(codex, flags, new Set(), 0)
  return {
    ...sanitized,
    has_access: flags.hasAccess,
    has_refresh: flags.hasRefresh,
  }
}

/**
 * SSOT safe column/blob builder for `vms` table mirror (used by both `VmsRepo`
 * and async `vm-db-sync.mjs`). Never persists raw OAuth tokens into DB columns.
 */
export function buildSafeVmRowParams(vm, mtimeMs = null, now = new Date().toISOString()) {
  const c = vm.claude || {}
  const safeClaude = stripCredentialSecrets({
    ...c,
    has_access: hasAccessPresence(c),
    has_refresh: hasRefreshPresence(c),
  })
  const codex = isCodexVm(vm)
  const safeCodex = vm.codex && typeof vm.codex === 'object' ? stripCodexSecrets(vm.codex) : vm.codex
  const safeVm = stripCredentialSecrets({
    ...vm,
    claude: safeClaude,
    ...(safeCodex !== undefined ? { codex: safeCodex } : {}),
  })
  for (const k of CODEX_SECRET_KEYS) {
    delete safeVm[k]
  }
  const enc = encryptionEnabled()
  const email = codex ? safeCodex?.email || vm.email || null : (safeClaude.email ?? null)
  const accountUuid = codex ? null : (safeClaude.account_uuid ?? null)
  const orgUuid = codex ? safeCodex?.chatgpt_account_id || null : (safeClaude.org_uuid ?? null)
  const expiresRaw = codex ? (safeCodex?.expires_at ?? vm.expires_at) : c.expires_at
  const oauthSource = codex ? 'codex-credentials' : (safeClaude.source ?? null)
  return {
    id: String(vm.id),
    name: vm.name ?? null,
    status: vm.status ?? null,
    schedulable: vm.schedulable === false ? 0 : 1,
    email,
    account_uuid: accountUuid,
    org_uuid: orgUuid,
    oauth_expires_at: expiresRaw != null && expiresRaw !== '' ? String(expiresRaw) : null,
    oauth_source: oauthSource,
    proxy_id: vm.proxy?.id ?? null,
    claude_code_version: vm.claude_code_version ?? null,
    timezone: vm.timezone ?? null,
    locale: vm.locale ?? null,
    owner_user_id: normalizeOwnerId(vm.owner_user_id),
    origin: vmOriginOf(vm),
    vm_json: enc ? maybeEncrypt(JSON.stringify(safeVm)) : JSON.stringify(safeVm),
    encrypted: enc ? 1 : 0,
    file_mtime_ms: mtimeMs != null ? Math.floor(mtimeMs) : null,
    synced_at: now,
    created_at: vm.created_at ?? now,
    updated_at: now,
    prompt_mask_override: vm.prompt_mask_override ? String(vm.prompt_mask_override).trim().toLowerCase() : null,
  }
}

// A single column order for synchronous, asynchronous and batched writes.
// Creation time belongs to the first successful insert.
const columns = LIVE_VM_COLUMNS.split(/,\s*/)
const insert = `INSERT INTO vms (${LIVE_VM_COLUMNS})`
const updates = columns.filter((key) => key !== 'id' && key !== 'created_at').map((key) => `${key} = EXCLUDED.${key}`)
const conflict = `ON CONFLICT (id) DO UPDATE SET ${updates.join(', ')}`
const one = `${insert} VALUES (${columns.map(() => '?').join(', ')}) ${conflict}`
const types = { schedulable: 'integer', encrypted: 'integer', file_mtime_ms: 'bigint' }
const arrays = columns.map((key, i) => `$${i + 1}::${types[key] || 'text'}[]`)
const batch = `${insert} SELECT * FROM UNNEST(${arrays.join(', ')}) ${conflict}`

// A watch event is advisory. Check freshness while holding PostgreSQL's row
// lock, so a newer committed row cannot be overwritten by an older observation.
const watchBatch = batch + ' WHERE COALESCE(vms.file_mtime_ms, 0) < EXCLUDED.file_mtime_ms'

export function vmMirrorBatch(entries, now = new Date().toISOString(), onlyNewer = false) {
  const rows = entries.map(({ vm, mtimeMs }) => buildSafeVmRowParams(vm, mtimeMs, now))
  return { sql: onlyNewer ? watchBatch : batch, params: columns.map((key) => rows.map((row) => row[key])) }
}

const pgOne = `${insert} VALUES (${columns.map((_, i) => '$' + (i + 1)).join(', ')}) ${conflict} RETURNING ${LIVE_VM_COLUMNS}`

// A caller that owns a transaction can publish its cache notification after COMMIT.
export function upsertPgVmMirror(client, vm, mtimeMs, now) {
  const row = buildSafeVmRowParams(vm, mtimeMs, now)
  return client.query(
    pgOne,
    columns.map((key) => row[key]),
  )
}

export class VmsRepo {
  constructor(db = getDb(), { pgPool = null } = {}) {
    this.db = db
    this._pgPool = pgPool || null
    this.settings = new SettingsRepo(db, { pgPool })
    this._get = db.prepare(`SELECT ${LIVE_VM_COLUMNS} FROM vms WHERE id = ?`)
    this._list = db.prepare(`SELECT ${LIVE_VM_COLUMNS} FROM vms ORDER BY id`)
    this._remove = db.prepare('DELETE FROM vms WHERE id = ?')
    this._upsert = db.prepare(one)
  }

  _resolvePgPool() {
    return resolveRepoPgPool(this.db, this._pgPool)
  }

  /** Mirror a parsed vm.json object into the table. */
  upsertFromVmJson(vm, { mtimeMs = null, returning = true } = {}) {
    if (!vm?.id) return null
    const p = buildSafeVmRowParams(vm, mtimeMs, new Date().toISOString())
    this._upsert.run(...columns.map((key) => p[key]))
    return returning ? this.get(vm.id) : null
  }

  async upsertFromVmJsonAsync(vm, { mtimeMs = null } = {}) {
    if (!vm?.id) return null
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.upsertFromVmJson(vm, { mtimeMs })
    const res = await upsertPgVmMirror(pgPool, vm, mtimeMs)
    notifyPrimaryTablesMutated(this.db, ['vms'])
    return this._decode(res?.rows?.[0] || null)
  }

  /** Returns decoded VM mirror metadata + parsed vm.json (token columns are never read or persisted). */
  get(id) {
    return this._decode(this._get.get(id))
  }

  async getAsync(id) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.get(id)
    const res = await pgPool.query(`SELECT ${LIVE_VM_COLUMNS} FROM vms WHERE id = $1`, [id])
    return this._decode(res?.rows?.[0] || null)
  }

  list() {
    return this._list.all().map((r) => this._decode(r))
  }

  /** Recovery needs a document only for IDs absent from the file inventory. */
  missingFiles(seen) {
    return this.db
      .prepare('SELECT id, vm_json FROM vms WHERE id NOT IN (SELECT value FROM json_each(?)) ORDER BY id')
      .all(JSON.stringify([...seen]))
      .map((row) => this._decode(row))
  }

  async listAsync() {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.list()
    const res = await pgPool.query(`SELECT ${LIVE_VM_COLUMNS} FROM vms ORDER BY id`)
    return (res?.rows || []).map((r) => this._decode(r))
  }

  ids() {
    return this.db
      .prepare('SELECT id FROM vms ORDER BY id')
      .all()
      .map((r) => r.id)
  }

  async idsAsync() {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.ids()
    const res = await pgPool.query('SELECT id FROM vms ORDER BY id')
    return (res?.rows || []).map((r) => r.id)
  }

  remove(id) {
    return this._remove.run(id).changes > 0
  }

  async removeAsync(id) {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.remove(id)
    const res = await pgPool.query('DELETE FROM vms WHERE id = $1', [id])
    const removed = (res?.rowCount || 0) > 0
    if (removed) notifyPrimaryTablesMutated(this.db, ['vms'])
    return removed
  }

  count() {
    return this.db.prepare('SELECT COUNT(*) c FROM vms').get().c
  }

  async countAsync() {
    const pgPool = this._resolvePgPool()
    if (!pgPool) return this.count()
    const res = await pgPool.query('SELECT COUNT(*)::int AS c FROM vms')
    return Number(res?.rows?.[0]?.c || 0)
  }

  getActiveVmId() {
    return this.settings.get(ACTIVE_VM_KEY, null)
  }

  async getActiveVmIdAsync() {
    return this.settings.getAsync(ACTIVE_VM_KEY, null)
  }

  setActiveVmId(id) {
    this.settings.set(ACTIVE_VM_KEY, id)
  }

  async setActiveVmIdAsync(id) {
    await this.settings.setAsync(ACTIVE_VM_KEY, id)
  }

  clearActiveVmId() {
    this.settings.remove(ACTIVE_VM_KEY)
  }

  async clearActiveVmIdAsync() {
    await this.settings.removeAsync(ACTIVE_VM_KEY)
  }

  _decode(row) {
    if (!row) return null
    let vm = null
    try {
      vm = JSON.parse(maybeDecrypt(row.vm_json))
    } catch {
      vm = null
    }
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      schedulable: !!row.schedulable,
      email: row.email,
      account_uuid: row.account_uuid,
      org_uuid: row.org_uuid,
      // Compatibility shape: legacy token columns remain NULL in schema and are never read/decrypted.
      access_token: null,
      refresh_token: null,
      session_key: null,
      oauth_expires_at: row.oauth_expires_at,
      oauth_source: row.oauth_source,
      proxy_id: row.proxy_id,
      claude_code_version: row.claude_code_version,
      timezone: row.timezone,
      locale: row.locale,
      owner_user_id: row.owner_user_id ?? null,
      origin: row.origin ?? null,
      encrypted: !!row.encrypted,
      file_mtime_ms: row.file_mtime_ms,
      synced_at: row.synced_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
      prompt_mask_override: row.prompt_mask_override ?? vm?.prompt_mask_override ?? null,
      vm,
    }
  }
}

import { createHash } from 'node:crypto'
import path from 'node:path'
import { readCodexAccounts } from '../vm/codex-slot.mjs'
import { atomicWriteJson, readJsonCached } from '../vm/vm-file.mjs'
import { getVm } from '../vm/vm-registry.mjs'
import { isLocalEgressProxy } from '../vm/egress.mjs'
import { hostProxyUrlForVm } from '../vm/slot-host.mjs'
import { fetchChatgptModelCatalog } from './codex-models.mjs'
import { persistentCapability, persistentCatalogEntry } from './codex-persistent.mjs'

const pending = new Map()
const TTL = 10 * 60_000
const file = (root, id) => path.join(root, 'vms', id, 'codex-persistent.json')

// Bind the cache to the exact primary credential. Never persist a token or use the
// merged global policy as evidence for another account.
function fingerprint(token) {
  return token ? createHash('sha256').update(token).digest('hex') : null
}

export function saveNativePersistentCatalog(root, id, token, rows) {
  const binding = fingerprint(token)
  if (!binding || binding !== fingerprint(readCodexAccounts(root, id)[0]?.access_token)) return null
  // Keep speed metadata for ordinary turns too. Older snapshots are refreshed on first use.
  const models = []
  for (const { id, catalog } of rows) {
    if (!catalog) continue
    const visible = catalog.visibility === 'list'
    if (catalog.supported_reasoning_levels?.includes('persistent')) {
      models.push({ id, visible, catalog })
    } else {
      const { supported_in_api, supports_reasoning_effort_updates, supported_reasoning_levels, service_tiers } = catalog
      models.push({ id, visible, catalog: { supported_in_api, supports_reasoning_effort_updates, supported_reasoning_levels, service_tiers } })
    }
  }
  const snapshot = { binding, models, fetched_at: Date.now(), speed_checked: true }
  atomicWriteJson(file(root, id), snapshot, { mode: 0o600 })
  return models
}

export function nativePersistentModels(root, id, fresh = false, speed = false) {
  try {
    const cache = readJsonCached(file(root, id))
    if (speed && !cache?.speed_checked) return null
    if (!cache?.binding || !Array.isArray(cache.models) || (fresh && !(cache.fetched_at + TTL > Date.now()))) return null
    return cache.binding === fingerprint(readCodexAccounts(root, id)[0]?.access_token) ? cache.models : null
  } catch {
    return null
  }
}

async function loadNative(root, id, configuredCatalogVersion, speed) {
  const cached = nativePersistentModels(root, id, true, speed)
  if (cached) return cached
  const key = file(root, id)
  if (!pending.has(key)) {
    const refresh = async () => {
      const vm = getVm(root, id)
      const account = readCodexAccounts(root, id)[0]
      if (!vm || !account?.access_token) return
      const result = await fetchChatgptModelCatalog({
        accessToken: account.access_token, accountId: account.chatgpt_account_id,
        proxyUrl: hostProxyUrlForVm(vm), direct: isLocalEgressProxy(vm.proxy),
        configuredCatalogVersion, catalogVersionCachePath: path.join(root, 'data', 'codex-catalog-client.json'),
      })
      if (result.ok) saveNativePersistentCatalog(root, id, account.access_token, result.models)
    }
    pending.set(key, refresh().finally(() => pending.delete(key)))
  }
  await pending.get(key).catch(() => {})
  return nativePersistentModels(root, id, speed, speed)
}

// Upgrade pre-Persistent SIWC snapshots once. The normal ten-minute refresh owns
// subsequent changes. Keep these overlays scoped to the current catalog/request.
export async function withPersistentCatalogs(slots, root, siwc, configuredVersion, speed = false) {
  return Promise.all(slots.map(async (slot) => {
    const binding = slot.codex_siwc
    if (!binding?.enabled) {
      const models = await loadNative(root, slot.id, configuredVersion, speed)
      return { ...slot, nativePersistentModels: models }
    }
    const legacy = !binding.models || (speed && binding.models_fetched_at == null &&
      binding.models.some((row) => !row.catalog?.service_tiers)) || binding.models.some((row) =>
      row.catalog?.supported_reasoning_levels?.includes('persistent') &&
      !row.catalog.model_messages && !row.persistent_checked)
    if (!legacy) return slot
    try {
      await siwc.refreshModels(slot.id)
      const live = siwc.view(slot.id)
      if (live?.enabled && live.bound !== false && live.models) return { ...slot, codex_siwc: live }
    } catch { /* A missing capability must not fail the whole model list. */ }
    return { ...slot, persistentUnknown: true }
  }))
}

// Callers already restrict model, tier, key, owner and pool. Count each
// account/workspace once. A replay may only use its original capability group.
export function persistentGroup(slots, model, indexes, requiredId) {
  const groups = new Map()
  for (const slot of slots) {
    const meta = slotPersistentCatalog(slot, model, indexes)
    if (!meta) continue
    const capability = persistentCapability(meta)
    if (requiredId && capability.id !== requiredId) continue
    if (!groups.has(capability.id)) {
      groups.set(capability.id, { ...capability, meta, slots: [], accounts: new Set() })
    }
    const group = groups.get(capability.id)
    group.slots.push(slot)
    group.accounts.add(slot.email || slot.org_uuid
      ? JSON.stringify([slot.email?.trim().toLowerCase(), slot.org_uuid])
      : slot.id)
  }
  return [...groups.values()].sort((a, b) =>
    b.accounts.size - a.accounts.size || Number(b.clock) - Number(a.clock) || a.id.localeCompare(b.id),
  )[0]
}

export function slotPersistentCatalog(slot, model, indexes) {
  const binding = slot.codex_siwc
  if (slot.persistentUnknown || (binding?.enabled && binding.bound === false)) return null
  return persistentCatalogEntry(binding?.enabled ? binding.models : slot.nativePersistentModels, model, indexes)
}

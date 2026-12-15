import { hasBoundExit, isLocalEgressProxy, localEgressNodeId } from '../vm/egress.mjs'
import { indexClusterNodes, nodeNameOf } from '../vm/local-proxy-nodes.mjs'
import { firstMatchLookup } from '../core/first-match.mjs'

export function isAccountApiKey(key) {
  return !!(key?.source_account_id || key?.source_vm_id)
}

export function hasAccountApiKeys(endpoint) {
  return (endpoint?.api_key_entries || []).some(isAccountApiKey)
}

/** Management projections must not remove the runtime's account keys. */
export function ordinaryEndpointView(endpoint) {
  if (!endpoint) return null
  const keys = endpoint.api_key_entries || []
  const ordinary = keys.filter((key) => !isAccountApiKey(key))
  if (keys.length && !ordinary.length) return null
  return { ...endpoint, api_key_entries: ordinary }
}

export function accountApiManagedError(code = 'account_api_key_managed') {
  return Object.assign(new Error('账号托管 API key 请在 OpenAi_api 页面管理'), { code, status: 400 })
}

export function requireAccountIdentity(value) {
  const accountId = String(value || '').trim()
  if (!accountId)
    throw Object.assign(new Error('请提供当前账号身份'), { code: 'account_identity_required', status: 400 })
  return accountId
}

function accountProxyView(vm, proxyPool, findProxy, nodes) {
  const bound = vm.proxy
  const registered = bound && findProxy(bound.id)
  const usePool = bound?.id && registered && typeof proxyPool?.publicProxy === 'function'
  const view = usePool ? proxyPool.publicProxy(registered, undefined, { addressOnly: true }) : bound
  const available = hasBoundExit(bound) || hasBoundExit(view)
  const label = String((usePool && view?.label) || (!registered && (bound?.label || bound?.name)) || '').trim() || null
  let host = typeof view?.host === 'string' && view.host ? view.host : null
  let port = typeof view?.port === 'number' || typeof view?.port === 'string' ? view.port : null
  if (!host && bound?.url) {
    try {
      const address = new URL(bound.url)
      host = address.hostname
      port = address.port ? Number(address.port) : null
    } catch {}
  }
  const local = isLocalEgressProxy(view) || isLocalEgressProxy(bound)
  const address = host
    ? `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}${port == null ? '' : `:${port}`}`
    : null
  const nodeName = local ? nodeNameOf(nodes, String(vm.node_id || localEgressNodeId(bound?.id) || '').trim()) : null
  const name = local
    ? nodeName
      ? `${nodeName}local代理`
      : '当前VPS local代理'
    : label || address || (available ? '地址未知' : '未绑定')
  return {
    id: view?.id || null,
    name,
    label,
    host,
    port,
    scheme: local ? 'local' : view?.scheme || 'socks5',
    kind: local ? 'local' : view?.kind || (!usePool && bound?.scheme) || 'socks5',
    ...(local ? { node_name: nodeName } : {}),
    available,
  }
}

const EMPTY_ACCOUNT_USAGE = { today_requests: 0, today_cost: 0, last_used_at: null, unpriced_requests: 0 }

function* individualViews(vms, manager) {
  const view = manager?.createListView?.() || ((vm) => manager?.view(vm))
  for (const vm of vms) yield [vm, view(vm)]
}

export function buildOpenaiApiKeyList(vms, manager, usageRepo, timezone, proxyOptions = {}) {
  const items = []
  const pool = proxyOptions.proxyPool
  const findProxy = firstMatchLookup(pool?.state?.proxies || [], (row) => [row.id])
  const nodes = indexClusterNodes(proxyOptions.nodes)
  const rows = manager?.listAccountViews?.(vms) || individualViews(vms, manager)
  for (const [vm, state] of rows) {
    if (!state?.account_id) continue
    if (!state.has_key && !state.pro_eligible && !['pending', 'claimed'].includes(state.claim_status)) continue
    items.push({
      ...state,
      vm_id: vm.id,
      email: state.email || '',
      slot_name: vm.name || vm.display_name || vm.id,
      key_id: state.has_key ? state.key_id : null,
      endpoint_id: state.has_key ? state.endpoint_id : null,
      call_status: state.has_key ? state.call_status : null,
      call_reason: state.has_key ? state.call_reason : null,
      call_error: state.has_key ? state.call_error : null,
      proxy: accountProxyView(vm, pool, findProxy, nodes),
      ...(usageRepo == null ? EMPTY_ACCOUNT_USAGE : null),
    })
  }
  if (usageRepo == null) return { items }
  const stats =
    usageRepo.accountApiUsage?.(
      items.map((item) => item.account_id),
      Date.now(),
      timezone,
    ) || null
  return { items: items.map((item) => ({ ...item, ...(stats?.get(item.account_id) || EMPTY_ACCOUNT_USAGE) })) }
}

const BATCH_ACTIONS = new Set(['enable', 'disable', 'refresh_balance', 'delete', 'resume'])

export async function runOpenaiApiKeyBatch(manager, { action, items } = {}) {
  if (!BATCH_ACTIONS.has(action) || !Array.isArray(items) || !items.length)
    throw Object.assign(new Error('请选择操作和账号'), { code: 'invalid_batch_operation', status: 400 })
  const results = []
  const refreshedOrgs = new Map()
  for (const item of items) {
    const vmId = String(item?.vm_id || '').trim()
    const identity = { vm_id: vmId, account_id: String(item?.account_id || '').trim() }
    try {
      const account_id = requireAccountIdentity(identity.account_id)
      const context = manager.boundKey(vmId, account_id)
      let result
      let status = 'done'
      if (action === 'enable' || action === 'disable')
        result = await manager.setEnabled(vmId, action === 'enable', { account_id })
      else if (action === 'delete') result = await manager.removeKey(vmId, { account_id })
      else if (action === 'resume') result = await manager.resume(vmId, { account_id })
      else {
        const org = context.record?.organization_id
        if (org && refreshedOrgs.has(org)) {
          status = refreshedOrgs.get(org)
          result = manager.view(context.vm)
        } else {
          result = await manager.refresh(vmId)
          status = manager.jobs.has(vmId) ? 'queued' : 'done'
          if (org) refreshedOrgs.set(org, status)
        }
      }
      results.push({ ...identity, status, item: result })
    } catch (error) {
      results.push({
        ...identity,
        status: 'error',
        error: { code: error.code || 'openai_api_failed', message: error.message },
      })
    }
  }
  return { results }
}

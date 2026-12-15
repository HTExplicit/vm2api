import type { Vm } from '@/types/panel-vm'
import { isCodexVm } from '@/lib/vm-kind'
import { openaiApiAccountChoices } from './key-account-choices'
import type { KeyGroupType, KeyLimitsDraft } from './key-payload'

export function vmsInGroup(
  vms: Vm[],
  group: KeyGroupType,
  retainedIds?: string[],
  selectedIds?: string[]
): Vm[] {
  if (group === 'openai_apikey')
    return openaiApiAccountChoices(vms, retainedIds, selectedIds)
  if (group === 'openai') return vms.filter((vm) => isCodexVm(vm))
  if (group === 'anthropic') return vms.filter((vm) => !isCodexVm(vm))
  return []
}

/** Derive the visible selection without resetting other fields during a refetch. */
type KeyScope = Pick<
  KeyLimitsDraft,
  | 'pool_binding_mode'
  | 'default_pool_id'
  | 'vm_pool_id'
  | 'allowed_pool_ids'
  | 'permission_tier'
  | 'owner_id'
  | 'group_type'
  | 'category'
  | 'allowed_vms'
>

export function vmSelectionMode(draft: KeyScope) {
  if (draft.pool_binding_mode === 'strict_pool') return 'none'
  if (draft.group_type === 'openai_apikey') return 'required'
  if (draft.group_type !== 'anthropic' && draft.group_type !== 'openai')
    return 'none'
  if (draft.category === 'all') return 'optional'
  if (draft.category !== 'oauth') return 'none'
  if (
    String(draft.default_pool_id ?? draft.vm_pool_id ?? '').trim() ||
    draft.allowed_pool_ids?.some((id) => id.trim())
  )
    return 'optional'
  return draft.permission_tier === 'tenant' &&
    String(draft.owner_id || '').trim()
    ? 'optional'
    : 'required'
}

// A repeated inventory ID is eligible if any of its rows is eligible. Keep
// the request order and stop once a later row cannot change any answer.
export function matchSelectedVms(
  ids: string[],
  rows: Vm[],
  accepts?: (vm: Vm) => boolean
) {
  const matches = new Map<string, 'missing' | 'ineligible' | 'eligible'>()
  for (const id of ids) matches.set(id, 'missing')
  let pending = matches.size
  if (!pending) return matches
  for (const vm of rows) {
    const id = vm.id
    const state = matches.get(id)
    if (state === undefined || state === 'eligible') continue
    const eligible = !accepts || accepts(vm)
    matches.set(id, eligible ? 'eligible' : 'ineligible')
    if (eligible && --pending === 0) break
  }
  return matches
}

export function visibleVmSelection(
  ids: string[],
  mode: ReturnType<typeof vmSelectionMode>,
  ready: boolean,
  rows: Vm[]
) {
  if (!ready || mode === 'none')
    return { ids, removed: [], blocked: mode === 'required' }
  const matches = matchSelectedVms(ids, rows)
  const kept = [...matches.keys()].filter(
    (id) => matches.get(id) === 'eligible'
  )
  const removed = ids.filter((id) => matches.get(id) === 'missing')
  return { ids: kept, removed, blocked: mode === 'required' && !kept.length }
}

export function keyVmSelection<D extends KeyScope>(
  draft: D,
  vms: Vm[],
  ready: boolean,
  retainedIds?: string[],
  listed?: Vm[]
) {
  const mode = vmSelectionMode(draft)
  const rows =
    ready && mode !== 'none' && draft.allowed_vms.length
      ? (listed ??
        vmsInGroup(vms, draft.group_type, retainedIds, draft.allowed_vms))
      : []
  const { ids, removed, blocked } = visibleVmSelection(
    draft.allowed_vms,
    mode,
    ready,
    rows
  )
  return {
    draft: ids === draft.allowed_vms ? draft : { ...draft, allowed_vms: ids },
    removed,
    blocked,
  }
}

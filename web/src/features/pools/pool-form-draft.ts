import type { SchedulerPool, SchedulerPoolDraft } from '@/types/panel-pools'
import { reconcileDraft } from '@/lib/reconcile-draft'
import {
  buildPoolPayload,
  createDefaultPoolDraft,
  defaultSessionQueueTimeoutMs,
  poolToDraft,
} from './pool-rules'

type PoolFormDraft = Omit<SchedulerPoolDraft, 'session_queue_timeout_ms'> & {
  // null follows the provider default. An empty input follows it on submission.
  session_queue_timeout_ms: number | '' | null
}

export function poolFormDraft(
  pool?: SchedulerPool | null,
  overrides?: Partial<SchedulerPoolDraft>
): PoolFormDraft {
  const draft = pool ? poolToDraft(pool) : createDefaultPoolDraft(overrides)
  const configured = pool
    ? pool.session_queue_timeout_ms
    : overrides?.session_queue_timeout_ms
  return {
    ...draft,
    session_queue_timeout_ms:
      configured == null ? null : draft.session_queue_timeout_ms,
  }
}

const promptFields = [
  'system_prompt_mode',
  'system_prompt_text',
  'system_prompt_preset',
  'client_system_policy',
] as const
const providerFields = [
  'provider_scope',
  'allow_cross_prompt_fallback',
  'prompt_mask_mode',
  ...promptFields,
] as const

export function reconcilePoolDraft(
  local: PoolFormDraft,
  previous: PoolFormDraft,
  incoming: PoolFormDraft
) {
  const changed = (key: keyof PoolFormDraft) =>
    local[key] !== previous[key] || incoming[key] !== previous[key]
  // A scope change can lock prompt mode and clear its text. Keep a locally
  // edited policy together across that transition. Other fields merge individually.
  const linked = changed('provider_scope')
    ? providerFields
    : changed('system_prompt_mode')
      ? promptFields
      : []
  return reconcileDraft(local, previous, incoming, linked)
}

export function poolFormPayload(draft: PoolFormDraft) {
  return buildPoolPayload({
    ...draft,
    session_queue_timeout_ms:
      Number(draft.session_queue_timeout_ms) ||
      defaultSessionQueueTimeoutMs(draft.provider_scope),
  })
}

/** Replay only explicit checkbox changes over the latest ordered membership. */
export function selectedPoolMembers(
  saved: readonly { node_type: string; node_id: string }[],
  edits: ReadonlyMap<string, boolean>
) {
  const keys = new Set(saved.map((m) => `${m.node_type}:${m.node_id}`))
  for (const [key, checked] of edits) {
    if (checked) keys.add(key)
    else keys.delete(key)
  }
  return keys
}

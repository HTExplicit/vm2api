// Only the completed hop knows which credential was used before a retry or account switch.
import { createHash } from 'node:crypto'
import { safeSlotAlias } from '../core/errors.mjs'

const overloadCodes = new Set(['server_is_overloaded', 'overloaded', 'overloaded_error', 'provider_overloaded'])
const limitCodes = new Set([
  'usage_limit_reached', 'subscription_sharing_usage_limit_exceeded', 'model_cooldown',
  'rate_limit_exceeded', 'rate_limit_error', 'insufficient_quota', 'credit_balance_exhausted',
])

export function codexLimitCode(fields) {
  for (const field of fields) {
    if (typeof field !== 'string') continue
    const code = field.trim().toLowerCase()
    if (limitCodes.has(code)) return code
  }
  return null
}

// Trust the provider's structured signal. A local pool error or a bare 503
// must not suppress normal transport, authentication or quota handling.
export function codexOverloadCode(status, ...fields) {
  if (![200, 429, 500, 502, 503, 529].includes(Number(status))) return null
  for (const field of fields) {
    if (typeof field !== 'string') continue
    const code = field.trim().toLowerCase()
    if (overloadCodes.has(code)) return code
  }
  return Number(status) === 529 ? 'provider_overloaded' : null
}

export function codexUpstreamOverload(result) {
  if (!result || result.ok || result.transportError || result.admissionBlocked || result.grantDead || result.cooldown ||
      result.terminalState === 'cancelled') return null
  const error = result.body?.error ?? result.body?.response?.error
  const fields = [result.upstreamError?.upstream_code, result.upstreamError?.code, error?.code, error?.type,
    result.error_code, result.body?.code, result.body?.error_type]
  if (codexLimitCode(fields) || ['slot_busy', 'runtime_queue_full', 'pool_overloaded', 'no_capacity'].includes(error?.code)) return null
  return codexOverloadCode(result.status, ...fields)
}

export function recordCodexOverloadAttempt(
  repo,
  result,
  { requestId, attemptNo, startedAt, ownerId, usageAccountId, slotId, slotLabel, model },
) {
  if (
    !repo ||
    !requestId ||
    !usageAccountId ||
    usageAccountId.startsWith('openai:tok:') ||
    result?.ok !== false ||
    result.transportError
  )
    return
  // A 429/503, a local cooldown, or an unknown send disposition is not evidence of upstream overload.
  const sent = result.upstreamSent ?? result.headers?.['x-kin-upstream-sent']
  if (String(sent) !== '1' || Number(result.status) === 499 || result.terminalState === 'cancelled') return
  const error = result.body?.error ?? result.body?.response?.error
  const code = result.upstreamError?.upstream_code ?? result.upstreamError?.code ?? error?.code ?? error?.type
  if (!overloadCodes.has(code)) return
  // Use the credential owner's namespace at dispatch, not the last slot or today's binding.
  // The resolved identity can include an email; never put its raw value into a notification.
  try {
    const account = createHash('sha256')
      .update(JSON.stringify(['openai', ownerId || null, usageAccountId]))
      .digest('hex')
    repo.record({
      requestId,
      attemptNo,
      vmId: slotId,
      accountId: account,
      model,
      startedAt: new Date(startedAt).toISOString(),
      completedAt: new Date().toISOString(),
      errorScope: 'codex_upstream_overload',
      errorCode: code,
      errorDetails: { slot_label: safeSlotAlias(slotLabel) || safeSlotAlias(slotId) },
      upstreamStatus: result.upstreamStatus ?? result.status,
      downstreamCommitted: result.committed === true,
      terminalState: result.committed ? 'incomplete' : 'failed',
    })
  } catch {
    // Observability must not interrupt inference or failover.
  }
}

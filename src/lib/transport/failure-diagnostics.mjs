const TERMINAL_EVENTS = new Set([
  'response.completed',
  'response.done',
  'response.failed',
  'response.incomplete',
  'message_stop',
])

/** Per-hop observations. They identify where an error was seen, not who caused it. */
export function createFailureDiagnostics(kernelRequestId) {
  let phase = 'connect'
  let lastEventType = null
  let lastEventAt = null
  let usageState = 'missing'
  return {
    connected() {
      phase = 'headers'
    },
    headers() {
      phase = 'first_event'
    },
    observe(event, at = Date.now()) {
      lastEventType = event.type || null
      lastEventAt = at
      const terminal = TERMINAL_EVENTS.has(event.type) || (event.type === 'message_delta' && event.delta?.stop_reason)
      phase = terminal ? 'finalize' : 'stream'
      if (event.usage || event.message?.usage || event.response?.usage) usageState = terminal ? 'final' : 'partial'
    },
    snapshot(committed) {
      return {
        kernelRequestId,
        phase,
        lastEventType,
        lastEventAgoMs: lastEventAt == null ? null : Math.max(0, Date.now() - lastEventAt),
        responseCommitted: committed,
        usageState,
      }
    },
  }
}

// A broken optional field must not prevent neighboring records from being
// displayed. The original text remains available in the stored row.
export function parseFailureDiagnostics(value) {
  if (value == null || value === '') return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

const isRecord = (input) => input !== null && typeof input === 'object' && !Array.isArray(input)

export function parseErrorDetails(value) {
  if (isRecord(value)) return value
  const parsed = parseFailureDiagnostics(value)
  return isRecord(parsed) ? parsed : null
}

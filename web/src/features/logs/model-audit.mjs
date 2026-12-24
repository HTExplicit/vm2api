const GEMINI_MODEL_PREFIX_RE = /^gemini-/i
const GEMINI_PAREN_EFFORT_RE = /\(([^()]+)\)$/
const GEMINI_TIER_SUFFIX_RE = /-(minimal|low|medium|high|xhigh|extra-high|max|ultra)$/i

export function normalizeGeminiTierToken(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^thinking_level_/, '')
  if (!s) return null
  if (s === 'none' || s === 'off' || s === 'disabled' || s === '0') return 'none'
  if (s === 'minimal' || s === 'min') return 'minimal'
  if (s === 'low') return 'low'
  if (s === 'medium' || s === 'med' || s === 'auto' || s === 'adaptive') return 'medium'
  if (s === 'high') return 'high'
  if (s === 'xhigh' || s === 'extra_high' || s === 'extra-high' || s === 'max' || s === 'ultra') return 'xhigh'
  if (/^\d+$/.test(s)) {
    const n = Number(s)
    if (n === 0) return 'none'
    if (n <= 1024) return 'minimal'
    if (n <= 4096) return 'low'
    if (n <= 12288) return 'medium'
    if (n <= 24576) return 'high'
    return 'xhigh'
  }
  return null
}

function parseGeminiModelForAudit(work) {
  if (!GEMINI_MODEL_PREFIX_RE.test(work)) return null
  let effort = null
  const paren = GEMINI_PAREN_EFFORT_RE.exec(work)
  if (paren && paren.index > 0) {
    const parsed = normalizeGeminiTierToken(paren[1])
    if (parsed) {
      effort = parsed
      work = work.slice(0, paren.index)
    }
  }
  work = work.replace(/-thinking$/i, '')
  const suffix = GEMINI_TIER_SUFFIX_RE.exec(work)
  if (suffix && suffix.index > 0) {
    if (!effort) effort = normalizeGeminiTierToken(suffix[1])
    work = work.slice(0, suffix.index)
  }
  work = work.replace(/-thinking$/i, '')
  return { base: work, effort }
}

// The legacy panel also accepts the underscore spelling in model suffixes.
// Keep that display alias out of the protocol's mismatch classification.
export function geminiAuditEffort(model) {
  const name = auditModelName(model).replace(/-extra_high(?=-thinking$|$)/, '-extra-high')
  return parseGeminiModelForAudit(name)?.effort ?? null
}

function auditModelName(value) {
  const path = String(value)
  let end = path.length
  while (end > 0 && path[end - 1] === '/') end--
  const name = path.slice(path.lastIndexOf('/', end - 1) + 1, end).trim()
  return name
    .replace(/\[1m\]$/i, '')
    .trimEnd()
    .toLowerCase()
}

/**
 * Tri-state model mismatch: null = upstream did not declare a model, 0 = match, 1 = mismatch.
 * Gemini models commonly carry a thinking-tier suffix (e.g. `gemini-4-neon-high`,
 * `gemini-4-neon(high)`, `gemini-2.5-pro-thinking`) while upstream `modelVersion`
 * echoes the bare base model (`gemini-4-neon`). Treat them as matching when the base
 * model matches and neither side contradicts the other's explicit tier.
 */
export function modelMismatch(requested, upstream) {
  if (!requested || !upstream) return null
  const normReq = auditModelName(requested)
  if (!normReq) return null
  if (requested === upstream) return 0
  const normUp = auditModelName(upstream)
  if (!normUp) return null
  if (normReq === normUp) return 0
  const reqGemini = parseGeminiModelForAudit(normReq)
  const upGemini = parseGeminiModelForAudit(normUp)
  if (reqGemini && upGemini && reqGemini.base === upGemini.base) {
    if (!reqGemini.effort || !upGemini.effort || reqGemini.effort === upGemini.effort) {
      return 0
    }
  }
  return 1
}

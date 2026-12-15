/**
 * Codex usage and rate-limit windows.
 *
 * extra keys (direct used %, never inverted):
 *   codex_5h_used_percent / codex_7d_used_percent
 *   codex_primary_* (7d fallback without minutes) / codex_secondary_* (5h fallback without minutes)
 * Normalization classifies windows by their actual positive `window_minutes`
 * (`300` -> `5h`, `1440` -> `24h`, `10080` -> `7d`, etc.) and ignores non-positive records.
 */
import { isDeepStrictEqual } from 'node:util'

function num(value) {
  if (value == null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function int(value) {
  const n = num(value)
  return n == null ? null : Math.trunc(n)
}

/**
 * Live `x-codex-*` rate-limit headers -> extra keys.
 *
 * The ChatGPT Codex backend stamps the metered windows on every Responses
 * reply (the 429 included). `-reset-at` is absolute unix seconds; older
 * builds only send the relative `-reset-after-seconds`, so both are read and
 * the absolute form wins. Window lengths are never assumed: `window_minutes`
 * decides which side is the 5h and which is the 7d window.
 */
export function extraFromCodexHeaders(headers = {}, now = Date.now()) {
  return windowHeaders(lowerHeaders(headers), now)
}

function windowHeaders(h, now) {
  if (!h) return null
  const extra = {}
  let seen = false
  for (const role of ['primary', 'secondary']) {
    const used = num(h[`x-codex-${role}-used-percent`])
    const minutes = int(h[`x-codex-${role}-window-minutes`])
    const resetAtEpoch = int(h[`x-codex-${role}-reset-at`])
    const resetAfter = int(h[`x-codex-${role}-reset-after-seconds`])
    if (used == null) continue
    seen = true
    const resetMs =
      resetAtEpoch != null && resetAtEpoch > 0
        ? resetAtEpoch * 1000
        : resetAfter != null
          ? now + resetAfter * 1000
          : null
    extra[`codex_${role}_used_percent`] = used
    if (minutes != null) extra[`codex_${role}_window_minutes`] = minutes
    if (resetMs != null) {
      extra[`codex_${role}_reset_at`] = new Date(resetMs).toISOString()
      extra[`codex_${role}_reset_after_seconds`] = resetAfter ?? Math.max(0, Math.round((resetMs - now) / 1000))
    }
  }
  if (!seen) return null
  const overSecondary = num(h['x-codex-primary-over-secondary-limit-percent'])
  if (overSecondary != null) extra.codex_primary_over_secondary_percent = overSecondary
  const reached = String(h['x-codex-rate-limit-reached-type'] || '').trim()
  extra.codex_rate_limit_reached_type = reached || null
  extra.codex_usage_updated_at = new Date(now).toISOString()
  return extra
}

/** Fallback park when upstream says "spent" but ships no reset clock. */
export const CODEX_DEFAULT_PARK_MS = 60_000

/**
 * Fallback park for an explicit usage-limit failure (HTTP 400 without
 * rate-limit headers). Quota cannot recover within seconds, so the generic
 * 60s fallback bounces a genuinely spent slot back into the eligible pool
 * every minute, where it keeps burning request failover attempts and
 * surfacing "usage limit" errors to clients. Bounded at 10 minutes:
 * header-carrying replies and usage probes refine it to the real window
 * reset, and a misclassified slot is never stranded for hours.
 */
export const CODEX_USAGE_LIMIT_PARK_MS = 10 * 60_000

/** Fallback park duration for a quota-related hop failure. */
export function codexFailureParkFallbackMs({ usageLimitReached = false } = {}) {
  return usageLimitReached ? CODEX_USAGE_LIMIT_PARK_MS : CODEX_DEFAULT_PARK_MS
}

/**
 * Park verdict for a slot: a window at its cap with a future reset, or an
 * explicit `usage_limit_reached`, means the credential is spent until the
 * soonest window reset. `waiveWindowCaps` (spendable credits) ignores the
 * window caps; an explicit park still holds.
 */
export function codexQuotaPark(extra = {}, now = Date.now(), { waiveWindowCaps = false } = {}) {
  const windows = waiveWindowCaps ? [] : extractCodexWindows(extraToCodexSnapshot(extra))
  let until = null
  let liveCap = false
  for (const win of windows) {
    const used = num(win.used_percent)
    const resetMs = Date.parse(win.reset_at || '')
    if (used == null || used < 100) continue
    if (Number.isFinite(resetMs) && resetMs <= now) continue
    liveCap = true
    if (Number.isFinite(resetMs) && resetMs > now && (until == null || resetMs < until)) until = resetMs
  }
  const manual = Date.parse(extra?.codex_limited_until || '')
  const manualLive = Number.isFinite(manual) && manual > now
  if (manualLive && (until == null || manual < until)) until = manual
  if (liveCap && until == null && !Number.isFinite(manual)) until = now + CODEX_DEFAULT_PARK_MS
  return { limited: until != null, until }
}

/**
 * How long a credits reading may waive the window caps. Each Responses reply
 * refreshes it, so only an idle or parked slot ages out.
 */
export const CODEX_CREDITS_TTL_MS = 10 * 60_000

function flag(value) {
  if (typeof value === 'boolean') return value
  const text = String(value ?? '')
    .trim()
    .toLowerCase()
  if (text === 'true' || text === '1') return true
  if (text === 'false' || text === '0') return false
  return null
}

function creditBalance(value) {
  if (typeof value === 'string') return value.trim() || null
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : null
}

/**
 * ChatGPT credits (`/wham/usage` `credits`, or `x-codex-credits-*` headers).
 * Both flags are required, as in the Codex CLI. `balance` stays a string so a
 * long decimal is never rounded through a float.
 */
export function normalizeCodexCredits(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null
  const hasCredits = flag(raw.has_credits ?? raw.hasCredits)
  const unlimited = flag(raw.unlimited)
  if (hasCredits == null || unlimited == null) return null
  return {
    has_credits: hasCredits,
    unlimited,
    balance: creditBalance(raw.balance),
    fetched_at: new Date(now).toISOString(),
  }
}

export function codexCreditsFromHeaders(headers = {}, now = Date.now()) {
  return creditHeaders(lowerHeaders(headers), now)
}

export function codexUsageHeaders(headers, now = Date.now()) {
  const h = lowerHeaders(headers)
  return { extra: windowHeaders(h, now), credits: creditHeaders(h, now) }
}

function creditHeaders(h, now) {
  if (!h) return null
  return normalizeCodexCredits(
    {
      has_credits: h['x-codex-credits-has-credits'],
      unlimited: h['x-codex-credits-unlimited'],
      balance: h['x-codex-credits-balance'],
    },
    now,
  )
}

/**
 * A fresh reading that says the account can still buy past its 5h/7d windows.
 * It only earns the slot another try; the upstream 429 stays the authority.
 */
export function hasSpendableCodexCredits(vm, now = Date.now()) {
  const credits = vm?.codex?.credits ?? vm?.codex_credits
  if (credits?.invalidated_at) return false
  const fetchedAt = Date.parse(credits?.fetched_at || '')
  if (!Number.isFinite(fetchedAt) || now - fetchedAt > CODEX_CREDITS_TTL_MS) return false
  return credits.unlimited === true || credits.has_credits === true
}

/** Public point balance and the same freshness verdict used by admission. */
export function codexCreditsView(credits, now = Date.now()) {
  if (!credits) return null
  const fetchedAt = Date.parse(credits.fetched_at || '')
  const pending = !!credits.invalidated_at || (Number.isFinite(fetchedAt) && now - fetchedAt > CODEX_CREDITS_TTL_MS)
  return {
    has_credits: credits.has_credits,
    unlimited: credits.unlimited,
    balance: credits.balance ?? null,
    fetched_at: credits.fetched_at || null,
    invalidated_at: credits.invalidated_at || null,
    status: pending
      ? 'pending'
      : !Number.isFinite(fetchedAt)
        ? 'unknown'
        : credits.has_credits || credits.unlimited
          ? 'available'
          : 'unavailable',
  }
}

function lowerHeaders(headers) {
  if (!headers || typeof headers !== 'object') return null
  const out = {}
  for (const [key, value] of Object.entries(headers)) {
    if (value == null) continue
    out[String(key).toLowerCase()] = Array.isArray(value) ? value.join(',') : String(value)
  }
  return out
}

function legacyWindowKeys(id) {
  const prefix = 'codex_' + id + '_'
  return { used: prefix + 'used_percent', after: prefix + 'reset_after_seconds', minutes: prefix + 'window_minutes', at: prefix + 'reset_at' }
}

const shortWindow = legacyWindowKeys('5h')
const longWindow = legacyWindowKeys('7d')
const primaryWindow = legacyWindowKeys('primary')
const secondaryWindow = legacyWindowKeys('secondary')

function writeWindow(extra, keys, window) {
  extra[keys.used] = window?.used_percent ?? null
  extra[keys.at] = window?.reset_at ?? null
  extra[keys.after] = window?.reset_after_seconds ?? null
  extra[keys.minutes] = window?.window_minutes ?? null
}

export function extraToCodexSnapshot(extra = {}) {
  if (!extra || typeof extra !== 'object') extra = {}
  const primary = int(extra.codex_primary_window_minutes)
  const secondary = int(extra.codex_secondary_window_minutes)
  const shortMinutes = int(extra.codex_5h_window_minutes) ?? 300
  const longMinutes = int(extra.codex_7d_window_minutes) ?? 10080
  const matching = minutes => {
    if (!(minutes > 0)) return null
    if (minutes === shortMinutes && (minutes !== longMinutes || minutes === 300)) return shortWindow
    return minutes === longMinutes ? longWindow : null
  }
  const p = matching(primary)
  const s = matching(secondary)
  // Untimed roles retain the legacy order unless the other role already owns that alias.
  const primaryAlias = primary == null ? (s === longWindow ? shortWindow : longWindow) : p
  const secondaryAlias = secondary == null ? (p === shortWindow ? longWindow : shortWindow) : s
  const value = (key, aliasKey) => Object.hasOwn(extra, key) && extra[key] !== undefined
    ? extra[key]
    : aliasKey && extra[aliasKey]
  return {
    primary_used_percent: num(value('codex_primary_used_percent', primaryAlias?.used)),
    primary_reset_after_seconds: int(value('codex_primary_reset_after_seconds', primaryAlias?.after)),
    primary_window_minutes: int(value('codex_primary_window_minutes', primaryAlias?.minutes)),
    primary_reset_at: value('codex_primary_reset_at', primaryAlias?.at) || null,
    secondary_used_percent: num(value('codex_secondary_used_percent', secondaryAlias?.used)),
    secondary_reset_after_seconds: int(value('codex_secondary_reset_after_seconds', secondaryAlias?.after)),
    secondary_window_minutes: int(value('codex_secondary_window_minutes', secondaryAlias?.minutes)),
    secondary_reset_at: value('codex_secondary_reset_at', secondaryAlias?.at) || null,
    primary_over_secondary_percent: num(extra.codex_primary_over_secondary_percent),
    updated_at: extra.codex_usage_updated_at || extra.updated_at || null,
  }
}

/**
 * Synthesize the claude-shaped `unified` view the usage probe monitor reasons
 * over, from a codex slot's quota data. Codex quota lives on the slot file, not
 * in the accounts repo, so without this the monitor is blind to codex windows:
 * an elapsed 5h/7d reset never schedules the one /usage hop that would
 * refresh the stale snapshot (claude slots get this via `account.unified`).
 *
 * Accepts either a built usage view (`vm.codex_usage`, what a summarized slot
 * carries — summarization drops the slot-file extra) or the raw extra (what a
 * slot-file vm carries). Only the fields the monitor reads: per-window
 * `reset` for liveness, and the newest sample time (`codex_usage_updated_at`
 * is stamped by both sampling paths — live `x-codex-*` headers and the usage
 * endpoint).
 */
export function codexUnifiedForUsageProbe(viewOrExtra = {}) {
  const input = viewOrExtra && typeof viewOrExtra === 'object' ? viewOrExtra : {}
  const view = Array.isArray(input.windows)
    ? input
    : buildCodexUsageView(extraToCodexSnapshot(input))
  const rows = Array.isArray(view.windows) ? view.windows : []
  const sampled = view.snapshot?.updated_at || null
  const byId = new Map(rows.map((w) => [String(w?.id || ''), w]))
  const window = (id) => {
    const reset = byId.get(id)?.reset_at
    return reset ? { reset } : null
  }
  return {
    headers: {
      sampled_at: sampled,
      '5h': window('5h'),
      '7d': window('7d'),
    },
    last_probe: sampled ? { at: sampled } : null,
  }
}

export function codexWindowIdFromMinutes(minutes) {
  const mins = int(minutes)
  if (mins == null || mins <= 0) return null
  if (mins === 300) return '5h'
  if (mins === 10080) return '7d'
  if (mins === 1440) return '24h'
  if (mins > 1440 && mins % 1440 === 0) return `${mins / 1440}d`
  if (mins % 60 === 0) return `${mins / 60}h`
  return `${mins}m`
}

function quotaWindow(minutes, fallbackMinutes, percent, after, at) {
  const used = num(percent)
  const resetAfter = int(after)
  const resetAt = at || null
  if (minutes == null && used == null && resetAfter == null && resetAt == null) return null
  const windowMinutes = minutes ?? fallbackMinutes
  const id = codexWindowIdFromMinutes(windowMinutes)
  if (!id) return null
  return { id, label: id, used_percent: used, reset_at: resetAt, reset_after_seconds: resetAfter, window_minutes: windowMinutes }
}

/** Positive durations identify windows. An untimed role takes the unclaimed
 * standard period. For equal durations prefer the first measured role. */
export function extractCodexWindows(snapshot = {}) {
  const primaryMinutes = int(snapshot.primary_window_minutes)
  const secondaryMinutes = int(snapshot.secondary_window_minutes)
  const primary = quotaWindow(
    primaryMinutes, secondaryMinutes === 10080 ? 300 : 10080,
    snapshot.primary_used_percent, snapshot.primary_reset_after_seconds, snapshot.primary_reset_at,
  )
  const secondary = quotaWindow(
    secondaryMinutes, primaryMinutes === 300 ? 10080 : 300,
    snapshot.secondary_used_percent, snapshot.secondary_reset_after_seconds, snapshot.secondary_reset_at,
  )
  if (!primary) return secondary ? [secondary] : []
  if (!secondary) return [primary]
  if (primary.id === secondary.id) {
    return [primary.used_percent == null && secondary.used_percent != null ? secondary : primary]
  }
  return primary.window_minutes < secondary.window_minutes ? [primary, secondary] : [secondary, primary]
}

export function normalizeCodexLimits(snapshot = {}) {
  return limitsFromWindows(extractCodexWindows(snapshot))
}

function limitsFromWindows(windows) {
  const w5 = windows.find((w) => w.id === '5h') || null
  const w7 = windows.find((w) => w.id === '7d') || null
  return {
    used_5h_percent: w5?.used_percent ?? null,
    reset_5h_seconds: w5?.reset_after_seconds ?? null,
    window_5h_minutes: w5?.window_minutes ?? null,
    reset_5h_at: w5?.reset_at ?? null,
    used_7d_percent: w7?.used_percent ?? null,
    reset_7d_seconds: w7?.reset_after_seconds ?? null,
    window_7d_minutes: w7?.window_minutes ?? null,
    reset_7d_at: w7?.reset_at ?? null,
  }
}

function pctToRatio(percent) {
  if (percent == null) return null
  return Math.max(0, Math.min(1, Number(percent) / 100))
}

/**
 * A window whose reset already elapsed is a leftover reading from the window
 * that ended — not a real sample of the new one. Scheduling already treats
 * such caps as expired (`isLiveCap` requires `reset > now`), but the quota
 * view still surfaced the stale percent, pinning the panel at 100%/limited
 * until some traffic happened to refresh the headers. Drop elapsed readings
 * to "unknown" so the view agrees with the eligibility gate; the next real
 * sample (header or usage probe) fills the fresh window in.
 */
function windowReadingExpired(resetAt, now) {
  if (resetAt == null || resetAt === '') return false
  const ms = Number.isFinite(resetAt) ? resetAt : Date.parse(resetAt)
  return Number.isFinite(ms) && ms <= now
}

export function codexLimitsToQuota(limits = {}, now = Date.now()) {
  const expired5h = windowReadingExpired(limits.reset_5h_at, now)
  const expired7d = windowReadingExpired(limits.reset_7d_at, now)
  return {
    utilization_5h: expired5h ? null : pctToRatio(limits.used_5h_percent),
    utilization_7d: expired7d ? null : pctToRatio(limits.used_7d_percent),
    // The elapsed reset belongs to the closed window; the fresh window's
    // reset is unknown until the next sample.
    reset_5h: expired5h ? null : limits.reset_5h_at || null,
    reset_7d: expired7d ? null : limits.reset_7d_at || null,
    status_5h: expired5h ? null : statusFromPercent(limits.used_5h_percent),
    status_7d: expired7d ? null : statusFromPercent(limits.used_7d_percent),
  }
}

function statusFromPercent(percent) {
  if (percent == null) return null
  if (percent >= 100) return 'limited'
  if (percent >= 90) return 'warn'
  if (percent >= 75) return 'caution'
  return 'ok'
}

function isCodexSnapshot(value) {
  return !!value && typeof value === 'object' && Object.hasOwn(value, 'primary_used_percent')
}

/** Accepts extra, a snapshot, or a previously built view (`{ snapshot, ... }`). */
export function buildCodexUsageView(extraOrSnapshot = {}, now = Date.now()) {
  const input = extraOrSnapshot && typeof extraOrSnapshot === 'object' ? extraOrSnapshot : {}
  const snapshot = isCodexSnapshot(input)
    ? input
    : isCodexSnapshot(input.snapshot)
      ? input.snapshot
      : extraToCodexSnapshot(input)
  const extracted = extractCodexWindows(snapshot)
  const limits = limitsFromWindows(extracted)
  const quota = codexLimitsToQuota(limits, now)
  const hasNonStandardWindow = extracted.some((w) => w.id !== '5h' && w.id !== '7d')
  const windows = hasNonStandardWindow
    ? extracted
    : ['5h', '7d'].map(id => extracted.find(window => window.id === id) ?? {
        id, label: id, used_percent: null, reset_at: null, reset_after_seconds: null, window_minutes: null,
      })
  return {
    snapshot,
    limits,
    quota,
    unit: 'percent_used',
    windows,
  }
}

/** Keep the legacy aliases aligned with the merged, authoritative windows. */
export function normalizeCodexExtra(extra = {}) {
  const windows = extractCodexWindows(extraToCodexSnapshot(extra))
  const merged = { ...extra }
  writeWindow(merged, shortWindow, windows.find(w => w.id === '5h'))
  writeWindow(merged, longWindow, windows.find(w => w.id === '7d'))
  return merged
}

function hasUsageSample(view) {
  return view?.windows?.some((window) => window.used_percent != null) === true
}

/** A role can acquire a different duration between responses. Omitted fields
 * may follow the same period across roles, but never follow a retired period. */
export function mergeCodexUsage(previous = {}, update = {}, at = update.codex_usage_updated_at) {
  const extra = { ...previous, ...update }
  const incoming = extraToCodexSnapshot(update)
  // A normalized partial response contains all-null aliases for unreported
  // periods. Older slot files may have their only observation in that alias.
  if (Object.hasOwn(update, primaryWindow.used) || Object.hasOwn(update, secondaryWindow.used)) {
    for (const alias of [shortWindow, longWindow]) {
      if (update[alias.used] === null && update[alias.minutes] === null && update[alias.at] === null && update[alias.after] === null) {
        for (const key of Object.values(alias)) extra[key] = previous[key]
      }
    }
  }
  let prior
  for (const role of ['primary', 'secondary']) {
    const minutesKey = `codex_${role}_window_minutes`
    const minutes = int(update[minutesKey])
    if (!(minutes > 0) || minutes === int(previous[minutesKey])) continue
    prior ??= extractCodexWindows(extraToCodexSnapshot(previous))
    const matching = prior.find(window => window.window_minutes === minutes)
    for (const field of ['used_percent', 'reset_at', 'reset_after_seconds']) {
      const key = `codex_${role}_${field}`
      if (update[key] === undefined) extra[key] = incoming[`${role}_${field}`] ?? matching?.[field] ?? null
    }
  }
  const sampledAt = at && extractCodexWindows(incoming).some(window => window.used_percent != null) ? at : null
  if (!sampledAt && Object.hasOwn(update, 'codex_usage_updated_at')) {
    if (Object.hasOwn(previous, 'codex_usage_updated_at')) extra.codex_usage_updated_at = previous.codex_usage_updated_at
    else delete extra.codex_usage_updated_at
  }
  return { extra: normalizeCodexExtra(extra), sampledAt }
}

function snapshotFromWindows(windows, sampledAt) {
  const extra = { codex_usage_updated_at: sampledAt }
  // The stored display snapshot historically puts 7d in primary and 5h in
  // secondary. Windows are ordered by duration, including custom periods.
  for (const [i, window] of windows.entries()) {
    if (!window) continue
    writeWindow(extra, i === windows.length - 1 ? primaryWindow : secondaryWindow, window)
  }
  return extraToCodexSnapshot(extra)
}

// Healthy samples are normally recoverable from the current quota fields.
// Only retain the display metadata that would otherwise be lost on restart.
export function codexRuntimeQuotaSample(usage, current) {
  const saved = usage?.last_success
  const at = usage?.last_success_at || null
  const hasSaved = hasUsageSample(saved)
  if (!usage?.pending_refresh) {
    if (!hasSaved && !at) return null
    // Undated updates can change a reading without advancing its timestamp.
    if (hasSaved && at === current.snapshot.updated_at && isDeepStrictEqual(saved.windows, current.windows)) return null
  }
  return {
    at,
    reason: usage.pending_refresh ? usage.pending_reason || 'quota_sample_missing' : null,
    snapshot: hasSaved ? snapshotFromWindows(saved.windows, saved.snapshot?.updated_at || at) : null,
  }
}

/** Last measured windows are display-only; the root quota always remains authoritative. */
export function codexUsageWithSample(extra, previous = {}, { sampledAt = null, pendingReason = null } = {}) {
  const current = buildCodexUsageView(extra)
  previous ??= current
  let sample = previous.last_success || null
  if (!hasUsageSample(sample) && hasUsageSample(previous)) {
    sample = buildCodexUsageView(previous.snapshot || snapshotFromWindows(previous.windows, previous.last_success_at))
  }
  const measured = Boolean(sampledAt && hasUsageSample(current))
  if (measured) {
    const windows = current.windows.map(window =>
      window.used_percent != null ? window : sample?.windows?.find(old => old.id === window.id && old.used_percent != null) ?? window,
    )
    sample = buildCodexUsageView(snapshotFromWindows(windows, sampledAt))
  }
  const missing =
    sample?.windows?.some(
      (window) =>
        window.used_percent != null && current.windows.find((item) => item.id === window.id)?.used_percent == null,
    ) === true
  const pending = !!pendingReason || missing || (!measured && previous.pending_refresh === true)
  return {
    ...current,
    pending_refresh: pending,
    pending_reason: pending ? pendingReason || previous.pending_reason || 'quota_sample_missing' : null,
    last_success_at: (measured && sampledAt) || previous.last_success_at || sample?.snapshot?.updated_at || null,
    last_success: sample,
  }
}

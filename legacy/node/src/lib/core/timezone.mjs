/** Shared timezone validation for slot startup and workstation fingerprints. */
export const US_TIMEZONES = Object.freeze([
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
])
export const DEFAULT_TIMEZONE = 'America/Los_Angeles'

// Building an Intl.DateTimeFormat costs tens of microseconds and the scheduler telemetry and panel views
// validate the same handful of zones for every slot several times a second. Results never change for a
// given input, so they are memoized; the cap only guards against unbounded junk input.
const validTimezoneCache = new Map()
const VALID_TIMEZONE_CACHE_MAX = 512

export function validTimezone(value) {
  const timezone = String(value || '').trim()
  // Intl also accepts numeric offsets on newer Node versions; TZ needs a named zone.
  if (!timezone || /^[+-]/.test(timezone)) return ''
  const hit = validTimezoneCache.get(timezone)
  if (hit !== undefined) return hit
  let resolved = ''
  try {
    // Intl accepts case-insensitive input; Linux TZ paths are case-sensitive.
    resolved = new Intl.DateTimeFormat('en-US', { timeZone: timezone }).resolvedOptions().timeZone
  } catch {
    resolved = ''
  }
  if (validTimezoneCache.size >= VALID_TIMEZONE_CACHE_MAX) validTimezoneCache.clear()
  validTimezoneCache.set(timezone, resolved)
  return resolved
}

export function normalizeTimezone(value) {
  return validTimezone(value) || DEFAULT_TIMEZONE
}

/** Panel/report tz from the browser: any IANA zone, unknown → UTC (never the slot default). */
export function reportTimezone(value) {
  return validTimezone(value) || 'UTC'
}

const partsFormatters = new Map()

/** Wall-clock parts of `ms` in `timeZone`. */
export function zonedParts(ms, timeZone) {
  let fmt = partsFormatters.get(timeZone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    if (partsFormatters.size >= 512) partsFormatters.clear()
    partsFormatters.set(timeZone, fmt)
  }
  const out = {}
  for (const part of fmt.formatToParts(new Date(ms))) if (part.type !== 'literal') out[part.type] = Number(part.value)
  return out
}

function utcOffsetMs(ms, timeZone) {
  const local = zonedParts(ms, timeZone)
  const utc = new Date(ms)
  // The local date is the same day or an adjacent one, including across months.
  const delta = local.day - utc.getUTCDate()
  const days = delta < -1 ? 1 : delta > 1 ? -1 : delta
  const hours = days * 24 + local.hour - utc.getUTCHours()
  const minutes = hours * 60 + local.minute - utc.getUTCMinutes()
  return (minutes * 60 + local.second - utc.getUTCSeconds()) * 1000
}

const DAY_MS = 86_400_000
const MAX_DATE_MS = 8_640_000_000_000_000

// The two probes enclose every possible instant for this wall time. IANA
// offsets change at most once in this interval. A fold gives two exact
// candidates. A gap brackets its transition between the two candidates.
function resolveWallMs(target, timeZone, last = false) {
  if (timeZone === 'UTC' && Number.isFinite(target)) return target
  const before = utcOffsetMs(Math.max(-MAX_DATE_MS, target - DAY_MS), timeZone)
  const after = utcOffsetMs(Math.min(MAX_DATE_MS, target + DAY_MS), timeZone)
  if (before === after) return target - before
  const early = target - Math.max(before, after)
  const late = target - Math.min(before, after)
  const first = last ? late : early
  const second = last ? early : late
  if (first + utcOffsetMs(first, timeZone) === target) return first
  if (second + utcOffsetMs(second, timeZone) === target) return second

  let lo = Math.floor(early / 1000)
  let hi = Math.ceil(late / 1000)
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (utcOffsetMs(mid * 1000, timeZone) === before) lo = mid
    else hi = mid
  }
  return hi * 1000 - (last ? 1 : 0)
}

/** Earliest matching instant, or the first real instant after a skipped wall time. */
export function zonedWallToMs({ year, month, day, hour = 0, minute = 0 }, timeZone) {
  return resolveWallMs(Date.UTC(year, month - 1, day, hour, minute), timeZone)
}

/** Last real millisecond of a civil date. A skipped or impossible date has none. */
export function zonedDayEndMs(year, month, day, timeZone) {
  const target = Date.UTC(year, month - 1, day, 23, 59, 59, 999)
  const date = new Date(target)
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  let end
  try {
    end = resolveWallMs(target, timeZone, true)
    const actual = zonedParts(end, timeZone)
    return actual.year === year && actual.month === month && actual.day === day ? end : null
  } catch {
    // Invalid configuration historically interprets date-only expiry in UTC.
    return target
  }
}

/** Local midnight `dayOffset` days from the day containing `ms`. */
export function zonedDayStartMs(ms, timeZone, dayOffset = 0) {
  const p = zonedParts(ms, timeZone)
  return zonedWallToMs({ year: p.year, month: p.month, day: p.day + dayOffset }, timeZone)
}

/**
 * Cron-based report scheduler for daily / weekly / monthly operational reports.
 * Uses `croner` with timezone support and persistent period watermarks so
 * process restarts never double-send the same period report.
 */
import { Cron } from 'croner'
import { zonedParts } from '../../core/timezone.mjs'

export const REPORT_TYPES = Object.freeze(['daily', 'weekly', 'monthly'])

function periodKeyFor(type, nowMs = Date.now(), timeZone = 'Asia/Shanghai') {
  try {
    const { year, month, day } = zonedParts(nowMs, timeZone)
    const monthKey = `${year}-${String(month).padStart(2, '0')}`
    if (type === 'monthly') return monthKey
    if (type === 'weekly') {
      // ISO week bucket derived from local date
      const dt = new Date(Date.UTC(year, month - 1, day))
      const dayNum = dt.getUTCDay() || 7
      dt.setUTCDate(dt.getUTCDate() + 4 - dayNum)
      const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1))
      const weekNo = Math.ceil(((dt - yearStart) / 86_400_000 + 1) / 7)
      return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
    }
    return `${monthKey}-${String(day).padStart(2, '0')}`
  } catch {
    const iso = new Date(nowMs).toISOString()
    if (type === 'monthly') return iso.slice(0, 7)
    return iso.slice(0, 10)
  }
}

export function isValidCronExpr(expr) {
  const s = String(expr || '').trim()
  if (!s) return false
  try {
    const job = new Cron(s, { paused: true })
    job.stop()
    return true
  } catch {
    return false
  }
}

export function createReportScheduler({ onTrigger, repo = null, now = () => Date.now() } = {}) {
  const jobs = new Map()
  const memWatermarks = new Map()
  const pending = new Map()
  let currentCfg = null

  const hasWatermark = (type, key) => {
    if (memWatermarks.get(type) === key) return true
    const fp = `report_watermark:${type}`
    if (repo) {
      try {
        const st = repo.getIncidentState(fp)
        return st?.meta?.period_key === key
      } catch {}
    }
    return false
  }

  const setWatermark = (type, periodKey, nowMs) => {
    memWatermarks.set(type, periodKey)
    if (!repo) return
    const nowIso = new Date(nowMs).toISOString()
    try {
      repo.upsertIncidentState({
        fingerprint: `report_watermark:${type}`,
        event_type: `report_${type}`,
        severity: 'info',
        platform: 'all',
        state: 'resolved',
        first_seen_at: nowIso,
        last_seen_at: nowIso,
        last_sent_at: nowIso,
        sent_count: 1,
        resolved_at: nowIso,
        meta: { period_key: periodKey },
      })
    } catch {}
  }

  const stop = () => {
    for (const job of jobs.values()) {
      try {
        job.stop()
      } catch {}
    }
    jobs.clear()
  }

  const runReport = async (type, { force = false } = {}) => {
    if (!REPORT_TYPES.includes(type)) throw new Error(`invalid_report_type:${type}`)
    const nowMs = now()
    const tz = currentCfg?.timezone || 'Asia/Shanghai'
    const periodKey = periodKeyFor(type, nowMs, tz)
    const deliver = async () => {
      if (!force && hasWatermark(type, periodKey)) {
        return { ok: true, skipped: true, reason: 'already_sent_for_period', period_key: periodKey }
      }
      const result =
        typeof onTrigger === 'function' ? await onTrigger(type, { force, periodKey, now: nowMs }) : { ok: false }
      if (result?.ok || result?.skipped) {
        setWatermark(type, periodKey, nowMs)
      }
      return result
    }
    // Serialize deliveries of one report type, including explicit resends.
    // Read the watermark at delivery time so a completed request covers its queued peers.
    const previous = pending.get(type)
    if (!force && previous?.periodKey === periodKey) return previous.task
    const task = (previous?.task || Promise.resolve()).then(deliver, deliver)
    pending.set(type, { periodKey, task })
    try {
      return await task
    } finally {
      if (pending.get(type)?.task === task) pending.delete(type)
    }
  }

  const start = (cfg) => {
    stop()
    currentCfg = cfg
    if (!cfg?.enabled) return { started: false, jobs: [] }
    const tz = cfg.timezone || 'Asia/Shanghai'
    const startedJobs = []
    for (const type of REPORT_TYPES) {
      const spec = cfg?.reports?.[type]
      if (!spec?.enabled || !spec?.cron) continue
      try {
        const job = new Cron(
          spec.cron,
          {
            timezone: tz,
            unref: true,
          },
          () => runReport(type, { force: false }).catch(() => {}),
        )
        jobs.set(type, job)
        startedJobs.push(type)
      } catch {
        // Invalid cron expression; ignore cleanly without crashing monitor
      }
    }
    return { started: startedJobs.length > 0, jobs: startedJobs }
  }

  const nextRuns = () => {
    const out = {}
    for (const type of REPORT_TYPES) {
      const job = jobs.get(type)
      const next = job?.nextRun?.()
      out[type] = next instanceof Date ? next.toISOString() : null
    }
    return out
  }

  return {
    start,
    stop,
    triggerReport: (type, opts = {}) => runReport(type, { force: true, ...opts }),
    nextRuns,
    periodKeyFor,
  }
}

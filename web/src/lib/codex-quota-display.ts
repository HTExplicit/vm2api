import type { CodexUsageView, Vm } from '@/types/panel-vm'

export function hasCustomCodexWindows(windows: CodexUsageView['windows']) {
  return (
    Array.isArray(windows) &&
    windows.some((w) => w?.id && w.id !== '5h' && w.id !== '7d')
  )
}

/** Display-only fallback; raw quota values remain the scheduling authority. */
export function codexQuotaDisplayVm(vm: Vm): Vm {
  const usage = vm.codex_usage
  if (!usage?.pending_refresh || !usage.last_success) return vm
  const live = Array.isArray(usage.windows) ? usage.windows : []
  const saved = Array.isArray(usage.last_success.windows)
    ? usage.last_success.windows
    : []
  const layout =
    hasCustomCodexWindows(live) ||
    live.some((w) => w.used_percent != null || Number(w.window_minutes) > 0)
      ? live
      : saved
  const ids = hasCustomCodexWindows(layout)
    ? layout.map((w) => w.id)
    : ['5h', '7d']
  const windows = ids.map((id) => {
    const current = live.find((w) => w.id === id)
    if (current?.used_percent != null) return current
    return (
      saved.find((w) => w.id === id && w.used_percent != null) ??
      current ?? { id, used_percent: null, reset_at: null }
    )
  })
  const five = windows.find((w) => w.id === '5h')
  const seven = windows.find((w) => w.id === '7d')
  return {
    ...vm,
    codex_usage: { ...usage, windows },
    utilization_5h:
      five?.used_percent != null ? five.used_percent / 100 : vm.utilization_5h,
    utilization_7d:
      seven?.used_percent != null
        ? seven.used_percent / 100
        : vm.utilization_7d,
    reset_5h: five?.reset_at ?? vm.reset_5h,
    reset_7d: seven?.reset_at ?? vm.reset_7d,
  }
}

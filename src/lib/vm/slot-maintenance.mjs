import { clearRustHealthCache } from '../transport/kernel-router.mjs'

/** Caller owns the VM lifecycle lock. Keep the watchdog off the cutover; scheduling is untouched. */
export async function withSlotMaintenance({ id, watchdog, poolScheduler, operation }) {
  try {
    const saved = patchVmRecord(projectRoot, id, (record) => {
      migrateScheduleRecord(record)
      previousHold = record.schedule_hold || null
      applyHold(record, HOLD_MAINTENANCE, { tag })
    })
    if (!saved) return { ok: false, status: 404, code: 'vm_not_found', error: 'vm not found' }
    held = true
    await watchdog?.hold?.(id, tag)
    const drained = await waitForSlotDrain(poolScheduler, [id], { timeoutMs: drainTimeoutMs })
    if (!drained.ok) return { ok: false, status: 409, code: 'slot_drain_timeout', error: '在途请求未结束，未重启内核' }
    return await operation(tag)
  } finally {
    try {
      if (getVm(projectRoot, id)?.schedule_hold?.detail?.tag === tag) {
        patchVmRecord(projectRoot, id, (record) => {
          if (record.schedule_hold?.detail?.tag !== tag) return
          if (previousHold) record.schedule_hold = previousHold
          else delete record.schedule_hold
          deriveScheduleFields(record)
        })
      }
    } finally {
      if (held) {
        clearRustHealthCache(id)
        poolScheduler?.healthCache?.delete?.(id)
        watchdog?.release?.(id, tag)
      }
    }
  }
}

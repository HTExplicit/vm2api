import { randomUUID } from 'node:crypto'
import { clearRustHealthCache } from '../transport/kernel-router.mjs'

/** Caller owns the VM lifecycle lock. Keep the watchdog off the cutover; scheduling is untouched. */
export async function withSlotMaintenance({ id, watchdog, poolScheduler, operation }) {
  const owner = `slot-runtime:${randomUUID()}`
  try {
    await watchdog?.hold?.(id, owner)
    return await operation()
  } finally {
    try {
      clearRustHealthCache(id)
      poolScheduler?.healthCache?.delete?.(id)
    } finally {
      watchdog?.release?.(id, owner)
    }
  }
}

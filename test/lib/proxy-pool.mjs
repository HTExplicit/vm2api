import { ProxyPool } from '../../src/lib/vm/proxy-pool.mjs'
import { openTestDatabase } from './pg-test-db.mjs'

const offline = async () => ({ ok: false, error: 'offline' })

export async function makeTestProxyPool(t, options = {}, global = false) {
  const pg = await openTestDatabase({ prefix: 'proxy_fixture', global })
  let pool
  t.after(async () => {
    pool?.stopScheduler()
    try {
      await pool?.flush()
    } finally {
      await pg.close()
    }
  })
  pool = new ProxyPool({ db: pg.db, geoLookup: offline, geoV6Lookup: offline, ...options })
  pool.stopScheduler()
  return pool
}

export async function makeDisabledProxyPool(t, options) {
  // The egress policy reads the active store even when the pool has a DB handle.
  const pool = await makeTestProxyPool(t, options, true)
  pool.updateConfig({ enabled: false })
  return pool
}

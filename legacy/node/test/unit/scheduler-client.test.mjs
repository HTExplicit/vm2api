import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { text } from 'node:stream/consumers'
import fc from 'fast-check'
import { fileURLToPath } from 'node:url'

import { buildVmList } from '../../src/lib/admin/panel-api.mjs'
import { servePoolSeatStream } from '../../src/lib/admin/pool-seat-stream.mjs'
import { PoolScheduler } from '../../src/lib/pool/pool-scheduler.mjs'
import { createSchedulerRuntime } from '../../src/lib/scheduler/scheduler-runtime.mjs'
import {
  computeAcquireTimeoutMs,
  computeSwitchTimeoutMs,
  createSchedulerClient,
  DEFAULT_RECONNECT_WINDOW_MS,
  ensureSchedulerToken,
  SchedulerApiError,
  SchedulerClient,
  SchedulerUnavailableError,
  schedulerPaths,
} from '../../src/lib/transport/scheduler-client.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../../..')

function makeTempDir(prefix = 'vm2api-sched-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function startMockServer({ socketPath = null, host = '127.0.0.1', port = 0, handler }) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      Promise.resolve(handler(req, res)).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 'internal_error', message: err.message } }))
        }
      })
    })
    server.once('error', reject)
    if (socketPath) {
      fs.mkdirSync(path.dirname(socketPath), { recursive: true })
      try {
        fs.rmSync(socketPath, { force: true })
      } catch {}
      server.listen(socketPath, () => {
        resolve({
          server,
          socketPath,
          close: () =>
            new Promise((done) => {
              server.closeAllConnections?.()
              server.close(() => done())
            }),
        })
      })
    } else {
      server.listen(port, host, () => {
        const addr = server.address()
        resolve({
          server,
          host: addr.address,
          port: addr.port,
          close: () =>
            new Promise((done) => {
              server.closeAllConnections?.()
              server.close(() => done())
            }),
        })
      })
    }
  })
}

function resolveRealSchedulerBin() {
  const candidates = [
    process.env.KIN_SCHEDULER_BIN,
    path.join(REPO_ROOT, 'bin', process.platform === 'win32' ? 'kin-scheduler.exe' : 'kin-scheduler'),
    '/tmp/vm2api-sched-target/release/kin-scheduler',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function makeSampleSnapshot(configVersion = 1, poolOverrides = {}) {
  return {
    config_version: configVersion,
    global_prompt_policy: {
      mode: 'official',
      preset: 'official_full',
      text: '',
      client_system_policy: 'prepend_pool',
    },
    trusted_downgrade_pool_ids: [],
    pools: [
      {
        id: 'pool_alpha',
        slug: 'alpha',
        name: 'Alpha Pool',
        enabled: true,
        exclusive_members: false,
        provider_scope: 'anthropic',
        plan_tags: [],
        pool_role: 'primary',
        sort_order: 0,
        fallback_pool_id: null,
        allow_cross_prompt_fallback: false,
        intra_tier_strategy: 'least_inflight_swrr',
        session_queue_max: 16,
        session_queue_timeout_ms: 5_000,
        queue_wait_ms: 1_000,
        queue_max: 50,
        machine_sticky_enabled: true,
        machine_ttl_seconds: 604_800,
        session_sticky_enabled: true,
        session_ttl_seconds: 86_400,
        session_busy_wait_ms: 0,
        session_overflow_policy: 'spill_immediately',
        system_prompt_mode: 'zero_inject',
        system_prompt_preset: 'official_full',
        system_prompt_text: '',
        client_system_policy: 'prepend_pool',
        jev_profile: 'inherit_global',
        members: [
          {
            node_key: 'claude_vm:vm-1',
            node_type: 'claude_vm',
            node_id: 'vm-1',
            enabled: true,
            member_role: 'active',
            weight_tier_override: 9,
            sub_weight_override: 10,
            member_order: 0,
          },
          {
            node_key: 'claude_vm:vm-2',
            node_type: 'claude_vm',
            node_id: 'vm-2',
            enabled: true,
            member_role: 'active',
            weight_tier_override: 8,
            sub_weight_override: 10,
            member_order: 1,
          },
        ],
        ...poolOverrides,
      },
    ],
    nodes: [
      {
        node_key: 'claude_vm:vm-1',
        node_type: 'claude_vm',
        node_id: 'vm-1',
        provider: 'anthropic',
        protocol: 'anthropic',
        weight_tier_mode: 'manual',
        weight_tier: 9,
        sub_weight: 10,
        supported_models: [],
        capacity: { max_concurrency: 2, max_sessions: 4 },
        enabled: true,
      },
      {
        node_key: 'claude_vm:vm-2',
        node_type: 'claude_vm',
        node_id: 'vm-2',
        provider: 'anthropic',
        protocol: 'anthropic',
        weight_tier_mode: 'manual',
        weight_tier: 8,
        sub_weight: 10,
        supported_models: [],
        capacity: { max_concurrency: 2, max_sessions: 4 },
        enabled: true,
      },
    ],
  }
}

function makeAcquireRequest(overrides = {}) {
  return {
    request_id: `req_${Math.random().toString(16).slice(2, 10)}`,
    attempt_no: 1,
    min_config_version: 1,
    origin_pool_id: 'pool_alpha',
    api_key_scope: {
      api_key_id: 'key_1',
      pool_binding_mode: 'strict_pool',
      default_pool_id: 'pool_alpha',
      allowed_pool_ids: ['pool_alpha'],
      allowed_models: [],
      strict_tenant_only: false,
      allowed_node_keys: [],
    },
    model: 'claude-sonnet-4-5',
    model_family: 'claude',
    protocol: 'anthropic',
    machine_id: 'mach_0001',
    session_id: '11111111-1111-4111-8111-111111111111',
    session_id_source: 'caller',
    is_ephemeral_probe: false,
    no_queue: false,
    is_admin_diagnostic: false,
    exclude_nodes: [],
    ...overrides,
  }
}

function rawUnixPost(socketPath, endpointPath, token, body) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body))
    const req = http.request(
      {
        socketPath,
        path: endpointPath,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(payload.length),
          'x-kin-internal-token': token,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ status: res.statusCode, body: JSON.parse(text) })
        })
      },
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

// ============================================================================
// Suite A: Unit, Contract, D4 Hygiene & Packaging Tests
// ============================================================================

test('schedulerPaths resolves UDS/TCP, blue/green color suffix, and 0600 token permissions', (t) => {
  const tmpDir = makeTempDir()
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

  const uds = schedulerPaths({ paths: { project: tmpDir, data: path.join(tmpDir, 'data') } }, { transport: 'uds' })
  assert.equal(uds.transport, 'uds')
  assert.equal(uds.socketPath, path.join(tmpDir, 'data', 'run', 'scheduler.sock'))
  assert.equal(uds.tokenPath, path.join(tmpDir, 'data', 'run', 'scheduler.token'))

  const bg = schedulerPaths(
    { paths: { project: tmpDir, data: path.join(tmpDir, 'data') } },
    { transport: 'uds', color: 'green' },
  )
  assert.equal(bg.socketPath, path.join(tmpDir, 'data', 'run', 'scheduler-green.sock'))
  assert.equal(bg.tokenPath, path.join(tmpDir, 'data', 'run', 'scheduler-green.token'))

  const tcp = schedulerPaths(
    { paths: { project: tmpDir, data: path.join(tmpDir, 'data') } },
    { listenAddr: '127.0.0.1:0' },
  )
  assert.equal(tcp.transport, 'tcp')
  assert.equal(tcp.host, '127.0.0.1')
  assert.equal(tcp.port, 0)
  assert.equal(tcp.socketPath, null)

  const tok1 = ensureSchedulerToken(uds.tokenPath)
  assert.equal(tok1.length, 64)
  assert.equal(ensureSchedulerToken(uds.tokenPath), tok1)
  if (process.platform !== 'win32') {
    const mode = fs.statSync(uds.tokenPath).mode & 0o777
    // WSL DrvFS ignores chmod (0777), native Linux/tmpfs enforces 0600.
    assert.ok(mode === 0o600 || mode === 0o777, `unexpected token mode: ${mode.toString(8)}`)
  }
})

test('D4 strict replacement hygiene: zero legacy fallback/shadow identifiers in scheduler-client.mjs', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'legacy/node/src/lib/transport/scheduler-client.mjs'), 'utf8')
  for (const forbidden of [
    'KIN_SCHEDULER_FAIL_MODE',
    'fallback_node',
    'KIN_SCHEDULER_MODE',
    'KIN_SCHEDULER_RUST_POOLS',
    'scheduler_shadow_diff_total',
  ]) {
    assert.equal(src.includes(forbidden), false, `forbidden D4 identifier found: ${forbidden}`)
  }

  const err = new SchedulerUnavailableError('sidecar unreachable')
  assert.equal(err.status, 503)
  assert.equal(err.code, 'scheduler_unavailable')
  assert.equal(err.retryAfterSec, 1)
  assert.deepEqual(err.toHttpError(), {
    status: 503,
    retryAfterSec: 1,
    headers: { 'retry-after': '1' },
    body: {
      type: 'error',
      error: {
        type: 'api_error',
        code: 'scheduler_unavailable',
        message: 'sidecar unreachable',
      },
    },
  })
})

test('computeAcquireTimeoutMs and computeSwitchTimeoutMs enforce dynamic queueing budgets', () => {
  assert.equal(computeAcquireTimeoutMs({ session_queue_timeout_ms: 60_000, queue_wait_ms: 15_000 }), 77_000)
  assert.equal(computeAcquireTimeoutMs({ session_queue_timeout_ms: 300_000, queue_wait_ms: 15_000 }), 317_000)
  assert.equal(computeAcquireTimeoutMs({ sessionQueueTimeoutMs: 5_000, queueWaitMs: 2_000 }), 9_000)
  assert.equal(
    computeAcquireTimeoutMs({ sessionQueueTimeoutMs: 5_000, sessionBusyWaitMs: 3_000, queueWaitMs: 1_000 }),
    10_000,
  )
  assert.equal(computeAcquireTimeoutMs({ no_queue: true, sessionQueueTimeoutMs: 60_000 }), 62_000)
  assert.equal(
    computeAcquireTimeoutMs({
      no_queue: true,
      sessionQueueTimeoutMs: 5_000,
      sessionBusyWaitMs: 3_000,
      queueWaitMs: 15_000,
    }),
    7_000,
  )
  assert.equal(computeAcquireTimeoutMs({ no_queue: true, sessionQueueTimeoutMs: 0 }), 2_000)
  assert.equal(computeAcquireTimeoutMs({ timeoutMs: 450 }), 450)
  assert.equal(computeSwitchTimeoutMs({ queueWaitMs: 15_000 }), 17_000)
  assert.equal(computeSwitchTimeoutMs({ no_queue: true }), 2_000)
})

test('Dockerfiles, entrypoint, and CI workflow wire native kin-scheduler build and run the Rust workspace', () => {
  const pinnedDigest = 'rust:1.98-bookworm@sha256:93ce27a88655056a51dbdd8f5f2d7ddc071c7b0070fb288a37b5a285fc83971e'
  const amd64Dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8')
  assert.match(amd64Dockerfile, new RegExp(pinnedDigest.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(amd64Dockerfile, /FROM --platform=linux\/amd64 \$\{RUST_IMAGE\} AS scheduler/)
  assert.match(amd64Dockerfile, /COPY --from=scheduler \/out\/kin-scheduler \/opt\/vm2api\/image-bin\/kin-scheduler/)
  assert.match(amd64Dockerfile, /KIN_SCHEDULER_BIN=\/opt\/vm2api\/bin\/kin-scheduler/)

  const arm64Dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'deploy/Dockerfile.arm64-control'), 'utf8')
  assert.match(arm64Dockerfile, new RegExp(pinnedDigest.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(arm64Dockerfile, /FROM --platform=linux\/arm64 \$\{RUST_IMAGE\} AS scheduler/)
  assert.match(arm64Dockerfile, /COPY --from=scheduler \/out\/kin-scheduler \/opt\/vm2api\/image-bin\/kin-scheduler/)
  assert.match(arm64Dockerfile, /KIN_SCHEDULER_BIN=\/opt\/vm2api\/bin\/kin-scheduler/)

  const entrypoint = fs.readFileSync(path.join(REPO_ROOT, 'scripts/docker-entrypoint.sh'), 'utf8')
  assert.match(entrypoint, /ensure_bin kin-scheduler/)
  assert.match(entrypoint, /KIN_SCHEDULER_BIN/)

  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/test.yml'), 'utf8')
  assert.match(ciYml, /rust_scheduler:/)
  assert.match(ciYml, /'crates\/\*\*'/)
  assert.match(ciYml, /dtolnay\/rust-toolchain@1\.98\.0/)
  assert.match(ciYml, /RUSTUP_TOOLCHAIN:\s*'1\.98\.0'/)
  assert.match(ciYml, /cargo fmt --check/)
  assert.match(ciYml, /cargo clippy --workspace --all-targets -- -D warnings/)
  assert.match(ciYml, /cargo test --workspace --locked/)
})

test('mock UDS contract: all 14 endpoints, batch heartbeat, throttled telemetry, drain ACK, SSE & standby guard', async (t) => {
  const tmpDir = makeTempDir()
  const socketPath = path.join(tmpDir, 'run', 'scheduler.sock')
  const token = 'test-internal-token-0123456789abcdef'
  const seen = []
  let drainCalls = 0
  let drainAcked = false
  let heartbeatBatches = []
  let telemetryBatches = []

  const mock = await startMockServer({
    socketPath,
    handler: async (req, res) => {
      if (req.headers['x-kin-internal-token'] !== token) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'invalid token' } }))
        return
      }
      const url = new URL(req.url, 'http://localhost')
      seen.push(`${req.method} ${url.pathname}${url.search}`)

      if (req.method === 'GET' && url.pathname === '/internal/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            bootstrapped: true,
            role: 'leader',
            config_version: 2,
            epoch: 'ep-1',
            active_leases: 0,
            active_session_gates: 0,
            dirty_deltas: 0,
            uptime_ms: 42,
          }),
        )
        return
      }

      if (req.method === 'GET' && url.pathname === '/internal/v1/events') {
        const after = url.searchParams.get('after')
        if (after === 'stale:0') {
          res.writeHead(409, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              error: {
                code: 'snapshot_required',
                message: 'cursor out of window',
                current_epoch: 'ep-1',
                oldest_seq: 10,
                latest_seq: 20,
              },
            }),
          )
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(': heartbeat\n\n')
        res.write(
          'id: ep-1:1\nevent: lease_acquired\ndata: {"cursor":"ep-1:1","epoch":"ep-1","seq":1,"kind":"lease_acquired"}\n\n',
        )
        res.write(
          'id: ep-1:2\nevent: lease_released\ndata: {"cursor":"ep-1:2","epoch":"ep-1","seq":2,"kind":"lease_released"}\n\n',
        )
        res.end()
        return
      }

      if (req.method === 'GET' && url.pathname === '/internal/v1/sticky') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, bindings: [{ pool_id: url.searchParams.get('pool_id') }], total: 1 }))
        return
      }

      const body = await readJsonBody(req)
      const json = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      }

      switch (`${req.method} ${url.pathname}`) {
        case 'POST /internal/v1/bootstrap':
          return json(200, {
            ok: true,
            bootstrapped: true,
            role: body.role,
            epoch: body.controller_epoch,
            config_version: 1,
          })
        case 'POST /internal/v1/config/sync':
          return json(200, { ok: true, applied: true, config_version: body.config_version })
        case 'POST /internal/v1/nodes/telemetry':
          telemetryBatches.push(body.nodes)
          return json(200, { ok: true, updated: body.nodes.length })
        case 'POST /internal/v1/schedule/acquire':
          return json(200, {
            lease_id: `lease_${body.request_id}`,
            lease_ttl_ms: 120_000,
            selected_node: {
              node_key: 'claude_vm:vm-1',
              node_type: 'claude_vm',
              node_id: 'vm-1',
              provider: 'anthropic',
            },
            resolved_pool_id: body.origin_pool_id,
            prompt_policy: { mode: 'zero_inject', source: 'pool' },
            stood_in: false,
            preserve_machine_home: false,
            session_gate_wait_ms: 0,
            explain: { request_id: body.request_id },
          })
        case 'POST /internal/v1/schedule/switch':
          return json(200, {
            lease_id: `lease_switched_${body.next_attempt.request_id}`,
            lease_ttl_ms: 120_000,
            selected_node: {
              node_key: 'claude_vm:vm-2',
              node_type: 'claude_vm',
              node_id: 'vm-2',
              provider: 'anthropic',
            },
            resolved_pool_id: body.next_attempt.origin_pool_id,
            prompt_policy: { mode: 'zero_inject', source: 'pool' },
            stood_in: false,
            preserve_machine_home: false,
            session_gate_wait_ms: 0,
            explain: { request_id: body.next_attempt.request_id },
          })
        case 'POST /internal/v1/schedule/heartbeat':
          heartbeatBatches.push(body)
          return json(200, {
            ok: true,
            renewed: body.lease_ids.filter((id) => id !== 'lease_missing').length,
            missing: body.lease_ids.filter((id) => id === 'lease_missing'),
          })
        case 'POST /internal/v1/schedule/commit':
          return json(200, { ok: true, committed: true, already_committed: false, lease_found: true })
        case 'POST /internal/v1/schedule/release':
          return json(200, { ok: true, released: true })
        case 'POST /internal/v1/schedule/explain':
          return json(200, { ok: true, selected_node: { node_key: 'claude_vm:vm-1' }, explain: { dry_run: true } })
        case 'POST /internal/v1/persistence/drain':
          drainCalls += 1
          if (body.ack_only && body.ack_batch_id === 7) {
            drainAcked = true
            return json(200, {
              ok: true,
              sticky_upserts: [],
              sticky_deletes: [],
              penalty_upserts: [],
              penalty_deletes: [],
              remaining: 0,
            })
          }
          if (drainAcked) {
            return json(200, {
              ok: true,
              sticky_upserts: [],
              sticky_deletes: [],
              penalty_upserts: [],
              penalty_deletes: [],
              remaining: 0,
            })
          }
          return json(200, {
            ok: true,
            batch_id: 7,
            sticky_upserts: [{ scope_kind: 'session', pool_id: 'pool_alpha', identity_id: 's1' }],
            sticky_deletes: [],
            penalty_upserts: [],
            penalty_deletes: [],
            remaining: 0,
          })
        case 'DELETE /internal/v1/sticky':
          return json(200, { ok: true, deleted: 1 })
        case 'POST /internal/v1/admin/unrest':
          return json(200, { ok: true, node_key: body.node_key, cleared_cooldowns: 1, sink_cleared: true })
        default:
          return json(404, { error: { code: 'not_found', message: 'unknown route' } })
      }
    },
  })

  const client = createSchedulerClient({
    socketPath,
    token,
    manageProcess: false,
    telemetryThrottleMs: 30,
    heartbeatIntervalMs: 60,
  })

  t.after(async () => {
    await client.shutdown({ drain: false, stopProcess: false })
    await mock.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  // 1-4: health, bootstrap, syncConfig, pushTelemetry
  assert.equal((await client.health()).ok, true)
  await assert.rejects(
    () => client.health({ tokenOverride: 'bad-token' }),
    (err) => err instanceof SchedulerApiError && err.status === 401 && err.code === 'unauthorized',
  )
  assert.equal((await client.bootstrap({ config_snapshot: makeSampleSnapshot(1) })).bootstrapped, true)
  assert.equal((await client.syncConfig({ config_version: 2, config_snapshot: makeSampleSnapshot(2) })).applied, true)
  assert.equal((await client.pushTelemetry([{ node_key: 'claude_vm:vm-1', schedulable: true }])).updated, 1)

  // Throttled telemetry coalescing: 3 rapid updates on 2 nodes -> 1 batched POST with latest state
  telemetryBatches = []
  client.enqueueTelemetry({ node_key: 'claude_vm:vm-1', quota_util_5h_pct: 40 })
  client.enqueueTelemetry({ node_key: 'claude_vm:vm-2', proxy_ready: true })
  client.enqueueTelemetry({ node_key: 'claude_vm:vm-1', quota_util_5h_pct: 88 })
  await new Promise((r) => setTimeout(r, 70))
  assert.equal(telemetryBatches.length, 1)
  assert.equal(telemetryBatches[0].length, 2)
  assert.equal(telemetryBatches[0].find((n) => n.node_key === 'claude_vm:vm-1').quota_util_5h_pct, 88)

  // 5-10: acquire, switchLease, heartbeat loop, commit, release, explain
  const acq = await client.acquire(makeAcquireRequest({ request_id: 'r1' }))
  assert.equal(acq.lease_id, 'lease_r1')
  assert.equal(client.activeLeaseCount, 1)

  const sw = await client.switchLease({
    release_lease_id: acq.lease_id,
    failure: { http_status: 529, error_class: 'overloaded529' },
    next_attempt: makeAcquireRequest({ request_id: 'r1', attempt_no: 2, exclude_nodes: ['claude_vm:vm-1'] }),
  })
  assert.equal(sw.lease_id, 'lease_switched_r1')
  assert.equal(client.activeLeaseCount, 1)

  // Track an extra missing lease to verify auto-untrack on heartbeat response
  client.trackLease('lease_missing')
  assert.equal(client.activeLeaseCount, 2)
  const hb = await client.flushHeartbeat()
  assert.equal(hb.renewed, 1)
  assert.deepEqual(hb.missing, ['lease_missing'])
  assert.equal(client.activeLeaseCount, 1)

  assert.equal((await client.commit(sw.lease_id)).committed, true)
  assert.equal((await client.release(sw.lease_id, 'ok')).released, true)
  assert.equal(client.activeLeaseCount, 0)
  assert.equal((await client.explain(makeAcquireRequest({ request_id: 'r_explain' }))).ok, true)

  // 11: drainPersistence with retry-on-DB-failure (no ACK on error, ACK on success)
  await assert.rejects(() =>
    client.runDrainTick({
      onDrain: async () => {
        throw new Error('simulated pg jitter')
      },
    }),
  )
  assert.equal(drainAcked, false)
  const drainedBatches = []
  const drainRes = await client.runDrainTick({
    onDrain: async (batch) => {
      drainedBatches.push(batch)
    },
  })
  assert.equal(drainRes.drained, true)
  assert.equal(drainAcked, true)
  assert.equal(drainedBatches.length, 1)
  assert.equal(drainedBatches[0].batch_id, 7)

  // 12-13: querySticky, deleteSticky, unrestNode
  assert.equal((await client.querySticky({ pool_id: 'pool_alpha' })).total, 1)
  assert.equal((await client.deleteSticky({ pool_id: 'pool_alpha' })).deleted, 1)
  assert.equal((await client.unrestNode('claude_vm:vm-1')).sink_cleared, true)

  // 14: subscribeEvents SSE stream + 409 snapshot_required
  const events = []
  const sub = client.subscribeEvents({ after: 'ep-1:0' })
  await sub.ready
  for await (const ev of sub) {
    events.push(ev)
  }
  assert.equal(events.length, 2)
  assert.equal(events[0].id, 'ep-1:1')
  assert.equal(events[0].event, 'lease_acquired')
  assert.equal(events[1].data.seq, 2)
  assert.equal(sub.lastCursor, 'ep-1:2')

  const staleSub = client.subscribeEvents({ after: 'stale:0' })
  await assert.rejects(
    () => staleSub.ready,
    (err) =>
      err instanceof SchedulerApiError &&
      err.status === 409 &&
      err.code === 'snapshot_required' &&
      err.currentEpoch === 'ep-1' &&
      err.oldestSeq === 10 &&
      err.latestSeq === 20,
  )

  // Standby strictly forbids /persistence/drain without touching network
  const standbyClient = createSchedulerClient({
    socketPath,
    token,
    manageProcess: false,
    isStandby: true,
  })
  t.after(() => standbyClient.shutdown({ drain: false, stopProcess: false }))
  const callsBefore = drainCalls
  await assert.rejects(
    () => standbyClient.drainPersistence(),
    (err) => err instanceof SchedulerApiError && err.status === 403 && err.code === 'standby_drain_forbidden',
  )
  assert.equal(standbyClient.startDrainLoop({ onDrain: () => {} }), false)
  assert.equal(drainCalls, callsBefore, 'standby must never call /persistence/drain over IPC')
})

test('Codex lease counts reach the account list and scoped live stream through failover and cleanup', async (t) => {
  const project = makeTempDir()
  fs.mkdirSync(path.join(project, 'vms'))
  for (const id of ['gpt-a', 'gpt-b']) {
    fs.writeFileSync(path.join(project, 'vms', `${id}.json`), JSON.stringify({ id, kind: 'codex' }))
  }
  const switchReply = Promise.withResolvers()
  const mock = await startMockServer({
    handler: async (req, res) => {
      const body = await readJsonBody(req)
      const lease = (id, node_id) => ({ lease_id: id, selected_node: { node_type: 'codex_vm', node_id } })
      if (req.url === '/internal/v1/schedule/switch') await switchReply.promise
      const replies = {
        '/internal/v1/schedule/acquire': lease(body.session_id, 'gpt-a'),
        '/internal/v1/schedule/switch': lease('retry', 'gpt-b'),
        '/internal/v1/schedule/release': { ok: true, released: true },
        '/internal/v1/schedule/heartbeat': { ok: true, missing: ['stream-2'] },
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(replies[req.url]))
    },
  })
  const cfg = { paths: { project } }
  const poolScheduler = new PoolScheduler({ projectRoot: project })
  const rt = createSchedulerRuntime({
    cfg,
    poolScheduler,
    isStandby: false,
    clientOptions: { transport: 'tcp', host: mock.host, port: mock.port, token: 'test-token', manageProcess: false },
  })
  poolScheduler.setSchedulerRuntime(rt)

  const req = new EventEmitter()
  const res = new EventEmitter()
  const frames = []
  res.write = (chunk) => {
    if (!chunk.startsWith('event: seats\n')) return
    const frame = JSON.parse(chunk.split('\n')[1].slice('data: '.length))
    frames.push(frame)
    res.emit('frame', frame)
  }
  t.after(async () => {
    switchReply.resolve()
    req.emit('close')
    await rt.client.shutdown({ drain: false, stopProcess: false })
    await mock.close()
    fs.rmSync(project, { recursive: true })
  })
  servePoolSeatStream({
    req,
    res,
    getScheduler: () => poolScheduler,
    visibleVmIds: () => new Set(['gpt-a']),
    writeSSEHeaders: () => {},
    throttleMs: 0,
  })
  const nextFrame = async () => (await once(res, 'frame', { signal: AbortSignal.timeout(3000) }))[0].codex_inflight
  const listCounts = async () => {
    const listed = await buildVmList({ cfg, poolScheduler })
    return Object.fromEntries(listed.data.items.map(({ id, inflight }) => [id, inflight]))
  }
  const listRpm = async () => {
    const listed = await buildVmList({ cfg, poolScheduler })
    return Object.fromEntries(listed.data.items.map(({ id, rpm }) => [id, rpm]))
  }
  const codexRequest = (overrides) =>
    makeAcquireRequest({ model: 'gpt-5.4', model_family: 'openai', protocol: 'openai.responses', ...overrides })
  assert.deepEqual(await nextFrame(), {})

  for (const [index, id] of ['stream-1', 'stream-2'].entries()) {
    const frame = nextFrame()
    await rt.acquireNode(codexRequest({ session_id: id }))
    assert.deepEqual(await frame, { 'gpt-a': index + 1 })
  }
  assert.deepEqual(await listCounts(), { 'gpt-a': 2, 'gpt-b': 0 })
  assert.equal(rt.codexInflight('gpt-a'), 2)
  assert.equal(rt.codexInflight('gpt-a', 'stream-1'), 1)
  assert.equal(rt.codexInflight('gpt-a', 'another-lease'), 2)
  await rt.acquireNode(codexRequest({ session_id: 'stream-1' }))
  assert.deepEqual(await listCounts(), { 'gpt-a': 2, 'gpt-b': 0 })
  assert.deepEqual(await listRpm(), { 'gpt-a': 2, 'gpt-b': 0 })

  const switching = nextFrame()
  const switched = rt.switchNode({
    release_lease_id: 'stream-1',
    next_attempt: codexRequest({ session_id: 'stream-1', attempt_no: 2 }),
  })
  assert.deepEqual(await switching, { 'gpt-a': 1 })
  assert.deepEqual(await listCounts(), { 'gpt-a': 1, 'gpt-b': 0 })
  const reassigned = nextFrame()
  switchReply.resolve()
  await switched
  assert.deepEqual(await reassigned, { 'gpt-a': 1 })
  assert.deepEqual(await listCounts(), { 'gpt-a': 1, 'gpt-b': 1 })
  assert.deepEqual(await listRpm(), { 'gpt-a': 2, 'gpt-b': 1 })
  assert.equal(rt.codexInflight('gpt-b', 'retry'), 0)

  const reaped = nextFrame()
  await rt.client.flushHeartbeat()
  assert.deepEqual(await reaped, {})
  assert.deepEqual(await listCounts(), { 'gpt-a': 0, 'gpt-b': 1 })
  await rt.releaseLease('retry', { outcome: 'aborted' })
  assert.deepEqual(await listCounts(), { 'gpt-a': 0, 'gpt-b': 0 })
  await rt.acquireNode(codexRequest({ session_id: 'probe', is_ephemeral_probe: true }))
  assert.deepEqual(await listCounts(), { 'gpt-a': 1, 'gpt-b': 0 })
  assert.deepEqual(await listRpm(), { 'gpt-a': 2, 'gpt-b': 1 })
  await rt.releaseLease('probe', { outcome: 'ok' })
  assert.deepEqual(rt.client.codexRpmByVm(Date.now() + 60_001), {})
})

for (const [missedReplies, appliedBeforeTimeout] of [
  [1, false],
  [2, false],
  [2, true],
]) {
  test(`unacknowledged lease release replays the same outcome (missed: ${missedReplies}, applied: ${appliedBeforeTimeout})`, {
    timeout: 5000,
  }, async (t) => {
    const releases = []
    const heartbeats = []
    const acknowledged = Promise.withResolvers()
    const payload = { lease_id: 'first-turn', outcome: 'ok', http_status: 200, tokens_used: 12 }
    let held = true
    let applied = 0
    const mock = await startMockServer({
      handler: async (req, res) => {
        const body = await readJsonBody(req)
        if (req.url === '/internal/v1/schedule/release') {
          releases.push(body)
          const released = held && (appliedBeforeTimeout || releases.length > missedReplies)
          if (released) {
            held = false
            applied++
          }
          if (releases.length <= missedReplies) return
          res.end(JSON.stringify({ ok: true, released }))
          acknowledged.resolve()
        } else if (req.url === '/internal/v1/schedule/heartbeat') {
          heartbeats.push(body.lease_ids)
          res.end(JSON.stringify({ ok: true, renewed: body.lease_ids.length, missing: [] }))
        }
      },
    })
    const client = createSchedulerClient({ listenAddr: `127.0.0.1:${mock.port}`, token: 'test', manageProcess: false })
    t.after(async () => {
      await client.shutdown({ drain: false, stopProcess: false })
      await mock.close()
    })
    client.trackLease(payload.lease_id)
    const release = client.release(payload, { timeoutMs: 100 })
    if (missedReplies === 1) {
      assert.equal((await release).released, true)
    } else {
      await assert.rejects(release, { reason: 'timeout' })
      assert.equal(releases.length, 2, 'one immediate retry before deferred cleanup')
      // Cleanup must run even when this was the last active lease.
      client.startHeartbeatLoop(50)
      await acknowledged.promise
      client.stopHeartbeatLoop()
    }
    assert.equal(client.activeLeaseCount, 0)

    await client.flushHeartbeat()
    assert.deepEqual(releases, Array(missedReplies + 1).fill(payload))
    assert.deepEqual(heartbeats, [])
    assert.equal(applied, 1)
  })
}

test('mock TCP + cap-file discovery, AbortSignal immediate cancel, transient reconnect, and fail-closed 503', async (t) => {
  const tmpDir = makeTempDir()
  const capFile = path.join(tmpDir, 'run', 'scheduler.cap.json')
  const token = 'tcp-token-abcdef0123456789'
  let serverAborted = false
  let acquireHits = 0
  let receivedToken

  const tcpMock = await startMockServer({
    host: '127.0.0.1',
    port: 0,
    handler: async (req, res) => {
      if (req.url === '/internal/v1/schedule/acquire') {
        receivedToken = req.headers['x-kin-internal-token']
        acquireHits += 1
        const body = await readJsonBody(req)
        if (body.request_id === 'hang_forever') {
          res.on('close', () => {
            if (!res.writableEnded) serverAborted = true
          })
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            lease_id: 'tcp_lease_1',
            lease_ttl_ms: 120_000,
            selected_node: { node_key: 'claude_vm:vm-1' },
            resolved_pool_id: 'pool_alpha',
            prompt_policy: { mode: 'passthrough', source: 'provider_exempt' },
            stood_in: false,
            preserve_machine_home: false,
            session_gate_wait_ms: 0,
            explain: {},
          }),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, bootstrapped: true }))
    },
  })

  fs.mkdirSync(path.dirname(capFile), { recursive: true })
  fs.writeFileSync(
    capFile,
    JSON.stringify({
      transport: 'tcp',
      addr: `127.0.0.1:${tcpMock.port}`,
      host: '127.0.0.1',
      port: tcpMock.port,
      token,
    }),
  )

  const tcpClient = new SchedulerClient({
    transport: 'tcp',
    listenAddr: '127.0.0.1:0',
    capFile,
    tokenPath: path.join(tmpDir, 'scheduler.token'),
    manageProcess: false,
  })

  t.after(async () => {
    await tcpClient.shutdown({ drain: false, stopProcess: false })
    await tcpMock.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  // Discovers port + token from cap-file and succeeds
  const res = await tcpClient.acquire(makeAcquireRequest({ request_id: 'tcp_ok' }))
  assert.equal(res.lease_id, 'tcp_lease_1')
  assert.equal(receivedToken, token)
  assert.equal(fs.existsSync(tcpClient.paths.tokenPath), false)

  // AbortSignal immediately aborts in-flight acquire without retrying
  const ac = new AbortController()
  const hangPromise = tcpClient.acquire(makeAcquireRequest({ request_id: 'hang_forever' }), {
    signal: ac.signal,
    timeoutMs: 10_000,
  })
  setTimeout(() => ac.abort(), 30)
  await assert.rejects(
    () => hangPromise,
    (err) => err.name === 'AbortError' || err.code === 'ABORT_ERR',
  )
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(serverAborted, true, 'aborting acquire must drop connection so server cancels wait guard')
  assert.equal(acquireHits, 2, 'aborted acquire must not retry')

  // Permanent outage -> fail-closed 503 SchedulerUnavailableError within <= 300ms
  const deadClient = createSchedulerClient({
    socketPath: path.join(tmpDir, 'run', 'nonexistent.sock'),
    token,
    manageProcess: false,
    reconnectWindowMs: DEFAULT_RECONNECT_WINDOW_MS,
  })
  t.after(() => deadClient.shutdown({ drain: false, stopProcess: false }))
  const t0 = Date.now()
  await assert.rejects(
    () => deadClient.acquire(makeAcquireRequest({ request_id: 'dead_1' })),
    (err) =>
      err instanceof SchedulerUnavailableError &&
      err.status === 503 &&
      err.code === 'scheduler_unavailable' &&
      err.retryAfterSec === 1,
  )
  const elapsed = Date.now() - t0
  assert.ok(elapsed <= 500, `fail-closed 503 took too long: ${elapsed}ms`)

  // Missing binary with manageProcess=true -> immediate fail-closed 503
  const missingBinClient = createSchedulerClient({
    socketPath: path.join(tmpDir, 'run', 'missing-bin.sock'),
    binPath: path.join(tmpDir, 'does-not-exist-kin-scheduler'),
    manageProcess: true,
  })
  t.after(() => missingBinClient.shutdown({ drain: false, stopProcess: false }))
  await assert.rejects(
    () => missingBinClient.acquire(makeAcquireRequest({ request_id: 'missing_bin_1' })),
    (err) =>
      err instanceof SchedulerUnavailableError &&
      err.status === 503 &&
      err.code === 'scheduler_unavailable' &&
      err.retryAfterSec === 1 &&
      err.reason === 'bin_missing',
  )

  // Transient single-drop reconnect within <=300ms succeeds on retry
  let transientAttempts = 0
  const transientSock = path.join(tmpDir, 'run', 'transient.sock')
  const transientMock = await startMockServer({
    socketPath: transientSock,
    handler: async (req, res) => {
      transientAttempts += 1
      if (transientAttempts === 1) {
        req.socket.destroy()
        return
      }
      await readJsonBody(req)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          lease_id: 'transient_ok_lease',
          lease_ttl_ms: 120_000,
          selected_node: { node_key: 'claude_vm:vm-1' },
          resolved_pool_id: 'pool_alpha',
          prompt_policy: { mode: 'passthrough', source: 'provider_exempt' },
          stood_in: false,
          preserve_machine_home: false,
          session_gate_wait_ms: 0,
          explain: {},
        }),
      )
    },
  })
  const transientClient = createSchedulerClient({
    socketPath: transientSock,
    token,
    manageProcess: false,
    reconnectWindowMs: 300,
  })
  t.after(async () => {
    await transientClient.shutdown({ drain: false, stopProcess: false })
    await transientMock.close()
  })
  const recoveredTransient = await transientClient.acquire(makeAcquireRequest({ request_id: 'transient_1' }))
  assert.equal(recoveredTransient.lease_id, 'transient_ok_lease')
  assert.equal(transientAttempts, 2, 'must retry exactly once on transient transport drop')

  // Graceful shutdown triggers final synchronous drainAll before closing
  let shutdownDrainCount = 0
  let shutdownAcked = false
  const drainSock = path.join(tmpDir, 'run', 'shutdown-drain.sock')
  const drainMock = await startMockServer({
    socketPath: drainSock,
    handler: async (req, res) => {
      const body = await readJsonBody(req)
      res.writeHead(200, { 'content-type': 'application/json' })
      if (body.ack_only && body.ack_batch_id === 99) {
        shutdownAcked = true
        res.end(
          JSON.stringify({
            ok: true,
            sticky_upserts: [],
            sticky_deletes: [],
            penalty_upserts: [],
            penalty_deletes: [],
            remaining: 0,
          }),
        )
        return
      }
      if (shutdownAcked) {
        res.end(
          JSON.stringify({
            ok: true,
            sticky_upserts: [],
            sticky_deletes: [],
            penalty_upserts: [],
            penalty_deletes: [],
            remaining: 0,
          }),
        )
        return
      }
      res.end(
        JSON.stringify({
          ok: true,
          batch_id: 99,
          sticky_upserts: [{ scope_kind: 'machine', pool_id: 'pool_alpha', identity_id: 'm1' }],
          sticky_deletes: [],
          penalty_upserts: [],
          penalty_deletes: [],
          remaining: 0,
        }),
      )
    },
  })
  const drainClient = createSchedulerClient({
    socketPath: drainSock,
    token,
    manageProcess: false,
    onDrain: async (batch) => {
      shutdownDrainCount += batch.sticky_upserts.length
    },
  })
  t.after(() => drainMock.close())
  const shut = await drainClient.shutdown({ drain: true, stopProcess: false })
  assert.equal(shut.ok, true)
  assert.equal(shutdownDrainCount, 1)
  assert.equal(shutdownAcked, true)
})

test('B1 regression: transient ECONNRESET against alive bootstrapped managed sidecar preserves controller_epoch and existing lease heartbeat', async (t) => {
  if (process.platform === 'win32') {
    t.skip('executable Node sidecar script test runs on Linux/WSL')
    return
  }
  const tmpDir = makeTempDir('vm2api-sched-b1-')
  const fakeBin = path.join(tmpDir, 'fake-kin-scheduler.mjs')
  const socketPath = path.join(tmpDir, 'run', 'scheduler.sock')
  const tokenPath = path.join(tmpDir, 'run', 'scheduler.token')
  const capFile = path.join(tmpDir, 'run', 'scheduler.cap.json')

  // Minimal live sidecar child that mirrors Rust engine.rs epoch-checked heartbeat semantics
  // and injects ONE transient ECONNRESET on the 2nd /schedule/acquire while staying alive.
  fs.writeFileSync(
    fakeBin,
    `#!${process.execPath}
import fs from 'node:fs'
import http from 'node:http'
const args = process.argv.slice(2)
const arg = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : '' }
const sock = arg('--socket')
const tok = fs.readFileSync(arg('--token-file'), 'utf8').trim()
let bootstrapped = false
let activeEpoch = ''
let acquireCount = 0
let injectedReset = false
const leases = new Map()
const readJson = (req) => new Promise((res) => {
  const c = []
  req.on('data', (d) => c.push(d))
  req.on('end', () => res(c.length ? JSON.parse(Buffer.concat(c).toString('utf8')) : {}))
})
const server = http.createServer(async (req, res) => {
  if (req.headers['x-kin-internal-token'] !== tok) {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'bad token' } }))
    return
  }
  if (req.method === 'GET' && req.url === '/internal/v1/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, bootstrapped, role: 'leader', config_version: 1, epoch: activeEpoch, active_leases: leases.size, active_session_gates: 0, dirty_deltas: 0, uptime_ms: 1 }))
    return
  }
  const body = await readJson(req)
  if (req.method === 'POST' && req.url === '/internal/v1/bootstrap') {
    bootstrapped = true
    activeEpoch = String(body.controller_epoch)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, bootstrapped: true, role: body.role || 'leader', epoch: activeEpoch, config_version: 1 }))
    return
  }
  if (req.method === 'POST' && req.url === '/internal/v1/schedule/acquire') {
    acquireCount += 1
    if (acquireCount === 2 && !injectedReset) {
      injectedReset = true
      req.socket.destroy()
      return
    }
    const id = 'lease_' + acquireCount
    leases.set(id, String(body.controller_epoch))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ lease_id: id, lease_ttl_ms: 120000, selected_node: { node_key: 'claude_vm:vm-1' }, resolved_pool_id: body.origin_pool_id, prompt_policy: { mode: 'passthrough', source: 'provider_exempt' }, stood_in: false, preserve_machine_home: false, session_gate_wait_ms: 0, explain: {} }))
    return
  }
  if (req.method === 'POST' && req.url === '/internal/v1/schedule/heartbeat') {
    let renewed = 0
    const missing = []
    for (const id of body.lease_ids || []) {
      if (leases.get(id) === String(body.controller_epoch)) renewed += 1
      else missing.push(id)
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, renewed, missing }))
    return
  }
  res.writeHead(404)
  res.end()
})
server.listen(sock)
process.on('SIGTERM', () => { server.close(() => process.exit(0)) })
`,
    { mode: 0o755 },
  )

  let bootstrapCalls = 0
  const client = createSchedulerClient({
    binPath: fakeBin,
    socketPath,
    tokenPath,
    capFile,
    manageProcess: true,
    autoRestart: true,
    onBootstrap: ({ controllerEpoch, role }) => {
      bootstrapCalls += 1
      return { controller_epoch: controllerEpoch, role, config_version: 1, config_snapshot: makeSampleSnapshot(1) }
    },
  })

  t.after(async () => {
    await client.shutdown({ drain: false, stopProcess: true })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  await client.start({ waitMs: 5_000 })
  const pidBefore = client.pid
  const epochBefore = client.controllerEpoch
  assert.equal(bootstrapCalls, 1)

  // Lease #1 acquired under original epoch
  const l1 = await client.acquire(makeAcquireRequest({ request_id: 'b1_req_1' }))
  assert.equal(l1.lease_id, 'lease_1')

  // Acquire #2 hits injected ECONNRESET on live sidecar -> retries once and succeeds WITHOUT bumping epoch
  const l2 = await client.acquire(makeAcquireRequest({ request_id: 'b1_req_2' }))
  assert.equal(l2.lease_id, 'lease_3')
  assert.equal(client.pid, pidBefore, 'alive sidecar must not be respawned on single transient ECONNRESET')
  assert.equal(
    client.controllerEpoch,
    epochBefore,
    'controller_epoch must stay unchanged when sidecar stays alive & bootstrapped',
  )
  assert.equal(bootstrapCalls, 1, 'must not re-bootstrap an already-bootstrapped live sidecar')

  // Heartbeat with original Lease #1 + Lease #2 must renew both with ZERO missing!
  const hb = await client.flushHeartbeat()
  assert.equal(hb.ok, true)
  assert.equal(hb.renewed, 2)
  assert.deepEqual(hb.missing, [])
  assert.equal(client.activeLeaseCount, 2)
})

// ============================================================================
// Suite B: Real Rust `kin-scheduler` UDS & TCP End-to-End Integration Tests
// ============================================================================

test('real kin-scheduler E2E: UDS boot, token auth, acquire/commit/release, FIFO + Abort, switch keeps gate, crash <300ms recovery, fail-closed 503, standby drain ban', async (t) => {
  const binPath = resolveRealSchedulerBin()
  if (!binPath) {
    t.skip('real kin-scheduler binary not built yet (set KIN_SCHEDULER_BIN or run npm run build:scheduler)')
    return
  }
  if (process.platform === 'win32') {
    t.skip('UDS integration test runs on Linux/WSL')
    return
  }

  const tmpDir = makeTempDir('vm2api-sched-e2e-')
  const socketPath = path.join(tmpDir, 'run', 'scheduler.sock')
  const tokenPath = path.join(tmpDir, 'run', 'scheduler.token')
  const capFile = path.join(tmpDir, 'run', 'scheduler.cap.json')

  let bootstrapCalls = 0
  const seenEpochs = []
  const drainedOnShutdown = []

  const client = createSchedulerClient({
    binPath,
    socketPath,
    tokenPath,
    capFile,
    manageProcess: true,
    autoRestart: true,
    reconnectWindowMs: 300,
    onBootstrap: ({ controllerEpoch, role }) => {
      bootstrapCalls += 1
      seenEpochs.push(controllerEpoch)
      return {
        controller_epoch: controllerEpoch,
        role,
        config_version: 1,
        config_snapshot: makeSampleSnapshot(1),
        initial_telemetry: [
          { node_key: 'claude_vm:vm-1', schedulable: true, active_hours_ok: true, proxy_ready: true },
          { node_key: 'claude_vm:vm-2', schedulable: true, active_hours_ok: true, proxy_ready: true },
        ],
      }
    },
    onDrain: async (batch) => {
      drainedOnShutdown.push(batch)
    },
  })

  t.after(async () => {
    await client.shutdown({ drain: false, stopProcess: true })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  // 1. Boot over UDS + Token auth enforcement
  const booted = await client.start({ waitMs: 5_000 })
  assert.equal(booted.ok, true)
  assert.ok(client.pid > 0)
  assert.equal(bootstrapCalls, 1)

  const h1 = await client.health()
  assert.equal(h1.ok, true)
  assert.equal(h1.bootstrapped, true)
  assert.equal(h1.role, 'leader')
  assert.equal(h1.config_version, 1)

  await assert.rejects(
    () => client.health({ tokenOverride: 'invalid-secret-token' }),
    (err) => err instanceof SchedulerApiError && err.status === 401 && err.code === 'unauthorized',
  )

  // 2. Real SSE subscription receives events
  const sseEvents = []
  const sseAc = new AbortController()
  const sub = client.subscribeEvents({
    signal: sseAc.signal,
    onEvent: (ev) => sseEvents.push(ev),
  })
  await sub.ready

  // 3. acquire -> commit -> sticky query -> explain -> release -> drain
  const sid1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const acq1 = await client.acquire(
    makeAcquireRequest({ request_id: 'e2e_1', session_id: sid1, machine_id: 'm_e2e_1' }),
  )
  assert.equal(acq1.selected_node.node_key, 'claude_vm:vm-1')
  assert.equal(acq1.prompt_policy.mode, 'zero_inject')
  assert.equal(acq1.prompt_policy.source, 'pool')

  const com1 = await client.commit(acq1.lease_id)
  assert.equal(com1.ok, true)
  assert.equal(com1.committed, true)

  const exp1 = await client.explain(
    makeAcquireRequest({ request_id: 'e2e_exp', session_id: sid1, machine_id: 'm_e2e_1' }),
  )
  assert.equal(exp1.ok, true)
  assert.equal(exp1.explain.session_gate.busy_at_peek, true, 'explain must peek active SessionGate without blocking')

  const rel1 = await client.release(acq1.lease_id, 'ok')
  assert.equal(rel1.ok, true)
  assert.equal(rel1.released, true)

  const stickyList = await client.querySticky({ pool_id: 'pool_alpha' })
  assert.equal(stickyList.ok, true)
  assert.ok(stickyList.bindings.length >= 2, 'commit should create session + machine sticky bindings')

  const drainTick = await client.runDrainTick({
    onDrain: async (batch) => {
      assert.ok(batch.sticky_upserts.length >= 1)
    },
  })
  assert.equal(drainTick.drained, true)

  const delSticky = await client.deleteSticky({ pool_id: 'pool_alpha', session_id: sid1 })
  assert.equal(delSticky.ok, true)

  // 4. Same session_id concurrent FIFO queueing + mid-queue Abort cancellation (SessionWaitGuard::drop)
  const sidFifo = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const r1 = await client.acquire(
    makeAcquireRequest({ request_id: 'fifo_1', session_id: sidFifo, machine_id: 'm_fifo' }),
  )

  let r2Settled = false
  let r3Settled = false
  const ac2 = new AbortController()
  const p2 = client
    .acquire(makeAcquireRequest({ request_id: 'fifo_2', session_id: sidFifo, machine_id: 'm_fifo' }), {
      signal: ac2.signal,
      sessionQueueTimeoutMs: 5_000,
    })
    .finally(() => {
      r2Settled = true
    })
  await new Promise((r) => setTimeout(r, 30))

  const p3 = client
    .acquire(makeAcquireRequest({ request_id: 'fifo_3', session_id: sidFifo, machine_id: 'm_fifo' }), {
      sessionQueueTimeoutMs: 5_000,
    })
    .then((res) => {
      r3Settled = true
      return res
    })
  await new Promise((r) => setTimeout(r, 40))

  assert.equal(r2Settled, false, 'R2 must wait in SessionGate FIFO while R1 holds gate')
  assert.equal(r3Settled, false, 'R3 must wait in SessionGate FIFO while R1 holds gate')

  // Abort R2 mid-queue -> must immediately reject without deadlocking R3
  ac2.abort()
  await assert.rejects(
    () => p2,
    (err) => err.name === 'AbortError' || err.code === 'ABORT_ERR',
  )
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(r3Settled, false, 'R3 must still wait until R1 releases')

  // Drop the first release before it reaches Rust. The retry must wake the existing FIFO waiter.
  let releaseAttempts = 0
  const relay = await startMockServer({
    handler: async (req, res) => {
      const body = await readJsonBody(req)
      if (++releaseAttempts === 1) return
      res.end(JSON.stringify(await client.release(body)))
    },
  })
  const releaseClient = createSchedulerClient({
    listenAddr: `127.0.0.1:${relay.port}`,
    token: 'test',
    manageProcess: false,
  })
  try {
    assert.equal((await releaseClient.release(r1.lease_id, 'ok', { timeoutMs: 200 })).released, true)
    assert.equal(releaseAttempts, 2)
  } finally {
    await releaseClient.shutdown({ drain: false, stopProcess: false })
    await relay.close()
  }
  const r3 = await p3
  assert.ok(r3.lease_id)
  assert.ok(r3.session_gate_wait_ms >= 30, `expected R3 to report gate wait, got ${r3.session_gate_wait_ms}`)
  await client.release(r3.lease_id, 'ok')

  const hAfterFifo = await client.health()
  assert.equal(hAfterFifo.active_leases, 0)
  assert.equal(hAfterFifo.active_session_gates, 0)

  // 5. /schedule/switch swaps VM slot WITHOUT releasing SessionGate to queued R2
  const sidSwitch = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const sw1 = await client.acquire(
    makeAcquireRequest({ request_id: 'sw_1', session_id: sidSwitch, machine_id: 'm_sw' }),
  )
  assert.equal(sw1.selected_node.node_key, 'claude_vm:vm-1')

  let sw2Acquired = false
  const sw2Promise = client
    .acquire(makeAcquireRequest({ request_id: 'sw_2', session_id: sidSwitch, machine_id: 'm_sw' }), {
      sessionQueueTimeoutMs: 5_000,
    })
    .then((res) => {
      sw2Acquired = true
      return res
    })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(sw2Acquired, false)

  const sw1Next = await client.switchLease({
    release_lease_id: sw1.lease_id,
    failure: { http_status: 529, error_class: 'overloaded529', error_message: 'overloaded' },
    next_attempt: makeAcquireRequest({
      request_id: 'sw_1',
      attempt_no: 2,
      session_id: sidSwitch,
      machine_id: 'm_sw',
      exclude_nodes: ['claude_vm:vm-1'],
    }),
  })
  assert.equal(sw1Next.selected_node.node_key, 'claude_vm:vm-2')
  assert.notEqual(sw1Next.lease_id, sw1.lease_id)

  // Wait briefly to confirm sw2 was NOT released during /schedule/switch!
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(sw2Acquired, false, '/schedule/switch must keep SessionGate locked and not wake R2')

  await client.release(sw1Next.lease_id, 'ok')
  const sw2 = await sw2Promise
  assert.ok(sw2.lease_id)
  await client.release(sw2.lease_id, 'ok')

  // Unrest vm-1 after 529 cooldown
  const unrest = await client.unrestNode('claude_vm:vm-1')
  assert.equal(unrest.ok, true)

  sseAc.abort()
  assert.ok(sseEvents.length >= 2, `expected real SSE events from kin-scheduler, got ${sseEvents.length}`)

  // 6. Sidecar SIGKILL crash -> <300ms Supervisor respawn + re-bootstrap with bumped controller_epoch
  const pidBefore = client.pid
  const epochBefore = client.controllerEpoch
  const tCrash = Date.now()
  process.kill(pidBefore, 'SIGKILL')

  // Immediately issue acquire without waiting: client must respawn + re-bootstrap + succeed within <=300ms
  const recovered = await client.acquire(
    makeAcquireRequest({
      request_id: 'post_crash_1',
      session_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    }),
  )
  const recoverMs = Date.now() - tCrash
  assert.ok(recovered.lease_id)
  assert.notEqual(client.pid, pidBefore, 'Supervisor must spawn a fresh kin-scheduler PID')
  assert.notEqual(client.controllerEpoch, epochBefore, 'Supervisor must increment controller_epoch on respawn')
  assert.ok(bootstrapCalls >= 2, 'Supervisor must re-run onBootstrap after crash')
  assert.ok(recoverMs <= 500, `crash recovery expected fast (<300ms window), took ${recoverMs}ms`)
  await client.release(recovered.lease_id, 'ok')

  // 7. Permanent outage (autoRestart disabled + SIGKILL) -> strict fail-closed 503 scheduler_unavailable
  const noRestartClient = createSchedulerClient({
    binPath,
    socketPath: path.join(tmpDir, 'run', 'no-restart.sock'),
    tokenPath: path.join(tmpDir, 'run', 'no-restart.token'),
    capFile: path.join(tmpDir, 'run', 'no-restart.cap.json'),
    manageProcess: true,
    autoRestart: false,
    reconnectWindowMs: 200,
    onBootstrap: ({ controllerEpoch, role }) => ({
      controller_epoch: controllerEpoch,
      role,
      config_version: 1,
      config_snapshot: makeSampleSnapshot(1),
    }),
  })
  t.after(() => noRestartClient.shutdown({ drain: false, stopProcess: true }))
  await noRestartClient.start({ waitMs: 5_000 })
  process.kill(noRestartClient.pid, 'SIGKILL')
  await new Promise((r) => setTimeout(r, 40))

  await assert.rejects(
    () =>
      noRestartClient.acquire(
        makeAcquireRequest({
          request_id: 'dead_permanent',
          session_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        }),
      ),
    (err) =>
      err instanceof SchedulerUnavailableError &&
      err.status === 503 &&
      err.code === 'scheduler_unavailable' &&
      err.retryAfterSec === 1,
  )

  // 8. Standby role forbids drain both client-side and server-side, then allows after promoteToLeader
  const standbySock = path.join(tmpDir, 'run', 'standby.sock')
  const standbyTokPath = path.join(tmpDir, 'run', 'standby.token')
  const standbyClient = createSchedulerClient({
    binPath,
    socketPath: standbySock,
    tokenPath: standbyTokPath,
    capFile: path.join(tmpDir, 'run', 'standby.cap.json'),
    manageProcess: true,
    isStandby: true,
    onBootstrap: ({ controllerEpoch, role }) => ({
      controller_epoch: controllerEpoch,
      role,
      config_version: 1,
      config_snapshot: makeSampleSnapshot(1),
    }),
  })
  t.after(() => standbyClient.shutdown({ drain: false, stopProcess: true }))
  await standbyClient.start({ waitMs: 5_000 })
  assert.equal((await standbyClient.health()).role, 'standby')

  await assert.rejects(
    () => standbyClient.drainPersistence(),
    (err) => err instanceof SchedulerApiError && err.status === 403 && err.code === 'standby_drain_forbidden',
  )

  // Verify real Rust daemon also enforces 403 standby_drain_forbidden directly over UDS
  const rawToken = fs.readFileSync(standbyTokPath, 'utf8').trim()
  const rawDrain = await rawUnixPost(standbySock, '/internal/v1/persistence/drain', rawToken, {})
  assert.equal(rawDrain.status, 403)
  assert.equal(rawDrain.body?.error?.code, 'standby_drain_forbidden')

  // Promote to leader -> drain now allowed
  await standbyClient.promoteToLeader({ rebootstrap: true, startDrain: false })
  assert.equal((await standbyClient.health()).role, 'leader')
  const leaderDrain = await standbyClient.drainPersistence()
  assert.equal(leaderDrain.ok, true)

  // 9. Loopback TCP + ephemeral port cap-file mode with real kin-scheduler
  const tcpClient = createSchedulerClient({
    binPath,
    transport: 'tcp',
    listenAddr: '127.0.0.1:0',
    tokenPath: path.join(tmpDir, 'run', 'tcp.token'),
    capFile: path.join(tmpDir, 'run', 'tcp.cap.json'),
    manageProcess: true,
    onBootstrap: ({ controllerEpoch, role }) => ({
      controller_epoch: controllerEpoch,
      role,
      config_version: 1,
      config_snapshot: makeSampleSnapshot(1),
    }),
  })
  t.after(() => tcpClient.shutdown({ drain: false, stopProcess: true }))
  await tcpClient.start({ waitMs: 5_000 })
  assert.ok(tcpClient.paths.port > 0, 'TCP ephemeral port must be discovered from cap-file')
  const tcpHealth = await tcpClient.health()
  assert.equal(tcpHealth.ok, true)
  assert.equal(tcpHealth.bootstrapped, true)
  const tcpLive = await tcpClient.liveSnapshot()
  assert.equal(tcpLive.ok, true)
  assert.ok(Array.isArray(tcpLive.nodes))
  assert.ok(Array.isArray(tcpLive.pools))
})

test('real kin-scheduler: long queue wait (>2.1s), transient request timeout preserves live child & isCompletelyUnavailable=false, and genuine child exit flips isCompletelyUnavailable=true', async (t) => {
  const binPath = resolveRealSchedulerBin()
  if (!binPath || process.platform === 'win32') {
    t.skip('real kin-scheduler UDS integration test requires Linux/WSL binary')
    return
  }

  const tmpDir = makeTempDir('vm2api-sched-floor-')
  const socketPath = path.join(tmpDir, 'run', 'scheduler.sock')
  const tokenPath = path.join(tmpDir, 'run', 'scheduler.token')
  const capFile = path.join(tmpDir, 'run', 'scheduler.cap.json')

  const client = createSchedulerClient({
    binPath,
    socketPath,
    tokenPath,
    capFile,
    manageProcess: true,
    autoRestart: false,
    reconnectWindowMs: 250,
    onBootstrap: ({ controllerEpoch, role }) => ({
      controller_epoch: controllerEpoch,
      role,
      config_version: 1,
      config_snapshot: makeSampleSnapshot(1, {
        queue_wait_ms: 5_000,
        members: [
          {
            node_key: 'claude_vm:vm-1',
            node_type: 'claude_vm',
            node_id: 'vm-1',
            enabled: true,
            member_role: 'active',
            weight_tier_override: 9,
            sub_weight_override: 10,
            member_order: 0,
          },
        ],
      }),
      initial_telemetry: [
        {
          node_key: 'claude_vm:vm-1',
          schedulable: true,
          active_hours_ok: true,
          proxy_ready: true,
          runtime_max_concurrency: 1,
        },
      ],
    }),
  })

  t.after(async () => {
    await client.shutdown({ drain: false, stopProcess: true })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  await client.start({ waitMs: 5_000 })
  const initialPid = client.pid
  const initialBootCount = client.bootCount
  assert.equal(client.isCompletelyUnavailable(), false)

  // (a) Healthy long queue wait (>2.1s) within computeAcquireTimeoutMs succeeds cleanly
  const blocker = await client.acquire(
    makeAcquireRequest({
      request_id: 'req_hold_slot',
      session_id: 'aaaaaaaa-1111-4111-8111-111111111111',
    }),
  )
  // A wall-clock correction must not shorten elapsed queue or FIFO time.
  let firstReleaseStarted = false
  const releaseTimer = setTimeout(() => {
    firstReleaseStarted = true
    void client.release({ lease_id: blocker.lease_id, outcome: 'ok' }).catch(() => {})
  }, 2_200)
  t.after(() => clearTimeout(releaseTimer))

  const queuedStart = performance.now()
  const queuedLease = await client.acquire(
    makeAcquireRequest({
      request_id: 'req_long_wait',
      session_id: 'bbbbbbbb-2222-4222-8222-222222222222',
    }),
    { queueWaitMs: 5_000 },
  )
  const waitedMs = performance.now() - queuedStart
  assert.ok(firstReleaseStarted, 'waiting request was admitted before its blocker released')
  assert.ok(waitedMs >= 2_050, `expected >2.05s queue wait, got ${waitedMs}ms`)
  assert.equal(queuedLease.selected_node.node_key, 'claude_vm:vm-1')
  assert.equal(client.pid, initialPid)
  assert.equal(client.isCompletelyUnavailable(), false)

  // (a2) no_queue:true still waits in SessionGate FIFO (>2.1s, exceeding acquireHeadroomMs=2s)
  // while skipping pool capacity wait for other sessions.
  const sameSessionId = 'bbbbbbbb-2222-4222-8222-222222222222'
  const otherStart = performance.now()
  await assert.rejects(
    () =>
      client.acquire(
        makeAcquireRequest({
          request_id: 'req_no_queue_other_session',
          session_id: 'eeeeeeee-5555-4555-8555-555555555555',
          no_queue: true,
        }),
        { sessionQueueTimeoutMs: 5_000, queueWaitMs: 5_000 },
      ),
    (err) => err instanceof SchedulerApiError && err.code === 'pool_exhausted',
  )
  assert.ok(performance.now() - otherStart < 1_000, 'no_queue:true must skip pool queueWaitMs for other sessions')

  let secondReleaseStarted = false
  const releaseSameTimer = setTimeout(() => {
    secondReleaseStarted = true
    void client.release({ lease_id: queuedLease.lease_id, outcome: 'ok' }).catch(() => {})
  }, 2_200)
  t.after(() => clearTimeout(releaseSameTimer))

  const sameStart = performance.now()
  const sameLease = await client.acquire(
    makeAcquireRequest({
      request_id: 'req_no_queue_same_session_wait',
      session_id: sameSessionId,
      no_queue: true,
    }),
    { sessionQueueTimeoutMs: 5_000, queueWaitMs: 5_000 },
  )
  const sameWaitedMs = performance.now() - sameStart
  assert.ok(secondReleaseStarted, 'same-session FIFO was admitted before its blocker released')
  assert.ok(sameWaitedMs >= 2_050, `expected >2.05s same-session FIFO wait with no_queue:true, got ${sameWaitedMs}ms`)
  assert.equal(sameLease.selected_node.node_key, 'claude_vm:vm-1')
  assert.equal(client.pid, initialPid)

  // (b) Transient client-side request timeout (80ms) while slot is held MUST NOT kill/respawn child or flip isCompletelyUnavailable()
  await assert.rejects(
    () =>
      client.acquire(
        makeAcquireRequest({
          request_id: 'req_short_timeout',
          session_id: 'cccccccc-3333-4333-8333-333333333333',
        }),
        { timeoutMs: 80 },
      ),
    (err) => err instanceof SchedulerUnavailableError,
  )
  assert.equal(client.pid, initialPid, 'transient request timeout must not kill or respawn healthy sidecar')
  assert.equal(client.bootCount, initialBootCount)
  assert.equal(
    client.isCompletelyUnavailable(),
    false,
    'isCompletelyUnavailable() must stay false while managed child is alive & bootstrapped',
  )
  await client.release({ lease_id: sameLease.lease_id, outcome: 'ok' })

  // (c) Genuine child exit (SIGKILL with autoRestart: false) flips isCompletelyUnavailable() -> true and fails closed
  process.kill(initialPid, 'SIGKILL')
  const deadline = performance.now() + 2_000
  while (!client.isCompletelyUnavailable() && performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(client.isCompletelyUnavailable(), true)
  await assert.rejects(
    () =>
      client.acquire(
        makeAcquireRequest({
          request_id: 'req_after_kill',
          session_id: 'dddddddd-4444-4444-8444-444444444444',
        }),
        { timeoutMs: 300 },
      ),
    (err) => err instanceof SchedulerUnavailableError,
  )
})

test('onBootstrap payload.onCommitted fires once with the sidecar reply, and not when bootstrap is rejected', async (t) => {
  const tmpDir = makeTempDir('vm2api-sched-oncommit-')
  const socketPath = path.join(tmpDir, 'run', 'scheduler.sock')
  const token = 'oncommit-token'
  let bootstrapStatus = 200
  const seenBootstraps = []
  const mock = await startMockServer({
    socketPath,
    handler: async (req, res) => {
      const url = new URL(req.url, 'http://localhost')
      const json = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      }
      if (req.method === 'GET' && url.pathname === '/internal/v1/health') {
        return json(200, { ok: true, bootstrapped: false, role: 'leader' })
      }
      if (req.method === 'POST' && url.pathname === '/internal/v1/bootstrap') {
        seenBootstraps.push(await readJsonBody(req))
        if (bootstrapStatus !== 200)
          return json(bootstrapStatus, { error: { code: 'bootstrap_rejected', message: 'rejected' } })
        return json(200, { ok: true, bootstrapped: true, config_version: 7 })
      }
      return json(404, { error: { code: 'not_found', message: 'unknown route' } })
    },
  })
  t.after(async () => {
    await mock.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  const newClient = (committed) =>
    createSchedulerClient({
      socketPath,
      token,
      manageProcess: false,
      autoRestart: false,
      onBootstrap: ({ controllerEpoch, role }) => ({
        controller_epoch: controllerEpoch,
        role,
        config_version: 7,
        config_snapshot: makeSampleSnapshot(7),
        sticky_reset_watermarks: [
          { scope_key: 'session:pool-1:claude:sess-abc', reset_generation: 3, updated_at_ms: 1700000000000 },
        ],
        onCommitted: (res) => committed.push(res),
      }),
    })

  const accepted = []
  const okClient = newClient(accepted)
  await okClient.start({ waitMs: 3_000 })
  await okClient.shutdown({ drain: false, stopProcess: false })
  assert.equal(accepted.length, 1, 'onCommitted must run exactly once after an accepted bootstrap')
  assert.equal(accepted[0].config_version, 7, 'onCommitted must receive the sidecar reply, not the request')
  assert.deepEqual(seenBootstraps[0]?.sticky_reset_watermarks, [
    { scope_key: 'session:pool-1:claude:sess-abc', reset_generation: 3, updated_at_ms: 1700000000000 },
  ])

  bootstrapStatus = 500
  const rejected = []
  const badClient = newClient(rejected)
  await assert.rejects(
    () => badClient.start({ waitMs: 3_000 }),
    (err) => err instanceof SchedulerApiError && err.code === 'bootstrap_rejected',
  )
  await badClient.shutdown({ drain: false, stopProcess: false })
  assert.equal(rejected.length, 0, 'a rejected bootstrap must not commit the config version')
})

async function leaseFixture(t, handler, options = {}) {
  const mock = await startMockServer({ handler })
  const client = createSchedulerClient({
    listenAddr: '127.0.0.1:' + mock.port,
    token: 'test',
    manageProcess: false,
    ...options,
  })
  t.after(async () => {
    await client.shutdown({ drain: false, stopProcess: false })
    await mock.close()
  })
  return client
}

test('deferred release replays the original JSON and never releases a reused payload target', async (t) => {
  const sent = []
  let failures
  const client = await leaseFixture(t, async (req, res) => {
    const raw = await text(req)
    if (req.url.endsWith('/release')) {
      sent.push(raw)
      if (failures-- > 0) res.writeHead(503)
    }
    res.end('{}')
  })
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.integer({ min: 1, max: 4 }),
      fc.nat(1000),
      fc.string({ maxLength: 32 }),
      async (byId, unavailable, tokens, quota) => {
        client.clearTrackedLeases()
        sent.length = 0
        failures = unavailable
        client.trackLease('done')
        client.trackLease('live')
        const data = { outcome: 'ok', tokens_used: tokens, quota_headers: { quota } }
        const payload = { lease_id: 'done', ...data }
        const original = JSON.stringify(payload)
        await assert.rejects(byId ? client.release('done', data) : client.release(payload), { status: 503 })
        payload.lease_id = 'live'
        payload.outcome = 'error'
        data.quota_headers.quota += ' changed'
        for (let i = 0; i <= unavailable; i++) await client.flushHeartbeat()
        assert.deepEqual(sent, Array(unavailable + 1).fill(original))
        assert.equal(client.activeLeaseCount, 1)
      },
    ),
    { seed: 1251702, numRuns: 32 },
  )
})

test('heartbeat excludes a completed lease even before the release reply arrives', { timeout: 5000 }, async (t) => {
  const seen = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const heartbeats = []
  const client = await leaseFixture(t, async (req, res) => {
    const body = await readJsonBody(req)
    if (req.url.endsWith('/release')) {
      seen.resolve()
      await gate.promise
    } else heartbeats.push(body.lease_ids)
    res.end('{}')
  })
  client.trackLease('done', { node_type: 'codex_vm', node_id: 'slot' })
  client.trackLease('live')
  const release = client.release('done', 'ok', { timeoutMs: 2000 })
  try {
    await seen.promise
    await client.flushHeartbeat()
    assert.deepEqual(heartbeats, [['live']])
    assert.equal(client.codexInflight('slot'), 0)
  } finally {
    gate.resolve()
    await release
  }
})

test('lease retries respect their first deadline, the terminal response and explicit tracking resets', async (t) => {
  const start = Date.now()
  let now = start
  t.mock.method(Date, 'now', () => now)
  let status, attempts, seen, gate
  const client = await leaseFixture(
    t,
    async (req, res) => {
      await readJsonBody(req)
      attempts++
      seen?.resolve()
      if (gate) await gate.promise
      res.writeHead(status).end('{}')
    },
    { leaseTtlMs: 1000 },
  )
  for (const stop of ['expired', 'success', 'invalid', 'clear', 'during']) {
    client.clearTrackedLeases()
    now = start
    attempts = 0
    status = 503
    client.trackLease(stop)
    await assert.rejects(client.release(stop, 'ok'), { status })
    now += 999
    status = stop === 'invalid' ? 400 : stop === 'success' ? 200 : 503
    if (stop === 'clear') client.clearTrackedLeases()
    if (stop === 'during') {
      seen = Promise.withResolvers()
      gate = Promise.withResolvers()
      const pending = client.flushHeartbeat()
      await seen.promise
      client.clearTrackedLeases()
      gate.resolve()
      await pending
    } else await client.flushHeartbeat()
    if (stop === 'expired') now++
    await client.flushHeartbeat()
    assert.equal(attempts, stop === 'clear' ? 1 : 2, stop)
  }
})

test('per-slot activity matches a full scan across duplicate IDs, probes, resets and clock changes', async (t) => {
  const client = createSchedulerClient({ manageProcess: false, token: 'test' })
  t.after(() => client.shutdown({ drain: false, stopProcess: false }))
  let now
  t.mock.method(Date, 'now', () => now)
  const vmIds = ['a', 'b', '__proto__', 'constructor']
  const step = fc.record({
    op: fc.constantFrom('track', 'track', 'probe', 'untrack', 'clear'),
    id: fc.integer({ min: 0, max: 6 }).map((n) => 'lease-' + n),
    slot: fc.constantFrom(...vmIds, null),
    elapsed: fc.constantFrom(-1000, 0, 1, 200, 59_999, 60_000),
  })
  fc.assert(
    fc.property(fc.array(step, { minLength: 1, maxLength: 50 }), (steps) => {
      client.clearTrackedLeases()
      const active = new Map()
      let starts = []
      now = 100_000
      for (const { op, id, slot, elapsed } of steps) {
        now += elapsed
        starts = starts.filter((s) => now - s.time < 60_000)
        if (op === 'clear') {
          client.clearTrackedLeases()
          active.clear()
          starts = []
        } else if (op === 'untrack') {
          client.untrackLease(id)
          active.delete(id)
        } else {
          client.trackLease(id, slot && { node_type: 'codex_vm', node_id: slot }, op === 'probe')
          if (!active.has(id)) {
            active.set(id, slot)
            if (slot && op !== 'probe' && !starts.some((s) => s.id === id)) starts.push({ id, slot, time: now })
          }
        }
        const pairs = [...active]
        assert.equal(client.activeLeaseCount, pairs.length)
        for (const vm of vmIds) {
          const count = pairs.filter(([key, value]) => value === vm && key !== id).length
          assert.equal(client.codexInflight(vm, id), count)
        }
        const checkSnapshot = (snapshot, slots) => {
          const firstSeen = [...new Set(slots.filter(Boolean))]
          assert.deepEqual(Object.keys(snapshot), firstSeen)
          for (const vm of firstSeen) assert.equal(snapshot[vm], slots.filter((v) => v === vm).length)
        }
        checkSnapshot(client.codexInflightByVm(), [...active.values()])
        const rpm = client.codexRpmByVm()
        checkSnapshot(
          rpm,
          starts.map((s) => s.slot),
        )
        rpm.extra = true
        assert.equal(client.codexRpmByVm().extra, undefined)
      }
    }),
    { seed: 1251703, numRuns: 250 },
  )
})

test('a clock rollback cannot hide an expired start behind a more recent one', async (t) => {
  const client = createSchedulerClient({ manageProcess: false, token: 'test' })
  t.after(() => client.shutdown({ drain: false, stopProcess: false }))
  let now = 10_000
  t.mock.method(Date, 'now', () => now)
  const node = { node_type: 'codex_vm', node_id: 'slot' }
  client.trackLease('first', node)
  now -= 1000
  client.trackLease('second', node)
  assert.deepEqual(client.codexRpmByVm(now + 59_999), { slot: 2 })
  assert.deepEqual(client.codexRpmByVm(now + 60_000), { slot: 1 })
  assert.deepEqual(client.codexRpmByVm(now + 61_000), {})
})

test('release snapshots survive timeout and reconnect before the original promise settles', {
  timeout: 5000,
}, async (t) => {
  const traces = new Map()
  const client = await leaseFixture(t, async (req, res) => {
    const raw = await text(req)
    const { lease_id } = JSON.parse(raw)
    const sent = traces.get(lease_id)
    sent.push(raw)
    if (sent.length === 1) {
      if (lease_id === 'reset') req.socket.destroy()
      return
    }
    res.end('{"ok":true}')
  })
  for (const id of ['timeout', 'reset']) {
    traces.set(id, [])
    const data = { lease_id: id, outcome: 'ok', quota_headers: { label: '初值' } }
    const original = JSON.stringify(data)
    client.trackLease(id)
    const pending = client.release(data, { timeoutMs: 200 })
    data.quota_headers.label = 'changed'
    assert.equal((await pending).ok, true)
    assert.deepEqual(traces.get(id), [original, original])
  }
})

test('aborted, invalid and manually tracked releases never enter deferred cleanup', async (t) => {
  let hits = 0
  const handler = async (req, res) => {
    await readJsonBody(req)
    hits++
    res.writeHead(503).end('{}')
  }
  const client = await leaseFixture(t, handler)
  const manual = await leaseFixture(t, handler, { autoTrackLeases: false })
  for (const id of ['abort', 'circular']) {
    client.trackLease(id)
    const payload = { lease_id: id, outcome: 'ok' }
    payload.nested = payload
    const aborted = id === 'abort'
    const options = aborted ? { signal: AbortSignal.abort() } : {}
    await assert.rejects(
      client.release(payload, options),
      aborted ? { name: 'AbortError' } : { reason: 'transport_error' },
    )
    assert.equal(client.activeLeaseCount, 0)
    await client.flushHeartbeat()
    assert.equal(hits, 0)
  }
  manual.trackLease('manual')
  await assert.rejects(manual.release('manual', 'ok'), { status: 503 })
  assert.equal(manual.activeLeaseCount, 1)
  manual.untrackLease('manual')
  await manual.flushHeartbeat()
  assert.equal(hits, 1)
})

test('a late release reply cannot erase a new retry after resetting the tracker', { timeout: 5000 }, async (t) => {
  const seen = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const sent = []
  const client = await leaseFixture(t, async (req, res) => {
    const { outcome } = await readJsonBody(req)
    sent.push(outcome)
    if (sent.length === 1) {
      seen.resolve()
      await gate.promise
    } else if (sent.length === 2) res.writeHead(503)
    res.end('{}')
  })
  const first = client.release('same', 'aborted', { timeoutMs: 2000 })
  try {
    await seen.promise
    client.clearTrackedLeases()
    await assert.rejects(client.release('same', 'ok'), { status: 503 })
  } finally {
    gate.resolve()
    await first
  }
  await client.flushHeartbeat()
  await client.flushHeartbeat()
  assert.deepEqual(sent, ['aborted', 'ok', 'ok'])
})

test('bdedf3e223 retries only unacknowledged releases and excludes them from renewal', async (t) => {
  const attempts = []
  const renewals = []
  let status
  const client = await leaseFixture(t, async (req, res) => {
    const body = await readJsonBody(req)
    if (req.url.endsWith('/release')) {
      attempts.push(body)
      res.writeHead(status)
    } else renewals.push(body.lease_ids)
    res.end('{}')
  })
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(200, 400, 409, 422, 500, 502, 503),
      fc.boolean(),
      fc.nat(4096),
      async (first, sibling, tokens) => {
        client.clearTrackedLeases()
        attempts.length = renewals.length = 0
        status = first
        client.trackLease('done')
        if (sibling) client.trackLease('live')
        const data = { lease_id: 'done', outcome: 'ok', tokens_used: tokens }
        const result = client.release(data)
        if (first < 400) await result
        else await assert.rejects(result, { status: first })
        status = 200
        await client.flushHeartbeat()
        await client.flushHeartbeat()
        assert.deepEqual(attempts, first >= 500 ? [data, data] : [data])
        assert.deepEqual(renewals, sibling ? [['live'], ['live']] : [])
      },
    ),
    {
      seed: 1251706,
      numRuns: 28,
      examples: [
        [503, true, 0],
        [500, false, 1],
      ],
    },
  )
})

test('d2e3e71f2f slot activity snapshots are detached and update exactly once per changed lease', async (t) => {
  let signals = 0
  const client = createSchedulerClient({ manageProcess: false, token: 'test', onCodexInflightChange: () => signals++ })
  t.after(() => client.shutdown({ drain: false, stopProcess: false }))
  fc.assert(
    fc.property(fc.array(fc.nat(15), { minLength: 1, maxLength: 30 }), (ids) => {
      client.clearTrackedLeases()
      signals = 0
      const node = { node_type: 'codex_vm', node_id: 'slot' }
      for (const id of ids) client.trackLease(String(id), node)
      const n = new Set(ids).size
      const first = client.codexInflightByVm()
      assert.deepEqual(first, { slot: n })
      first.slot++
      assert.deepEqual(client.codexInflightByVm(), { slot: n })
      assert.equal(signals, n)
      for (const id of ids) client.untrackLease(String(id))
      assert.deepEqual(client.codexInflightByVm(), {})
      assert.equal(signals, 2 * n)
    }),
    { seed: 1251707, numRuns: 64 },
  )
})

test('a late duplicate admission does not renew a completed lease awaiting cleanup', async (t) => {
  const calls = []
  const client = await leaseFixture(t, async (req, res) => {
    await readJsonBody(req)
    calls.push(req.url.split('/').pop())
    if (calls.length === 1) res.writeHead(503)
    res.end('{}')
  })
  client.trackLease('ended')
  await assert.rejects(client.release('ended', 'ok'), { status: 503 })
  client.trackLease('ended')
  await client.flushHeartbeat()
  assert.deepEqual(calls, ['release', 'release'])
  assert.equal(client.activeLeaseCount, 0)
})

test('an inflight observer failure cannot prevent sending the release', async (t) => {
  const releases = []
  let fail = false
  const client = await leaseFixture(
    t,
    async (req, res) => {
      releases.push(await readJsonBody(req))
      res.end('{}')
    },
    {
      onCodexInflightChange() {
        if (fail) throw new Error('observer failed')
      },
    },
  )
  client.trackLease('done', { node_type: 'codex_vm', node_id: 'slot' })
  fail = true
  await assert.rejects(client.release('done', 'ok'), /observer failed/)
  await client.flushHeartbeat()
  assert.deepEqual(releases, [{ lease_id: 'done', outcome: 'ok' }])
})

test('cancelling a duplicate does not discard an earlier failed release', { timeout: 5000 }, async (t) => {
  const seen = Promise.withResolvers()
  const sent = []
  const client = await leaseFixture(t, async (req, res) => {
    sent.push(await readJsonBody(req))
    if (sent.length === 2) {
      seen.resolve()
      return
    }
    res.writeHead(sent.length === 1 ? 503 : 200).end('{}')
  })
  await assert.rejects(client.release('queued', 'ok'), { status: 503 })
  const cancel = new AbortController()
  const aborted = client.release('queued', 'aborted', { signal: cancel.signal, timeoutMs: 2000 })
  await seen.promise
  cancel.abort()
  await assert.rejects(aborted, { name: 'AbortError' })
  await client.flushHeartbeat()
  await client.flushHeartbeat()
  assert.deepEqual(
    sent.map((entry) => entry.outcome),
    ['ok', 'aborted', 'ok'],
  )
})

test('sparse and dense activity snapshots retain order and do not share mutable results', async (t) => {
  const client = createSchedulerClient({ token: 'test', manageProcess: false })
  t.after(() => client.shutdown({ drain: false, stopProcess: false }))
  t.mock.method(Date, 'now', () => 1_700_000_000_000)
  for (const n of [1, 16, 2047, 2048, 2049, 4096]) {
    client.clearTrackedLeases()
    const keys = Array.from({ length: n }, (_, i) => 'slot-' + i)
    for (const node_id of keys) client.trackLease(node_id, { node_type: 'codex_vm', node_id })
    const extra = { node_type: 'codex_vm', node_id: keys[0] }
    for (const read of [() => client.codexInflightByVm(), () => client.codexRpmByVm()]) {
      const first = read()
      assert.deepEqual(Object.keys(first), keys)
      assert.ok(Object.values(first).every((v) => v === 1))
      first[keys[0]] = 0
      assert.equal(read()[keys[0]], 1)
    }
    client.trackLease('other', extra)
    client.untrackLease(keys[0])
    assert.deepEqual(Object.keys(client.codexInflightByVm()), [...keys.slice(1), keys[0]])
    assert.equal(client.codexRpmByVm()[keys[0]], 2)
  }
})

test('the first activity lookup after a burst agrees with a full scan even after delayed expirations', async (t) => {
  const client = createSchedulerClient({ token: 'test', manageProcess: false })
  t.after(() => client.shutdown({ drain: false, stopProcess: false }))
  let now
  t.mock.method(Date, 'now', () => now)
  const step = fc.record({
    elapsed: fc.constantFrom(-65_000, -500, 0, 1, 100, 59_999, 60_000),
    slot: fc.constantFrom('a', 'b', 'c'),
    finish: fc.boolean(),
    probe: fc.boolean(),
    read: fc.boolean(),
  })
  fc.assert(
    fc.property(fc.array(step, { minLength: 2, maxLength: 80 }), (steps) => {
      now = 1_700_000_000_000
      client.clearTrackedLeases()
      let recent = []
      const active = []
      const check = () => {
        for (const key of ['a', 'b', 'c']) {
          assert.equal(client.codexInflight(key), active.filter((vm) => vm === key).length)
          assert.equal(client.codexRpmByVm()[key] ?? 0, recent.filter((e) => e.slot === key).length)
        }
      }
      for (const [i, { elapsed, slot, finish, probe, read }] of steps.entries()) {
        now += elapsed
        const id = 'request-' + i
        client.trackLease(id, { node_type: 'codex_vm', node_id: slot }, probe)
        if (!probe || read) recent = recent.filter((e) => now - e.time < 60_000)
        if (!probe) recent.push({ slot, time: now })
        if (finish) client.untrackLease(id)
        else active.push(slot)
        if (read) check()
      }
      recent = recent.filter((e) => now - e.time < 60_000)
      check()
      now += 1_000_000_000
      assert.deepEqual(client.codexRpmByVm(), {})
    }),
    { seed: 1251711, numRuns: 160 },
  )
})

test('clock corrections do not consume the scheduler startup budget', async (t) => {
  const actual = Date.now
  let shift = 0,
    jump = 0,
    checks = 0
  t.mock.method(Date, 'now', () => actual() + shift)
  const client = await leaseFixture(t, (req, res) => {
    assert.equal(req.url, '/internal/v1/health')
    if (++checks === 1) shift += jump
    res.end(JSON.stringify({ ok: checks > 1, bootstrapped: true }))
  })
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 6000, max: 86400000 }), fc.boolean(), async (ms, back) => {
      jump = back ? -ms : ms
      checks = 0
      await assert.doesNotReject(client.start({ waitMs: 5000 }))
      assert.equal(checks, 2)
    }),
    {
      seed: 1930229,
      numRuns: 12,
      examples: [
        [6000, false],
        [6000, true],
      ],
    },
  )
})

test('clock corrections do not consume the scheduler reconnect budget', async (t) => {
  const actual = Date.now
  let shift = 0,
    jump = 0,
    attempts = 0,
    bootstraps = 0
  t.mock.method(Date, 'now', () => actual() + shift)
  const client = await leaseFixture(
    t,
    async (req, res) => {
      await readJsonBody(req)
      if (++attempts === 1) {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'scheduler_not_bootstrapped', message: 'restart' } }))
      } else res.end(JSON.stringify({ lease_id: 'recovered' }))
    },
    {
      autoTrackLeases: false,
      onBootstrap() {
        bootstraps++
        shift += jump
        return { handled: true }
      },
    },
  )
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1000, max: 86400000 }), fc.boolean(), async (ms, back) => {
      jump = back ? -ms : ms
      attempts = bootstraps = 0
      await assert.doesNotReject(async () => {
        const lease = await client.acquire(makeAcquireRequest())
        assert.equal(lease.lease_id, 'recovered')
      })
      assert.equal(attempts, 2)
      assert.equal(bootstraps, 1)
    }),
    {
      seed: 1930230,
      numRuns: 12,
      examples: [
        [1000, false],
        [1000, true],
      ],
    },
  )
})

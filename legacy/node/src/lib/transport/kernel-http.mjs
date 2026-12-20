import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { inferenceCodec } from './inference-codec.mjs'
import { parseWorkerJson as parseJson } from './inference-codec-json.mjs'

// Shared by the request client and the health thread. Cold health checks must
// not initialize the control plane, protocol adapters or credential stores.
export const MAX_BODY = 64 * 1024 * 1024

export function workerPaths(exec = {}) {
  const slotRoot = exec.homeDir ? path.dirname(exec.homeDir) : null
  const runDir =
    exec.runRoot && exec.vm?.id
      ? path.join(exec.runRoot, exec.vm.id)
      : exec.vm?.runtime?.worker_run_dir || (slotRoot ? path.join(slotRoot, 'run') : null)
  return {
    runDir,
    socketPath: exec.vm?.runtime?.worker_socket || (runDir ? path.join(runDir, 'worker.sock') : null),
    tokenPath: exec.vm?.runtime?.worker_token_file || (runDir ? path.join(runDir, 'internal.token') : null),
  }
}

function readInternalToken(exec) {
  const { tokenPath } = workerPaths(exec)
  if (!tokenPath) return ''
  try {
    return fs.readFileSync(tokenPath, 'utf8').trim()
  } catch {
    return ''
  }
}

export class InferencePostDenied extends Error {
  constructor(result) {
    super('inference admission denied')
    this.result = result
  }
}

export async function checkInferencePost(beforeInferencePost) {
  const rejection = await beforeInferencePost()
  if (rejection) throw new InferencePostDenied(rejection)
}

export async function workerRequest(
  exec,
  {
    method = 'GET',
    requestPath,
    body = null,
    signal,
    timeoutMs = 180000,
    timeoutMode = 'overall',
    headers = {},
    maxRequestBytes = 0,
    logicalSize = 0,
    inference = false,
    onRequestStarted,
    onConnected,
    beforeInferencePost,
    requireInternalToken = false,
  } = {},
) {
  if (signal?.aborted) throw Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR' })
  const { socketPath } = workerPaths(exec)
  if (!socketPath) {
    throw Object.assign(new Error('slot worker socket is not configured'), { code: 'worker_socket_missing' })
  }
  const payload =
    body == null
      ? null
      : Buffer.isBuffer(body)
        ? body
        : inference
          ? await inferenceCodec.encode(body, { signal })
          : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  // Non-managed inference may serialize on an async codec. Authorize after it, before opening HTTP.
  if (beforeInferencePost && !signal?.aborted) await checkInferencePost(beforeInferencePost)
  if (signal?.aborted) throw Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR' })
  return new Promise((resolve, reject) => {
    const checkedBytes = logicalSize > 0 ? logicalSize : payload?.length || 0
    // Include the headers, session metadata and request_id added around the caller's body.
    if (maxRequestBytes > 0 && checkedBytes > maxRequestBytes) {
      reject(
        Object.assign(new Error(`Request envelope exceeds ${maxRequestBytes} bytes`), {
          status: 413,
          code: 'body_too_large',
        }),
      )
      return
    }
    const internalToken = readInternalToken(exec)
    if (requireInternalToken && !internalToken) {
      reject(Object.assign(new Error('slot worker internal token is not configured'), { code: 'worker_token_missing' }))
      return
    }
    const requestHeaders = { ...headers }
    if (payload) {
      const hasContentType = Object.keys(requestHeaders).some((key) => key.toLowerCase() === 'content-type')
      if (!hasContentType) requestHeaders['content-type'] = 'application/json'
      requestHeaders['content-length'] = String(payload.length)
    }
    if (internalToken) {
      // Rust/Codex kernels use the namespaced header; retain the legacy worker header.
      requestHeaders['x-kin-internal-token'] = internalToken
      requestHeaders['x-internal-token'] = internalToken
    }
    let timer = null
    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    }
    const arm = (ms, message) => {
      clearTimer()
      const wait = Math.max(1, Number(ms) || 0)
      timer = setTimeout(() => {
        req.destroy(Object.assign(new Error(message), { code: 'worker_timeout' }))
      }, wait)
      timer.unref?.()
    }
    const req = http.request(
      {
        socketPath,
        path: requestPath,
        method,
        headers: requestHeaders,
        signal,
      },
      (res) => {
        if (timeoutMode === 'first-byte') clearTimer()
        resolve(res)
      },
    )
    if (timeoutMs != null) arm(timeoutMs, `slot worker timeout after ${timeoutMs}ms`)
    req.once('close', clearTimer)
    if (onConnected)
      req.once('socket', (socket) => {
        if (socket.connecting) socket.once('connect', onConnected)
        else onConnected()
      })
    req.once('error', reject)
    if (payload) req.write(payload)
    req.end()
    // Once handed to HTTP, the kernel may see the request before 'finish'.
    onRequestStarted?.()
  })
}

export async function readAll(stream, limit = MAX_BODY) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += value.length
    if (size > limit) {
      stream.destroy?.()
      throw Object.assign(new Error(`worker response exceeds ${limit} bytes`), { code: 'worker_response_too_large' })
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

export async function requestKernelHealth(exec, { timeoutMs = 3000, signal, requireInternalToken = false } = {}) {
  const response = await workerRequest(exec, {
    requestPath: '/internal/health',
    timeoutMs,
    signal,
    requireInternalToken,
  })
  const body = parseJson(await readAll(response, 1024 * 1024))
  const status = response.statusCode || 0
  const bodyObj = body && typeof body === 'object' && !Array.isArray(body) ? body : null
  const ok = status === 200 && bodyObj?.ok === true
  const health = { ...(bodyObj || {}), ok, status }
  // Transport metadata is client-owned, never supplied by the response body.
  delete health.internalTokenAuthenticated
  if (requireInternalToken) {
    // CRAG v3.0.8 includes effective_config only on token-authenticated internal health.
    const effectiveConfig = bodyObj?.effective_config
    const crag =
      health.runtime_variant === 'crag-v2' ||
      (health.runtime_variant == null && health.dataplane === 'crag' && health.kernel_version === 'v2')
    if (
      (ok || status === 503) &&
      crag &&
      effectiveConfig &&
      typeof effectiveConfig === 'object' &&
      !Array.isArray(effectiveConfig)
    ) {
      health.internalTokenAuthenticated = true
    }
  }
  return health
}

export function kernelHealthError(error) {
  return {
    ok: false,
    status: 0,
    error: String(error.message || error).slice(0, 300),
    code: error.code || 'worker_unavailable',
  }
}

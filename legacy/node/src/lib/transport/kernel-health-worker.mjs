import { parentPort } from 'node:worker_threads'
import { isCrsMock } from './crs-mock.mjs'
import { kernelHealthError, requestKernelHealth } from './kernel-http.mjs'

const controllers = new Map()

parentPort.on('message', async ({ type, id, exec, timeoutMs, requireInternalToken }) => {
  if (type === 'abort') {
    controllers.get(id)?.abort()
    return
  }
  const controller = new AbortController()
  controllers.set(id, controller)
  try {
    const healthRequest = isCrsMock() ? (await import('./go-worker-client.mjs')).workerHealth : requestKernelHealth
    const health = await healthRequest(exec, { timeoutMs, signal: controller.signal, requireInternalToken })
    parentPort.postMessage({ id, health })
  } catch (error) {
    parentPort.postMessage({ id, health: kernelHealthError(error) })
  } finally {
    controllers.delete(id)
  }
})

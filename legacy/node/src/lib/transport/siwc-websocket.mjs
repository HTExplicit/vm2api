import { createHash } from 'node:crypto'
import { on } from 'node:events'
import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'
import { Response } from 'node-fetch'
import { WebSocket } from 'ws'
import { stableStringify } from '../cache/cache-client.mjs'

// Proxy agents create the TCP socket before handing it to ClientRequest. Aborting
// the request alone cannot stop a stalled SOCKS or CONNECT negotiation. Observe
// only sockets created inside this dial and release ownership on handoff.
const clientSockets = channel('net.client.socket')
const currentDial = new AsyncLocalStorage()
const closeCodes = new WeakMap()
function observeDial({ socket }) {
  const dial = currentDial.getStore()
  if (!dial?.sockets) return
  // Local DNS may complete after cancellation. Let connect() install its error
  // handlers before destroying the late socket.
  if (dial.cancelled) queueMicrotask(() => socket.destroy())
  else dial.sockets.add(socket)
}
let activeDials = 0

export function cancellableDialAgent(agent, signal) {
  if (!agent?.connect || !signal) return agent
  // The pool and its counters belong to the shared slot agent, even though
  // connect() needs the cancellation signal from this particular request.
  const scoped = Object.create(agent, {
    totalSocketCount: {
      get: () => agent.totalSocketCount,
      set: (value) => { agent.totalSocketCount = value },
    },
  })
  scoped.connect = async (req, options) => {
    signal.throwIfAborted()
    const dial = { sockets: new Set(), cancelled: false }
    const cancel = () => {
      dial.cancelled = true
      for (const socket of dial.sockets) socket.destroy()
    }
    if (activeDials++ === 0) clientSockets.subscribe(observeDial)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const connected = await currentDial.run(dial, () => agent.connect(req, options))
      if (signal.aborted) {
        connected.destroy()
        signal.throwIfAborted()
      }
      return connected
    } finally {
      signal.removeEventListener('abort', cancel)
      dial.sockets = null
      if (--activeDials === 0) clientSockets.unsubscribe(observeDial)
    }
  }
  return scoped
}

// Owned by one downstream WebSocket. Its caller serializes turns and acquires a fresh lease each time.
export class SiwcResponsesSocket {
  close(expected = this.socket) {
    if (expected !== this.socket) return
    const socket = this.socket
    this.socket = null
    this.binding = null
    this.previous = null
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate()
  }

  reuseBlock(exit, credential, headers) {
    const previous = this.binding
    if (this.socket?.readyState !== WebSocket.OPEN || !previous) return 'no_live_socket'
    if (previous.exit !== exit) return 'exit_changed'
    if (previous.revision !== credential.revision || previous.token !== credential.access_token) return 'credential_changed'
    if (previous.sessionId !== headers.session_id) return 'session_changed'
    return null
  }

  async connect(url, exit, credential, headers, signal) {
    signal.throwIfAborted()
    if (!this.reuseBlock(exit, credential, headers)) {
      return { socket: this.socket, reused: true }
    }
    this.close()
    const socket = new WebSocket(url.replace(/^http/, 'ws'), {
      agent: cancellableDialAgent(exit.agent, signal),
      headers: { ...headers, 'OpenAI-Beta': 'responses_websockets=2026-02-06' },
    })
    this.socket = socket
    const binding = {
      exit,
      revision: credential.revision,
      token: credential.access_token,
      sessionId: headers.session_id,
    }
    this.binding = binding
    // An idle peer can reset the connection between turns.
    socket.on('error', () => {})
    socket.once('close', (code) => {
      closeCodes.set(socket, code)
      if (this.socket === socket) this.close()
    })
    const { promise, resolve, reject } = Promise.withResolvers()
    const opened = () => resolve({ socket, reused: false })
    const closed = (closeCode) => reject(Object.assign(new Error('SIWC WebSocket closed during upgrade'), { closeCode }))
    const abort = () => {
      reject(signal.reason)
      socket.terminate()
    }
    const rejected = async (_request, incoming) => {
      try {
        const response = new Response(incoming, { status: incoming.statusCode, headers: incoming.headers })
        const payload = response.status === 426 ? null : await response.json().catch(() => null)
        resolve({ status: response.status, headers: Object.fromEntries(response.headers), payload })
      } catch (error) {
        reject(error)
      } finally {
        socket.terminate()
      }
    }
    socket.once('open', opened)
    socket.once('error', reject)
    socket.once('close', closed)
    socket.once('unexpected-response', rejected)
    signal.addEventListener('abort', abort, { once: true })
    try {
      return await promise
    } finally {
      signal.removeEventListener('abort', abort)
      socket.off('open', opened).off('error', reject).off('close', closed).off('unexpected-response', rejected)
    }
  }

  frame(body, previousId, fullReplay, liveParent = null) {
    const { stream, ...wire } = body
    wire.type = 'response.create'
    const input = wire.input
    const previous = fullReplay ? null : this.previous
    const sameParent =
      previous &&
      (!previousId || previousId === previous.id) &&
      previous.model === wire.model &&
      previous.streamId === wire.stream_id
    // A delta has no complete transcript. It can only advance this exact
    // authenticated socket's last verified response, never start a fresh turn.
    if (liveParent && (!sameParent || previous !== liveParent || previousId !== previous.id)) return null
    const hash = liveParent ? previous.hash.copy() : createHash('sha256')
    let count = liveParent ? previous.count : 0
    if (liveParent) wire.previous_response_id = previous.id
    if (Array.isArray(input)) {
      for (const item of input) {
        hash.update(stableStringify(item)).update('\n')
        count++
        if (!liveParent && sameParent && count === previous.count && hash.copy().digest('hex') === previous.digest) {
          wire.previous_response_id = previous.id
          wire.input = input.slice(count)
        }
      }
    }
    return { wire, hash, count }
  }

  remember(frame, id, output) {
    if (!id) {
      this.previous = null
      return
    }
    for (const item of output) frame.hash.update(stableStringify(item)).update('\n')
    this.previous = {
      id,
      model: frame.wire.model,
      streamId: frame.wire.stream_id,
      count: frame.count + output.length,
      digest: frame.hash.copy().digest('hex'),
      hash: frame.hash,
    }
  }

  async readTurn(socket, wire, signal, onSend, onMessage, onFlushed, heartbeat) {
    signal.throwIfAborted()
    if (socket !== this.socket || socket.readyState !== WebSocket.OPEN) {
      throw Object.assign(new Error('SIWC WebSocket closed before send'), {
        beforeSend: true, closeCode: closeCodes.get(socket),
      })
    }
    const messages = on(socket, 'message', { signal, close: ['close'], highWaterMark: 32, lowWaterMark: 8 })
    const cancel = () => this.close(socket)
    if (heartbeat) {
      socket.on('ping', heartbeat)
      socket.on('pong', heartbeat)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const payload = JSON.stringify(wire)
      signal.throwIfAborted()
      onSend()
      socket.send(payload, (error) => {
        if (error) this.close(socket)
        else onFlushed?.()
      })
      for await (const [data, binary] of messages) {
        if (binary) throw new Error('SIWC returned a binary Responses frame')
        if ((await onMessage(data.toString(), Date.now())) === false) break
      }
      return closeCodes.get(socket)
    } catch (error) {
      if (closeCodes.has(socket)) error.closeCode = closeCodes.get(socket)
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
      if (heartbeat) {
        socket.off('ping', heartbeat)
        socket.off('pong', heartbeat)
      }
      await messages.return()
    }
  }
}

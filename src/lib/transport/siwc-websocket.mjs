import { createHash } from 'node:crypto'
import { on } from 'node:events'
import { Response } from 'node-fetch'
import { WebSocket } from 'ws'
import { stableStringify } from '../cache/cache-client.mjs'

// Owned by one downstream WebSocket. Its caller serializes turns and acquires a fresh lease each time.
export class SiwcResponsesSocket {
  close() {
    const socket = this.socket
    this.socket = null
    this.binding = null
    this.previous = null
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate()
  }

  async connect(url, exit, credential, headers, signal) {
    signal.throwIfAborted()
    const previous = this.binding
    if (
      this.socket?.readyState === WebSocket.OPEN &&
      previous.exit === exit &&
      previous.revision === credential.revision &&
      previous.token === credential.access_token &&
      previous.sessionId === headers.session_id
    ) {
      return { socket: this.socket, reused: true }
    }
    this.close()
    const socket = new WebSocket(url.replace(/^http/, 'ws'), {
      agent: exit.agent,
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
      binding.closeCode = code
      if (this.socket === socket) this.close()
    })
    const { promise, resolve, reject } = Promise.withResolvers()
    const opened = () => resolve({ socket, reused: false })
    const closed = () => reject(new Error('SIWC WebSocket closed during upgrade'))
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

  frame(body, previousId, fullReplay) {
    const { stream, ...wire } = body
    wire.type = 'response.create'
    const hash = createHash('sha256')
    const input = wire.input
    const previous = fullReplay ? null : this.previous
    const sameParent =
      previous &&
      (!previousId || previousId === previous.id) &&
      previous.model === wire.model &&
      previous.streamId === wire.stream_id
    let count = 0
    if (Array.isArray(input)) {
      for (const item of input) {
        hash.update(stableStringify(item)).update('\n')
        count++
        if (sameParent && count === previous.count && hash.copy().digest('hex') === previous.digest) {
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
      digest: frame.hash.digest('hex'),
    }
  }

  async readTurn(socket, wire, signal, onSend, onMessage) {
    signal.throwIfAborted()
    if (socket.readyState !== WebSocket.OPEN) throw new Error('SIWC WebSocket closed before send')
    const binding = this.binding
    const messages = on(socket, 'message', { signal, close: ['close'], highWaterMark: 32, lowWaterMark: 8 })
    try {
      const payload = JSON.stringify(wire)
      onSend()
      socket.send(payload, (error) => {
        if (error) socket.terminate()
      })
      for await (const [data, binary] of messages) {
        if (binary) throw new Error('SIWC returned a binary Responses frame')
        if ((await onMessage(data.toString(), Date.now())) === false) break
      }
      return binding.closeCode
    } finally {
      await messages.return()
    }
  }
}

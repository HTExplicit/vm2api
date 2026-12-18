import { Agent as HttpsAgent } from 'node:https'
import { cancellableDialAgent } from './siwc-websocket.mjs'

// One fresh connection per rotating grant. ClientRequest may queue the entire
// POST immediately. Keep its socket private until the issuer TLS handshake
// succeeds, so a failed dial cannot have transmitted any of the grant.
export class SiwcRefreshAgent extends HttpsAgent {
  constructor(proxyAgent, signal, attempt) {
    super({ keepAlive: false })
    this.proxy = cancellableDialAgent(proxyAgent, signal)
    this.signal = signal
    this.attempt = attempt
  }

  createSocket(req, options, deliver) {
    const { proxy, signal, attempt } = this
    attempt.stage = proxy ? 'proxy_connect' : 'connect'
    req.once('proxyConnect', ({ statusCode }) => {
      // https-proxy-agent otherwise replays the proxy's rejection as an
      // HTTP response. Only the issuer may reject the refresh token.
      if (statusCode !== 200) attempt.httpStatus = statusCode
    })
    const connected = (error, socket) => {
      if (error) return deliver(error)
      if (!socket.encrypted || attempt.httpStatus != null) {
        socket.destroy()
        return deliver(new Error('SIWC tunnel unavailable'))
      }

      const onConnect = () => {
        attempt.stage = 'tls_handshake'
      }
      const onSecure = () => finish()
      const onClose = () => finish(new Error('SIWC connection closed before TLS handoff'))
      const onAbort = () => finish(signal.reason || new Error('SIWC connection cancelled'))
      function finish(err) {
        socket.off('connect', onConnect)
        socket.off('secureConnect', onSecure)
        socket.off('close', onClose)
        socket.off('error', finish)
        req.off('abort', onAbort)
        signal.removeEventListener('abort', onAbort)
        if (err || signal.aborted || req.destroyed || socket.destroyed || !socket.authorized) {
          socket.destroy()
          return deliver(err || new Error('SIWC connection unavailable'))
        }
        attempt.stage = 'token_exchange'
        deliver(null, socket)
      }
      if (signal.aborted || req.destroyed || socket.destroyed) return onAbort()
      if (proxy) onConnect()
      else socket.once('connect', onConnect)
      socket.once('secureConnect', onSecure)
      socket.once('close', onClose)
      socket.once('error', finish)
      req.once('abort', onAbort)
      signal.addEventListener('abort', onAbort, { once: true })
    }
    if (proxy) proxy.createSocket(req, options, connected)
    else super.createSocket(req, options, connected)
  }
}

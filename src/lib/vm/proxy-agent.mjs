import { HttpsProxyAgent } from 'https-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { normalizeSocksHost } from './socks-address.mjs'

/**
 * SOCKS agent with an unbracketed socket host. socks-proxy-agent 10.1.0 copies
 * URL.hostname, so `socks5h://[::1]:1080` dials `[::1]` and fails DNS before
 * reaching the proxy (TooTallNate/proxy-agents#437).
 */
export function createSocksProxyAgent(proxyUrl, options) {
  const agent = new SocksProxyAgent(proxyUrl, options)
  const host = normalizeSocksHost(agent.proxy.host)
  if (!host) throw new Error('invalid SOCKS proxy host')
  agent.proxy.host = host
  return agent
}

// A failed CONNECT is replayed as a synthetic HTTP response by https-proxy-agent.
// An issuer or inference request must never treat those bytes as an OAuth verdict.
class TunnelAgent extends HttpsProxyAgent {
  async connect(req, opts) {
    let rejected = false
    req.once('proxyConnect', ({ statusCode }) => { rejected = statusCode !== 200 })
    const socket = await super.connect(req, opts)
    if (rejected) {
      socket.destroy()
      throw Object.assign(new Error('Proxy CONNECT failed'), { code: 'proxy_connect_failed' })
    }
    return socket
  }
}

/** Unknown schemes throw: a request must never fall back to the host's direct route. */
export function createProxyAgent(proxyUrl, { requireTunnel = false, ...options } = {}) {
  const { protocol } = new URL(proxyUrl)
  if (protocol === 'socks5:' || protocol === 'socks5h:') return createSocksProxyAgent(proxyUrl, options)
  if (protocol === 'http:' || protocol === 'https:') return requireTunnel
    ? new TunnelAgent(proxyUrl, options)
    : new HttpsProxyAgent(proxyUrl, options)
  throw new Error(`unsupported proxy scheme ${protocol}`)
}

import { HttpsProxyAgent } from 'https-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { normalizeSocksHost } from './socks-address.mjs'

// SIWC creates a fresh agent per refresh. The proxy event precedes delivery of the socket to the HTTP request.
class TrackedSocksProxyAgent extends SocksProxyAgent {
  connect(req, options) {
    this.socksHandshakePending = true
    req.once('proxy', () => { this.socksHandshakePending = false })
    return super.connect(req, options)
  }
}

/**
 * SOCKS agent with an unbracketed socket host. socks-proxy-agent 10.1.0 copies
 * URL.hostname, so `socks5h://[::1]:1080` dials `[::1]` and fails DNS before
 * reaching the proxy (TooTallNate/proxy-agents#437).
 */
export function createSocksProxyAgent(proxyUrl, { trackSocksHandshake = false, ...options } = {}) {
  const Agent = trackSocksHandshake ? TrackedSocksProxyAgent : SocksProxyAgent
  const agent = new Agent(proxyUrl, options)
  const host = normalizeSocksHost(agent.proxy.host)
  if (!host) throw new Error('invalid SOCKS proxy host')
  agent.proxy.host = host
  return agent
}

/** Unknown schemes throw: a request must never fall back to the host's direct route. */
export function createProxyAgent(proxyUrl, options) {
  const { protocol } = new URL(proxyUrl)
  if (protocol === 'socks5:' || protocol === 'socks5h:') return createSocksProxyAgent(proxyUrl, options)
  if (protocol === 'http:' || protocol === 'https:') return new HttpsProxyAgent(proxyUrl, options)
  throw new Error(`unsupported proxy scheme ${protocol}`)
}

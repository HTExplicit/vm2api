import { once } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import nodeFetch from 'node-fetch'
import { WebSocketServer } from 'ws'

async function listen(t, server) {
  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(
    () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(resolve)
      }),
  )
  return server.address().port
}

// Every connect goes to the loopback fixture. Count proxy tunnels separately from WebSocket handshakes.
export async function listenSiwcWireProvider(t, fixture, reply) {
  const wss = new WebSocketServer({ noServer: true })
  const upstream = { requests: [], upgrades: [], upgradeStatus: 101, holdTail: false }
  const respond = (wire, req, socket) => {
    upstream.requests.push({ wire, headers: req.headers, websocket: !!socket })
    return reply(wire, upstream.requests.length, socket)
  }
  const cert = fs.readFileSync(new URL('../../../../test/fixtures/tls/localhost-cert.pem', import.meta.url))
  const key = fs.readFileSync(new URL('../../../../test/fixtures/tls/localhost-key.pem', import.meta.url))
  const server = https.createServer({ cert, key }, async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const events = respond(JSON.parse(Buffer.concat(chunks).toString()), req)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of events) res.write('data: ' + JSON.stringify(event) + '\n\n')
    if (upstream.holdTail) upstream.tail = res
    else res.end()
  })
  server.on('upgrade', (req, socket, head) => {
    upstream.upgrades.push(req.headers)
    if (upstream.upgradeStatus !== 101) {
      const body = JSON.stringify({
        error: { code: upstream.upgradeError || 'upgrade_required', message: 'upgrade rejected' },
      })
      socket.end(
        'HTTP/1.1 ' +
          upstream.upgradeStatus +
          ' Rejected\r\nContent-Type: application/json\r\nRetry-After: 3\r\nContent-Length: ' +
          Buffer.byteLength(body) +
          '\r\n\r\n' +
          body,
      )
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (message) => {
        const events = respond(JSON.parse(message), req, ws)
        for (const event of events) ws.send(JSON.stringify(event))
      })
    })
  })
  const port = await listen(t, server)
  fixture.siwc.responsesUrl = 'https://127.0.0.1:' + port + '/v1/responses'
  const inferenceExit = fixture.siwc.inferenceExit.bind(fixture.siwc)
  fixture.siwc.inferenceExit = (id) => {
    const exit = inferenceExit(id)
    exit.agent.options.ca = cert
    return exit
  }
  const mockGrant = fixture.siwc.fetchImpl
  fixture.siwc.fetchImpl = (url, init, exit) =>
    url === fixture.siwc.responsesUrl ? nodeFetch(url, init) : mockGrant(url, init, exit)
  upstream.bindProxy = async (id = fixture.vm.id) => {
    const proxy = http.createServer()
    const tunnels = []
    proxy.on('connect', (req, client, head) => {
      tunnels.push(req.url)
      const dest = net.connect(port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) dest.write(head)
        client.pipe(dest).pipe(client)
      })
      client.on('error', () => dest.destroy()).once('close', () => dest.destroy())
      dest.on('error', () => client.destroy()).once('close', () => client.destroy())
    })
    const proxyPort = await listen(t, proxy)
    const file = path.join(fixture.root, 'vms', id + '.json')
    const vm = JSON.parse(fs.readFileSync(file, 'utf8'))
    vm.proxy = { ...vm.proxy, url: 'http://127.0.0.1:' + proxyPort }
    fs.writeFileSync(file, JSON.stringify(vm))
    return tunnels
  }
  upstream.tunnels = await upstream.bindProxy()
  return upstream
}

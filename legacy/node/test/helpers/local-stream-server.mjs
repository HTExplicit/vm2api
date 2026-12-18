import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'

export function localSocketPath(directory, filename) {
  return process.platform === 'win32' ? '\\\\.\\pipe\\stream-peer-' + randomUUID() : path.join(directory, filename)
}

/** Local transport peer for one test. Reply options are replaced between completed calls. */
export async function localStreamServer(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-peer-'))
  const token = path.join(root, 'internal.token')
  fs.writeFileSync(token, 'local-fixture')
  const socket = localSocketPath(root, 'w.sock')
  const peer = {
    socket,
    root,
    requestId: null,
    reply: null,
    exec: {
      vmId: 'fixture',
      homeDir: path.join(root, 'home'),
      vm: { runtime: { worker_socket: socket, kernel_socket: socket, worker_run_dir: root, worker_token_file: token } },
    },
  }
  const server = http.createServer(async (req, res) => {
    if (req.url.endsWith('/cancel')) {
      req.resume()
      res.end('{}')
      return
    }
    const body = []
    for await (const chunk of req) body.push(chunk)
    if (body.length) peer.requestId = JSON.parse(Buffer.concat(body)).request_id
    const { data, width, contentType = 'text/event-stream' } = peer.reply
    res.writeHead(200, { 'content-type': contentType })
    for (let offset = 0; offset < data.length && !res.destroyed; offset += width) {
      res.write(data.subarray(offset, offset + width))
      await nextTurn()
    }
    res.end()
  })
  const listening = once(server, 'listening')
  server.listen(socket)
  await listening
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()))
    fs.rmSync(root, { recursive: true })
  })
  return peer
}

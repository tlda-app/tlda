// The status a WebSocket upgrade gets from a server: 101 when it is accepted,
// else the refusal's code. A bare HTTP upgrade request, so a test of admission
// opens no socket of its own.
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'

export function upgradeStatus(origin, route, headers = {}) {
  const url = new URL(route, origin)
  const lib = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = lib.request(url, {
      rejectUnauthorized: false,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'), ...headers },
    })
    req.on('upgrade', (_res, socket) => { socket.destroy(); resolve(101) })
    req.on('response', res => { res.resume(); resolve(res.statusCode) })
    req.on('error', reject)
    req.end()
  })
}

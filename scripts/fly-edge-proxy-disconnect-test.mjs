import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

const port = async () => {
  const listener = net.createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const value = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  return value
}
let disconnected
const downstreamClosed = new Promise(resolve => { disconnected = resolve })
const upstream = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Length': 100000 })
  res.write('partial body')
  if (req.url === '/interrupted') setTimeout(() => res.destroy(), 50)
  else res.once('close', disconnected)
})
upstream.listen(0, '127.0.0.1')
await once(upstream, 'listening')
const listenPort = await port()
const env = { ...process.env, TLDA_EDGE_LISTEN_PORT: String(listenPort), TLDA_EDGE_UPSTREAM: `127.0.0.1:${upstream.address().port}`, TLDA_EDGE_HOLD_SECONDS: '1', TLDA_EDGE_RETRY_MS: '20', TLDA_EDGE_HEALTH_PORT: '0' }
delete env.NODE_OPTIONS
const child = spawn(process.execPath, [fileURLToPath(new URL('./fly-edge-proxy.mjs', import.meta.url))], { env, stdio: ['ignore', 'pipe', 'pipe'] })
let output = ''
child.stdout.on('data', chunk => { output += chunk })
child.stderr.on('data', chunk => { output += chunk })
try {
  const until = Date.now() + 5000
  while (!output.includes('holding up to')) {
    assert.ok(Date.now() < until, `proxy did not start: ${output}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  const interrupted = await new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port: listenPort, path: '/interrupted', agent: false }, response => {
      response.resume()
      response.once('end', () => resolve({ complete: response.complete, error: null }))
      response.once('error', error => resolve({ complete: response.complete, error: error.message }))
    })
    request.once('error', reject)
    request.setTimeout(3000, () => request.destroy(new Error('interrupted upstream was not closed')))
  })
  assert.equal(interrupted.complete, false)
  assert.equal(interrupted.error, 'aborted')

  await new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port: listenPort, path: '/disconnect', agent: false }, response => {
      response.once('error', () => {})
      response.once('data', () => { response.destroy(); resolve() })
    })
    request.once('error', reject)
    request.setTimeout(3000, () => request.destroy(new Error('downstream received no response')))
  })
  let timer
  try {
    await Promise.race([downstreamClosed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('downstream disconnect left upstream open')), 3000) })])
  } finally { clearTimeout(timer) }
  console.log('fly-edge-proxy: interrupted upstream refuses complete response; downstream disconnect closes upstream')
} finally {
  child.kill()
  upstream.closeAllConnections()
  await new Promise(resolve => upstream.close(resolve))
}

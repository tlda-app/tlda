import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { proxyDeepgramVoice } from './deepgram-voice-proxy.mjs'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

async function startProxy(bridgeUrl) {
  const http = createServer()
  const wss = new WebSocketServer({ server: http })
  wss.on('connection', ws => proxyDeepgramVoice(ws, { bridgeUrl, maxPendingBytes: 1024 * 1024 }))
  const port = await listen(http)
  return { port, close: () => new Promise(resolve => { wss.close(); http.close(resolve) }) }
}

test('one browser connection through the voice proxy makes exactly one bridge connection', async () => {
  const bridgeHttp = createServer()
  const bridge = new WebSocketServer({ server: bridgeHttp })
  const received = []
  let connections = 0
  bridge.on('connection', ws => {
    connections++
    ws.on('message', (data, isBinary) => received.push(isBinary ? [...data] : data.toString()))
  })
  const bridgePort = await listen(bridgeHttp)
  const proxy = await startProxy(`ws://127.0.0.1:${bridgePort}`)
  const browser = new WebSocket(`ws://127.0.0.1:${proxy.port}`)
  try {
    await once(browser, 'open')
    // Sent before the upstream may be open: queued and flushed in order.
    browser.send(JSON.stringify({ type: 'start' }))
    browser.send(Buffer.from([1, 2, 3]), { binary: true })
    for (let i = 0; received.length < 2 && i < 100; i++) await new Promise(r => setTimeout(r, 10))
    await new Promise(r => setTimeout(r, 100))
    assert.equal(connections, 1, 'no probe socket ahead of the real one')
    assert.deepEqual(received, [JSON.stringify({ type: 'start' }), [1, 2, 3]])
  } finally {
    browser.close()
    await proxy.close()
    bridge.close()
    await new Promise(resolve => bridgeHttp.close(resolve))
  }
})

test('an unreachable bridge is reported to the browser as unavailable and the socket closes', async () => {
  const unused = createServer()
  const deadPort = await listen(unused)
  await new Promise(resolve => unused.close(resolve))
  const proxy = await startProxy(`ws://127.0.0.1:${deadPort}`)
  const browser = new WebSocket(`ws://127.0.0.1:${proxy.port}`)
  const messages = []
  browser.on('message', data => messages.push(JSON.parse(data.toString())))
  try {
    await once(browser, 'close')
    assert.ok(messages.some(m => m.type === 'status' && m.status === 'error' && m.error === 'bridge unavailable'), JSON.stringify(messages))
  } finally {
    await proxy.close()
  }
})

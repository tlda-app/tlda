// After a failure that makes the browser hold his audio (connect failed, Deepgram
// error), the bridge redials its own upstream. The browser sends nothing more: the
// bridge's epoch_ready is what reopens its gate and flushes the held speech.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { WebSocket } from 'ws'

// `mode`: 'fail-first' rejects the first connect; 'error-first' opens the first
// connection and then emits a Deepgram error on it. Every later connect succeeds.
function mockSdk(mode) {
  return `import { EventEmitter } from 'node:events';
    let connects = 0;
    export class DeepgramClient {
      listen = { v1: { connect: async () => {
        connects++;
        console.log('MOCK_CONNECT ' + connects);
        if (${JSON.stringify(mode)} === 'fail-first' && connects === 1) throw new Error('synthetic connect failure');
        const c = new EventEmitter();
        c.socket = { readyState: 1, send() {} };
        c.connect = () => queueMicrotask(() => {
          c.emit('open');
          if (${JSON.stringify(mode)} === 'error-first' && connects === 1) setTimeout(() => c.emit('error', new Error('synthetic upstream error')), 20);
        });
        c.waitForOpen = async () => {};
        c.close = () => { c.socket.readyState = 3; c.emit('close', {}); };
        return c;
      } } };
    }`
}

async function bridge(mode) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-redial-'))
  const portServer = createServer()
  portServer.listen(0, '127.0.0.1'); await once(portServer, 'listening')
  const port = portServer.address().port
  await new Promise(resolve => portServer.close(resolve))
  const hook = join(dir, 'mock-sdk.mjs')
  await writeFile(hook, `import { registerHooks } from 'node:module';
    registerHooks({resolve(s,c,next){return s==='@deepgram/sdk'
      ? {url:${JSON.stringify('data:text/javascript,' + encodeURIComponent(mockSdk(mode)))},shortCircuit:true} : next(s,c)}});`)
  // HOME points at the temp dir so the bridge serves plain ws, not the machine's TLS
  // (~/.config/tlda/localhost+2.pem exists on the Mini, and a ws:// client never
  // completes a handshake against a TLS listener).
  const child = spawn(process.execPath, ['--import', hook, 'bin/deepgram-runtime/deepgram-sdk-bridge.mjs', '--host', '127.0.0.1', '--port', String(port), '--key', 'synthetic-test-key'],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: dir } })
  let log = ''
  child.stdout.on('data', b => { log += b })
  child.stderr.on('data', b => { log += b })
  const kill = async () => {
    child.kill()
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit').catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
  // The bridge prints its "WebSocket server on" line a moment before the port accepts,
  // so connect until it opens rather than trusting the line.
  let ws
  const messages = []
  try {
    const deadline = Date.now() + 10000
    for (;;) {
      ws = new WebSocket(`ws://127.0.0.1:${port}`)
      const opened = await new Promise(resolve => {
        ws.once('open', () => resolve(true))
        ws.once('error', () => resolve(false))
      })
      if (opened) break
      if (Date.now() > deadline) throw new Error(`bridge never accepted a connection\n${log}`)
      await new Promise(r => setTimeout(r, 50))
    }
  } catch (err) {
    await kill()
    throw err
  }
  ws.on('message', data => messages.push(JSON.parse(data)))
  const waitFor = async (predicate, timeoutMs = 10000) => {
    const deadline = Date.now() + timeoutMs
    while (!messages.some(predicate) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
    assert.ok(messages.some(predicate), `${JSON.stringify(messages)}\n${log}`)
    return messages.findIndex(predicate)
  }
  const close = async () => {
    ws.close()
    await kill()
  }
  return { ws, messages, waitFor, close, log: () => log }
}

test('after a failed connect the bridge redials by itself and answers epoch_ready', async () => {
  const b = await bridge('fail-first')
  try {
    b.ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    const failed = await b.waitFor(m => m.type === 'epoch_error' && m.reason === 'connect-failed')
    // Nothing more from the browser.
    const ready = await b.waitFor(m => m.type === 'epoch_ready' && m.epoch === 1)
    assert.ok(ready > failed)
    await b.waitFor(m => m.type === 'status' && m.status === 'connected')
    assert.match(b.log(), /redial in \d+ms after connect failed/)
    assert.match(b.log(), /MOCK_CONNECT 2/)
  } finally {
    await b.close()
  }
})

test('after a Deepgram error the bridge redials by itself and answers epoch_ready again', async () => {
  const b = await bridge('error-first')
  try {
    b.ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    const firstReady = await b.waitFor(m => m.type === 'epoch_ready' && m.epoch === 1)
    const errored = await b.waitFor(m => m.type === 'status' && m.status === 'error')
    assert.ok(errored > firstReady)
    await b.waitFor((m, i) => m.type === 'epoch_ready' && m.epoch === 1 && b.messages.indexOf(m) > errored)
    assert.match(b.log(), /redial in \d+ms after deepgram error/)
  } finally {
    await b.close()
  }
})

test('a stop cancels a pending redial', async () => {
  const b = await bridge('fail-first')
  try {
    b.ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    await b.waitFor(m => m.type === 'epoch_error')
    b.ws.send(JSON.stringify({ type: 'stop' }))
    await new Promise(r => setTimeout(r, 1500))
    assert.doesNotMatch(b.log(), /MOCK_CONNECT 2/)
  } finally {
    await b.close()
  }
})

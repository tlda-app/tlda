import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

test('worklet clocks come from captured samples and older clients still receive raw PCM', async () => {
  const sent = []
  let Processor
  vm.runInNewContext(await readFile(new URL('../public/deepgram-capture-worklet.js', import.meta.url), 'utf8'), {
    AudioWorkletProcessor: class { port = { postMessage: value => sent.push(value) } },
    registerProcessor: (_name, ctor) => { Processor = ctor }, sampleRate: 48000, currentFrame: 48000,
  })
  const processor = new Processor()
  processor.process([[new Float32Array(128)]])
  assert.ok(sent[0].byteLength > 0)
  processor.port.onmessage({ data: { type: 'capture-clock' } })
  processor.process([[new Float32Array(128)]])
  assert.equal(sent[1].endTime, 48128 / 48000)
  assert.ok(sent[1].pcm.byteLength > 0)
})

test('the real voice bridge reuses one mocked SDK connection and returns recording word clocks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sticky-bridge-'))
  const portServer = createServer()
  portServer.listen(0, '127.0.0.1'); await once(portServer, 'listening')
  const port = portServer.address().port
  await new Promise(resolve => portServer.close(resolve))
  const sdk = `import { EventEmitter } from 'node:events';
    export class DeepgramClient {
      listen = { v1: { connect: async () => {
        console.log('MOCK_RECOGNIZER_CREATED');
        const c = new EventEmitter();
        c.socket = { readyState: 1, send(data) {
          if (typeof data === 'string' && JSON.parse(data).type === 'Finalize') setTimeout(() => c.emit('message', {
            type: 'Results', start: .1, duration: .2, is_final: true, from_finalize: true,
            channel: { alternatives: [{ transcript: 'Kept.', words: [{ start: .15, end: .25, word: 'kept', punctuated_word: 'Kept.' }] }] }
          }), 10);
        } };
        c.connect = () => queueMicrotask(() => c.emit('open'));
        c.waitForOpen = async () => {};
        c.close = () => { c.socket.readyState = 3; c.emit('close', {}); };
        return c;
      } } };
    }`
  const hook = join(dir, 'mock-sdk.mjs')
  await writeFile(hook, `import { registerHooks } from 'node:module';
    registerHooks({resolve(s,c,next){return s==='@deepgram/sdk'
      ? {url:${JSON.stringify('data:text/javascript,' + encodeURIComponent(sdk))},shortCircuit:true} : next(s,c)}});`)
  // HOME is the test's own directory, so the bridge serves plain ws:// as this
  // test expects. The bridge serves wss:// whenever HOME holds the mkcert pair
  // (~/.config/tlda/localhost+2.pem) and has no other switch; on a machine
  // holding that pair (the Mini) the ws:// connection failed.
  const child = spawn(process.execPath, ['--import', hook, 'bin/deepgram-runtime/deepgram-sdk-bridge.mjs', '--host', '127.0.0.1', '--port', String(port), '--key', 'synthetic-test-key'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: dir } })
  const exited = once(child, 'exit')
  let log = '', ws
  child.stdout.on('data', b => { log += b })
  child.stderr.on('data', b => { log += b })
  try {
    for (let i = 0; !log.includes('WebSocket server on') && i < 100; i++) await new Promise(r => setTimeout(r, 20))
    assert.match(log, /WebSocket server on/)
    // The bridge prints that line before its listener is bound, so a connection
    // made on it alone was intermittently refused. Wait until the port accepts.
    const { connect } = await import('node:net')
    const accepts = () => new Promise(done => { const s = connect(port, '127.0.0.1'); s.once('connect', () => { s.destroy(); done(true) }); s.once('error', () => done(false)) })
    let listening = false
    for (let i = 0; !listening && i < 250; i++) { listening = await accepts(); if (!listening) await new Promise(r => setTimeout(r, 20)) }
    assert.ok(listening, `the bridge announced a server but 127.0.0.1:${port} accepted no connection within 5 s; its log:\n${log}`)
    ws = new WebSocket(`ws://127.0.0.1:${port}`)
    const messages = []
    ws.on('message', data => messages.push(JSON.parse(data)))
    const waitFor = async predicate => {
      for (let i = 0; !messages.some(predicate) && i < 100; i++) await new Promise(r => setTimeout(r, 10))
      assert.ok(messages.some(predicate), JSON.stringify(messages))
      return messages.find(predicate)
    }
    await once(ws, 'open')
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    const status = await waitFor(m => m.type === 'status' && m.status === 'connected')
    assert.equal(status.recordingTranscript, 1)
    const pcm = Buffer.alloc(3200)
    ws.send(pcm) // Existing clients' untimed PCM remains supported.
    for (const endMs of [1200, 1300]) ws.send(JSON.stringify({ type: 'timed_audio', endMs, audio: pcm.toString('base64') }))
    ws.send(JSON.stringify({ type: 'finalize' }))
    const result = await waitFor(m => m.type === 'transcript')
    assert.deepEqual(result.words.map(({ id, ...word }) => word), [{ text: 'Kept.', startMs: 1150, endMs: 1250 }])
    assert.match(result.words[0].id, /:0.15:0.25$/)
    assert.equal((log.match(/MOCK_RECOGNIZER_CREATED/g) || []).length, 1)
  } finally {
    ws?.close()
    child.kill('SIGTERM'); await exited
    await rm(dir, { recursive: true, force: true })
  }
})

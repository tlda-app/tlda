import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

// The voice bridge announces "WebSocket server on ..." only once it is
// listening. It used to print the line before its listener was bound, so a
// client that connected on it was intermittently refused (ECONNREFUSED).
// HOME is a fresh directory so the bridge serves plain ws:// (with the mkcert
// pair under HOME it serves wss://).

async function freePort() {
  const probe = createServer()
  await new Promise(done => probe.listen(0, '127.0.0.1', done))
  const { port } = probe.address()
  await new Promise(done => probe.close(done))
  return port
}

function startBridge(port, home) {
  const child = spawn(process.execPath, ['bin/deepgram-runtime/deepgram-sdk-bridge.mjs', '--host', '127.0.0.1', '--port', String(port), '--key', 'synthetic-test-key'],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: home } })
  child.output = ''
  child.stdout.on('data', b => { child.output += b })
  child.stderr.on('data', b => { child.output += b })
  return child
}

const accepts = port => new Promise(done => {
  const socket = connect(port, '127.0.0.1')
  socket.once('connect', () => { socket.destroy(); done(true) })
  socket.once('error', error => done(error.code))
})

test('a client that connects the moment the bridge announces its server is accepted', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bridge-listening-'))
  try {
    // Repeated, because the old race lost only some of the time.
    for (let run = 0; run < 8; run++) {
      const port = await freePort()
      const child = startBridge(port, home)
      const exited = once(child, 'exit')
      try {
        let announced = false
        for (let i = 0; i < 500 && !announced; i++) {
          announced = new RegExp(`WebSocket server on ws://127\\.0\\.0\\.1:${port}\\b`).test(child.output)
          if (!announced) await new Promise(r => setTimeout(r, 5))
        }
        assert.ok(announced, `run ${run}: the bridge never announced its server:\n${child.output}`)
        assert.equal(await accepts(port), true, `run ${run}: announced, but 127.0.0.1:${port} refused the connection`)
      } finally {
        child.kill('SIGTERM'); await exited
      }
    }
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('a bridge that cannot listen says where and why, exits, and announces nothing', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bridge-listening-'))
  const holder = createServer()
  await new Promise(done => holder.listen(0, '127.0.0.1', done))
  const { port } = holder.address()
  try {
    const child = startBridge(port, home)
    const [code] = await once(child, 'exit')
    assert.equal(code, 1, child.output)
    assert.match(child.output, new RegExp(`could not listen on 127\\.0\\.0\\.1:${port} \\(ws\\): EADDRINUSE: listen EADDRINUSE`))
    assert.doesNotMatch(child.output, /WebSocket server on/)
  } finally {
    await new Promise(done => holder.close(done))
    await rm(home, { recursive: true, force: true })
  }
})

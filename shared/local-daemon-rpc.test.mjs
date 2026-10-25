import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callLocalDaemonRpc } from './local-daemon-rpc.mjs'

// A caller deciding whether to send again needs to know whether the request
// reached the daemon: restart-mcp must not resend a restart already under way.
async function withDaemon(answer, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-rpc-'))
  const socketPath = join(dir, 'd.sock')
  const sockets = new Set()
  const server = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket)
    socket.on('data', () => answer(socket))
  })
  await new Promise(resolve => server.listen(socketPath, resolve))
  try { await fn(socketPath) } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
}

test('no daemon: the request was never sent', async () => {
  const error = await callLocalDaemonRpc('restart', {}, { socketPath: join(tmpdir(), 'no-such-daemon.sock') }).catch(e => e)
  assert.equal(error.requestSent, false)
  assert.equal(error.daemonAnswered, false)
})

test('a daemon refusal is a sent, answered failure', async () => {
  await withDaemon(socket => socket.end(JSON.stringify({ ok: false, error: 'agent id required' }) + '\n'), async socketPath => {
    const error = await callLocalDaemonRpc('restart', {}, { socketPath }).catch(e => e)
    assert.equal(error.message, 'agent id required')
    assert.deepEqual([error.requestSent, error.daemonAnswered], [true, true])
  })
})

test('a timeout after the send is sent but unanswered', async () => {
  await withDaemon(() => {}, async socketPath => {
    const error = await callLocalDaemonRpc('restart', {}, { socketPath, timeoutMs: 200 }).catch(e => e)
    assert.match(error.message, /timed out after 200ms/)
    assert.deepEqual([error.requestSent, error.daemonAnswered], [true, false])
  })
})

test('a daemon that closes without a result is sent but unanswered too', async () => {
  await withDaemon(socket => socket.end(), async socketPath => {
    const error = await callLocalDaemonRpc('restart', {}, { socketPath }).catch(e => e)
    assert.match(error.message, /ended without a result/)
    assert.deepEqual([error.requestSent, error.daemonAnswered], [true, false])
  })
})

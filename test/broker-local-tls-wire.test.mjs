// A broker client of a local server on wss:// -- the dev certificate, which no
// client trusts. The fleet socket has always connected to it (it does not
// verify a local certificate); the broker clients must too, or a daemon never
// links and an agent is never notified while its fleet socket works.
import '../server/lib/test-support/wire-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { NEED_NATS, startTestBroker } from '../server/lib/test-support/broker.mjs'
import { openBrokerDaemon } from '../server/lib/test-support/broker-daemon.mjs'
import { brokerSocketUrl, createBrokerInbox } from '../mcp-server/lib/broker-inbox.mjs'

const HAVE_OPENSSL = spawnSync('openssl', ['version']).status === 0
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function unusedPort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

test('a daemon and an MCP reach a local wss:// server\'s broker', { skip: NEED_NATS.skip || (!HAVE_OPENSSL && 'no openssl to make a test certificate') }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'broker-local-tls-'))
  const cert = join(dir, 'localhost.pem')
  const key = join(dir, 'localhost-key.pem')
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', key, '-out', cert], { encoding: 'utf8' })
  assert.equal(made.status, 0, `openssl could not make the test certificate: ${made.stderr}`)
  const broker = await startTestBroker(dir)
  const port = await unusedPort()
  const server = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..'),
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: join(dir, 'fleet.db'), TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      TLDA_TLS_CERT: cert, TLDA_TLS_KEY: key, ...broker.serverEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  server.stdout.on('data', chunk => { output += chunk })
  server.stderr.on('data', chunk => { output += chunk })
  let daemon, inbox
  t.after(async () => {
    await inbox?.stop()
    await daemon?.close()
    server.kill('SIGKILL')
    broker.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const deadline = Date.now() + 90_000
  while (!output.includes('[broker] daemon link started')) {
    if (server.exitCode != null || Date.now() > deadline) throw new Error(`server did not start its broker link: ${output.slice(-2000)}`)
    await sleep(50)
  }

  daemon = await openBrokerDaemon({ brokerHttpUrl: `https://127.0.0.1:${port}`, dir, machineId: 'tls', envName: 'test', timeoutMs: 20_000 })

  const logs = []
  inbox = createBrokerInbox({ url: brokerSocketUrl(`wss://127.0.0.1:${port}`, null), agentId: 'fleet:tls-reader', surface: async () => true, log: line => logs.push(line) })
  const started = await Promise.race([inbox.start().then(() => true), sleep(20_000).then(() => false)])
  assert.ok(started, `the MCP never connected: ${JSON.stringify(logs)}`)
  assert.ok(logs.some(line => line.startsWith('[broker-inbox] consuming fleet:tls-reader from wss://127.0.0.1')), JSON.stringify(logs))
})

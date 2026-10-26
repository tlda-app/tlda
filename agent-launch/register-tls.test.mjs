// The launcher's identity socket carries the operator bearer, so it verifies
// the server's certificate even on this machine, where the transport library
// otherwise exempts wss://127.0.0.1 from verification. A local wss server with
// a certificate nobody trusts is refused, and never sees the credential.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WebSocketServer } from 'ws'

import { wsMintShell } from './register.mjs'
import { ResilientWS } from '../shared/resilient-ws.mjs'

const NEED_OPENSSL = { skip: spawnSync('openssl', ['version']).error ? 'needs openssl' : false }

async function untrustedWss(t) {
  const dir = mkdtempSync(join(tmpdir(), 'register-tls-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { encoding: 'utf8' })
  assert.equal(made.status, 0, made.stderr)
  const server = createServer({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) })
  const upgrades = []
  const wss = new WebSocketServer({ server })
  wss.on('headers', (_headers, request) => upgrades.push(request.headers.authorization || null))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { wss.close(); server.close(resolve) }))
  return { port: server.address().port, upgrades }
}

test('the launcher refuses a local wss server whose certificate it cannot verify, and sends it no credential', NEED_OPENSSL, async t => {
  const { port, upgrades } = await untrustedWss(t)
  const saved = process.env.TLDA_TOKEN
  process.env.TLDA_TOKEN = 'register-tls-sentinel'
  t.after(() => { if (saved === undefined) delete process.env.TLDA_TOKEN; else process.env.TLDA_TOKEN = saved })

  // Positive control: the library alone exempts this machine and connects.
  const opened = await new Promise(resolve => {
    const rws = new ResilientWS({
      url: () => `wss://127.0.0.1:${port}/ws/fleet`, label: 'register-tls-control', log: () => {},
      onOpen: () => { rws.close(); resolve(true) }, onMessage: () => {}, onClose: () => { rws.close(); resolve(false) },
    })
    rws.connect()
  })
  assert.equal(opened, true, 'the library exempts wss://127.0.0.1 from verification')
  const before = upgrades.length

  await assert.rejects(
    wsMintShell({ api: `https://127.0.0.1:${port}`, name: 'tls-refused', kind: 'claude', machineId: 'wire', envName: 'wire-test', timeoutMs: 5000 }),
    /self[- ]signed|certificate|unable to verify/i,
  )
  assert.deepEqual(upgrades.slice(before), [], 'no upgrade reached the server, so no credential did')
})

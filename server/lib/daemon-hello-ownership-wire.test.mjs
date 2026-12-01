// A daemon address is held by one daemon install. Over the broker every daemon
// on an address shares one connection, so the server tells them apart by the
// boot each hello names: while the registered daemon is still heard, a hello
// from a different install or an older boot is refused and changes nothing,
// and a newer boot of the same install takes over.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { removeTempDir } from './test-support/remove-temp-dir.mjs'
import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'
import { openDaemonSocket } from './test-support/broker-daemon.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(socket, match, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = socket._testMessages.find(match)
    if (found) return found
    if (Date.now() > deadline) throw new Error(`no ${what} within ${timeoutMs}ms; frames seen: ${JSON.stringify(socket._testMessages.map(m => [m.type, m.connection_attempt_id || m.refused_boot_id || m.replaced_by_boot_id || null]))}`)
    await sleep(25)
  }
}

const hello = (bootId, installPath, attempt = `attempt-${bootId}`) => ({
  type: 'daemon-hello', machine_id: 'own', env_name: 'test', boot_id: bootId, install_path: installPath,
  hostname: 'own.local', version: 'test', connection_attempt_id: attempt,
})

async function ownershipRig(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hello-ownership-'))
  const broker = await startTestBroker(dir)
  const saved = { ...process.env }
  Object.assign(process.env, broker.serverEnv, { TLDA_TLS_CERT: join(dir, 'no-cert.pem'), TLDA_TLS_KEY: join(dir, 'no-key.pem') })
  const port = await unusedPort()
  let server
  try { server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb: join(dir, 'fleet.db') }) }
  finally { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved) }
  const sockets = []
  t.after(async () => {
    for (const socket of sockets) await socket.close()
    await stopServer(server)
    broker.stop()
    removeTempDir(dir)
  })
  // Each daemon's own transport on the shared address; each sees every frame.
  const daemon = async (bootId, installPath) => {
    const socket = await openDaemonSocket({ brokerHttpUrl: broker.wsUrl, dir, machineId: 'own', envName: 'test', bootId, installPath })
    sockets.push(socket)
    return socket
  }
  const welcomed = attempt => m => m.type === 'daemon-welcome' && m.connection_attempt_id === attempt

  for (const deadline = Date.now() + 30_000; (await fetch(`${server.origin}/api/health`).then(r => r.json())).broker !== 'up';) {
    if (Date.now() > deadline) throw new Error('the server did not report its broker up within 30s')
    await sleep(100)
  }
  return { server, daemon, welcomed }
}

test('a live daemon keeps its address against another install and an older boot; a newer boot takes over', NEED_NATS, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hello-ownership-'))
  const broker = await startTestBroker(dir)
  const saved = { ...process.env }
  Object.assign(process.env, broker.serverEnv, { TLDA_TLS_CERT: join(dir, 'no-cert.pem'), TLDA_TLS_KEY: join(dir, 'no-key.pem') })
  const port = await unusedPort()
  let server
  try { server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb: join(dir, 'fleet.db') }) }
  finally { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved) }
  const sockets = []
  t.after(async () => {
    for (const socket of sockets) await socket.close()
    await stopServer(server)
    broker.stop()
    removeTempDir(dir)
  })
  // Each daemon's own transport on the shared address; each sees every frame.
  const daemon = async (bootId, installPath) => {
    const socket = await openDaemonSocket({ brokerHttpUrl: broker.wsUrl, dir, machineId: 'own', envName: 'test', bootId, installPath })
    sockets.push(socket)
    return socket
  }
  const welcomed = attempt => m => m.type === 'daemon-welcome' && m.connection_attempt_id === attempt

  // The daemon link is up once health says so; a hello before that is not heard.
  for (const deadline = Date.now() + 30_000; (await fetch(`${server.origin}/api/health`).then(r => r.json())).broker !== 'up';) {
    if (Date.now() > deadline) throw new Error('the server did not report its broker up within 30s')
    await sleep(100)
  }
  const owner = await daemon(1000, '/srv/tlda/daemon')
  owner.send(hello(1000, '/srv/tlda/daemon'))
  await waitFor(owner, welcomed('attempt-1000'), 'welcome for the owner')

  const rogue = await daemon(2000, '/tmp/worktree/daemon')
  rogue.send(hello(2000, '/tmp/worktree/daemon'))
  const refusedRogue = await waitFor(rogue, m => m.type === 'daemon-evict' && String(m.refused_boot_id) === '2000', 'refusal of the other install')
  assert.equal(String(refusedRogue.held_by_boot_id), '1000')
  assert.match(refusedRogue.reason, /different daemon install/)

  const stale = await daemon(500, '/srv/tlda/daemon')
  stale.send(hello(500, '/srv/tlda/daemon'))
  await waitFor(stale, m => m.type === 'daemon-evict' && String(m.refused_boot_id) === '500', 'refusal of the older boot')

  await sleep(500)
  assert.equal(owner._testMessages.some(m => welcomed('attempt-2000')(m) || welcomed('attempt-500')(m)), false, 'a refused hello is not welcomed')
  assert.equal(owner._testMessages.some(m => m.type === 'daemon-evict' && m.replaced_by_boot_id != null), false, 'the owner is not told to exit')

  // A refused daemon exits, and says goodbye on the shared address as it goes:
  // that is not the owner leaving.
  const listed = async () => (await fetch(`${server.origin}/api/health`).then(r => r.json())).machines
  assert.ok((await listed()).includes('own:test'), 'the owner is listed')
  await rogue.close()
  await stale.close()
  await sleep(1000)
  assert.ok((await listed()).includes('own:test'), `the owner stays listed after the refused daemons exit: ${JSON.stringify(await listed())}`)

  // The owner still holds the address with its own identity: its newer boot
  // is the same install restarting, and replaces it.
  const restarted = await daemon(3000, '/srv/tlda/daemon')
  restarted.send(hello(3000, '/srv/tlda/daemon'))
  await waitFor(restarted, welcomed('attempt-3000'), 'welcome for the newer boot')
  await waitFor(owner, m => m.type === 'daemon-evict' && String(m.replaced_by_boot_id) === '3000', 'the older boot told to exit')
})

test('a hello copying the owner\'s boot from another install is refused and changes nothing; the owner reconnecting is accepted', NEED_NATS, async t => {
  const { server, daemon, welcomed } = await ownershipRig(t)
  const owner = await daemon(1000, '/srv/tlda/daemon')
  owner.send(hello(1000, '/srv/tlda/daemon'))
  await waitFor(owner, welcomed('attempt-1000'), 'welcome for the owner')

  // The same boot id, from a different install and connection.
  const rogue = await daemon(1000, '/tmp/rogue/daemon')
  rogue.send(hello(1000, '/tmp/rogue/daemon', 'attempt-rogue'))
  const refused = await waitFor(rogue, m => m.type === 'daemon-evict' && m.refused_install_path === '/tmp/rogue/daemon', 'refusal of the other install')
  assert.equal(String(refused.refused_boot_id), '1000')
  assert.match(refused.reason, /different daemon install/)
  assert.equal(owner._testMessages.some(welcomed('attempt-rogue')), false, 'it is not welcomed')
  // The owner reads the refusal too; it names the other install, so it is not the owner's.
  assert.equal(owner._testMessages.some(m => m.type === 'daemon-evict' && (m.refused_install_path ?? '/srv/tlda/daemon') === '/srv/tlda/daemon' && String(m.refused_boot_id) === '1000'), false, 'no refusal names the owner')

  // The owner's own reconnect (same boot, same install) is the same daemon, and is accepted.
  owner.send(hello(1000, '/srv/tlda/daemon', 'attempt-1000-again'))
  await waitFor(owner, welcomed('attempt-1000-again'), 'welcome for the owner reconnecting')

  // The refused copy exits and says goodbye with the owner's boot: the owner is
  // still present, before any new hello.
  await rogue.close()
  await sleep(1500)
  assert.ok((await fetch(`${server.origin}/api/health`).then(r => r.json())).machines.includes('own:test'), 'the copy\'s goodbye did not take the owner off the address')

  // The address still belongs to the owner's install: its newer boot takes over,
  // which a stolen install path would have refused.
  const restarted = await daemon(3000, '/srv/tlda/daemon')
  restarted.send(hello(3000, '/srv/tlda/daemon'))
  await waitFor(restarted, welcomed('attempt-3000'), 'welcome for the owner\'s newer boot')
  assert.ok((await fetch(`${server.origin}/api/health`).then(r => r.json())).machines.includes('own:test'))
})

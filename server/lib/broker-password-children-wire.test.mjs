// The server hands no child its broker password: the search processes it forks
// at startup, the first children it creates, are started without it, whether
// server.yaml configures a broker or not.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { removeTempDir } from './test-support/remove-temp-dir.mjs'
import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

const LINUX = { skip: process.platform !== 'linux' && 'reads child environments from /proc' }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function environOf(pid) {
  return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean)
}

function childrenOf(pid) {
  return readdirSync('/proc').filter(name => /^\d+$/.test(name)).filter(name => {
    try { return readFileSync(`/proc/${name}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[1] === String(pid) } catch { return false }
  }).map(Number)
}

async function searchChildren(server) {
  for (const deadline = Date.now() + 20_000; ;) {
    const found = childrenOf(server.child.pid).filter(pid => {
      try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('fleet-search-process') } catch { return false }
    })
    if (found.length) return found
    if (Date.now() > deadline) throw new Error(`no fleet-search-process child of server ${server.child.pid} within 20s; children: ${JSON.stringify(childrenOf(server.child.pid))}`)
    await sleep(50)
  }
}

// Names only: the value is never printed.
function assertWithout(pid, name, value, what) {
  const env = environOf(pid)
  assert.equal(env.some(entry => entry.startsWith(`${name}=`)), false, `${what} (pid ${pid}) has ${name} in its environment`)
  assert.equal(env.some(entry => entry.includes(value)), false, `${what} (pid ${pid}) has the password value in its environment`)
}

async function serve(t, dir, env) {
  const saved = { ...process.env }
  Object.assign(process.env, env, { TLDA_TLS_CERT: join(dir, 'no-cert.pem'), TLDA_TLS_KEY: join(dir, 'no-key.pem') })
  let server
  try { server = await startServer({ port: await unusedPort(), projectsDir: join(dir, 'projects'), fleetDb: join(dir, 'fleet.db') }) }
  finally { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved) }
  t.after(() => stopServer(server))
  return server
}

test('with a broker configured, the search children lack the password and the broker still connects', { ...NEED_NATS, ...LINUX, skip: NEED_NATS.skip || LINUX.skip }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'broker-password-children-'))
  const broker = await startTestBroker(dir)
  t.after(() => { broker.stop(); removeTempDir(dir) })
  const server = await serve(t, dir, broker.serverEnv)
  // Positive control: the server itself was started with it.
  assert.ok(environOf(server.child.pid).some(entry => entry.startsWith('TLDA_BROKER_PASSWORD=')), 'the server was handed the password')
  for (const pid of await searchChildren(server)) assertWithout(pid, 'TLDA_BROKER_PASSWORD', broker.password, 'search child')
  for (const deadline = Date.now() + 30_000; (await fetch(`${server.origin}/api/health`).then(r => r.json())).broker !== 'up';) {
    if (Date.now() > deadline) throw new Error('the server did not report its broker up within 30s: the password did not reach the broker connection')
    await sleep(100)
  }
})

test('with no broker section, the standard variable is still kept from the search children', LINUX, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'broker-password-children-'))
  t.after(() => removeTempDir(dir))
  const configDir = join(dir, 'config')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'daemon.yaml'), [
    'environments:', '  default: wire-test', '  values:', '    wire-test:',
    '      database: http://127.0.0.1:1', '      store: http://127.0.0.1:1', '      licenseKey: ""', '',
  ].join('\n'))
  writeFileSync(join(configDir, 'server.yaml'), '{}\n')
  const sentinel = `sentinel-${randomBytes(8).toString('hex')}`
  const server = await serve(t, dir, { TLDA_CONFIG_DIR: configDir, TLDA_BROKER_PASSWORD: sentinel })
  assert.ok(environOf(server.child.pid).includes(`TLDA_BROKER_PASSWORD=${sentinel}`), 'the server was handed the sentinel')
  for (const pid of await searchChildren(server)) assertWithout(pid, 'TLDA_BROKER_PASSWORD', sentinel, 'search child')
})

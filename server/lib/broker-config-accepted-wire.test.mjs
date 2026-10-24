// The server.yaml in place at the broker cutover -- the documented broker
// section, plus the retired `notifications` key still there -- starts this
// server. /api/health says whether the server has its broker, which is what
// deploy and config apply verify: `up` only once the broker accepted this
// server's login and the daemon link started, never just because the section
// is present or a broker is listening.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const documented = () => {
  const readme = readFileSync(new URL('../../scripts/imac-role/README.md', import.meta.url), 'utf8')
  const section = readme.match(/```yaml\n(broker:\n[\s\S]*?)```/)?.[1]
  assert.ok(section, 'scripts/imac-role/README.md documents no broker section')
  return YAML.parse(section).broker
}

async function serve(t, dir, broker, env) {
  const configDir = join(dir, 'config')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'server.yaml'), YAML.stringify({ broker, notifications: { ackTimeout: '5s' } }))
  writeFileSync(join(configDir, 'daemon.yaml'), [
    'environments:', '  default: wire-test', '  values:', '    wire-test:',
    '      database: http://127.0.0.1:1', '      store: http://127.0.0.1:1', '      licenseKey: ""', '',
  ].join('\n'))
  const saved = { ...process.env }
  // Plain HTTP whatever certificate this machine has, and this config and its
  // one environment, whatever the caller's.
  Object.assign(process.env, { TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'wire-test', TLDA_TLS_CERT: join(dir, 'no-cert.pem'), TLDA_TLS_KEY: join(dir, 'no-key.pem'), ...env })
  let server
  try {
    server = await startServer({ port: await unusedPort(), projectsDir: join(dir, 'projects'), fleetDb: join(dir, 'fleet.db') })
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  }
  t.after(() => stopServer(server))
  return server
}

const brokerHealth = async server => (await fetch(`${server.origin}/api/health`).then(r => r.json())).broker

test('the cutover server.yaml starts the server, which reports its broker connecting while none answers', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'broker-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // The documented section, on a port where nothing listens.
  const server = await serve(t, dir, { ...documented(), url: `nats://127.0.0.1:${await unusedPort()}` }, { TLDA_BROKER_PASSWORD: 'unused-password' })
  await sleep(1500)
  assert.equal(await brokerHealth(server), 'connecting')
})

test('a wrong broker password never reports up; the right one does', NEED_NATS, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'broker-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const broker = await startTestBroker(join(dir, 'broker'))
  t.after(() => broker.stop())
  const section = YAML.parse(readFileSync(join(broker.configDir, 'server.yaml'), 'utf8')).broker

  const wrong = await serve(t, join(dir, 'wrong'), section, { TLDA_BROKER_PASSWORD: `${broker.password}x` })
  await sleep(3000)
  assert.equal(await brokerHealth(wrong), 'connecting', wrong.output().slice(-800))

  const right = await serve(t, join(dir, 'right'), section, { TLDA_BROKER_PASSWORD: broker.password })
  const deadline = Date.now() + 30_000
  while (await brokerHealth(right) !== 'up' && Date.now() < deadline) await sleep(200)
  assert.equal(await brokerHealth(right), 'up', right.output().slice(-800))
})

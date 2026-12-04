// The first-run pieces that need no broker: what `tlda config init` writes, and
// `tlda daemon start`/`status` on macOS staying exactly launchd's (the platform
// is injected, so this runs on any machine).
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

const ROOT = join(import.meta.dirname, '..')
const CLI = join(ROOT, 'cli', 'tlda.mjs')

function run(args, env, { preload = null } = {}) {
  const clean = { ...process.env, ...env }
  for (const key of ['TLDA_ENV', 'TLDA_BROKER_PASSWORD', 'TMUX', 'TMUX_PANE']) delete clean[key]
  return new Promise(resolve => execFile(process.execPath, [...(preload ? ['--import', preload] : []), ...args], { env: clean, timeout: 120_000 }, (error, stdout, stderr) =>
    resolve({ code: error ? (error.code ?? 1) : 0, out: `${stdout}${stderr}` })))
}

test('config init writes a server.yaml whose broker block the server accepts, a filled broker conf, a private password, and a Claude default model; a rerun changes nothing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-config-init-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configDir = join(dir, 'config')
  const probe = `
    const m = await import(${JSON.stringify(join(ROOT, 'shared', 'config.mjs'))})
    const first = m.initConfig()
    const server = m.loadServerConfig()
    const second = m.initConfig()
    console.log(JSON.stringify({ first, second, broker: server.broker, defaultModel: m.STARTER_DEFAULT_MODEL, ports: m.STARTER_BROKER_PORTS }))`
  const result = await run(['--input-type=module', '-e', probe], { TLDA_CONFIG_DIR: configDir })
  assert.equal(result.code, 0, result.out)
  const { first, second, broker, defaultModel, ports } = JSON.parse(result.out.trim().split('\n').pop())
  assert.deepEqual(first.map(entry => entry.created), [true, true])
  assert.deepEqual(second.map(entry => entry.created), [false, false])

  assert.equal(broker.url, `nats://127.0.0.1:${ports.port}`)
  assert.equal(broker.clientWebsocketUrl, `ws://127.0.0.1:${ports.wsPort}`)
  assert.equal(broker.passwordEnv, 'TLDA_BROKER_PASSWORD')

  const conf = readFileSync(join(configDir, 'broker', 'nats-server.conf'), 'utf8')
  const password = readFileSync(join(configDir, 'broker', 'password'), 'utf8').trim()
  assert.doesNotMatch(conf, /@[A-Z_]+@/, 'every placeholder is filled')
  assert.ok(conf.includes(`listen: 127.0.0.1:${ports.port}`) && conf.includes(`listen: 127.0.0.1:${ports.wsPort}`))
  assert.ok(conf.includes(`password: "${password}"`), 'the conf carries the password the server will be given')
  for (const file of ['nats-server.conf', 'password']) {
    assert.equal(statSync(join(configDir, 'broker', file)).mode & 0o077, 0, `${file} is private to its owner`)
  }

  const daemonYaml = parseYaml(readFileSync(join(configDir, 'daemon.yaml'), 'utf8'))
  assert.equal(daemonYaml.models.default, defaultModel)
  assert.equal(daemonYaml.models.values[defaultModel].harness.kind, 'claude', 'the default is a Claude model in the starter list')
  assert.equal(daemonYaml.environments.values.local.licenseKey, '')
  assert.match(readFileSync(join(configDir, 'daemon.yaml'), 'utf8'), /tldraw license key goes here/)
})

test('config init leaves an existing broker directory and an existing server.yaml alone', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-config-init-existing-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configDir = join(dir, 'config')
  const probe = `
    import { mkdirSync } from 'node:fs'
    mkdirSync(${JSON.stringify(join(configDir, 'broker'))}, { recursive: true })
    const m = await import(${JSON.stringify(join(ROOT, 'shared', 'config.mjs'))})
    m.initConfig()
    console.log(JSON.stringify({ broker: m.loadServerConfig().broker ?? null }))`
  const result = await run(['--input-type=module', '-e', probe], { TLDA_CONFIG_DIR: configDir })
  assert.equal(result.code, 0, result.out)
  assert.equal(JSON.parse(result.out.trim().split('\n').pop()).broker, null, 'no block points at a broker this did not write')
})

test('on macOS, daemon start still refuses in favour of launchd and daemon status still flags an unsupervised daemon', async t => {
  const home = mkdtempSync(join(tmpdir(), 'tlda-darwin-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const preload = join(home, 'darwin.mjs')
  writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'darwin' })\n")
  const env = { HOME: home }
  delete env.TLDA_CONFIG_DIR
  const init = await run([CLI, 'config', 'init'], { ...env, TLDA_CONFIG_DIR: '' }, { preload })
  assert.equal(init.code, 0, init.out)

  const start = await run([CLI, 'daemon', 'start'], { ...env, TLDA_CONFIG_DIR: '' }, { preload })
  assert.equal(start.code, 1, start.out)
  assert.match(start.out, /Refusing tlda daemon start: .* is a KeepAlive launchd job\./)
  assert.match(start.out, /launchctl bootstrap /)
  assert.doesNotMatch(start.out, /Fleet daemon running/)

  // A live pid in the pidfile, with no launchd job: macOS calls that a fault.
  writeFileSync(join(home, '.config', 'tlda', 'fleet-daemon.local.pid'), String(process.pid))
  const status = await run([CLI, 'daemon', 'status'], { ...env, TLDA_CONFIG_DIR: '' }, { preload })
  assert.equal(status.code, 1, status.out)
  assert.match(status.out, /UNSUPERVISED: fleet daemon is running outside launchd/)
})

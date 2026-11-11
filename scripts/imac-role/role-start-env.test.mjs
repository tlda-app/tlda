import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'

// The real role-start.sh runs against a scratch HOME (it takes its role root from
// $HOME/apps/tlda) with a stub `node` that records what each launched process
// would have seen. Nothing here starts a server, binds a port or runs
// role-stop.sh, whose pkill patterns are machine-wide.
const checkout = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const start = join(checkout, 'scripts/imac-role/role-start.sh')
const WATCHED = ['TLDA_ENV', 'QUARTO_R', 'TLDA_PREVIEW_INTEGRATION', 'TLDA_PREVIEW_ARTIFACT_STORE', 'TLDA_PREVIEW_COURSE_PROJECT', 'TLDA_PREVIEW_PROJECT', 'TLDA_BUILD_UTILITY_SMALL', 'TLDA_LAUNCH_TOKEN', 'TLDA_LAUNCH_TOKEN_X', 'IMAC_SNEAK', 'OWNER_TOKEN', 'TLDA_BROKER_PASSWORD', 'TLDA_CLASSROOM_DB', 'TLDA_CLASSROOM_FILES_DIR', 'TLDA_CLASSROOM_ROOMS_DIR', 'TLDA_CLASSROOM_READER_URLS', 'TLDA_FLEET_DB', 'PROJECTS_DIR']

function scratchRole(t, imacEnv) {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'role-start-env-')))
  const role = join(home, 'apps/tlda')
  const rBinary = join(home, 'R')
  fs.writeFileSync(rBinary, '#!/bin/sh\n', { mode: 0o755 })
  const write = (path, text, mode) => { fs.mkdirSync(dirname(path), { recursive: true }); fs.writeFileSync(path, text, mode ? { mode } : undefined) }
  write(join(role, 'config/imac.env'), imacEnv.replaceAll('$R', rBinary))
  for (const name of ['imac-testing', 'imac-preview']) for (const file of ['server.yaml', 'daemon.yaml']) write(join(role, 'config/deployments', name, file), `${name}\n`)
  fs.mkdirSync(join(role, 'checkout/server'), { recursive: true })
  fs.mkdirSync(join(role, 'log'), { recursive: true })
  write(join(role, 'bin/role-ports.sh'), 'ROLE_BROKER_PORTS="4222 4223"\nROLE_APP_PORTS="5176 5179 5180 5181 7711 8180"\nports_for_listeners() { echo "$ROLE_APP_PORTS"; }\nbroker_ports_for_listeners() { echo "$ROLE_BROKER_PORTS"; }\nrequire_ports_free() { return 0; }\nwait_for_ports_free() { return 0; }\nwait_for_ports_bound() { return 0; }\n')
  const probe = join(home, 'probe.log')
  const report = WATCHED.map(name => `${name}=\${${name}-unset}`).join(' ')
  write(join(role, 'venv/bin/node'), `#!/bin/sh\nif [ "\${1-}" = --input-type=module ]; then if [ "\${2-}" = -e ]; then echo '["https://reader.example.test/"]'; elif grep -q '^serverEntry: classroom' "$TLDA_CONFIG_DIR/server.yaml"; then echo classroom; elif grep -q '^broker:' "$TLDA_CONFIG_DIR/server.yaml"; then echo 1; else echo 0; fi; exit 0; fi\necho "port=\${PORT-none} args=$* ${report}" >> '${probe}'\nexit 0\n`, 0o755)
  t.after(() => {
    for (const file of fs.existsSync(join(role, 'run')) ? fs.readdirSync(join(role, 'run')) : []) {
      if (!file.endsWith('.pid')) continue
      try { process.kill(Number(fs.readFileSync(join(role, 'run', file), 'utf8').split('\n')[0]), 'SIGKILL') } catch { /* already gone */ }
    }
    fs.rmSync(home, { recursive: true, force: true })
  })
  return { home, role, probe, rBinary }
}
const run = (h, extraEnv = {}, args = []) => spawnSync('sh', [start, ...args], { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, HOME: h.home, ...extraEnv } })
async function seen(h, wanted) {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const lines = fs.existsSync(h.probe) ? fs.readFileSync(h.probe, 'utf8').split('\n').filter(Boolean) : []
    const by = key => lines.find(line => line.includes(key))
    const found = Object.fromEntries(Object.entries(wanted).map(([name, key]) => [name, by(key)]))
    if (Object.values(found).every(Boolean)) return found
    await new Promise(done => setTimeout(done, 50))
  }
  assert.fail(`not every process launched; saw:\n${fs.existsSync(h.probe) ? fs.readFileSync(h.probe, 'utf8') : '(nothing)'}`)
}
const PROCESSES = { testing: 'port=5176', preview: 'port=5179', executor: 'build-executor.mjs', watcher: 'preview-integration-watch.mjs' }
const value = (line, name) => line.match(new RegExp(`${name}=(\\S+)`))[1]

test('the actual preview declaration reader distinguishes absent, valid and incorrectly shared brokers', t => {
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\n')
  const source = fs.readFileSync(start, 'utf8').match(/PREVIEW_MODE=\$\([\s\S]*?<<'NODE'\n([\s\S]*?)\nNODE/)?.[1]
  assert.ok(source)
  const file = join(h.role, 'config/deployments/imac-preview/server.yaml')
  const read = text => {
    fs.writeFileSync(file, text)
    return spawnSync(process.execPath, ['--input-type=module'], { input: source, cwd: checkout,
      encoding: 'utf8', env: { ...process.env, TLDA_CONFIG_DIR: dirname(file) } })
  }
  assert.equal(read('tokenGating: true\n').stdout.trim(), '0')
  assert.equal(read('serverEntry: classroom\n').stdout.trim(), 'classroom')
  assert.equal(read('serverEntry: unified\n').stdout.trim(), '0')
  assert.equal(read('serverEntry: arbitrary-program\n').status, 1)
  const broker = { url: 'nats://127.0.0.1:4224', clientWebsocketUrl: 'ws://127.0.0.1:4225', user: 'tlda-server', passwordEnv: 'TLDA_BROKER_PASSWORD', maxBytes: 268435456, maxAge: '168h', duplicateWindow: '2m', ackWait: '30s' }
  const good = read(JSON.stringify({ broker }))
  assert.equal(good.status, 0, good.stderr)
  assert.equal(good.stdout.trim(), '1')
  const shared = read(JSON.stringify({ broker: { ...broker, url: 'nats://127.0.0.1:4222' } }))
  assert.equal(shared.status, 1)
  assert.match(shared.stderr, /role-owned loopback ports/)
  const invalid = read('broker: [ secret-sentinel')
  assert.equal(invalid.status, 1)
  assert.doesNotMatch(invalid.stderr, /secret-sentinel/)
})

test('a Preview-only root starts only its declared listener set', async t => {
  // The split shape: this root runs the Classroom server alone, without the
  // testing or broker machinery beside it.
  // No IMAC_QUARTO_R at all: a root that renders nothing is not made to
  // provision an R (or, per the receiver's input set, a voice secret).
  const h = scratchRole(t, 'IMAC_ROLE_LISTENERS=preview\n')
  fs.writeFileSync(join(h.role, 'config/deployments/imac-preview/server.yaml'), 'serverEntry: classroom\n')
  const booted = run(h)
  assert.equal(booted.status, 0, booted.stderr)
  await seen(h, { preview: PROCESSES.preview })
  const launched = fs.readFileSync(h.probe, 'utf8')
  assert.ok(!launched.includes(PROCESSES.testing), 'the testing server is not launched')
  assert.ok(!launched.includes(PROCESSES.executor), 'the executor is not launched')
  assert.ok(!launched.includes(PROCESSES.watcher), 'the preview-integration watcher is not launched')
  assert.ok(fs.existsSync(join(h.role, 'data/preview-store/config/server.yaml')), 'the preview deployment is installed')
  assert.equal(fs.existsSync(join(h.role, 'data/tlda-config/server.yaml')), false, 'the testing deployment is not installed')
})

test('a root refuses an unknown listener in its declaration', t => {
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\nIMAC_ROLE_LISTENERS=preview bogus\n')
  const booted = run(h)
  assert.notEqual(booted.status, 0)
  assert.match(booted.stderr, /names unknown listener 'bogus'/)
})

test('settings from imac.env reach only the processes that own them', async t => {
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\nIMAC_EXECUTOR_BUILD_UTILITY_SMALL=1\nIMAC_TESTING_PREVIEW_INTEGRATION=1\nIMAC_PREVIEW_COURSE_PROJECT=index\n')
  const result = run(h)
  assert.equal(result.status, 0, result.stderr)
  const lines = await seen(h, PROCESSES)
  for (const [name, line] of Object.entries(lines)) assert.equal(value(line, 'QUARTO_R'), h.rBinary, `${name} renders with the configured R`)
  assert.equal(value(lines.testing, 'TLDA_PREVIEW_INTEGRATION'), '1')
  assert.equal(value(lines.testing, 'TLDA_PREVIEW_ARTIFACT_STORE'), join(h.role, 'data/executor-cache'))
  assert.equal(value(lines.testing, 'TLDA_PREVIEW_COURSE_PROJECT'), 'index')
  assert.equal(value(lines.testing, 'TLDA_PREVIEW_PROJECT'), 'unset', 'the whole-book trigger is not also configured')
  for (const name of ['preview', 'executor']) {
    for (const variable of ['TLDA_PREVIEW_INTEGRATION', 'TLDA_PREVIEW_ARTIFACT_STORE', 'TLDA_PREVIEW_PROJECT']) assert.equal(value(lines[name], variable), 'unset', `${variable} does not reach ${name}`)
  }
  assert.equal(value(lines.executor, 'TLDA_BUILD_UTILITY_SMALL'), '1')
  for (const name of ['testing', 'preview', 'watcher']) assert.equal(value(lines[name], 'TLDA_BUILD_UTILITY_SMALL'), 'unset', `utility priority does not reach ${name}`)
  assert.equal(value(lines.watcher, 'TLDA_PREVIEW_COURSE_PROJECT'), 'index')
})

test('without the opt-in flags the launcher keeps the whole-book trigger and default priority', async t => {
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\n')
  const result = run(h)
  assert.equal(result.status, 0, result.stderr)
  const lines = await seen(h, PROCESSES)
  assert.equal(value(lines.testing, 'TLDA_PREVIEW_PROJECT'), 'qtm285-book')
  assert.equal(value(lines.testing, 'TLDA_PREVIEW_INTEGRATION'), 'unset')
  assert.equal(value(lines.executor, 'TLDA_BUILD_UTILITY_SMALL'), 'unset')
  assert.equal(value(lines.watcher, 'TLDA_PREVIEW_COURSE_PROJECT'), 'index')
})

test('declared Classroom replaces only the existing preview entry with its existing roots', async t => {
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\n')
  fs.writeFileSync(join(h.role, 'config/deployments/imac-preview/server.yaml'), 'serverEntry: classroom\n')
  const result = run(h, { TLDA_CLASSROOM_DB: '/stale/classroom.db', TLDA_CLASSROOM_FILES_DIR: '/stale/files', TLDA_CLASSROOM_ROOMS_DIR: '/stale/rooms' })
  assert.equal(result.status, 0, result.stderr)
  const lines = await seen(h, PROCESSES)
  assert.match(lines.testing, /args=.*unified-server\.mjs/)
  assert.match(lines.preview, /args=.*classroom-server\.mjs/)
  assert.equal(value(lines.preview, 'TLDA_CLASSROOM_DB'), join(h.role, 'data/preview-store/config/classroom.db'))
  for (const key of ['TLDA_CLASSROOM_FILES_DIR', 'TLDA_CLASSROOM_ROOMS_DIR']) assert.equal(value(lines.preview, key), join(h.role, 'data/preview-store/projects'))
  assert.equal(value(lines.preview, 'TLDA_CLASSROOM_READER_URLS'), '["https://reader.example.test/"]')
  for (const key of ['TLDA_FLEET_DB', 'PROJECTS_DIR', 'TLDA_BROKER_PASSWORD']) assert.equal(value(lines.preview, key), 'unset')
  for (const name of ['testing', 'executor', 'watcher']) {
    for (const key of ['TLDA_CLASSROOM_DB', 'TLDA_CLASSROOM_FILES_DIR', 'TLDA_CLASSROOM_ROOMS_DIR', 'TLDA_CLASSROOM_READER_URLS']) assert.equal(value(lines[name], key), 'unset', `${key} does not reach ${name}`)
  }
})

test('a credential in config/secrets reaches the testing server alone, and never a command line', async t => {
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\n')
  const token = 'sk-ant-oat01-' + 'w'.repeat(40)
  fs.mkdirSync(join(h.role, 'config/secrets'), { mode: 0o700 })
  fs.writeFileSync(join(h.role, 'config/secrets/TLDA_LAUNCH_TOKEN'), token, { mode: 0o600 })
  // Only launch-token names are exported; anything else in the directory is not.
  for (const name of ['IMAC_SNEAK', 'OWNER_TOKEN', 'bad-name']) fs.writeFileSync(join(h.role, 'config/secrets', name), 'x', { mode: 0o600 })
  const result = run(h)
  assert.equal(result.status, 0, result.stderr)
  const lines = await seen(h, PROCESSES)
  assert.equal(value(lines.testing, 'TLDA_LAUNCH_TOKEN'), token)
  assert.equal(value(lines.testing, 'IMAC_SNEAK'), 'unset')
  assert.equal(value(lines.testing, 'OWNER_TOKEN'), 'unset')
  for (const name of ['preview', 'executor', 'watcher']) assert.equal(value(lines[name], 'TLDA_LAUNCH_TOKEN'), 'unset', `the token does not reach ${name}`)
  const commandLines = spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).stdout
  assert.ok(!commandLines.includes(token), 'no process command line carries the token')
})

test('the apply flow: a token installed by the apply and also present in its environment reaches the testing server alone', async t => {
  const { planRoleSecrets, installRoleSecrets, runScript } = await import('../../cli/lib/config-apply-mac-role.mjs')
  // imac.env exports a stray launch-token name too; neither it nor the apply's own variable may leak.
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\nexport TLDA_LAUNCH_TOKEN_X=from-imac-env\n')
  fs.mkdirSync(join(h.role, 'bin'), { recursive: true })
  fs.copyFileSync(start, join(h.role, 'bin/role-start.sh'))
  const installed = 'sk-ant-oat01-' + 'i'.repeat(40)
  const dir = join(h.role, 'config/secrets')
  installRoleSecrets(dir, planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: installed }]))
  const applyEnvironment = { PATH: process.env.PATH, HOME: h.home, TLDA_LAUNCH_TOKEN: installed, TLDA_LAUNCH_TOKEN_X: 'from-apply' }
  await runScript(h.role, 'role-start.sh', applyEnvironment)
  const lines = await seen(h, PROCESSES)
  assert.equal(value(lines.testing, 'TLDA_LAUNCH_TOKEN'), installed, 'testing has the installed token')
  for (const [name, line] of Object.entries(lines)) {
    assert.equal(value(line, 'TLDA_LAUNCH_TOKEN_X'), 'unset', `${name}: no inherited or imac.env launch token`)
    if (name !== 'testing') assert.equal(value(line, 'TLDA_LAUNCH_TOKEN'), 'unset', `${name}: the token does not reach it`)
  }
})

// A checkout that runs the message broker: its config template, and a stub
// nats-server that records what it was given.
function withBroker(h) {
  fs.mkdirSync(join(h.role, 'checkout/config/examples'), { recursive: true })
  fs.writeFileSync(join(h.role, 'checkout/config/examples/nats-server.conf'), 'listen: 127.0.0.1:@PORT@\nstore: "@STORE_DIR@"\npassword: "@SERVER_PASSWORD@"\nws: @WEBSOCKET_PORT@\n')
  fs.writeFileSync(join(h.role, 'venv/bin/nats-server'), `#!/bin/sh\necho "nats-server args=$* TLDA_BROKER_PASSWORD=\${TLDA_BROKER_PASSWORD-unset}" >> '${h.probe}'\nexec sleep 60\n`, { mode: 0o755 })
}
const brokerPassword = (h, value) => {
  fs.mkdirSync(join(h.role, 'config/secrets'), { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(h.role, 'config/secrets/TLDA_BROKER_PASSWORD'), value, { mode: 0o600 })
}

test('the broker password reaches the broker config and the testing server alone, and never a command line', async t => {
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\n')
  withBroker(h)
  const sentinel = `brokerSentinel_${process.pid}_${Date.now()}`
  brokerPassword(h, sentinel)
  const result = run(h, { TLDA_BROKER_PASSWORD: 'inherited_value' })
  assert.equal(result.status, 0, result.stderr)
  const lines = await seen(h, { ...PROCESSES, broker: 'nats-server args=' })
  assert.equal(value(lines.testing, 'TLDA_BROKER_PASSWORD'), sentinel, 'the testing server has the password from its file')
  for (const name of ['preview', 'executor', 'watcher', 'broker']) assert.equal(value(lines[name], 'TLDA_BROKER_PASSWORD'), 'unset', `the password does not reach ${name}`)
  const conf = join(h.role, 'data/broker/nats-server.conf')
  assert.match(fs.readFileSync(conf, 'utf8'), new RegExp(`password: "${sentinel}"`), 'the broker config carries it')
  assert.equal(fs.statSync(conf).mode & 0o777, 0o600)
  const commandLines = spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).stdout
  assert.ok(!commandLines.includes(sentinel), 'no process command line carries the password')
  assert.ok(!fs.readFileSync(h.probe, 'utf8').includes('inherited_value'), 'an inherited password reaches nothing')
})

test('declared preview owns a separate broker config and receives only the broker credential', async t => {
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\n')
  withBroker(h)
  fs.writeFileSync(join(h.role, 'config/deployments/imac-preview/server.yaml'), 'broker: {}\n')
  const sentinel = `previewSentinel_${process.pid}_${Date.now()}`
  brokerPassword(h, sentinel)
  fs.writeFileSync(join(h.role, 'config/secrets/TLDA_LAUNCH_TOKEN'), 'launch-token', { mode: 0o600 })
  const result = run(h)
  assert.equal(result.status, 0, result.stderr)
  const lines = await seen(h, { ...PROCESSES, previewBroker: 'data/preview-broker/nats-server.conf' })
  assert.equal(value(lines.preview, 'TLDA_BROKER_PASSWORD'), sentinel)
  assert.equal(value(lines.preview, 'TLDA_LAUNCH_TOKEN'), 'unset')
  for (const name of ['executor', 'watcher', 'previewBroker']) assert.equal(value(lines[name], 'TLDA_BROKER_PASSWORD'), 'unset')
  for (const [name, port, ws] of [['broker', 4222, 4223], ['preview-broker', 4224, 4225]]) {
    const conf = join(h.role, 'data', name, 'nats-server.conf')
    const text = fs.readFileSync(conf, 'utf8')
    assert.match(text, new RegExp(`listen: 127.0.0.1:${port}`))
    assert.match(text, new RegExp(`ws: ${ws}`))
    assert.ok(text.includes(join(h.role, 'data', name, 'jetstream')))
    assert.equal(fs.statSync(conf).mode & 0o777, 0o600)
  }
})

test('writer recovery keeps both existing brokers and refuses a changed process identity', async t => {
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\n')
  withBroker(h)
  brokerPassword(h, 'kept-broker-password')
  fs.writeFileSync(join(h.role, 'config/deployments/imac-preview/server.yaml'), 'broker: {}\n')
  fs.mkdirSync(join(h.role, 'run'))
  const records = []
  for (const name of ['broker', 'preview-broker']) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)', '--', join(h.role, 'data', name, 'nats-server.conf')], { stdio: 'ignore' })
    t.after(() => child.kill('SIGKILL'))
    const marker = spawnSync('ps', ['-o', 'lstart=', '-p', String(child.pid)], { encoding: 'utf8' }).stdout.trim()
    for (const suffix of ['pid', 'child.pid']) {
      const file = join(h.role, 'run', `${name}.${suffix}`)
      const bytes = `${child.pid}\n${marker}\n`
      fs.writeFileSync(file, bytes)
      records.push([file, bytes])
    }
  }
  const result = run(h, {}, ['--keep-broker'])
  assert.equal(result.status, 0, result.stderr)
  await seen(h, PROCESSES)
  for (const [file, bytes] of records) assert.equal(fs.readFileSync(file, 'utf8'), bytes)
  assert.doesNotMatch(fs.readFileSync(h.probe, 'utf8'), /nats-server args=/, 'recovery did not launch a replacement broker')
  // Remove only this test's writer loops, keeping the two named test brokers.
  for (const file of fs.readdirSync(join(h.role, 'run'))) {
    if (/^(?:preview-)?broker\./.test(file)) continue
    try { process.kill(Number(fs.readFileSync(join(h.role, 'run', file), 'utf8').split('\n')[0]), 'SIGKILL') }
    catch (error) { if (error.code !== 'ESRCH') throw error }
    fs.rmSync(join(h.role, 'run', file))
  }
  const [file, bytes] = records[0]
  fs.writeFileSync(file, bytes.replace(/\n.*\n$/, '\nwrong start time\n'))
  const rejected = run(h, {}, ['--keep-broker'])
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /start identity changed/)
})

test('a broker password in imac.env, or none in its file, stops the boot before anything starts', t => {
  for (const [name, env, setup, pattern] of [
    ['set in imac.env', 'IMAC_QUARTO_R=$R\nTLDA_BROKER_PASSWORD=inImacEnv\n', h => brokerPassword(h, 'inFile'), /imac\.env sets TLDA_BROKER_PASSWORD, which would reach every role process; it belongs in .*config\/secrets\/TLDA_BROKER_PASSWORD/],
    ['no file', 'IMAC_QUARTO_R=$R\n', () => {}, /needs the message broker's password in .*config\/secrets\/TLDA_BROKER_PASSWORD/],
    ['an empty file', 'IMAC_QUARTO_R=$R\n', h => brokerPassword(h, ''), /TLDA_BROKER_PASSWORD is empty/],
  ]) {
    const h = scratchRole(t, env)
    withBroker(h)
    setup(h)
    const result = run(h)
    assert.equal(result.status, 1, `${name}: ${result.stdout}${result.stderr}`)
    assert.match(result.stderr, pattern, name)
    assert.ok(!result.stderr.includes('inImacEnv') && !result.stderr.includes('inFile'), `${name}: no value is printed`)
    assert.deepEqual(fs.existsSync(join(h.role, 'run')) ? fs.readdirSync(join(h.role, 'run')) : [], [], `${name}: no loop was started`)
  }
})

test('a missing or unusable configuration stops the boot and names the setting', t => {
  for (const [name, env, pattern] of [
    ['no R configured', '', /IMAC_QUARTO_R .* must name the R/],
    ['R that does not exist', 'IMAC_QUARTO_R=/nonexistent/R\n', /IMAC_QUARTO_R .* must name the R.*\/nonexistent\/R/],
    ['a quote in a value', 'IMAC_QUARTO_R=$R\nIMAC_PREVIEW_COURSE_PROJECT="in\'dex"\n', /IMAC_PREVIEW_COURSE_PROJECT .* plain word or path/],
    ['a flag that is not 1', 'IMAC_QUARTO_R=$R\nIMAC_TESTING_PREVIEW_INTEGRATION=yes\n', /IMAC_TESTING_PREVIEW_INTEGRATION .* must be 1 or unset \(got 'yes'\)/],
  ]) {
    const h = scratchRole(t, env)
    const result = run(h)
    assert.equal(result.status, 1, `${name}: ${result.stdout}${result.stderr}`)
    assert.match(result.stderr, pattern, name)
    assert.equal(fs.existsSync(h.probe), false, `${name}: nothing was launched`)
    assert.deepEqual(fs.existsSync(join(h.role, 'run')) ? fs.readdirSync(join(h.role, 'run')) : [], [], `${name}: no loop was started`)
  }
})

test('inherited or exported role settings never reach a process that did not ask for them', async t => {
  // The launching environment and imac.env both carry stale values for every role-scoped name.
  const stale = { TLDA_ENV: 'preview-store', TLDA_PREVIEW_INTEGRATION: '1', TLDA_PREVIEW_ARTIFACT_STORE: '/stale/store', TLDA_PREVIEW_COURSE_PROJECT: 'stale-course', TLDA_PREVIEW_PROJECT: 'stale-book', TLDA_BUILD_UTILITY_SMALL: '1', QUARTO_R: '/stale/R', PORT: '9999' }
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\nexport TLDA_ENV=preview-store\nexport TLDA_PREVIEW_INTEGRATION=1\nexport TLDA_BUILD_UTILITY_SMALL=1\nexport TLDA_PREVIEW_ARTIFACT_STORE=/from/imac/env\n')
  const result = run(h, stale)
  assert.equal(result.status, 0, result.stderr)
  const lines = await seen(h, PROCESSES)
  for (const [name, line] of Object.entries(lines)) {
    assert.equal(value(line, 'TLDA_ENV'), 'unset', `${name} selects its own declared environment, not the apply caller's selector`)
    assert.equal(value(line, 'QUARTO_R'), h.rBinary, `${name} renders with the configured R, not the inherited one`)
    assert.equal(value(line, 'TLDA_PREVIEW_INTEGRATION'), 'unset', `${name}: integration is off because no IMAC setting turned it on`)
    assert.equal(value(line, 'TLDA_BUILD_UTILITY_SMALL'), 'unset', `${name}: utility priority is off`)
  }
  assert.equal(value(lines.testing, 'TLDA_PREVIEW_PROJECT'), 'qtm285-book', 'testing gets the launcher\'s own trigger, not the inherited one')
  assert.equal(value(lines.testing, 'TLDA_PREVIEW_ARTIFACT_STORE'), 'unset')
  assert.equal(value(lines.preview, 'TLDA_PREVIEW_PROJECT'), 'unset')
  assert.equal(value(lines.executor, 'TLDA_PREVIEW_PROJECT'), 'unset')
  assert.equal(value(lines.watcher, 'TLDA_PREVIEW_ARTIFACT_STORE'), join(h.role, 'data/executor-cache'), 'the watcher gets its own store, not the inherited one')
  assert.equal(value(lines.watcher, 'TLDA_PREVIEW_COURSE_PROJECT'), 'index')
})

test('the coordinator and the launcher judge the private configuration the same way', t => {
  // The coordinator reads imac.env as text before it stops anything; the launcher
  // checks again when it boots. They must agree on what is acceptable.
  const source = fs.readFileSync(join(checkout, 'scripts/imac-role/role-deploy.mjs'), 'utf8')
  // checkRoleConfiguration judges through the shared imac.env parser and the
  // listener declaration now; extract them with it.
  const start = source.indexOf('function imacEnvValues(')
  const judgeStart = source.indexOf('function checkRoleConfiguration(')
  let depth = 0, end = judgeStart
  for (let i = source.indexOf('{', judgeStart); i < source.length; i++) {
    if (source[i] === '{') depth++
    if (source[i] === '}' && --depth === 0) { end = i + 1; break }
  }
  const judge = h => {
    const context = vm.createContext({ ...fs, join, role: h.role, KNOWN_LISTENERS: ['testing', 'preview', 'static', 'executor', 'voice'] })
    vm.runInContext(source.slice(start, end), context)
    try { context.checkRoleConfiguration(); return true } catch { return false }
  }
  for (const [name, env, accepted, setup] of [
    ['complete', 'IMAC_QUARTO_R=$R\nIMAC_EXECUTOR_BUILD_UTILITY_SMALL=1\nIMAC_TESTING_PREVIEW_INTEGRATION=1\nIMAC_PREVIEW_COURSE_PROJECT=index\n', true],
    ['R only, quoted', 'export IMAC_QUARTO_R="$R"\n', true],
    ['no R', '', false],
    ['R that does not exist', 'IMAC_QUARTO_R=/nonexistent/R\n', false],
    ['R that is not executable', 'IMAC_QUARTO_R=/etc/hosts\n', false],
    ['flag that is not 1', 'IMAC_QUARTO_R=$R\nIMAC_EXECUTOR_BUILD_UTILITY_SMALL=2\n', false],
    ['quote in a value', 'IMAC_QUARTO_R=$R\nIMAC_PREVIEW_COURSE_PROJECT="in\'dex"\n', false],
    // R is required only by the listeners that render. A Preview-only root
    // boots without one; a testing-owning root still may not.
    ['preview only, no R', 'IMAC_ROLE_LISTENERS=preview\n', true, h => fs.writeFileSync(join(h.role, 'config/deployments/imac-preview/server.yaml'), 'serverEntry: classroom\n')],
    ['testing only, no R', 'IMAC_ROLE_LISTENERS=testing\n', false],
    ['executor only, no R', 'IMAC_ROLE_LISTENERS=executor\n', false],
  ]) {
    const h = scratchRole(t, env)
    if (setup) setup(h)
    assert.equal(judge(h), accepted, `coordinator: ${name}`)
    const booted = run(h)
    assert.equal(booted.status === 0, accepted, `launcher: ${name}: ${booted.stderr}`)
  }
})

// The hosted MCP tunnel is a supervised loop of the root that owns testing,
// so a reboot brings it back. Its stub records its arguments and whether the
// key from imac.env reached it, never the key itself.
function tunnelStub(h) {
  const probe = join(h.home, 'tunnel.log')
  fs.writeFileSync(join(h.role, 'venv/bin/tunnel-client'), `#!/bin/sh\necho "args=$* key=\${CONTROL_PLANE_API_KEY:+set}" >> '${probe}'\nexec sleep 30\n`, { mode: 0o755 })
  return probe
}

test('the hosted MCP tunnel runs as a supervised loop with its pidfile and its key', async t => {
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\nCONTROL_PLANE_API_KEY=k-test\n')
  const probe = tunnelStub(h)
  const config = join(h.home, '.config/tunnel-client/tlda-hosted.yaml')
  fs.mkdirSync(dirname(config), { recursive: true })
  fs.writeFileSync(config, 'tunnel: test\n')
  const result = run(h)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /hosted MCP tunnel running/)
  const deadline = Date.now() + 10000
  while (!fs.existsSync(probe) && Date.now() < deadline) await new Promise(done => setTimeout(done, 50))
  assert.equal(fs.readFileSync(probe, 'utf8').trim(), `args=run --config ${config} key=set`)
  assert.ok(fs.existsSync(join(h.role, 'run/tunnel.pid')), 'the loop has a pidfile, so role-stop and role-status see it')
})

test('without its config the tunnel is reported off and the role still boots', async t => {
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\n')
  const probe = tunnelStub(h)
  const result = run(h)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /hosted MCP tunnel off \(no .*tlda-hosted\.yaml\)/)
  await seen(h, PROCESSES)
  assert.equal(fs.existsSync(probe), false)
  assert.equal(fs.existsSync(join(h.role, 'run/tunnel.pid')), false)
})

test('an ordinary deploy keeps an unchanged voice bridge and refuses a changed process identity', async t => {
  const h = scratchRole(t, 'IMAC_QUARTO_R=$R\n')
  fs.writeFileSync(join(h.role, 'config/deepgram.key'), 'test-key\n', { mode: 0o600 })
  fs.mkdirSync(join(h.role, 'run'))
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)', '--', 'deepgram-sdk-bridge.mjs'], { stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  const marker = spawnSync('ps', ['-o', 'lstart=', '-p', String(child.pid)], { encoding: 'utf8' }).stdout.trim()
  const records = []
  for (const suffix of ['pid', 'child.pid']) {
    const file = join(h.role, 'run', `voice.${suffix}`)
    const bytes = `${child.pid}\n${marker}\n`
    fs.writeFileSync(file, bytes)
    records.push([file, bytes])
  }
  const result = run(h, {}, ['--keep-voice'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /voice kept running/)
  await seen(h, PROCESSES)
  for (const [file, bytes] of records) assert.equal(fs.readFileSync(file, 'utf8'), bytes)
  assert.doesNotMatch(fs.readFileSync(h.probe, 'utf8'), /deepgram-sdk-bridge\.mjs --port/, 'the kept bridge was not replaced')
  for (const file of fs.readdirSync(join(h.role, 'run'))) {
    if (/^voice\./.test(file)) continue
    try { process.kill(Number(fs.readFileSync(join(h.role, 'run', file), 'utf8').split('\n')[0]), 'SIGKILL') }
    catch (error) { if (error.code !== 'ESRCH') throw error }
    fs.rmSync(join(h.role, 'run', file))
  }
  const [file, bytes] = records[1]
  fs.writeFileSync(file, bytes.replace(/\n.*\n$/, '\nwrong start time\n'))
  const rejected = run(h, {}, ['--keep-voice'])
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /start identity changed/)
})

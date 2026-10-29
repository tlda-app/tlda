import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:net'
import {execFileSync} from 'node:child_process'
import {stringify} from 'yaml'
import {runPicBroker} from './fly-pic-broker.mjs'
import {createFleetBroker} from '../server/lib/fleet-broker.mjs'

const binary = process.env.NATS_SERVER || 'nats-server'
const templateFile = new URL('../config/examples/nats-server.conf', import.meta.url)
async function unusedPort() {
  const socket = createServer()
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  return port
}

test('Pic entrypoint removes the broker secret before its other children start', () => {
  const source = readFileSync(new URL('./fly-entrypoint-live.sh', import.meta.url), 'utf8')
  const start = source.indexOf('unset pic_broker_password\n')
  const end = source.indexOf('\nPERSIST=', start)
  assert.ok(start > 0 && end > start)
  const control = `${source.slice(start, end)}\ntest "$pic_broker_password" = local_pic_shell_control || exit 2\nexec "$1" -e 'process.stdout.write(String(process.env.TLDA_BROKER_PASSWORD === undefined && process.env.pic_broker_password === undefined))'`
  const result = execFileSync('/bin/sh', ['-c', control, 'control', process.execPath], {
    encoding: 'utf8', env: {PATH: process.env.PATH, TLDA_DEPLOYMENT: 'pic', TLDA_BROKER_PASSWORD: 'local_pic_shell_control'},
  })
  assert.equal(result, 'true')
  assert.throws(() => execFileSync('/bin/sh', ['-c', control, 'control', process.execPath], {
    encoding: 'utf8', env: {PATH: process.env.PATH, TLDA_DEPLOYMENT: 'pic'}, stdio: ['ignore', 'pipe', 'pipe'],
  }), error => error.status === 1 && error.stderr.includes('requires its own approved broker secret'))
})

test('Pic startup refuses a missing scoped secret before starting either process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pic-broker-refusal-'))
  try {
    const configFile = join(dir, 'server.yaml')
    writeFileSync(configFile, stringify({broker: {user: 'tlda-server', passwordEnv: 'TLDA_BROKER_PASSWORD'}}))
    await assert.rejects(runPicBroker({configFile, templateFile, directory: join(dir, 'broker'), environment: {}, serverCwd: dir}), /own approved TLDA_BROKER_PASSWORD/)
    assert.equal(existsSync(join(dir, 'broker')), false)
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('real Pic broker pairs its server, isolates credentials, and retains JetStream across a failed pair', {timeout: 30000}, async () => {
  execFileSync(binary, ['--version']) // Never silently skip the required wire check.
  const dir = mkdtempSync(join(tmpdir(), 'pic-broker-pair-'))
  const secret = 'local_pic_broker_control'
  const bearer = 'local_pic_api_control'
  const config = {
    url: `nats://127.0.0.1:${await unusedPort()}`, user: 'tlda-server', passwordEnv: 'TLDA_BROKER_PASSWORD',
    clientWebsocketUrl: `ws://127.0.0.1:${await unusedPort()}`,
    maxBytes: 8388608, maxAge: '2h', duplicateWindow: '2m', ackWait: '30s',
  }
  const configFile = join(dir, 'server.yaml')
  writeFileSync(configFile, stringify({broker: config}))
  const probe = join(dir, 'probe.json')
  const serverFile = join(dir, 'server-control.mjs')
  writeFileSync(serverFile, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(probe)}, JSON.stringify({brokerCredential: process.env.TLDA_BROKER_PASSWORD === ${JSON.stringify(secret)}, apiCredential: process.env.TLDA_TOKEN_RW === ${JSON.stringify(bearer)}})); setInterval(() => {}, 1000);`)
  const start = () => {
    let ready
    const started = new Promise(resolve => { ready = resolve })
    const environment = {PATH: process.env.PATH, TLDA_BROKER_PASSWORD: secret, TLDA_TOKEN_RW: bearer}
    const done = runPicBroker({configFile, templateFile, directory: join(dir, 'broker'), environment, natsBinary: binary, serverCommand: [process.execPath, serverFile], serverCwd: dir, onReady: ready})
    // Make a startup failure observable rather than hanging the test at readiness.
    done.catch(error => ready({error}))
    return {done, started, environment}
  }
  let pair, broker
  try {
    pair = start()
    const pids = await pair.started
    if (pids.error) throw pids.error
    assert.equal(pair.environment.TLDA_BROKER_PASSWORD, undefined, 'supervisor removes inherited broker password')
    broker = await createFleetBroker(config, {environment: {TLDA_BROKER_PASSWORD: secret}, log: {log() {}, warn() {}, error() {}}})
    await broker.publishNotification({agentId: 'local-control', text: 'retained local message', unread: 1})
    assert.equal((await broker.transport.jsm.streams.info('NOTIFY')).state.messages, 1)
    const deadline = Date.now() + 3000
    while (!existsSync(probe) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(JSON.parse(readFileSync(probe, 'utf8')), {brokerCredential: true, apiCredential: true})
    const command = execFileSync('/bin/ps', ['eww', '-p', String(pids.brokerPid), '-o', 'command='], {encoding: 'utf8'})
    assert.ok(!command.includes(secret) && !command.includes(bearer), 'NATS process carries neither application credential')
    assert.equal(statSync(join(dir, 'broker', 'nats-server.conf')).mode & 0o777, 0o600)
    await broker.close(); broker = null
    process.kill(pids.brokerPid, 'SIGTERM')
    assert.equal(await pair.done, 1, 'unexpected broker exit fails the pair')
    assert.throws(() => process.kill(pids.serverPid, 0), {code: 'ESRCH'}, 'paired server has stopped')

    pair = start()
    const restarted = await pair.started
    if (restarted.error) throw restarted.error
    broker = await createFleetBroker(config, {environment: {TLDA_BROKER_PASSWORD: secret}, log: {log() {}, warn() {}, error() {}}})
    assert.equal((await broker.transport.jsm.streams.info('NOTIFY')).state.messages, 1, 'same volume retains the notification after restart')
    await broker.close(); broker = null
    process.kill(restarted.serverPid, 'SIGTERM')
    assert.equal(await pair.done, 1, 'server exit stops its broker')
    assert.throws(() => process.kill(restarted.brokerPid, 0), {code: 'ESRCH'})
  } finally {
    if (broker) await broker.close()
    // An assertion failure must also shut down its synthetic pair.
    if (pair) { process.emit('SIGTERM'); await pair.done.catch(() => {}) }
    rmSync(dir, {recursive: true, force: true})
  }
})

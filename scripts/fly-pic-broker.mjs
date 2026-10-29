// Pic pairs the existing NATS broker with its server in one Fly app process.
// Other Fly deployments keep their existing entrypoint. No secret is minted.
import {spawn} from 'node:child_process'
import {chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {parse} from 'yaml'
import {connect} from '@nats-io/transport-node'
import {takeBrokerPassword} from '../server/lib/broker-password.mjs'

function localPort(value, protocol) {
  const url = new URL(value)
  if (url.protocol !== protocol || url.hostname !== '127.0.0.1' || url.username || url.password || url.search || url.hash || url.pathname && url.pathname !== '/') throw new Error('Pic broker listeners must be plain loopback addresses')
  const port = Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Pic broker listener requires an explicit port')
  return port
}

export function preparePicBroker({config, template, directory, password}) {
  if (config?.user !== 'tlda-server' || config.passwordEnv !== 'TLDA_BROKER_PASSWORD') throw new Error('Pic requires its declared broker credential')
  if (typeof password !== 'string' || !/^[A-Za-z0-9_-]+$/.test(password)) throw new Error('Pic requires its own approved TLDA_BROKER_PASSWORD secret (letters, digits, - and _ only)')
  const port = localPort(config.url, 'nats:')
  const websocketPort = localPort(config.clientWebsocketUrl, 'ws:')
  if (port === websocketPort) throw new Error('Pic broker listeners must use different ports')
  mkdirSync(directory, {recursive: true, mode: 0o700})
  if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) throw new Error('Pic broker state must be a real directory')
  chmodSync(directory, 0o700)
  const store = join(directory, 'jetstream')
  if (/["\\\r\n]/.test(store)) throw new Error('Invalid Pic broker store path')
  const rendered = template.replaceAll('@PORT@', String(port)).replaceAll('@WEBSOCKET_PORT@', String(websocketPort)).replaceAll('@STORE_DIR@', store).replaceAll('@SERVER_PASSWORD@', password)
  if (/@[A-Z_]+@/.test(rendered)) throw new Error('Pic broker template contains unresolved placeholders')
  const file = join(directory, 'nats-server.conf')
  const staged = `${file}.${randomUUID()}`
  try {
    writeFileSync(staged, rendered, {mode: 0o600, flag: 'wx'})
    renameSync(staged, file)
  } finally {
    try { unlinkSync(staged) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  return file
}

function trackedChild(command, args, env, cwd) {
  // The broker needs no application secrets. Its config file is its authority.
  const child = spawn(command, args, {env, cwd, stdio: ['ignore', 'inherit', 'inherit']})
  const state = {child, result: null}
  state.closed = new Promise(resolve => {
    child.once('error', () => { state.result = {code: 1}; resolve(state.result) })
    child.once('close', (code, signal) => { state.result = {code, signal}; resolve(state.result) })
  })
  return state
}

async function stopChild(state) {
  if (!state || state.result) return
  state.child.kill('SIGTERM')
  let timeout
  await Promise.race([state.closed, new Promise(resolve => { timeout = setTimeout(resolve, 5000) })])
  clearTimeout(timeout)
  if (!state.result) { state.child.kill('SIGKILL'); await state.closed }
}

export async function runPicBroker({
  configFile = '/root/.config/tlda/server.yaml',
  templateFile = '/app/config/examples/nats-server.conf',
  directory = '/app/server/persist/broker',
  environment = process.env,
  natsBinary = 'nats-server',
  serverCommand = [process.execPath, '--import', 'tsx', 'unified-server.mjs', '--i-am-tlda-cli'],
  serverCwd = '/app/server',
  startupMs = 10000,
  onReady = () => {},
} = {}) {
  // Remove the password before even reading configuration or spawning a child.
  const credentials = takeBrokerPassword({passwordEnv: 'TLDA_BROKER_PASSWORD'}, environment)
  const password = credentials.TLDA_BROKER_PASSWORD
  const config = parse(readFileSync(configFile, 'utf8')).broker
  const file = preparePicBroker({config, password, directory, template: readFileSync(templateFile, 'utf8')})
  let broker, server
  let stopping = false
  let signalStop
  const stopped = new Promise(resolve => { signalStop = () => { stopping = true; resolve('signal') } })
  process.once('SIGTERM', signalStop)
  process.once('SIGINT', signalStop)
  try {
    broker = trackedChild(natsBinary, ['-c', file], {PATH: environment.PATH || ''}, serverCwd)
    const deadline = Date.now() + startupMs
    let ready = false
    while (!stopping && !broker.result && Date.now() < deadline) {
      try {
        const connection = await connect({servers: config.url, user: config.user, pass: password, reconnect: false, timeout: Math.min(1000, startupMs)})
        await connection.close()
        ready = true
        break
      } catch {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
    }
    if (stopping) return 0
    if (!ready || broker.result) throw new Error('Pic broker did not accept its configured credential before startup deadline')
    server = trackedChild(serverCommand[0], serverCommand.slice(1), {...environment, ...credentials}, serverCwd)
    onReady({brokerPid: broker.child.pid, serverPid: server.child.pid})
    const winner = await Promise.race([broker.closed.then(() => 'broker'), server.closed.then(() => 'server'), stopped])
    // Unexpected broker exit fails the app process too, so Fly restarts the pair.
    // A healthy app must not mask a dead broker. Neither store is deleted.
    return winner === 'signal' ? 0 : winner === 'server' ? (server.result.code ?? 1) : 1
  } finally {
    await Promise.all([stopChild(server), stopChild(broker)])
    process.removeListener('SIGTERM', signalStop)
    process.removeListener('SIGINT', signalStop)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await runPicBroker() }
  catch { console.error('[entrypoint] Pic broker/server startup failed; verify the approved broker secret, configuration and binary'); process.exitCode = 1 }
}

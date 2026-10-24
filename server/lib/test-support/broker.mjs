// A real nats-server for wire tests, running the shipped
// config/examples/nats-server.conf, and the server config that points a tlda
// server at it.
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

export const NATS_SERVER = process.env.NATS_SERVER || 'nats-server'
export const HAVE_NATS = await new Promise(resolve => execFile(NATS_SERVER, ['--version'], error => resolve(!error)))
/** node:test options that skip a test, saying why, when there is no nats-server. */
export const NEED_NATS = { skip: !HAVE_NATS && `no nats-server (tried ${NATS_SERVER}; set NATS_SERVER to its path)` }

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

/**
 * Starts nats-server under `dir` and writes `dir/config/server.yaml` (and the
 * daemon.yaml a config dir needs). `serverEnv` is what the tlda server child
 * needs in its environment; `wsUrl` is the broker's own WebSocket listener,
 * which a test daemon uses directly (the server's /nats proxy is tested in
 * test/notify-wire.test.mjs). `duplicateWindow` is the broker's publish
 * de-duplication window; a test of the server's own duplicate check sends its
 * duplicate after the window has passed.
 */
export async function startTestBroker(dir, { duplicateWindow = '2m' } = {}) {
  const port = await unusedPort()
  const wsPort = await unusedPort()
  const password = randomBytes(16).toString('hex')
  const configDir = join(dir, 'config')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'daemon.yaml'), [
    'environments:', '  default: wire-test', '  values:', '    wire-test:',
    '      database: http://127.0.0.1:1', '      store: http://127.0.0.1:1', '      licenseKey: ""', '',
  ].join('\n'))
  writeFileSync(join(configDir, 'server.yaml'), [
    'broker:', `  url: nats://127.0.0.1:${port}`, '  user: tlda-server', '  passwordEnv: TLDA_BROKER_PASSWORD',
    `  clientWebsocketUrl: ws://127.0.0.1:${wsPort}`,
    '  maxBytes: 8388608', '  maxAge: 2h', `  duplicateWindow: ${duplicateWindow}`, '  ackWait: 30s', '',
  ].join('\n'))
  const conf = join(dir, 'nats-server.conf')
  writeFileSync(conf, readFileSync(join(import.meta.dirname, '..', '..', '..', 'config', 'examples', 'nats-server.conf'), 'utf8')
    .replaceAll('@PORT@', String(port)).replaceAll('@WEBSOCKET_PORT@', String(wsPort))
    .replaceAll('@STORE_DIR@', join(dir, 'jetstream')).replaceAll('@SERVER_PASSWORD@', password))
  const proc = spawn(NATS_SERVER, ['-c', conf], { stdio: ['ignore', 'ignore', 'pipe'] })
  let output = ''
  proc.stderr.on('data', chunk => { output += chunk })
  const deadline = Date.now() + 10_000
  for (;;) {
    const up = await new Promise(resolve => {
      const socket = createServer().listen(wsPort, '127.0.0.1')
      socket.once('listening', () => socket.close(() => resolve(false)))
      socket.once('error', () => resolve(true))
    })
    if (up) break
    if (proc.exitCode != null || Date.now() > deadline) throw new Error(`nats-server did not listen on ${wsPort} (exit ${proc.exitCode}): ${output.slice(-1500)}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return {
    natsUrl: `nats://127.0.0.1:${port}`,
    wsUrl: `http://127.0.0.1:${wsPort}`,
    password,
    configDir,
    serverEnv: { TLDA_CONFIG_DIR: configDir, TLDA_BROKER_PASSWORD: password },
    stop() { proc.kill('SIGKILL') },
  }
}

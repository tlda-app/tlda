// The message broker for a worktree preview (docs/messaging-broker.md): its own
// nats-server on loopback, configured from the checkout's
// config/examples/nats-server.conf, so a preview's daemon and agents talk to the
// preview server and nothing else. It goes when the preview goes.
import { spawn, spawnSync } from 'child_process'
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'fs'
import { createConnection } from 'net'
import { join } from 'path'
import { randomBytes } from 'crypto'
import { findFreePort } from './dev-vite.mjs'

export const PREVIEW_BROKER_LIMITS = Object.freeze({ maxBytes: 67108864, maxAge: '24h', duplicateWindow: '2m', ackWait: '30s' })

export function natsServerBinary(env = process.env) {
  const candidate = env.NATS_SERVER || 'nats-server'
  const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' })
  if (probe.status === 0) return { path: candidate, version: probe.stdout.trim() }
  return { path: null, tried: candidate, error: probe.error?.code || probe.stderr?.trim() || `exit ${probe.status}` }
}

function listening(port) {
  return new Promise(resolve => {
    const socket = createConnection({ port, host: '127.0.0.1' })
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
  })
}

/**
 * Starts the broker detached under `dir` and returns what the preview server
 * needs: the `broker:` lines for its server.yaml and the password for its
 * environment. Throws, with the broker's own output, if it does not listen.
 */
export async function startPreviewBroker({ dir, worktreeDir, binary, onSpawn = null }) {
  mkdirSync(dir, { recursive: true })
  const port = await findFreePort(14222, ['127.0.0.1'])
  const wsPort = await findFreePort(port + 1, ['127.0.0.1'])
  // Letters and digits only: the example config quotes it, and a value of this
  // shape is valid there whatever it starts with.
  const password = randomBytes(18).toString('hex')
  const conf = join(dir, 'nats-server.conf')
  writeFileSync(conf, readFileSync(join(worktreeDir, 'config', 'examples', 'nats-server.conf'), 'utf8')
    .replaceAll('@PORT@', String(port)).replaceAll('@WEBSOCKET_PORT@', String(wsPort))
    .replaceAll('@STORE_DIR@', join(dir, 'jetstream')).replaceAll('@SERVER_PASSWORD@', password), { mode: 0o600 })
  const logPath = join(dir, 'nats-server.log')
  const logFd = openSync(logPath, 'a')
  const child = spawn(binary, ['-c', conf], { detached: true, stdio: ['ignore', logFd, logFd] })
  child.unref()
  onSpawn?.(child)
  writeFileSync(join(dir, 'broker.pid'), String(child.pid))
  const deadline = Date.now() + 10_000
  while (!(await listening(port) && await listening(wsPort))) {
    if (child.exitCode != null || Date.now() > deadline) {
      const log = existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-2000) : '(no log)'
      try { process.kill(child.pid) } catch { /* gone */ }
      throw new Error(`preview broker (${binary}, pid ${child.pid}) did not listen on 127.0.0.1:${port} and :${wsPort} within 10s (exit ${child.exitCode}). Its log, ${logPath}:\n${log}`)
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const { maxBytes, maxAge, duplicateWindow, ackWait } = PREVIEW_BROKER_LIMITS
  return {
    pid: child.pid,
    port,
    wsPort,
    password,
    serverYaml: [
      'broker:',
      `  url: nats://127.0.0.1:${port}`,
      '  user: tlda-server',
      '  passwordEnv: TLDA_BROKER_PASSWORD',
      `  clientWebsocketUrl: ws://127.0.0.1:${wsPort}`,
      `  maxBytes: ${maxBytes}`,
      `  maxAge: ${maxAge}`,
      `  duplicateWindow: ${duplicateWindow}`,
      `  ackWait: ${ackWait}`,
    ],
  }
}

export function stopPreviewBroker(dir) {
  const pidPath = join(dir, 'broker.pid')
  if (!existsSync(pidPath)) return null
  const pid = parseInt(readFileSync(pidPath, 'utf8').trim(), 10)
  if (Number.isInteger(pid)) { try { process.kill(pid) } catch { /* gone */ } }
  return pid
}

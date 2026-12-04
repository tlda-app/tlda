// A fresh machine's first run, through the real CLI: `tlda config init`, then
// `tlda server start` (which starts the broker config init wrote), then
// `tlda daemon start` off macOS. Needs a real nats-server (NATS_SERVER or PATH);
// skipped, saying why, without one. Everything runs under a throwaway HOME on
// loopback ports chosen here.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NEED_NATS } from '../server/lib/test-support/broker.mjs'

const CLI = join(import.meta.dirname, '..', 'cli', 'tlda.mjs')

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

function tlda(home, args, { timeout = 240_000 } = {}) {
  const env = { ...process.env, HOME: home }
  for (const key of ['TLDA_CONFIG_DIR', 'TLDA_ENV', 'TLDA_BROKER_PASSWORD', 'TMUX', 'TMUX_PANE']) delete env[key]
  return new Promise(resolve => execFile(process.execPath, [CLI, ...args], { env, timeout }, (error, stdout, stderr) =>
    resolve({ code: error ? (error.code ?? 1) : 0, out: `${stdout}${stderr}` })))
}

function pidIn(file) {
  try { return parseInt(readFileSync(file, 'utf8').trim(), 10) || null } catch { return null }
}

test('config init, server start and daemon start bring up a working server, broker and daemon on a fresh machine', { ...NEED_NATS, skip: NEED_NATS.skip || (process.platform === 'darwin' && 'daemon start is launchd-supervised on macOS') }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'tlda-first-run-'))
  const config = join(home, '.config', 'tlda')
  t.after(async () => {
    const pids = [pidIn(join(config, 'fleet-daemon.local.pid')), serverPid, pidIn(join(config, 'broker', 'broker.pid'))].filter(Boolean)
    for (const pid of pids) try { process.kill(pid) } catch { /* already exited */ }
    const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
    for (const deadline = Date.now() + 15_000; pids.some(alive) && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 100))
    for (const pid of pids.filter(alive)) try { process.kill(pid, 'SIGKILL') } catch { /* already exited */ }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  let serverPid = null

  const init = await tlda(home, ['config', 'init'])
  assert.equal(init.code, 0, init.out)
  assert.ok(existsSync(join(config, 'broker', 'nats-server.conf')), 'config init wrote the broker conf')

  // Move the server and broker off their default ports, in every file that names them.
  const [port, natsPort, wsPort] = [await unusedPort(), await unusedPort(), await unusedPort()]
  const swap = (file, pairs) => writeFileSync(file, pairs.reduce((text, [from, to]) => text.replaceAll(from, to), readFileSync(file, 'utf8')))
  swap(join(config, 'daemon.yaml'), [['localhost:5176', `localhost:${port}`]])
  swap(join(config, 'server.yaml'), [['127.0.0.1:14322', `127.0.0.1:${natsPort}`], ['127.0.0.1:14323', `127.0.0.1:${wsPort}`]])
  swap(join(config, 'broker', 'nats-server.conf'), [['127.0.0.1:14322', `127.0.0.1:${natsPort}`], ['127.0.0.1:14323', `127.0.0.1:${wsPort}`]])

  const server = await tlda(home, ['server', 'start'])
  assert.equal(server.code, 0, server.out)
  assert.match(server.out, /Broker started: nats-server/)
  serverPid = Number(server.out.match(/Server running at \S+ \(pid (\d+)\)/)?.[1]) || null
  const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()
  assert.equal(health.broker, 'up', JSON.stringify(health))

  const daemon = await tlda(home, ['daemon', 'start'])
  assert.equal(daemon.code, 0, daemon.out)
  assert.match(daemon.out, /Fleet daemon running \(pid \d+/)

  let machines = []
  for (const deadline = Date.now() + 30_000; Date.now() < deadline && !machines.length;) {
    machines = (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()).machines || []
    if (!machines.length) await new Promise(resolve => setTimeout(resolve, 250))
  }
  assert.ok(machines.length > 0, 'the server lists the daemon\'s machine')

  const status = await tlda(home, ['daemon', 'status'])
  assert.equal(status.code, 0, status.out)
  assert.match(status.out, /Fleet daemon running/)
  const again = await tlda(home, ['daemon', 'start'])
  assert.equal(again.code, 0, again.out)
  assert.match(again.out, /already running/)
})

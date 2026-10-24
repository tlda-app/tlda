// The role's message broker: the config role-start.sh renders, run by a real
// nats-server, and role-deploy.mjs's check of it.
import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawn } from 'node:child_process'
import { createConnection, createServer } from 'node:net'
import http from 'node:http'
import vm from 'node:vm'
import ts from 'typescript'
import { NATS_SERVER, NEED_NATS } from '../../server/lib/test-support/broker.mjs'

const repoRoot = new URL('../../', import.meta.url).pathname
const deploySource = fs.readFileSync(new URL('./role-deploy.mjs', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('role-deploy.mjs', deploySource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
const functions = parsed.statements.filter(node => ts.isFunctionDeclaration(node) && node.name.text !== 'install')
  .map(node => node.getText(parsed)).join('\n')
// The render block exactly as role-start.sh runs it.
const startSource = fs.readFileSync(new URL('./role-start.sh', import.meta.url), 'utf8')
const render = startSource.match(/\n {2}\(\n {4}umask 077\n[\s\S]*?\n {2}\)/)?.[0]

async function unusedPort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function listening(port) {
  return new Promise(resolve => {
    const socket = createConnection({ port, host: '127.0.0.1' })
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
  })
}

function renderConfig(dir, password) {
  const data = join(dir, 'data')
  fs.mkdirSync(join(data, 'broker'), { recursive: true })
  const conf = join(data, 'broker', 'nats-server.conf')
  execFileSync('sh', ['-c', `${render} && chmod 600 "$BROKER_CONF.tmp" && mv "$BROKER_CONF.tmp" "$BROKER_CONF"`], {
    env: { PATH: process.env.PATH, DATA: data, BROKER_TEMPLATE: join(repoRoot, 'config/examples/nats-server.conf'), BROKER_CONF: conf, TLDA_BROKER_PASSWORD: password },
  })
  return conf
}

async function startBroker(t, conf) {
  const proc = spawn(NATS_SERVER, ['-c', conf], { stdio: ['ignore', 'ignore', 'pipe'] })
  let output = ''
  proc.stderr.on('data', chunk => { output += chunk })
  t.after(() => proc.kill('SIGKILL'))
  return { proc, output: () => output }
}

async function waitListening(port, broker) {
  const deadline = Date.now() + 10_000
  while (!(await listening(port))) {
    if (broker.proc.exitCode != null || Date.now() > deadline) throw new Error(`nats-server did not listen on ${port} (exit ${broker.proc.exitCode}): ${broker.output().slice(-1500)}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

// The testing server's health, as role-deploy reads it after the broker.
async function testingHealth(t, state) {
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, store: 'up', ...state.health })) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return `http://127.0.0.1:${server.address().port}/api/health`
}

function verifier(role, port, healthUrl) {
  const context = vm.createContext({
    readFileSync: fs.readFileSync, existsSync: fs.existsSync, execFileSync, createConnection, join, fetch, AbortSignal,
    role, checkout: repoRoot, brokerPort: port, testingHealthUrl: healthUrl, attempt: { oldPids: {} }, abortReason: undefined, console,
  })
  vm.runInContext(functions, context)
  context.identity = pid => { try { process.kill(pid, 0); return 'live' } catch { return '' } }
  return context
}

test('role-start renders the broker config the role runs', { ...NEED_NATS }, async t => {
  assert.ok(render, 'role-start.sh has no render block')
  const dir = fs.mkdtempSync(join(tmpdir(), 'role-broker-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const conf = renderConfig(dir, 'role-broker-test_password-1')
  const text = fs.readFileSync(conf, 'utf8')
  assert.equal(fs.statSync(conf).mode & 0o777, 0o600)
  assert.doesNotMatch(text, /@[A-Z_]+@/)
  assert.match(text, /listen: 127\.0\.0\.1:4222\n/)
  assert.match(text, /listen: 127\.0\.0\.1:4223\n/)
  assert.match(text, /password: "role-broker-test_password-1"/)
  assert.ok(text.includes(`store_dir: "${join(dir, 'data', 'broker', 'jetstream')}"`))

  // The same file on free ports, so the test does not need 4222 here.
  const port = await unusedPort()
  const wsPort = await unusedPort()
  const runConf = join(dir, 'run.conf')
  fs.writeFileSync(runConf, text.replace('127.0.0.1:4222', `127.0.0.1:${port}`).replace('127.0.0.1:4223', `127.0.0.1:${wsPort}`))
  const broker = await startBroker(t, runConf)
  await waitListening(port, broker)

  const role = join(dir, 'role')
  fs.mkdirSync(join(role, 'run'), { recursive: true })
  fs.writeFileSync(join(role, 'run', 'broker.child.pid'), String(broker.proc.pid))
  const state = { health: { broker: 'up' } }
  const healthUrl = await testingHealth(t, state)
  const context = verifier(role, port, healthUrl)
  assert.equal(context.brokerExpected(), true)
  await context.verifyBroker(false)

  // A healthy broker the testing server has not reached is not a broker
  // cutover: a missing section or a wrong password leaves it connecting.
  for (const health of [{ broker: 'connecting' }, { broker: 'off' }, {}]) {
    state.health = health
    await assert.rejects(context.verifyBroker(false), /testing server reports broker=/)
  }
  state.health = { broker: 'up' }

  // Controls: the check fails for a listener that is not nats-server, and for
  // a nats-server without JetStream.
  fs.writeFileSync(join(role, 'run', 'broker.child.pid'), String(process.pid))
  await assert.rejects(context.verifyBroker(false), /wanted nats-server/)

  const plainPort = await unusedPort()
  const plainConf = join(dir, 'plain.conf')
  fs.writeFileSync(plainConf, `listen: 127.0.0.1:${plainPort}\n`)
  const plain = await startBroker(t, plainConf)
  await waitListening(plainPort, plain)
  fs.writeFileSync(join(role, 'run', 'broker.child.pid'), String(plain.proc.pid))
  await assert.rejects(verifier(role, plainPort, healthUrl).verifyBroker(false), /jetstream=undefined/)
})

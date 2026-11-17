#!/usr/bin/env node
// A person's new Claude agents bill that person's account. A real server and a
// real fleet daemon run on a disposable config declaring two disposable
// accounts (fake tokens; nothing live is read). Three people mint through the
// same fleet-socket spawn a browser uses:
//   dan-test   -> mapped to `beta`: launches in beta's lane tree with beta's
//                 token, and the mint records `for` and `claudeCenter: beta`;
//   skip-test  -> unmapped: launches on the default as before, records no account;
//   ghost-test -> mapped to an undeclared account: refused, by name.
// The minted Claude processes cannot authenticate with the fake tokens; the
// test reads what was launched and recorded, then kills them.
import assert from 'node:assert/strict'
import { spawn as spawnProcess, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { WebSocket } from 'ws'
import Database from 'better-sqlite3'
import { MintStore } from '../daemon/mint-store.mjs'
import { natsServerBinary, startPreviewBroker, stopPreviewBroker } from '../cli/lib/preview-broker.mjs'

const PORT = Number(process.env.PORT || (7607 + (process.pid % 1000)))
const DB = `/tmp/per-user-claude-account-${process.pid}.db`
const CONFIG_DIR = `/tmp/per-user-claude-account-config-${process.pid}`
const PROJECTS_DIR = `${CONFIG_DIR}/projects`
const HOME_DIR = `${CONFIG_DIR}/home`
const ACCOUNTS_DIR = `${CONFIG_DIR}/accounts`
const WORK_DIR = `${CONFIG_DIR}/work`
const ENV_NAME = 'test'
const MACHINE_ID = `per-user-account-box-${process.pid}`
const useTls = existsSync(`${process.env.HOME}/.config/tlda/localhost+2.pem`)
if (useTls) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
const proto = useTls ? 'https' : 'http'
const wsProto = useTls ? 'wss' : 'ws'
const wsOpts = useTls ? { rejectUnauthorized: false } : {}
const base = `${proto}://localhost:${PORT}`
const PEOPLE = { dan: 'fleet:dan-test', skip: 'fleet:skip-test', ghost: 'fleet:ghost-test' }

let srv = null
let broker = null
const BROKER_DIR = `${CONFIG_DIR}/broker`
let daemon = null
let serverLog = ''
let daemonLog = ''
const tmuxSessions = new Set()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// Whether a process is still running (a zombie has already exited).
function running(pid) {
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
  return state !== '' && !state.startsWith('Z')
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// SIGTERM, a bounded wait, then SIGKILL. Synchronous, so it also runs from
// the `exit` handler and every caller of fail() stops where it is.
function reap(child, label) {
  if (!child?.pid || !running(child.pid)) return
  try { process.kill(child.pid, 'SIGTERM') } catch { return /* exited between the check and the signal */ }
  const until = Date.now() + 5000
  while (Date.now() < until && running(child.pid)) sleepSync(100)
  if (running(child.pid)) {
    console.error(`${label} ${child.pid} did not exit within 5s of SIGTERM; killing it`)
    try { process.kill(child.pid, 'SIGKILL') } catch { /* exited after the last check */ }
  }
}

let cleanedUp = false
function cleanup(code) {
  if (!cleanedUp) {
    cleanedUp = true
    for (const session of tmuxSessions) spawnSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' })
    reap(daemon, 'fleet daemon')
    reap(srv, 'server')
    if (broker) stopPreviewBroker(BROKER_DIR)
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${DB}${suffix}`, { force: true })
    if (!process.env.TLDA_TEST_KEEP) rmSync(CONFIG_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    else console.error(`kept ${CONFIG_DIR}`)
  }
  process.exit(code)
}

// Every way this process can end, short of SIGKILL, reaps what it started.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGALRM']) process.on(signal, () => fail(`interrupted by ${signal}`))
process.on('uncaughtException', error => fail(error.stack || error.message))
process.on('exit', () => {
  for (const child of [daemon, srv]) if (child?.pid && running(child.pid)) process.kill(child.pid, 'SIGKILL')
})

function fail(message) {
  console.error(`FAIL: ${message}\nSERVER LOG (tail):\n${serverLog.slice(-4000)}\nDAEMON LOG (tail):\n${daemonLog.slice(-6000)}`)
  cleanup(1)
}

async function waitHealth() {
  for (let i = 0; i < 240; i += 1) {
    try { if ((await fetch(`${base}/api/health`)).ok) return } catch { /* not listening yet; poll again */ }
    await sleep(250)
  }
  fail('server never became healthy')
}

async function waitForDaemonConnected() {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (serverLog.includes(`daemon=${MACHINE_ID}:${ENV_NAME}`)) return
    await sleep(100)
  }
  fail('real daemon did not connect')
}

function openFleet() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsProto}://localhost:${PORT}/ws/fleet`, wsOpts)
    ws.on('open', () => resolve(ws))
    ws.on('error', reject)
  })
}

function request(ws, type, body = {}, timeoutMs = 60_000) {
  const id = `${type}:${Date.now()}:${Math.random().toString(36).slice(2)}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off('message', onMessage); reject(new Error(`${type} request timed out`)) }, timeoutMs)
    const onMessage = raw => {
      const msg = JSON.parse(raw.toString())
      if (msg.id !== id) return
      clearTimeout(timer)
      ws.off('message', onMessage)
      if (msg.error) reject(new Error(msg.error.message || String(msg.error)))
      else resolve(msg.result)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ id, type, ...body }))
  })
}

// A person in the browser: register, then spawn on the same socket.
async function mintAs(person, name) {
  const ws = await openFleet()
  try {
    await request(ws, 'register', { agent_id: PEOPLE[person], name: `${person}-test`, human: true })
    return await request(ws, 'spawn', { name, model: 'sonnet', cwd: WORK_DIR, fresh: true }, 120_000)
  } finally {
    ws.close()
  }
}

function mintRow(name) {
  const store = new MintStore(`${CONFIG_DIR}/daemon-mints.sqlite`, { defaultEnvName: ENV_NAME })
  try { return store.list?.().find(row => row.friendlyName === name || row.launchRecipe?.name === name) || null } finally { store.close() }
}

async function waitMintRow(name, done, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  let row = null
  while (Date.now() < deadline) {
    row = mintRow(name)
    if (row && done(row)) return row
    await sleep(250)
  }
  return row
}

// The environment the launched Claude process actually received, read from
// the live process. With a disposable token it does not stay up long, so this
// polls from the moment the session exists.
async function launchedEnvSoon(sessionFor, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const session = sessionFor()
    const env = session ? launchedEnv(session) : null
    if (env?.CLAUDE_CONFIG_DIR) return env
    await sleep(25)
  }
  return null
}

function launchedEnv(tmuxSession) {
  const panes = spawnSync('tmux', ['list-panes', '-t', tmuxSession, '-F', '#{pane_pid}'], { encoding: 'utf8' })
  if (panes.status !== 0) return null
  const env = {}
  for (const pid of panes.stdout.trim().split('\n')) {
    const tree = spawnSync('pgrep', ['-P', pid], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean)
    for (const candidate of [pid, ...tree]) {
      const out = spawnSync('ps', ['eww', '-o', 'command=', '-p', candidate], { encoding: 'utf8' }).stdout
      for (const key of ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN']) {
        const match = out.match(new RegExp(`(?:^|\\s)${key}=(\\S+)`))
        if (match && !env[key]) env[key] = match[1]
      }
    }
  }
  return env
}

// The daemon's terminal record of a refused mint for this person. The record
// keeps the reply, not the agent's name, so the refusal is found by the person
// it names; this test makes no other mint for that person.
async function waitMintRefusal(person, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const db = new Database(`${CONFIG_DIR}/daemon-rpc-executions.sqlite`, { readonly: true, fileMustExist: true })
    const replies = db.prepare("SELECT reply FROM daemon_rpc_executions WHERE operation = 'mint' AND status = 'terminal'").all()
    db.close()
    const error = replies.map(row => JSON.parse(row.reply)?.error).find(text => typeof text === 'string' && text.includes(person))
    if (error) return error
    await sleep(250)
  }
  return null
}

function sessionNamed(name) {
  const ls = spawnSync('tmux', ['ls', '-F', '#{session_name}'], { encoding: 'utf8' })
  const session = (ls.stdout || '').split('\n').find(line => line.startsWith(`fleet-${name}-`)) || null
  if (session) tmuxSessions.add(session)
  return session
}

async function run() {
  mkdirSync(PROJECTS_DIR, { recursive: true })
  mkdirSync(`${HOME_DIR}/.claude/sessions`, { recursive: true })
  for (const account of ['alpha', 'beta']) {
    mkdirSync(`${ACCOUNTS_DIR}/${account}/app/claude`, { recursive: true })
    writeFileSync(`${ACCOUNTS_DIR}/${account}.token`, `disposable-${account}-token\n`)
  }
  mkdirSync(WORK_DIR, { recursive: true })
  writeFileSync(`${WORK_DIR}/.tlda-daemon.yaml`, `agentConfigDir: ${ACCOUNTS_DIR}/alpha/app\n`)
  // The daemon reaches the server through the message broker, as in production.
  const nats = natsServerBinary()
  if (!nats.path) fail(`no nats-server (tried ${nats.tried}: ${nats.error}); set NATS_SERVER`)
  broker = await startPreviewBroker({ dir: BROKER_DIR, worktreeDir: process.cwd(), binary: nats.path })
  writeFileSync(`${CONFIG_DIR}/server.yaml`, `${broker.serverYaml.join('\n')}\n`)
  writeFileSync(`${CONFIG_DIR}/daemon.yaml`, `machineId: ${MACHINE_ID}
models:
  default: sonnet
  values:
    sonnet:
      id: sonnet
      harness:
        kind: claude
        required: []
        preferences: []
        controls: true
      group: claude
      level: 3
      description: Claude Sonnet
      options:
        effort:
          default: low
          values:
            low: {}
accounts:
  claude:
    default: alpha
    values:
      alpha: { configRoot: ${ACCOUNTS_DIR}/alpha, token: ${ACCOUNTS_DIR}/alpha.token }
      beta: { configRoot: ${ACCOUNTS_DIR}/beta, token: ${ACCOUNTS_DIR}/beta.token }
    people:
      "${PEOPLE.dan}": beta
      "${PEOPLE.ghost}": gamma
environments:
  default: ${ENV_NAME}
  values:
    ${ENV_NAME}:
      database: ${base}
      store: ${base}
      licenseKey: ""
      # A minted agent's tlda MCP runs only from the environment's declared
      # runtime, which must be a detached worktree: run this from one.
      runtimeRoot: ${process.cwd()}
regions:
  machine: ["**"]
profiles:
  ops:
    read: { allow: [machine], deny: [] }
    write: { allow: [machine], deny: [] }
grants:
  localhost: ops
  "${PEOPLE.dan}": ops
  "${PEOPLE.skip}": ops
  "${PEOPLE.ghost}": ops
default: ops
terminalInputAllowed: false
statusScanSeconds: 1
jsonlTailIdleSeconds: 600
`)
  srv = spawnProcess(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(PORT), TLDA_FLEET_DB: DB, TLDA_CONFIG_DIR: CONFIG_DIR, PROJECTS_DIR, TLDA_ENV: ENV_NAME, TLDA_DEV_SERVER: '1', TLDA_BROKER_PASSWORD: broker.password },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  srv.stdout.on('data', d => { serverLog += d })
  srv.stderr.on('data', d => { serverLog += d })
  await waitHealth()
  daemon = spawnProcess(process.execPath, ['bin/fleet-daemon.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, TLDA_CONFIG_DIR: CONFIG_DIR, PROJECTS_DIR, TLDA_ENV: ENV_NAME, TLDA_MACHINE_ID: MACHINE_ID, TLDA_DEV_DAEMON: base, HOME: HOME_DIR },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  daemon.stdout.on('data', d => { daemonLog += d })
  daemon.stderr.on('data', d => { daemonLog += d })
  await waitForDaemonConnected()

  // Dan's mint: Dan's account.
  const danName = `dan-agent-${process.pid}`
  const danEnvRead = launchedEnvSoon(() => sessionNamed(danName))
  const danResult = await mintAs('dan', danName).catch(e => fail(`Dan's mint failed: ${e.message}`))
  const dan = await waitMintRow(danName, row => row.processState?.tmux_session || row.processState?.tmuxSession)
  if (!dan) fail(`no mint row for ${danName}; spawn said ${JSON.stringify(danResult)}`)
  const danSession = dan.processState?.tmux_session || dan.processState?.tmuxSession
  if (danSession) tmuxSessions.add(danSession)
  assert.equal(dan.launchRecipe?.for, PEOPLE.dan, `Dan's mint records whom it is for: ${JSON.stringify(dan.launchRecipe)}`)
  assert.equal(dan.launchRecipe?.claudeCenter, 'beta', 'Dan\'s mint records Dan\'s account')
  const danEnv = await danEnvRead
  assert.equal(danEnv?.CLAUDE_CONFIG_DIR, `${ACCOUNTS_DIR}/beta/app/claude`, `Dan's agent runs in beta's lane tree: ${JSON.stringify(danEnv)}`)
  assert.equal(danEnv?.CLAUDE_CODE_OAUTH_TOKEN, 'disposable-beta-token', 'Dan\'s agent bills beta')
  console.log('PASS: a mint for Dan launched on Dan\'s account and recorded it')

  // An unmapped person's mint: the default, exactly as before.
  const skipName = `skip-agent-${process.pid}`
  const skipEnvRead = launchedEnvSoon(() => sessionNamed(skipName))
  await mintAs('skip', skipName).catch(e => fail(`Skip's mint failed: ${e.message}`))
  const skip = await waitMintRow(skipName, row => row.processState?.tmux_session || row.processState?.tmuxSession)
  if (!skip) fail(`no mint row for ${skipName}`)
  const skipSession = skip.processState?.tmux_session || skip.processState?.tmuxSession
  if (skipSession) tmuxSessions.add(skipSession)
  assert.equal(skip.launchRecipe?.for, PEOPLE.skip)
  assert.equal(skip.launchRecipe?.claudeCenter, undefined, 'an unmapped mint records no account and follows the default')
  const skipEnv = await skipEnvRead
  assert.equal(skipEnv?.CLAUDE_CONFIG_DIR, `${ACCOUNTS_DIR}/alpha/app/claude`, `an unmapped agent runs on the default lane: ${JSON.stringify(skipEnv)}`)
  console.log('PASS: an unmapped person\'s mint launched on the default account, as before')

  // A person mapped to an account that is not declared: refused by name. The
  // spawn answers at once and the mint runs after; the daemon's record of the
  // mint operation is where its outcome is kept.
  const ghostName = `ghost-agent-${process.pid}`
  await mintAs('ghost', ghostName).catch(e => fail(`ghost spawn request failed before reaching the daemon: ${e.message}`))
  const refusal = await waitMintRefusal(PEOPLE.ghost)
  if (!refusal) fail(`no recorded outcome for the ${ghostName} mint`)
  assert.match(refusal, /fleet:ghost-test/, refusal)
  assert.match(refusal, /'gamma'/, refusal)
  assert.match(refusal, /not declared/, refusal)
  assert.match(refusal, /refused rather than placed on the default account 'alpha'/, refusal)
  const ghost = mintRow(ghostName)
  assert.ok(!ghost?.processState?.tmux_session, `nothing was launched for the refused mint: ${JSON.stringify(ghost)}`)
  console.log('PASS: a person mapped to an undeclared account was refused by name, with nothing launched')
  cleanup(0)
}

const overall = setTimeout(() => fail('overall timeout'), 300_000)
overall.unref()
run().catch(e => fail(e.stack || e.message))

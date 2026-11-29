#!/usr/bin/env node
// An agent's Claude account is what its mint recorded, not what the default
// switch says now. A real server and a real fleet daemon run on a disposable
// config with two disposable accounts, `team` and `max`, whose default follows
// a switch file (accounts.claude.default.followSwitch), the way an owner flips
// between accounts. An unmapped person mints through the same fleet-socket
// spawn a browser uses:
//   with the switch on `team`  -> agent A; the switch is flipped to `max`;
//   with the switch on `max`   -> agent B.
// Each mint row must record the account it was minted on. The rows are then
// read as the daemon's `agent-accounts` answers them (agentAccountChoices) and
// as the server judges a usage-limit move (limitedAccounts,
// usageLimitMoveTarget). The disposable tokens cannot start a Claude session,
// so the session fields agent-accounts requires are supplied; the account
// comes only from the real mint record.
//
// Before the account was recorded for a default mint, agent-accounts read the
// switch instead: after the flip it called A's account `max`, attributed A's
// limit to `max`, and offered to move the limited A onto `team`, its own.
import assert from 'node:assert/strict'
import { spawn as spawnProcess, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { ResilientWS } from '../shared/fleet-transport.mjs'
import { MintStore } from '../daemon/mint-store.mjs'
import { agentAccountChoices } from '../daemon/wake-center.mjs'
import { limitedAccounts, usageLimitMoveTarget } from '../server/lib/usage-limit-move.mjs'
import { natsServerBinary, startPreviewBroker, stopPreviewBroker } from '../cli/lib/preview-broker.mjs'

const PORT = Number(process.env.PORT || (7607 + (process.pid % 1000)))
const DB = `/tmp/claude-account-recorded-${process.pid}.db`
const CONFIG_DIR = `/tmp/claude-account-recorded-config-${process.pid}`
const PROJECTS_DIR = `${CONFIG_DIR}/projects`
const HOME_DIR = `${CONFIG_DIR}/home`
const ACCOUNTS_DIR = `${CONFIG_DIR}/accounts`
const WORK_DIR = `${CONFIG_DIR}/work`
const ENV_NAME = 'test'
const MACHINE_ID = `account-recorded-box-${process.pid}`
const useTls = existsSync(`${process.env.HOME}/.config/tlda/localhost+2.pem`)
if (useTls) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
const proto = useTls ? 'https' : 'http'
const wsProto = useTls ? 'wss' : 'ws'
const base = `${proto}://localhost:${PORT}`
const PEOPLE = { owner: 'fleet:owner-test' }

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

// A browser's /ws/fleet socket, through the fleet transport. ResilientWS
// accepts the local certificate itself; closing the transport, not the raw
// socket, is what stops it reconnecting.
function openFleet() {
  return new Promise((resolve, reject) => {
    let timer = null
    const transport = new ResilientWS({
      url: () => `${wsProto}://localhost:${PORT}/ws/fleet`,
      label: 'claude-account-recorded-real-daemon-test',
      onOpen: ws => { clearTimeout(timer); resolve({ ws, transport }) },
      onMessage: () => {},
      onClose: () => {},
      connectAttemptTimeoutMs: 8_000,
      log: () => {},
    })
    timer = setTimeout(() => { transport.close(); reject(new Error('/ws/fleet did not open within 30s')) }, 30_000)
    timer.unref?.()
    transport.connect()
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
  const { ws, transport } = await openFleet()
  try {
    await request(ws, 'register', { agent_id: PEOPLE[person], name: `${person}-test`, human: true })
    return await request(ws, 'spawn', { name, model: 'sonnet', cwd: WORK_DIR, fresh: true }, 120_000)
  } finally {
    transport.close()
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

async function run() {
  mkdirSync(PROJECTS_DIR, { recursive: true })
  mkdirSync(`${HOME_DIR}/.claude/sessions`, { recursive: true })
  for (const account of ['team', 'max']) {
    mkdirSync(`${ACCOUNTS_DIR}/${account}/app/claude`, { recursive: true })
    writeFileSync(`${ACCOUNTS_DIR}/${account}.token`, `disposable-${account}-token\n`)
  }
  const SWITCH = `${HOME_DIR}/.tlda/centers/current`
  mkdirSync(`${HOME_DIR}/.tlda/centers`, { recursive: true })
  writeFileSync(SWITCH, 'team\n')
  mkdirSync(WORK_DIR, { recursive: true })
  writeFileSync(`${WORK_DIR}/.tlda-daemon.yaml`, `agentConfigDir: ${ACCOUNTS_DIR}/team/app\n`)
  const nats = natsServerBinary()
  if (!nats.path) fail(`no nats-server (tried ${nats.tried}: ${nats.error}); set NATS_SERVER`)
  broker = await startPreviewBroker({ dir: BROKER_DIR, worktreeDir: process.cwd(), binary: nats.path })
  writeFileSync(`${CONFIG_DIR}/server.yaml`, `${broker.serverYaml.join('\n')}\n`)
  const accountsYaml = {
    claude: {
      default: { followSwitch: SWITCH },
      values: {
        team: { configRoot: `${ACCOUNTS_DIR}/team`, token: `${ACCOUNTS_DIR}/team.token` },
        max: { configRoot: `${ACCOUNTS_DIR}/max`, token: `${ACCOUNTS_DIR}/max.token` },
      },
    },
  }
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
    default: { followSwitch: ${SWITCH} }
    values:
      team: { configRoot: ${ACCOUNTS_DIR}/team, token: ${ACCOUNTS_DIR}/team.token }
      max: { configRoot: ${ACCOUNTS_DIR}/max, token: ${ACCOUNTS_DIR}/max.token }
environments:
  default: ${ENV_NAME}
  values:
    ${ENV_NAME}:
      database: ${base}
      store: ${base}
      licenseKey: ""
      runtimeRoot: ${process.cwd()}
regions:
  machine: ["**"]
profiles:
  ops:
    read: { allow: [machine], deny: [] }
    write: { allow: [machine], deny: [] }
grants:
  localhost: ops
  "${PEOPLE.owner}": ops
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

  const minted = async name => {
    await mintAs('owner', name).catch(e => fail(`${name}'s mint failed: ${e.message}`))
    const row = await waitMintRow(name, r => r.launchRecipe)
    if (!row) fail(`no mint row for ${name}`)
    const session = row.processState?.tmux_session || row.processState?.tmuxSession
    if (session) tmuxSessions.add(session)
    return row
  }
  const nameA = `agent-a-${process.pid}`
  const nameB = `agent-b-${process.pid}`
  await minted(nameA)
  writeFileSync(SWITCH, 'max\n')
  await minted(nameB)
  const a = mintRow(nameA)
  const b = mintRow(nameB)
  assert.equal(a.launchRecipe?.claudeCenter, 'team', `A, minted with the switch on team, records team: ${JSON.stringify(a.launchRecipe)}`)
  assert.equal(b.launchRecipe?.claudeCenter, 'max', `B, minted with the switch on max, records max: ${JSON.stringify(b.launchRecipe)}`)
  console.log('PASS: each default mint recorded the account it was minted on')

  // The rows as agent-accounts answers them, with the switch now on max.
  const sessionFacts = row => ({ ...row, sessionId: `session-${row.mintId}`, sessionPath: `/sessions/${row.mintId}.jsonl`, processState: { ...row.processState, harness: 'claude' } })
  const choicesA = agentAccountChoices({ facts: sessionFacts(a), home: HOME_DIR, accounts: accountsYaml })
  const choicesB = agentAccountChoices({ facts: sessionFacts(b), home: HOME_DIR, accounts: accountsYaml })
  assert.equal(choicesA.current, 'team', `after the flip, A is still on team: ${JSON.stringify(choicesA)}`)
  assert.equal(choicesB.current, 'max', `B is on max: ${JSON.stringify(choicesB)}`)
  console.log('PASS: after the switch flipped to max, A is still reported on team')

  // A hits its usage limit. Its limit is evidence about team, and A is offered max.
  const limitedA = { id: a.fleetId, usage_limit: { at: new Date().toISOString() } }
  const limited = await limitedAccounts([limitedA], async () => choicesA)
  assert.deepEqual([...limited], ['team'], 'A\'s limit is attributed to team')
  assert.equal(usageLimitMoveTarget({ agent: limitedA, choices: choicesA, limited }), 'max', 'A is offered max, not its own team')
  // B is limited too; team is limited by A's evidence, so B is offered nothing.
  const limitedB = { id: b.fleetId, usage_limit: { at: new Date().toISOString() } }
  assert.equal(usageLimitMoveTarget({ agent: limitedB, choices: choicesB, limited }), null, 'B is not offered team, which A\'s limit marks limited')
  console.log('PASS: the limit is attributed to A\'s recorded account and the offer moves A to the other one')
  cleanup(0)
}

const overall = setTimeout(() => fail('overall timeout'), 300_000)
overall.unref()
run().catch(e => fail(e.stack || e.message))

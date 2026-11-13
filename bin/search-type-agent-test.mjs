import { ResilientWS } from '../shared/fleet-transport.mjs'
import { spawn } from 'child_process'
import { existsSync, rmSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { buildFleetSearchFilters, parseSearchQuery } from '../shared/fleet-search-query.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const PORT = Number(process.env.PORT || (6190 + (process.pid % 900)))
const DB = `/tmp/search-type-agent-test-${process.pid}.db`
const ENV_NAME = 'default'
const useTls = existsSync(`${process.env.HOME}/.config/tlda/localhost+2.pem`)
if (useTls) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
const proto = useTls ? 'https' : 'http'
const wsProto = useTls ? 'wss' : 'ws'

let srv
let failures = 0
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

function cleanup(code) {
  try { srv?.kill('SIGKILL') } catch { /* already gone; nothing to kill */ }
  for (const suffix of ['', '-wal', '-shm']) {
    try { rmSync(`${DB}${suffix}`, { force: true }) } catch { /* temp file, already gone */ }
  }
  process.exit(code)
}
const fail = (m) => { console.error('FAIL:', m); cleanup(1) }
const check = (label, ok, detail = '') => {
  if (ok) { console.log(`  ok   ${label}`) }
  else { failures++; console.error(`  FAIL ${label}${detail ? `: ${detail}` : ''}`) }
}

srv = spawn('node', ['server/unified-server.mjs', '--i-am-tlda-cli'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), TLDA_FLEET_DB: DB, TLDA_DEV_SERVER: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLog = ''
srv.stdout.on('data', d => { serverLog += d })
srv.stderr.on('data', d => { serverLog += d })

async function waitHealth() {
  for (let i = 0; i < 240; i++) {
    try {
      const r = await fetch(`${proto}://localhost:${PORT}/api/health`)
      if (r.ok) return true
    } catch { /* not listening yet — that is what we are waiting for */ }
    await sleep(500)
  }
  return false
}

function openFleet() {
  return new Promise((resolve) => {
    const transport = new ResilientWS({
      url: () => `${wsProto}://localhost:${PORT}/ws/fleet`,
      label: 'search-type-agent-test',
      onOpen: ws => setTimeout(() => resolve(ws), 200),
      onMessage: () => {},
      onClose: reason => fail(`fleet WS closed before completion: ${reason}`),
      connectAttemptTimeoutMs: 8_000,
      log: () => {},
    })
    transport.connect()
  })
}

let reqSeq = 0
function request(ws, message, timeoutMs = 8000) {
  const id = `search-type-agent-${++reqSeq}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage)
      reject(new Error(`no reply to "${message.type}" within ${timeoutMs}ms`))
    }, timeoutMs)
    function onMessage(raw) {
      let frame
      try { frame = JSON.parse(raw) } catch { return }
      if (frame.id !== id) return
      clearTimeout(timer)
      ws.off('message', onMessage)
      resolve(frame)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ ...message, id }))
  })
}


// `type:agent` asks which agents match. No event or document is of type
// `agent`, so before the fix the store answered nothing and the box offered
// only message types; the answer it should give is agent rows and only those.
const ME = 'fleet:typeagent-viewer'
const MATCH = 'fleet:typeagent-quillwren'
const OTHER = 'fleet:typeagent-bystander'

async function searchAs(ws, typed) {
  const parsed = parseSearchQuery(typed, { autoConjoin: true })
  const filters = buildFleetSearchFilters(parsed.filters)
  const reply = await request(ws, { type: 'fleet-search', query: parsed.query, me: ME, limit: 50, ...filters, historyOnly: !parsed.query })
  if (reply.error) throw new Error(`fleet-search "${typed}" errored: ${reply.error}`)
  return reply.result?.results || []
}

async function run() {
  if (!await waitHealth()) fail(`server never became healthy.\n${serverLog}`)
  const ws = await openFleet()
  for (const [agentId, name] of [[ME, 'typeagentviewer'], [MATCH, 'quillwren-checker'], [OTHER, 'bystander']]) {
    ws.send(JSON.stringify({ type: 'reserve-shell', agent_id: agentId, name, machine_id: 'testbox', env_name: ENV_NAME }))
    ws.send(JSON.stringify({ type: 'login', agent_id: agentId, machine_id: 'testbox', env_name: ENV_NAME }))
  }
  await sleep(800)
  // Messages that mention the name, so a message search for it has rows to return.
  await request(ws, { type: 'chat', from: OTHER, to: ME, message: 'quillwren-checker is the agent to ask about the deck' })
  await request(ws, { type: 'chat', from: MATCH, to: ME, message: 'quillwren-checker reporting in' })
  await sleep(400)

  const control = await searchAs(ws, 'quillwren')
  check('CONTROL: a plain search for the name returns message rows',
    control.some(r => r.type !== 'project_agent'), `types ${JSON.stringify(control.map(r => r.type))}`)

  // The name resolves the way a name resolves everywhere in the grammar.
  const agents = await searchAs(ws, 'type:agent quillwren-checker')
  check('type:agent returns only agent rows',
    agents.length > 0 && agents.every(r => r.type === 'project_agent'), `types ${JSON.stringify(agents.map(r => r.type))}`)
  check('and the agent named by the text is among them',
    agents.some(r => r.agentId === MATCH), `ids ${JSON.stringify(agents.map(r => r.agentId))}`)
  check('the agent that only mentioned the name is not',
    !agents.some(r => r.agentId === OTHER), `ids ${JSON.stringify(agents.map(r => r.agentId))}`)

  if (failures) fail(`${failures} check(s) failed`)
  console.log('PASS search-type-agent')
  cleanup(0)
}

run().catch(e => fail(e.stack || e.message))

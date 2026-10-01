import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import net from 'node:net'
import test from 'node:test'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const lib = new URL('../scripts/imac-role/role-ports.sh', import.meta.url).pathname
const startSrc = readFileSync(new URL('../scripts/imac-role/role-start.sh', import.meta.url), 'utf8')
const stopSrc = readFileSync(new URL('../scripts/imac-role/role-stop.sh', import.meta.url), 'utf8')
const portsSrc = readFileSync(new URL('../scripts/imac-role/role-ports.sh', import.meta.url), 'utf8')

async function haveLsof() {
  try {
    await execFileAsync('command', ['-v', 'lsof'])
    return true
  } catch {
    return false
  }
}
const lsofMissing = !(await haveLsof())

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

function runSh(script) {
  return execFileAsync('sh', ['-c', script])
}

// A listener that holds its port until killed, like the unified server does.
function startListener(port) {
  const child = spawn(
    process.execPath,
    ['-e', 'require("net").createServer(()=>{}).listen(Number(process.env.PORT),"127.0.0.1",()=>console.log("bound"));setInterval(()=>{},10000);'],
    { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`listener on ${port} never bound`)), 10000)
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('bound')) {
        clearTimeout(timer)
        resolve(child)
      }
    })
    child.on('error', reject)
  })
}

test(
  'require_ports_free passes on free ports',
  { skip: lsofMissing ? 'lsof is unavailable; the role box is macOS' : false, timeout: 15000 },
  async () => {
    const a = await freePort()
    const b = await freePort()
    await runSh(`. '${lib}' && require_ports_free ${a} ${b}`)
  },
)

test(
  'require_ports_free fails naming the port and holder when bound',
  { skip: lsofMissing ? 'lsof is unavailable; the role box is macOS' : false, timeout: 15000 },
  async () => {
    const port = await freePort()
    const holder = await startListener(port)
    try {
      await assert.rejects(runSh(`. '${lib}' && require_ports_free ${port}`), (error) => {
        assert.match(String(error.stderr ?? error), new RegExp(`port ${port} is already bound`))
        assert.match(String(error.stderr ?? error), new RegExp(`\\b${holder.pid}\\b`))
        return true
      })
    } finally {
      holder.kill('SIGKILL')
    }
  },
)

test(
  'wait_for_ports_free returns once a holder releases mid-wait',
  { skip: lsofMissing ? 'lsof is unavailable; the role box is macOS' : false, timeout: 30000 },
  async () => {
    const port = await freePort()
    const holder = await startListener(port)
    const waited = runSh(`. '${lib}' && wait_for_ports_free 15 ${port}`)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    holder.kill('SIGKILL')
    await waited
  },
)

test(
  'wait_for_ports_free times out naming the holder when the port stays bound',
  { skip: lsofMissing ? 'lsof is unavailable; the role box is macOS' : false, timeout: 30000 },
  async () => {
    const port = await freePort()
    const holder = await startListener(port)
    try {
      const started = Date.now()
      await assert.rejects(runSh(`. '${lib}' && wait_for_ports_free 2 ${port}`), (error) => {
        assert.match(String(error.stderr ?? error), new RegExp(`port ${port} still bound after 2s`))
        return true
      })
      assert.ok(Date.now() - started < 15000, 'the wait must honor its deadline')
    } finally {
      holder.kill('SIGKILL')
    }
  },
)

test(
  'kill_port_holders releases a held port',
  { skip: lsofMissing ? 'lsof is unavailable; the role box is macOS' : false, timeout: 30000 },
  async () => {
    const port = await freePort()
    await startListener(port)
    await runSh(`. '${lib}' && kill_port_holders ${port}`)
    await runSh(`. '${lib}' && require_ports_free ${port}`)
  },
)

test('every role child execs its listener so child.pid is the server pid', () => {
  // The 2026-10-01 outage: child.pid tracked the background subshell, so the
  // deploy kill orphaned node on 5176 while respawns crash-looped EADDRINUSE.
  const execed = startSrc.match(/exec node /g) ?? []
  assert.equal(execed.length, 4, 'all four launch commands must exec node')
  assert.doesNotMatch(
    startSrc,
    /[^c] node (--import tsx|serve-static-dir\.mjs|bin\/build-executor\.mjs)/,
    'no role server may boot without exec (the one-off installer call is exempt)',
  )
})

test('role-start refuses an occupied port and its loops wait before respawn', () => {
  assert.match(startSrc, /\. "\$ROLE\/bin\/role-ports\.sh"/, 'start must source the port predicates')
  assert.match(
    startSrc,
    /require_ports_free 5176 5179 5180 5181 7711 \|\| exit 1/,
    'start must refuse to boot onto an occupied port',
  )
  assert.match(
    startSrc,
    /wait_for_ports_free 30 \$port/,
    'each respawn loop must wait for its port before rebooting',
  )
  assert.match(
    startSrc,
    /respawning without port wait/,
    'a loop whose lib went missing must say so, not wedge silent',
  )
})

test('role-stop waits for release, escalates, and fails loud when held', () => {
  assert.match(stopSrc, /\. "\$ROLE\/bin\/role-ports\.sh"/, 'stop must source the port predicates')
  const waits = stopSrc.match(/wait_for_ports_free 10 \$ROLE_PORTS/g) ?? []
  assert.equal(waits.length, 2, 'stop must wait after TERM and again after SIGKILL escalation')
  assert.match(stopSrc, /kill_port_holders \$ROLE_PORTS/, 'stop must SIGKILL lingering holders')
  assert.match(stopSrc, /\|\| exit 1/, 'stop must exit nonzero while a port stays bound')
})

test('role-ports.sh defines the shared predicates', () => {
  for (const fn of ['port_is_bound', 'require_ports_free', 'wait_for_ports_free', 'kill_port_holders']) {
    assert.match(portsSrc, new RegExp(`^${fn}\\(\\) \\{`, 'm'), `${fn} must be defined`)
  }
})

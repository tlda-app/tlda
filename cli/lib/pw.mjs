/**
 * tlda-dev pw — a bounded pool of shared playwright-cli browsers, with a
 * PER-AGENT TAB inside the agent's assigned session so agents never blank each
 * other out.
 *
 * The problem this solves, in two layers:
 *   1. Agents each ran their own `playwright-cli open`/`close` per task, so the
 *      backing browser kept dying between commands. Fix: canonical pooled
 *      sessions nobody opens/closes by hand — each pops up lazily and persists
 *      until reaped.
 *   2. A shared session had ONE page, so when agent B navigated, agent A's
 *      page got yanked to about:blank mid-test ("blanks on everybody"). Fix:
 *      each agent drives its OWN TAB inside its assigned shared browser. Each
 *      forwarded verb runs under a short per-session lock that does
 *      (select-my-tab → verb) atomically, so agents assigned to different
 *      sessions can run concurrently and agents sharing a session interleave at
 *      verb granularity.
 *
 * Usage:
 *   tlda-dev pw <verb> [args...]   forward a playwright-cli verb to MY tab
 *   tlda-dev pw acquire            open my assigned shared browser + ensure my tab
 *   tlda-dev pw setup --project NAME   open an unused project in the real environment
 *   tlda-dev pw release            close my tab (browser stays up for others)
 *   tlda-dev pw status             session state + my tab + current URL
 *   tlda-dev pw sweep              park stale/error tabs in my assigned browser
 *   tlda-dev pw reap               close my assigned shared browser (the reaper)
 *   tlda-dev pw center <region>    bring doc | fleet | chat | agents | search |
 *                                 inbox | docview into the pointer viewport
 *
 * Identity (which tab is "mine") comes from TLDA_PW_AS → AGENT_WIN → FLEET_ID →
 * $USER@local, sanitized into a marker stamped on the tab's URL (`pwtab=<key>`).
 */

import { spawnSync } from 'child_process'
import { join, dirname, resolve, isAbsolute } from 'path'
import { readFileSync, writeFileSync, existsSync, realpathSync, rmSync, mkdirSync, readdirSync } from 'fs'
import { homedir, platform, totalmem } from 'os'
import { fileURLToPath } from 'url'
import { createHash } from 'crypto'
import { createRequire } from 'module'
import { getServerUrl } from '../../shared/config.mjs'
import { acquireLease, releaseLease, releaseLeases, PW_RUNTIME_DIR } from './resource-leases.mjs'
import { materializePoolBrowserConfig, materializeWebkitBrowserConfig } from './pw-browser-config.mjs'

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

const SESSION_BASE = process.env.TLDA_PW_BASE_SESSION || 'shared'

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
const PW_CAPACITY = parsePositiveInt(process.env.TLDA_PW_CAPACITY, 3)
const PW_MAX_TABS_PER_SESSION = parsePositiveInt(process.env.TLDA_PW_MAX_TABS_PER_SESSION, 6)
const PW_BLOCK_OPEN_PRESSURE = parsePressure(process.env.TLDA_PW_BLOCK_OPEN_PRESSURE, 0.9)
const PW_STALE_TAB_MS = parsePositiveInt(process.env.TLDA_PW_STALE_TAB_MS, 15 * 60_000)

// Every playwright-cli invocation is bounded, because an UNBOUNDED one is how a
// wedged daemon turns each verb into a permanent orphan: `spawnSync` with no
// timeout blocks forever, and when the calling agent's command is interrupted
// the child re-parents to init and never exits. On 2026-08-13 that put 35 hung
// `tab-list` processes (1,167 MB) on the Mini, regrowing at ~2.5/min ≈ 5.5 GB an
// hour, which drove the box into swap — load 30 at 125 MB/s of pagein while the
// CPU sat half idle.
//
// These budgets are NOT an SLA and must not be tightened into one. Their only
// job is to guarantee TERMINATION, which converts unbounded growth into a small
// bounded steady state. A budget that is too tight kills legitimate work — a
// real regression — while a generous one solves the leak just as completely.
//
// The defaults are measured, not picked, so the next person can re-derive them
// rather than treat them as magic. Measured on the Mini, 2026-08-13, idle (load
// ~10) and again under ordinary fleet load (~25 agents working):
//                                          idle     loaded
//   cold `open` (launch headed chromium)   37.2 s   94 s
//   `eval` (slowest daemon RPC verb)       20.4 s   35 s
//   `status`                               12.2 s
//   raw `tab-list`                          4.9 s
// Measure under LOAD or you will pick a number that breaks the box it is meant
// to protect: idle `open` at 37 s says "60 s is plenty" and the loaded 94 s says
// it is not. The defaults sit ~2x over the loaded worst case and ~3x for verbs.
// `open` is a process LAUNCH and the rest are RPC to an already-running daemon,
// which is why they get separate budgets.
//
// Deliberately NOT taken from `lockWithWait`'s existing 20 s: that value is
// already shorter than a real `eval` on an idle box, so reusing it here would
// have false-killed legitimate verbs. See the note on lockWithWait.
const PW_VERB_TIMEOUT_MS = parsePositiveInt(process.env.TLDA_PW_VERB_TIMEOUT_MS, 120_000)
const PW_OPEN_TIMEOUT_MS = parsePositiveInt(process.env.TLDA_PW_OPEN_TIMEOUT_MS, 180_000)

// `reap`'s graceful `close` is BEST EFFORT and therefore gets its own, much
// shorter budget. The verb budget above is sized so a legitimate slow verb is
// never false-killed; this one is sized for the opposite job. reap kills the
// processes regardless, so waiting two minutes to discover that a wedged daemon
// will not close politely spends the recovery verb's entire value — and the
// wedged case is exactly the one reap exists for.
// Measured: a healthy reap (probe + close + kill) completed in 14-18 s on a
// loaded box, so the close itself is under ~18 s. 30 s is that with headroom.
const PW_REAP_CLOSE_TIMEOUT_MS = parsePositiveInt(process.env.TLDA_PW_REAP_CLOSE_TIMEOUT_MS, 30_000)

// The pool is Chromium. TLDA_PW_BROWSER=webkit selects one WebKit session
// beside it, for behavior that differs in Safari; every verb run with that
// variable goes to the WebKit session, so acquire, goto and release all need it.
export const PW_BROWSERS = ['chromium', 'webkit']
const PW_BROWSER = process.env.TLDA_PW_BROWSER || 'chromium'
if (!PW_BROWSERS.includes(PW_BROWSER)) {
  throw new Error(`TLDA_PW_BROWSER=${PW_BROWSER} is not a pool browser; use one of ${PW_BROWSERS.join(', ')}`)
}
const WEBKIT_SESSION = `${SESSION_BASE}-webkit`

// Each managed session runs one engine: the Chromium pool slots run Chromium and
// shared-webkit runs WebKit. An isolated session runs whatever TLDA_PW_BROWSER says.
export function engineForSession(session, { isolatedEngine = PW_BROWSER } = {}) {
  if (session === WEBKIT_SESSION) return 'webkit'
  if (session === SESSION_BASE || session.startsWith(`${SESSION_BASE}-`)) return 'chromium'
  return isolatedEngine
}
// playwright-cli names a persistent profile ud-<session>-<channel or browser name>.
function profileDirName(session) {
  return `ud-${session}-${engineForSession(session) === 'webkit' ? 'webkit' : 'chrome'}`
}

// Agents are deterministically sharded over a bounded session pool. Explicit
// TLDA_PW_SESSION remains available for isolated/manual testing.
const SESSION = process.env.TLDA_PW_SESSION || (PW_BROWSER === 'webkit' ? WEBKIT_SESSION : sessionForAgent())
if (engineForSession(SESSION) !== PW_BROWSER) {
  throw new Error(`session "${SESSION}" runs ${engineForSession(SESSION)}, but TLDA_PW_BROWSER selects ${PW_BROWSER}; a session never switches engines`)
}
const CANONICAL_SESSION = SESSION_BASE
const ALLOW_ISOLATED_SESSION = process.env.TLDA_PW_ALLOW_ISOLATED_SESSION === '1'

function parsePositiveInt(value, fallback) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function parsePressure(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 && n < 1 ? n : fallback
}

function parseVmStatPageCount(output, label) {
  const match = String(output).match(new RegExp(`${escapeRegex(label)}:\\s+([0-9,.]+)\\.?`))
  if (!match) return null
  const pages = Number(match[1].replace(/[,.]/g, ''))
  return Number.isFinite(pages) ? pages : null
}

export function parseDarwinAvailableMemoryBytes(vmStatOutput) {
  const pageSizeMatch = String(vmStatOutput).match(/page size of\s+([0-9,]+)\s+bytes/i)
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1].replace(/,/g, '')) : null
  const free = parseVmStatPageCount(vmStatOutput, 'Pages free')
  const inactive = parseVmStatPageCount(vmStatOutput, 'Pages inactive')
  const speculative = parseVmStatPageCount(vmStatOutput, 'Pages speculative')
  if (![pageSize, free, inactive, speculative].every(Number.isFinite)) return null
  return pageSize * (free + inactive + speculative)
}

function darwinAvailableMemoryBytes() {
  const result = spawnSync('vm_stat', [], { encoding: 'utf8' })
  if (result.error || result.status !== 0) return null
  return parseDarwinAvailableMemoryBytes(result.stdout)
}

export function memoryPressure({ platformName = platform(), total = totalmem(), vmStatOutput = null } = {}) {
  if (platformName !== 'darwin' || !total) return null
  const available = vmStatOutput === null ? darwinAvailableMemoryBytes() : parseDarwinAvailableMemoryBytes(vmStatOutput)
  if (!Number.isFinite(available)) return null
  return Math.max(0, Math.min(1, 1 - available / total))
}

function formatPressure(value) {
  return Number.isFinite(value) ? `${Math.round(value * 100)}%` : 'unknown'
}

export function pwCanCreateTab({ tabCount, maxTabs = PW_MAX_TABS_PER_SESSION, pressure = null, pressureLimit = PW_BLOCK_OPEN_PRESSURE } = {}) {
  if (Number.isFinite(pressure) && pressure >= pressureLimit) {
    return {
      ok: false,
      reason: `memory pressure ${formatPressure(pressure)} >= ${formatPressure(pressureLimit)}`,
    }
  }
  if (Number.isFinite(tabCount) && tabCount >= maxTabs) {
    return {
      ok: false,
      reason: `session tab cap reached (${tabCount}/${maxTabs})`,
    }
  }
  return { ok: true }
}

function assertCanCreateBrowserLoad({ tabCount = null, action = 'create browser load' } = {}) {
  const decision = pwCanCreateTab({ tabCount, pressure: memoryPressure() })
  if (decision.ok) return
  throw new Error(
    `refusing to ${action}: ${decision.reason}. ` +
    'Run `tlda-dev pw status`, release/reap unused tabs, or wait for the Mini to recover.'
  )
}

function sessionForSlot(slot) {
  return slot === 0 ? SESSION_BASE : `${SESSION_BASE}-${slot + 1}`
}

function managedPoolSessions() {
  return [...Array.from({ length: PW_CAPACITY }, (_, i) => sessionForSlot(i)), WEBKIT_SESSION]
}

function sessionForAgent() {
  if (PW_CAPACITY <= 1) return SESSION_BASE
  const hash = createHash('sha1').update(myTabKey()).digest()
  return sessionForSlot(hash.readUInt32BE(0) % PW_CAPACITY)
}

// ---- one workspace for the pool: pin the playwright-cli WORKSPACE ----
//
// playwright-cli keys its per-session daemon by a hash of the "workspace dir" it
// finds by walking UP from process.cwd() looking for a `.playwright/` dir
// (playwright-core cli-client/registry: createClientInfo → findWorkspaceDir, with
// the package dir as the fallback when none is found). So two agents invoking
// `tlda-dev pw` from different cwds — the main checkout, a worktree that has its
// OWN `.playwright`, or any cwd with no `.playwright` ancestor — resolve to
// DIFFERENT workspace hashes and each spawn a SEPARATE `shared` daemon+browser.
// The reaper then sees duplicate `shared` processes and (old behavior) nuked them
// ALL and reopened, yanking every agent's tab to about:blank. That is the
// duplicate-daemon / about:blank-reset wedge.
//
// Fix: pin EVERY playwright-cli spawn's cwd to ONE canonical workspace — the main
// checkout, which owns `.playwright/cli.config.json` — so all agents (any cwd, any
// worktree, fenced or not) discover the same daemon for a given pooled session.
// CANONICAL_HASH lets the reaper tell a canonical pooled browser from an
// interloper and spare it.
//
// (The legacy PLAYWRIGHT_DAEMON_SOCKETS_DIR pin was dead code: this playwright-cli
// has no such env var — it records the daemon's socket path in the session file
// under the workspace-hash dir and clients read config.socketPath from there,
// not from a fixed sockets dir. Fenced reachability therefore has to allow the
// canonical daemon/session path; pinning the workspace is what actually makes
// a pooled session shared.)
const AGENT_CWD = process.cwd()
function canonicalWorkspace() {
  try {
    const r = spawnSync('git', ['-C', REPO_ROOT, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' })
    if (r.status === 0) {
      let g = (r.stdout || '').trim()
      if (g) {
        if (!isAbsolute(g)) g = resolve(REPO_ROOT, g)
        const main = g.replace(/\/?\.git\/?$/, '') || REPO_ROOT
        if (existsSync(join(main, '.playwright'))) return main
      }
    }
  } catch { /* git unavailable — fall back to this checkout */ }
  return REPO_ROOT
}
const PW_CWD = canonicalWorkspace()
const CANONICAL_HASH = createHash('sha1').update(PW_CWD).digest('hex').slice(0, 16)

// Each agent gets its own TAB in its assigned shared window. An earlier design gave
// each agent its own window.open() popup so a background tab couldn't suspend
// its paint — but under automation window.open is popup-BLOCKED, and the
// fallback then stranded the agent on a `data:`/`about:blank` tab that every
// verb misfired onto (blank screenshots, editor:false). Tabs are safe because
// the pw lock serializes verbs: selectMyTab() makes an agent's tab the current
// (painting) tab before its verb runs, so "only the active tab paints" never
// bites. We never call bringToFront, so no tab raises over Skip.

// Verbs the wrapper owns — agents must not drive browser/tab lifecycle directly.
const BLOCKED_VERBS = new Set([
  'open', 'close', 'close-all', 'kill-all', 'delete-data',
  'tab-new', 'tab-close', 'tab-select', 'tab-list', // tab lifecycle is automatic
])

// Image extensions a screenshot filename is allowed to have.
const IMG_EXT = /\.(png|jpg|jpeg|webp)$/i
const CONSOLE_LEVELS = new Set(['info', 'warning', 'error'])

function who() {
  return (
    process.env.TLDA_PW_AS ||
    process.env.AGENT_WIN ||
    process.env.FLEET_ID ||
    `${process.env.USER || 'unknown'}@local`
  )
}

export function myFleetAgentActor(env = process.env) {
  for (const raw of [env.TLDA_PW_AS, env.FLEET_ID, env.FLEET_NAME, env.AGENT_WIN]) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (!id || id.length > 200 || /\s/.test(id) || /@local$/i.test(id)) continue
    return id
  }
  return null
}

// Sanitized, URL-safe key identifying this agent's tab.
function myTabKey() {
  return who().replace(/[^a-zA-Z0-9_.-]/g, '_')
}
function myMarker() {
  return `pwtab=${myTabKey()}`
}
function sessionLeaseId(session = SESSION) { return `playwright-session:${session}` }
function tabLeaseId(session = SESSION, key = myTabKey()) { return `playwright-tab:${session}:${key}` }
function leaseOwner() { return { id: who(), type: process.env.FLEET_ID ? 'agent' : 'human' } }

function warnLeaseFailure(action, error) {
  console.error(`pw: WARN resource lease ${action} failed: ${error?.message || error}`)
}

function renewSessionLease() {
  // The lease records the session's LONG-LIVED processes. `listSessionProcesses`
  // also reports the transient per-verb `cli` processes, which are usually gone
  // within seconds — recording those would fill process_pids with dead pids.
  const procs = listSessionProcesses(SESSION).filter(p => p.kind !== 'cli')
  const browser = procs.find(p => p.kind === 'browser')
  try {
    acquireLease({ kind: 'playwright-session', resource_id: sessionLeaseId(), owner: { id: 'tlda-dev', type: 'system' }, metadata: { cwd: AGENT_CWD, session: SESSION, pid: browser?.pid || null, process_pids: procs.map(p => p.pid) }, policy: { ttl_ms: 20 * 60_000, idle_policy: 'expire-after-all-tabs-parked' } })
  } catch (error) {
    warnLeaseFailure('renew session', error)
  }
}
function renewTabLease(tab = null) {
  try {
    acquireLease({ kind: 'playwright-tab', resource_id: tabLeaseId(), owner: leaseOwner(), metadata: { cwd: AGENT_CWD, worktree: AGENT_CWD, session: SESSION, tab }, policy: { ttl_ms: 15 * 60_000, idle_policy: 'warn-then-park' } })
  } catch (error) {
    warnLeaseFailure('renew tab', error)
  }
}

// Per-agent last-touch files so eliza's idle reaper can tell how long an agent's
// window has sat unused. Each verb refreshes it; release/park removes it. The
// raw `id` (fleet id) is recorded so eliza can map the window back to an agent
// to check liveness and warn it before parking.
export const TOUCH_DIR = join(PW_RUNTIME_DIR, 'pw-touch')
function touchFile() { return join(TOUCH_DIR, `${myTabKey()}.json`) }
// My own touch record, or null. selectMyTab reads two identity fields back
// out of it: `lastIndex` (where my tab was last confirmed) and `tabNonce`
// (the per-claim secret stamped into that tab's window.name). Together they
// are the durable tab identity: the index says where to look, the nonce —
// read back from the tab itself — proves it is still the tab I claimed. A
// URL proves neither (any tab can sit at it), so URLs play no part in
// ownership.
function readMyTouch() {
  try { return JSON.parse(readFileSync(touchFile(), 'utf8')) } catch { return null }
}
// This claim's nonce, minting and recording one on first use. It dies with
// the touch record (release/park), so a later claim never matches a stamp
// left on a recycled tab by an earlier claim of mine.
function myTabNonce() {
  const existing = readMyTouch()?.tabNonce
  if (existing) return existing
  const nonce = createHash('sha256').update(`${Date.now()}-${process.pid}-${Math.random()}`).digest('hex').slice(0, 16)
  touchMine({ tabNonce: nonce })
  return nonce
}
// The exact window.name stamp a tab of mine carries, and the check used on
// probe output. window.name is page-writable state — a page can overwrite
// or erase it — so it is only ever evidence when read back from the tab at
// my recorded index and matched against the nonce only my record holds. A
// page that erases it makes my tab unfindable (fresh claim), never lets
// another tab be mistaken for mine.
export function tabStamp(key, nonce) { return nonce ? `pwtab:${key}:${nonce}` : null }
export function isMyStamp(probeOutput, key, nonce) {
  const stamp = tabStamp(key, nonce)
  return !!stamp && typeof probeOutput === 'string' && probeOutput.includes(stamp)
}
function touchMine(extra = {}) {
  try {
    mkdirSync(TOUCH_DIR, { recursive: true })
    writeFileSync(touchFile(), JSON.stringify({ ...(readMyTouch() || {}), id: who(), key: myTabKey(), session: SESSION, ts: Date.now(), ...extra }))
    renewTabLease()
  } catch (e) { console.error(`pw: WARN last-touch stamp failed: ${e.message}`) }
}
function clearTouch() {
  try { rmSync(touchFile(), { force: true }) } catch (e) { console.error(`pw: WARN clearing last-touch failed: ${e.message}`) }
  releaseLease(tabLeaseId())
}

function clearTouchKey(key) {
  if (!key) return
  try { rmSync(join(TOUCH_DIR, `${key}.json`), { force: true }) } catch (e) {
    // Best-effort advisory cleanup; do not block reclaiming the browser tab.
    console.error(`pw: WARN clearing stale touch failed: ${e.message}`)
  }
  releaseLease(tabLeaseId(SESSION, key))
}

function readTouchRecords() {
  const records = new Map()
  let files = []
  try { files = readdirSync(TOUCH_DIR) } catch { return records }
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    try {
      const record = JSON.parse(readFileSync(join(TOUCH_DIR, file), 'utf8'))
      if (record?.key) records.set(record.key, record)
    } catch {
      // Corrupt touch files are treated as absent. They are advisory liveness
      // hints, not authority for preserving a tab.
    }
  }
  return records
}

function lockScript(repoRoot) {
  return join(repoRoot, 'bin', 'pw-lock.sh')
}

// One lock file per pool session, in the shared pw runtime dir. That dir is in
// every agent fence's read/write roots, while the old in-tree path denied
// fenced agents outside the checkout. One hardcoded spelling for all callers
// and harnesses: no alias, no second domain. Per-session separation kept.
export const PW_LOCK_DIR = PW_RUNTIME_DIR

function lockFile(session = SESSION) {
  return join(PW_LOCK_DIR, session === SESSION_BASE ? '.pw.lock' : `.pw.${session}.lock`)
}

function lockEnv(lockPath = lockFile()) {
  return { ...process.env, TLDA_PW_LOCK: lockPath }
}

// ---- hard disable (Skip's kill switch) ----
//
// A sentinel file that, while present, makes `tlda-dev pw` REFUSE to open or drive
// any pooled browser for ANYONE. This is the "no windows on my screen" lock:
// agents (and eliza's reaper) all reach the browser through this wrapper, so
// gating every launch/drive path here is a single chokepoint. Only `status`,
// `unlock`, `reap`, and `help` work while disabled. Created by `tlda-dev pw lock`,
// removed by `tlda-dev pw unlock`.
const DISABLE_FILE = join(homedir(), '.config', 'tlda', 'pw-disabled')
function isDisabled() {
  return existsSync(DISABLE_FILE)
}
function disableInfo() {
  try {
    return JSON.parse(readFileSync(DISABLE_FILE, 'utf8'))
  } catch (e) {
    return { by: 'unknown', reason: `corrupt lock metadata: ${e.message}` }
  }
}
function writeDisable(by, reason) {
  try {
    mkdirSync(dirname(DISABLE_FILE), { recursive: true })
    writeFileSync(DISABLE_FILE, JSON.stringify({ by, reason: reason || null, ts: Date.now() }))
    return true
  } catch (e) { console.error(`pw: WARN could not write disable sentinel: ${e.message}`); return false }
}
function clearDisable() {
  try { rmSync(DISABLE_FILE, { force: true }) } catch (e) { console.error(`pw: WARN could not clear disable sentinel: ${e.message}`) }
}

function playwrightCliBin() {
  if (process.env.PLAYWRIGHT_CLI_BIN) return process.env.PLAYWRIGHT_CLI_BIN
  const local = join(REPO_ROOT, 'node_modules', '.bin', 'playwright-cli')
  return existsSync(local) ? local : 'playwright-cli'
}

function playwrightCliRealPath() {
  const bin = playwrightCliBin()
  const which = bin === 'playwright-cli'
    ? (spawnSync('which', ['playwright-cli'], { encoding: 'utf8' }).stdout || '').trim()
    : bin
  if (!which) return null
  try { return realpathSync(which) } catch { return null }
}

// Conventional shell exit code for "killed by a timeout" (what GNU `timeout`
// returns). Anything non-zero would stop the silent-success bug below; using the
// standard one means a caller reading the code gets the usual meaning.
const PW_EXIT_TIMEOUT = 124

// Sweep this session's ORPHANED playwright-cli processes — the ones whose agent
// is already gone. Called after a budget expires, because killing our own child
// is not enough on its own: earlier interrupted verbs have left their own strays
// blocked on the same wedged daemon, and nothing else ever reaps them.
// Live CLIs (a real parent) are another agent's in-flight verb and are left be.
function reapOrphanedSessionClis() {
  let killed = 0
  for (const p of listSessionProcesses(SESSION)) {
    if (p.kind !== 'cli' || !p.orphaned || p.pid === process.pid) continue
    killProcess(p.pid)
    killed++
  }
  return killed
}

// THE one place spawnSync touches playwright-cli, so no call site can
// accidentally reintroduce an unbounded wait (both `sessionOpen` and
// `sessionUserDataDir` used to have their own, and `reap` could therefore hang
// on the wedged daemon before it ever reached the kill).
//
// `killSignal: 'SIGKILL'` on purpose: the process this bounds is blocked reading
// a socket a wedged daemon will never answer, and SIGTERM is the signal such a
// process is least likely to act on. A budget that expires without the child
// actually dying re-creates the orphan with extra steps.
function runPlaywrightCli(args, { budgetName, ...opts } = {}) {
  const verb = args.find(a => !a.startsWith('-')) || '(none)'
  const isOpen = verb === 'open'
  // A caller may pass its own `timeout` for a best-effort call (reap's close).
  // `budgetName` travels with it so the failure message names the knob that
  // actually applied rather than the default one it overrode.
  const timeout = opts.timeout ?? (isOpen ? PW_OPEN_TIMEOUT_MS : PW_VERB_TIMEOUT_MS)
  const budget = budgetName || (isOpen ? 'TLDA_PW_OPEN_TIMEOUT_MS' : 'TLDA_PW_VERB_TIMEOUT_MS')
  // cwd PINNED to the canonical workspace so this command targets the ONE shared
  // daemon regardless of where the agent invoked tlda-dev pw from (see PW_CWD).
  const invocation = playwrightCliInvocation(playwrightCliBin(), args)
  const result = spawnSync(invocation.command, invocation.args, {
    encoding: 'utf8', cwd: PW_CWD, killSignal: 'SIGKILL', ...opts, timeout,
  })
  const timedOut = result.error?.code === 'ETIMEDOUT' ||
    (result.status === null && result.signal === 'SIGKILL')
  if (!timedOut) return result
  // FAIL LOUDLY. A verb that gives up silently is the same disease as the wedge
  // itself: the caller learns nothing and reports healthy. Say what timed out,
  // for how long, and which knob moves it.
  const swept = reapOrphanedSessionClis()
  console.error(
    `pw: the "${verb}" command client for session "${SESSION}" exceeded ${timeout < 1000 ? `${timeout}ms` : `${Math.round(timeout / 1000)}s`} and was killed at ${new Date().toISOString()} — ` +
    `the browser-side result is unconfirmed; the browser and its tabs were left intact and the action may still be running` +
    `${swept ? `; swept ${swept} orphaned ${SESSION} CLI process(es)` : ''}. ` +
    `(budget: ${budget})`
  )
  // spawnSync leaves `status` null on timeout, and callers do `.status ?? 0` —
  // which would report a killed verb as SUCCESS. Synthesize the failure.
  return { ...result, status: PW_EXIT_TIMEOUT, timedOut: true }
}

export function playwrightCliInvocation(bin, args) {
  // Keep the persistent browser/daemon below interactive work, but do not also
  // deprioritize the short-lived command client. Under ordinary Mini load the
  // niced client was starved for 40-73s while the same eval run directly
  // answered in 3-5s. The browser remains niced; this only lets its controller
  // deliver and receive the bounded RPC promptly.
  const verb = args.find(arg => !arg.startsWith('-'))
  if (verb === 'open') return { command: '/usr/bin/nice', args: ['-n', '5', bin, ...args] }
  return { command: bin, args }
}

function pw(args, opts = {}) {
  return runPlaywrightCli([`-s=${SESSION}`, ...args], opts)
}

export function classifyPlaywrightProcessLine(line, session = CANONICAL_SESSION, engine = engineForSession(session)) {
  const m = String(line || '').match(/^\s*(\d+)\s+(\d+)\s+(.+)$/)
  if (!m) return null
  const pid = Number(m[1])
  const ppid = Number(m[2])
  const command = m[3]
  if (!Number.isFinite(pid) || !Number.isFinite(ppid)) return null
  const exe = command.trim().split(/\s+/)[0] || ''
  const isNode = /(^|\/)node(?:$|[\s])?/.test(exe)
  if (isNode && command.includes('/cliDaemon.js') && new RegExp(`(?:^|\\s)${escapeRegex(session)}(?:\\s|$)`).test(command)) {
    return { kind: 'daemon', pid, ppid, command }
  }
  // A browser process is recognized by its engine's main executable and the
  // session's profile. Chromium helpers carry --type=; WebKit's run as XPC
  // services under other executables, so only the main process matches.
  const isChromiumMain =
    command.includes('Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing') ||
    command.includes('Google Chrome.app/Contents/MacOS/Google Chrome')
  const browserEngine =
    isChromiumMain && !command.includes('--type=') ? 'chromium'
    : command.includes('Playwright.app/Contents/MacOS/Playwright') ? 'webkit'
    : null
  // Chromium's profile carries its channel (ud-shared-2-chrome-for-testing);
  // WebKit's carries the bare browser name (ud-shared-webkit-webkit).
  const profile = browserEngine && command.match(new RegExp(`ud-${escapeRegex(session)}-(chrome[\\w-]*|webkit)(?:[/\\s]|$)`))
  if (profile) {
    // The browser's --user-data-dir lives under .../daemon/<workspaceHash>/ud-…,
    // so the hash tells us which workspace daemon owns this browser — the reaper
    // uses it to spare the canonical pooled browser and kill only interlopers.
    const hm = command.match(/\/daemon\/([0-9a-f]{16})\/ud-/)
    // engine is what is actually running; a browser of the other engine in this
    // session is an interloper, never the session's canonical browser.
    return { kind: 'browser', pid, ppid, command, hash: hm ? hm[1] : null, engine: browserEngine, sessionEngine: engine }
  }
  // A forwarded verb's own `playwright-cli -s=<session> …` process. These are
  // normally short-lived, so the ones worth knowing about are the ORPHANS: a
  // ppid of 1 means the agent that launched it is gone and nothing will ever
  // read its output, but a wedged daemon leaves it blocked forever. That is the
  // leak the verb budgets above exist to bound, and `orphaned` is what lets the
  // expiry path sweep the strays without touching a live agent's in-flight verb.
  if (isNode && /(^|\/)playwright-cli(\s|$)/.test(command) &&
      new RegExp(`-s=${escapeRegex(session)}(?:\\s|$)`).test(command)) {
    return { kind: 'cli', pid, ppid, command, orphaned: ppid === 1 }
  }
  return null
}

function listSessionProcesses(session = SESSION) {
  return sessionProcessTable(session).procs
}

// The session's processes plus every process's parent, read from one `ps`.
// ok is false when ps failed or printed nothing, and no decision may kill on it.
// Each classified process carries its start time, the identity a kill rechecks.
function sessionProcessTable(session = SESSION) {
  const r = spawnSync('ps', ['-eo', 'pid,ppid,lstart,command'], { encoding: 'utf8' })
  return parseProcessTable(r.status === 0 ? r.stdout || '' : '', session)
}

const PS_LSTART = String.raw`\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4}`

export function parseProcessTable(out, session = SESSION) {
  const parentOf = new Map()
  const procs = []
  for (const line of out.split('\n')) {
    const m = line.match(new RegExp(String.raw`^\s*(\d+)\s+(\d+)\s+(${PS_LSTART})\s+(.*)$`))
    if (!m) continue
    parentOf.set(Number(m[1]), Number(m[2]))
    const proc = classifyPlaywrightProcessLine(`${m[1]} ${m[2]} ${m[4]}`, session)
    if (proc) procs.push({ ...proc, start: m[3].replace(/\s+/g, ' ') })
  }
  return { ok: parentOf.size > 0, procs, parentOf }
}

// The daemon that owns a browser. Chromium's main process is the daemon's
// child; Playwright launches WebKit through its pw_run.sh shell script, so the
// WebKit main process is the daemon's grandchild. Walk a few parents up.
export function browserDaemonPid(browser, daemonPids, parentOf, maxDepth = 3) {
  return browserDaemonAncestry(browser, daemonPids, parentOf, maxDepth).pid
}

// The walk behind browserDaemonPid, saying why it found no daemon. Only reaching
// launchd with no daemon on the chain means no daemon owns it; a missing parent
// row or running out of the depth bound is unresolved, and nothing may be killed.
export function browserDaemonAncestry(browser, daemonPids, parentOf, maxDepth = 3) {
  const chain = [browser.pid]
  let pid = browser.ppid
  for (let depth = 0; depth < maxDepth; depth++) {
    if (!pid || pid === 1) return { pid: null, chain, unresolved: null }
    chain.push(pid)
    if (daemonPids.has(pid)) return { pid, chain, unresolved: null }
    const parent = parentOf.get(pid)
    if (parent === undefined) return { pid: null, chain, unresolved: `no ps row for pid ${pid}` }
    pid = parent
  }
  // The owner may sit beyond the bound; that is not evidence there is none.
  return { pid: null, chain, unresolved: `no daemon within ${maxDepth} parents` }
}

/**
 * Which of a session's processes the alien reaper may kill. Fail-safe: a failed
 * or empty ps snapshot, or a canonical browser whose owning daemon cannot be
 * resolved, kills nothing, because killing then could take the live owner.
 * Returns { kill: [{ pid, command, start }], keep, refused, unconfirmed } where
 * refused names why nothing was killed and unconfirmed lists daemons whose only
 * sign of staleness is a missing browser.
 */
export function planAlienReap({ ok, procs, parentOf }, canonicalHash = CANONICAL_HASH) {
  if (!ok) return { kill: [], keep: null, refused: 'the ps snapshot failed or was empty' }
  const browsers = procs.filter(p => p.kind === 'browser')
  const daemons = procs.filter(p => p.kind === 'daemon')
  const keepBrowser = browsers.find(b => b.hash === canonicalHash && b.engine === b.sessionEngine) || null
  let keepDaemonPid = null
  if (keepBrowser) {
    const walk = browserDaemonAncestry(keepBrowser, new Set(daemons.map(d => d.pid)), parentOf)
    if (walk.unresolved) {
      return { kill: [], keep: keepBrowser, refused: `the canonical browser ${keepBrowser.pid}'s daemon is unresolved: ${walk.unresolved} (chain ${walk.chain.join(' <- ')})` }
    }
    keepDaemonPid = walk.pid
  }
  const target = p => ({ pid: p.pid, command: p.command, start: p.start })
  const kill = browsers.filter(b => !keepBrowser || b.pid !== keepBrowser.pid).map(target)
  // With an owner resolved, the other daemons are strays. With no canonical
  // browser at all, a daemon's staleness is only inferred from that absence; it
  // is killed only once something else corroborates it (staleDaemonVerdict).
  if (keepBrowser) kill.push(...daemons.filter(d => d.pid !== keepDaemonPid).map(target))
  return { kill, keep: keepBrowser, refused: null, unconfirmed: keepBrowser ? [] : daemons.map(target) }
}

/**
 * Whether the daemon listing corroborates that daemons found with no canonical
 * browser are stale. Only a successful, validated listing that shows the session
 * absent, or present and not open, does. A timeout, a failed run, output that is
 * not a listing, or a status this code does not know is an unknown state, and
 * nothing is killed automatically.
 *
 * read is { timedOut, status, stdout } from `playwright-cli list`.
 */
export function staleDaemonVerdict(read, session = SESSION) {
  if (read.timedOut) return { stale: false, wedged: true, reason: 'its daemon did not answer `playwright-cli list` within the verb budget' }
  if (read.status !== 0) return { stale: false, reason: `\`playwright-cli list\` exited ${read.status}` }
  const out = String(read.stdout || '')
  if (!/^### Browsers\s*$/m.test(out)) return { stale: false, reason: '`playwright-cli list` printed no browser listing' }
  const listing = parseSessionListing(out, session)
  if (!listing) {
    // Absent means no line under the header names the session at all. A line
    // that names it without parsing as an entry is a malformed listing.
    const below = out.slice(out.search(/^### Browsers\s*$/m)).split('\n').slice(1)
    const names = new RegExp(`(?:^|\\s)${escapeRegex(session)}(?::|\\s|$)`)
    if (below.some(line => names.test(line))) {
      return { stale: false, reason: `the daemon listing names "${session}" but not as a complete entry` }
    }
    return { stale: true, reason: 'the daemon listing has no such session' }
  }
  if (listing.status === 'open') return { stale: false, reason: `the daemon lists the session open (${listing.browserType || 'unknown browser'})` }
  if (listing.status === 'closed') return { stale: true, reason: 'the daemon lists the session closed' }
  return { stale: false, reason: `the daemon lists the session with status ${listing.status ? `"${listing.status}"` : 'missing'}` }
}

// A process's identity: its start time and command, or null when it is gone.
function processIdentity(pid) {
  const r = spawnSync('ps', ['-o', 'lstart=,command=', '-p', String(pid)], { encoding: 'utf8' })
  const line = (r.stdout || '').trim()
  if (r.status !== 0 || !line) return null
  const m = line.match(new RegExp(String.raw`^(${PS_LSTART})\s+(.*)$`))
  return m ? { start: m[1].replace(/\s+/g, ' '), command: m[2] } : { start: null, command: line }
}

// Whether a pid still is the process the plan saw in its snapshot: the same
// command and the same start time, read once immediately before the kill. A
// pid reused by a process with the same command has a different start time.
export function sameProcess(target, now) {
  return !!now && !!target.start && now.start === target.start && now.command === target.command
}

function killProcess(pid) {
  if (!pid || pid === process.pid) return
  spawnSync('kill', ['-9', String(pid)], { encoding: 'utf8' })
}

function reapSessionProcesses(session = SESSION) {
  const procs = listSessionProcesses(session)
  // Kill daemon first so it cannot respawn or reattach while browsers are dying.
  const daemons = procs.filter(p => p.kind === 'daemon')
  const browsers = procs.filter(p => p.kind === 'browser')
  for (const p of daemons) killProcess(p.pid)
  for (const p of browsers) killProcess(p.pid)
  // Return what was actually KILLED, not everything classified. `listSessionProcesses`
  // also reports `cli` processes, which this deliberately leaves alone — and the
  // caller prints this array's length as "killed N", so returning the classified
  // set would overcount by exactly the ones it spared.
  return [...daemons, ...browsers]
}

function enforceCanonicalSession() {
  if (managedPoolSessions().includes(SESSION) || ALLOW_ISOLATED_SESSION) return
  throw new Error(
    `refusing non-canonical playwright session "${SESSION}". ` +
    `Use the managed pool (${managedPoolSessions().join(', ')}), or set ` +
    `TLDA_PW_ALLOW_ISOLATED_SESSION=1 for an explicitly isolated test.`
  )
}

// Reap any daemon/browser for this session that is NOT the canonical one — a browser
// under a different workspace hash, or a daemon that doesn't parent the canonical
// browser. SURGICAL on purpose: the canonical pooled browser is left running, so
// its tabs never reset to about:blank. (The old version nuked ALL `shared`
// processes and reopened on any duplicate — that reopen is what produced the
// repeated about:blank reset across every agent.) With cwd pinned to PW_CWD every
// wrapper-spawned daemon is canonical, so this only cleans up interlopers started
// outside the wrapper or before the cwd pin. Returns true if anything was killed.
function reapAlienSessionProcesses() {
  const plan = planAlienReap(sessionProcessTable(SESSION))
  if (plan.refused) {
    console.error(`pw: not reaping "${SESSION}": ${plan.refused}`)
    return false
  }
  const targets = [...plan.kill]
  if (plan.unconfirmed.length) {
    const verdict = staleDaemonVerdict(runPlaywrightCli(['list']))
    const pids = plan.unconfirmed.map(d => d.pid).join(' ')
    if (verdict.stale) {
      console.error(`pw: reaping "${SESSION}" daemon(s) ${pids} with no browser: ${verdict.reason}`)
      targets.push(...plan.unconfirmed)
    } else if (verdict.wedged) {
      console.error(
        `pw: not reaping "${SESSION}" daemon(s) ${pids} with no browser: ${verdict.reason} ` +
        `(observed ${new Date().toISOString()}). If it is wedged, clear it on purpose: kill -9 ${pids}`
      )
    } else {
      console.error(`pw: not reaping "${SESSION}" daemon(s) ${pids} with no browser: ${verdict.reason}`)
    }
  }
  let killed = 0
  for (const target of targets) {
    // Recheck identity right before the kill: the pid may have exited and been
    // reused since the snapshot.
    if (!sameProcess(target, processIdentity(target.pid))) {
      console.error(`pw: not reaping pid ${target.pid}: it is no longer the process the snapshot saw`)
      continue
    }
    killProcess(target.pid); killed++
  }
  if (killed) {
    console.error(`pw: reaped ${killed} non-canonical "${SESSION}" process(es)${plan.keep ? ' (kept the canonical pooled browser)' : ''}`)
    spawnSync('sleep', ['0.3'])
  }
  return killed > 0
}

// A live canonical browser whose parent is the canonical daemon is sufficient
// evidence for the one decision ensureOpen has to make: do not launch another
// browser. Asking the daemon `list` before every verb duplicated the first RPC
// in selectMyTab, adding several silent seconds under load and turning a small
// cross-tab eval into a 40-60s command. A wedged live daemon is still caught by
// the following tab-list/verb budget; process liveness is deliberately NOT
// reported as browser health.
function canonicalSessionProcessesAreLive() {
  const { procs, parentOf } = sessionProcessTable(SESSION)
  const browsers = procs.filter(p => p.kind === 'browser')
  const daemons = new Set(procs.filter(p => p.kind === 'daemon').map(p => p.pid))
  return browsers.some(browser => browser.hash === CANONICAL_HASH && browser.engine === browser.sessionEngine && browserDaemonPid(browser, daemons, parentOf) !== null)
}

// ---- lock (short, per-verb) ----

function lockStatus(repoRoot) {
  const r = spawnSync('bash', [lockScript(repoRoot), 'status'], { encoding: 'utf8', env: lockEnv() })
  const out = (r.stdout || '').trim()
  if (!out || out === 'unlocked') return null
  // Status is "<holder> (acquired <N>s ago[, <pid info>])" — tolerate the
  // trailing pid clause pw-lock.sh now appends so the age still parses.
  const m = out.match(/^(.*) \(acquired (\d+)s ago(?:, ([^)]*))?\)$/)
  if (!m) return { holder: out, ageSecs: null }
  return { holder: m[1], ageSecs: parseInt(m[2], 10), pidInfo: m[3] || null }
}

function formatLockStatus(lk) {
  if (!lk) return 'unlocked'
  const age = Number.isInteger(lk.ageSecs) ? `${lk.ageSecs}s ago` : 'unknown age'
  return `${lk.holder} (${age}${lk.pidInfo ? `, ${lk.pidInfo}` : ''})`
}

export function tryLock(repoRoot, me, lockPath = lockFile()) {
  // Record THIS wrapper process as the liveness pid. A verb holds the lock only
  // for its own (short) lifetime, so while we run the pid is alive and other
  // agents queue; the instant this process exits or is killed, the pid is dead and
  // pw-lock.sh frees the lock immediately (liveness IS the heartbeat) — so a verb
  // whose wrapper was killed mid-flight no longer blocks the next agent for the
  // full stale window. That stuck-lock window is what made agents time out and
  // re-hibernate without ever getting the browser.
  //
  // pw-lock.sh exit 3 means the lock FILE is not writable (fence/permission) —
  // never contention. That detail rides along so callers report the real error
  // instead of guessing a holder, and so lockWithWait can fail fast on it.
  const r = spawnSync('bash', [lockScript(repoRoot), 'acquire', me, '--pid', String(process.pid)], { encoding: 'utf8', env: lockEnv(lockPath) })
  const detail = ((r.stderr || '') + (r.stdout || '')).trim() || null
  if (r.status === 0) return { ok: true, detail, filesystemError: null }
  if (r.status === 3) return { ok: false, detail, filesystemError: detail || `cannot write lock file ${lockPath}` }
  return { ok: false, detail, filesystemError: null }
}

function unlock(repoRoot, me) {
  spawnSync('bash', [lockScript(repoRoot), 'release', me], { encoding: 'utf8', env: lockEnv() })
}

// Acquire the short lock, waiting up to ~timeoutMs for another agent's verb to
// finish. Verbs queue instead of failing — the lock is held only for the
// duration of one (select-tab → verb) pair, so waits are brief.
//
// KNOWN, MEASURED, NOT FIXED HERE: "brief" no longer holds. On an idle Mini on
// 2026-08-13 a single `eval` took 20.4 s and `status` 12.2 s, so this 20 s
// budget is already shorter than one legitimate verb — meaning agents sharing a
// session can give up on each other's real work and report a false conflict.
// Left alone deliberately: raising it changes queueing behaviour for every
// agent, which is a separate change needing its own decision, not a drive-by in
// a leak fix. It is written down here so the next person measures instead of
// trusting the word "brief". This is also why the verb budgets above are NOT
// derived from this number.
export function lockWithWait(repoRoot, me, timeoutMs = 20000, lockPath = lockFile()) {
  const deadline = Date.now() + timeoutMs
  const first = tryLock(repoRoot, me, lockPath)
  if (first.ok) return { ok: true, detail: first.detail, filesystemError: null }
  if (first.filesystemError) return first // unwritable lock: retrying a fence denial as a queue only burns the budget
  let last = first
  while (Date.now() < deadline) {
    spawnSync('sleep', ['0.2'])
    last = tryLock(repoRoot, me, lockPath)
    if (last.ok) return { ok: true, detail: last.detail, filesystemError: null }
    if (last.filesystemError) return last
  }
  return last
}

// ---- session + tabs ----

// The browser-types `playwright-cli list` reports for each engine. A type not
// listed here leaves the engine unknown, and an unknown engine is never reused.
const LISTED_BROWSER_ENGINES = {
  chromium: 'chromium', chrome: 'chromium', 'chrome-for-testing': 'chromium', 'chromium-headless-shell': 'chromium',
  webkit: 'webkit',
}

// One session's entry in `playwright-cli list`: its status and the engine its
// browser-type names, or engine null when the type is missing or unknown.
export function parseSessionListing(out, session) {
  const block = String(out || '').match(new RegExp(`^- ${escapeRegex(session)}:\\s*\\n((?:[ \\t]+- .*\\n?)*)`, 'm'))
  if (!block) return null
  const status = block[1].match(/- status: (\w+)/)?.[1] || null
  const browserType = block[1].match(/- browser-type: (\S+)/)?.[1] || null
  const engine = (browserType && LISTED_BROWSER_ENGINES[browserType]) || null
  return { status, browserType, engine }
}

// TRI-STATE, and the third state is the point: true = open, false = not open,
// null = COULD NOT TELL because the probe itself timed out.
//
// Collapsing null into false is how a timeout becomes a lie. `ensureOpen` reads
// false as "no browser, launch one" and would start a SECOND browser on top of a
// live one whose daemon merely went quiet; `status` would print the confident
// words "browser: down" on no evidence at all. Both are worse than the wedge.
//
// null is deliberately FALSY so the recovery paths keep working untouched: reap
// skips the graceful `close` it can't deliver anyway and goes straight to killing
// the processes, which is exactly right when the daemon is not answering.
function sessionOpen() {
  const listed = sessionListing()
  return listed === null ? null : listed?.status === 'open'
}

// The daemon's listing of this session: undefined when it has none, null when
// the probe timed out.
function sessionListing() {
  const result = runPlaywrightCli(['list'])
  if (result.timedOut) return null
  return parseSessionListing(result.stdout, SESSION) || undefined
}

// Locate the playwright-cli implementation that owns tab-select. Older
// playwright-cli installs shipped a separate mcp/browser/context.js; the current
// @playwright/cli package bundles that code into playwright-core/lib/coreBundle.js.
function playwrightPatchTargets() {
  const real = playwrightCliRealPath()
  if (!real) return []
  // pnpm's .bin entry is a shell shim, not a symlink into the CLI package.
  // Resolve from that install, then use Node's own dependency resolution so
  // the patch reaches the same playwright-core the CLI actually imports.
  let cliRequire
  try {
    const entry = dirname(real).endsWith('/.bin')
      ? createRequire(real).resolve('@playwright/cli/playwright-cli.js')
      : real
    cliRequire = createRequire(entry)
  } catch { return [] }
  const installed = (name, path) => {
    try { return join(dirname(cliRequire.resolve(`${name}/package.json`)), ...path) }
    catch { return null }
  }
  return [
    {
      path: installed('playwright', ['lib', 'mcp', 'browser', 'context.js']),
      regexes: [/^([ \t]*)await tab\.page\.bringToFront\(\);?[ \t]*$/m],
    },
    {
      path: installed('playwright-core', ['lib', 'coreBundle.js']),
      regexes: [
        /([ \t]*)await tab2\.page\.bringToFront\(\);/m,
        /([ \t]*)await tab\.page\.bringToFront\(\);/m,
      ],
    },
  ].filter(t => t.path && existsSync(t.path))
}

// tab-select calls `await tab.page.bringToFront()`, which on headed Chromium
// raises the OS window to the foreground — yanking the browser over Skip every
// time any agent runs a verb. Selecting a page does NOT need it (Playwright
// routes input/screenshots by page object, and each agent's page is the active
// tab of its own window so it renders regardless). Strip that one line. This
// self-heals on every launch so a `brew upgrade` can't silently bring the
// front-raising back. Returns true if the daemon will load a no-raise tab-select.
function ensureNoRaisePatch() {
  const targets = playwrightPatchTargets()
  if (!targets.length) {
    console.error('pw: WARN could not locate playwright-cli tab-select implementation — windows may still raise to front')
    return false
  }
  for (const target of targets) {
    let src
    try { src = readFileSync(target.path, 'utf8') } catch (e) { console.error(`pw: WARN cannot read ${target.path}: ${e.message}`); continue }
    for (const re of target.regexes) {
      if (!re.test(src)) continue
      try {
        writeFileSync(target.path, src.replace(re, '$1/* tlda: bringToFront removed so an agent window never raises over Skip */'))
      } catch (e) { console.error(`pw: WARN cannot patch ${target.path} (${e.message}) — windows may still raise`); return false }
      console.error(`pw: patched tab-select to not raise the window (${target.path})`)
      return true
    }
    return true // already patched / line gone
  }
  console.error('pw: WARN could not find tab-select bringToFront call — windows may still raise to front')
  return false
}

// The session's Chrome profile dir, parsed from `playwright-cli list`.
function sessionUserDataDir() {
  const out = runPlaywrightCli(['list']).stdout || ''
  const m = out.match(new RegExp(`- ${SESSION}:[\\s\\S]*?- user-data-dir:\\s*(\\S+)`, 'm'))
  return m ? m[1] : null
}

// A SIGKILLed Chrome never writes a clean exit, so its profile keeps
// `profile.exit_type: Crashed` and every relaunch replays the "browser
// crashed, restore?" bubble over Skip. The kill paths that do this are routine:
// voice's kill-playwright/restart-chrome endpoints (unified-server.mjs),
// the voice-reset URL handler (bin/tlda-url-handler.applescript), and reap
// below. Clearing the flag while no browser holds the profile means the next
// launch reads a clean exit and stays bubble-free. Safe to call on a live
// profile too — Chrome rewrites Preferences on quit, and a missed clear just
// means the bubble, not data loss.
// Exported for tests; takes an explicit dir + logger so it stays pure.
export function clearCrashFlag(userDataDir, { warn = () => {} } = {}) {
  if (!userDataDir) return false
  const prefsPath = join(userDataDir, 'Default', 'Preferences')
  let raw
  try {
    raw = readFileSync(prefsPath, 'utf8')
  } catch {
    return false // no Preferences yet (never launched) — nothing to clear
  }
  let prefs
  try {
    prefs = JSON.parse(raw)
  } catch (e) {
    warn(`pw: WARN could not parse ${prefsPath}: ${e.message}`)
    return false
  }
  if (!prefs || typeof prefs !== 'object') return false
  const profile = prefs.profile
  if (!profile || typeof profile !== 'object') return false
  if (profile.exit_type !== 'Crashed' && profile.exited_cleanly !== false) return false
  profile.exit_type = 'Normal'
  profile.exited_cleanly = true
  try {
    writeFileSync(prefsPath, JSON.stringify(prefs))
  } catch (e) {
    warn(`pw: WARN could not write ${prefsPath}: ${e.message}`)
    return false
  }
  return true
}

// The session's profile dir without asking the daemon: the daemon names it
// ud-<session>-chrome under its workspace-hash dir, and CANONICAL_HASH is that
// hash (sha1 of the canonical workspace). The daemon may be dead (exactly when
// the crash flag needs clearing) while a zombie browser still holds the
// profile — so by default this refuses to answer when a ud-<session>-chrome
// process is alive, and the caller falls back to the daemon's own `list`.
// recoverStaleSharedBrowser passes clobberLive because it just killed that
// zombie and owns the profile.
export function sessionUserDataDirDeterministic(session = SESSION, { clobberLive = false } = {}) {
  if (!clobberLive) {
    try {
      const ps = spawnSync('pgrep', ['-f', profileDirName(session)], { encoding: 'utf8' })
      if (ps.status === 0 && (ps.stdout || '').trim()) return null
    } catch { /* pgrep unavailable — fall through to the path check */ }
  }
  const hash = createHash('sha1').update(PW_CWD).digest('hex').slice(0, 16)
  const dir = join(homedir(), 'Library', 'Caches', 'ms-playwright', 'daemon', hash, profileDirName(session))
  return existsSync(dir) ? dir : null
}

// Recover from the stuck state that blocks EVERY launch: a zombie shared Chrome
// (its daemon dead, so the session reads "closed") is still alive holding the
// profile's SingletonLock, so a fresh `open` can't take the profile and fails.
// Only called after sessionOpen()===false AND `open` already failed — i.e. no
// live daemon owns this session, so any surviving ud-<session>-chrome is an
// orphan that's safe to kill. Kills it and clears the stale singleton locks.
function recoverStaleSharedBrowser() {
  const udir = profileDirName(SESSION)
  const dir = sessionUserDataDir() || sessionUserDataDirDeterministic(SESSION, { clobberLive: true })
  console.error(`pw: launch failed — clearing orphaned "${udir}" (zombie holding the profile lock)`)
  spawnSync('pkill', ['-9', '-f', udir], { encoding: 'utf8' })
  if (dir) {
    for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      try { rmSync(join(dir, f), { force: true }) } catch (e) { console.error(`pw: WARN could not clear ${f}: ${e.message}`) }
    }
    if (clearCrashFlag(dir, { warn: (m) => console.error(m) })) {
      console.error(`pw: cleared crash flag in "${udir}" so the relaunch skips the restore bubble`)
    }
  }
  spawnSync('sleep', ['0.5'])
}

// Open the assigned pooled browser if it isn't already up (lazy pop-up). Patch the
// daemon's tab-select before launch so the freshly-loaded code never raises.
// If the launch fails on a closed session, it's almost always a zombie Chrome
// holding the profile lock — recover and retry once before giving up.
// The repo's playwright-cli config carries the flags the pooled browser needs
// (--no-sandbox/--disable-gpu plus --ignore-certificate-errors + ignoreHTTPSErrors
// for the mkcert cert — Chromium has its own cert store and ignores the macOS
// keychain, so without this every https://localhost goto lands on chrome-error://).
// `open` only reads --config at launch, so it must be passed on every (re)open or
// a fresh `acquire` silently drops the flags.
// The config lives with the canonical WORKSPACE, not the code root: an installed
// `tlda-dev` resolves repoRoot to its package dir (no .playwright/ there), which
// used to drop --config silently and Chromium died in sandbox init. Workspace
// first, then a walk up from cwd (agents run from subdirs), then the code root.
export function poolBrowserConfigPath(repoRoot, { workspace = PW_CWD, cwd = process.cwd() } = {}) {
  const seen = new Set()
  const candidates = []
  if (workspace) candidates.push(workspace)
  if (cwd) {
    let dir = cwd
    for (let i = 0; i < 32 && dir && !seen.has(dir); i++) {
      candidates.push(dir)
      seen.add(dir)
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  if (repoRoot) candidates.push(repoRoot)
  for (const root of candidates) {
    const cfg = join(root, '.playwright', 'cli.config.json')
    if (existsSync(cfg)) return cfg
  }
  return null
}
// Finding a config only works where somebody already put one, and `.playwright/`
// is gitignored, so no tree is guaranteed to have it. When no candidate root
// does, write one from the tracked options in pw-browser-config.mjs rather than
// launching bare. An existing config is found above and never touched.
export function openArgs(repoRoot, opts = {}) {
  const browser = opts.browser || PW_BROWSER
  const args = ['open', '--browser', browser, '--headed', '--persistent']
  const warn = opts.warn || ((m) => console.error(m))
  const workspace = opts.workspace === undefined ? PW_CWD : opts.workspace
  // WebKit refuses Chromium's launch args, so it gets its own config file.
  const cfg = browser === 'webkit'
    ? materializeWebkitBrowserConfig(workspace || repoRoot, { warn })
    : poolBrowserConfigPath(repoRoot, opts)
      || materializePoolBrowserConfig(workspace || repoRoot, { repoRoot, warn })
  if (cfg) args.push('--config', cfg)
  else {
    warn(
      `pw: WARN no .playwright/cli.config.json under workspace, cwd, or code root ` +
      `and none could be written — launching WITHOUT ` +
      `--no-sandbox/--disable-gpu/--ignore-certificate-errors`
    )
  }
  return args
}

function ensureOpen(repoRoot) {
  // The wrapper has already reaped non-canonical processes. If the canonical
  // daemon/browser pair is alive, the safe action is to reuse it and let the
  // requested tab-list/verb establish responsiveness. This avoids a redundant
  // daemon RPC without weakening the duplicate-browser guard.
  if (canonicalSessionProcessesAreLive()) { renewSessionLease(); return false }
  const listed = sessionListing()
  const open = listed === null ? null : listed?.status === 'open'
  // Reuse only a browser of this session's engine. The process check above
  // already refuses a wrong-engine browser; this is the daemon's own account.
  if (open && listed.engine !== engineForSession(SESSION)) {
    const found = listed.browserType ? `its open browser is ${listed.browserType}${listed.engine ? '' : ', which is no engine pw knows'}` : 'the daemon lists its open browser with no browser-type'
    throw new Error(`session "${SESSION}" runs ${engineForSession(SESSION)}, but ${found}; refusing to reuse it. \`tlda-dev pw reap\` closes it`)
  }
  if (open) { renewSessionLease(); return false }
  // Undetermined is NOT "closed". Launching here on a timed-out probe is how one
  // wedged daemon becomes two browsers on a box already short of memory — the
  // same shape as the leak this file's budgets exist to stop. Refuse, loudly, and
  // point at the verb that actually recovers a wedged session.
  if (open === null) {
    throw new Error(
      `cannot tell whether the pooled browser for session "${SESSION}" is up — the daemon did not answer in time. ` +
      'Refusing to open a second browser on top of a possibly-live one. ' +
      'Run `tlda-dev pw reap` to clear the wedged session, then retry.'
    )
  }
  assertCanCreateBrowserLoad({ action: `open pooled browser for session "${SESSION}"` })
  // If the playwright-cli binary can't even be resolved, `open` will "fail" for a
  // reason that has nothing to do with a zombie profile lock — and the recover
  // path below would then pkill the LIVE pooled browser out from under everyone
  // (observed: running the wrapper from a worktree with no node_modules). Fail
  // clean instead of destructively reaping a browser we simply can't talk to.
  if (!playwrightCliRealPath()) {
    throw new Error(
      'cannot resolve the playwright-cli binary (no node_modules/.bin/playwright-cli and none on PATH) — ' +
      'run tlda-dev pw from a checkout with deps installed, or set PLAYWRIGHT_CLI_BIN. ' +
      'Not touching the pooled browser.'
    )
  }
  ensureNoRaisePatch()
  // The common no-bubble path: last shutdown was a SIGKILL (voice kill,
  // url-handler reset, reap), so the profile still says Crashed. Clear it
  // before launch — but ONLY when the daemon is reachable (sessionOpen() ran
  // clean above AND `list` still yields a user-data-dir). `list` prints the
  // dir for closed sessions too, so a null here means the daemon is wedged —
  // and rewriting Preferences blind then risks clobbering a live browser's
  // file. recoverStaleSharedBrowser below clears the flag on its own path,
  // after it has killed the zombie holding the profile.
  const preDir = sessionUserDataDir() || sessionUserDataDirDeterministic(SESSION, { clobberLive: false })
  if (preDir) clearCrashFlag(preDir, { warn: (m) => console.error(m) })
  if (pw(openArgs(repoRoot), { stdio: 'inherit' }).status === 0) { renewSessionLease(); return true }
  recoverStaleSharedBrowser()
  if (pw(openArgs(repoRoot), { stdio: 'inherit' }).status !== 0) {
    throw new Error('failed to open pooled browser (even after clearing a stale profile lock)')
  }
  renewSessionLease()
  return true
}

// A parked, claimable window: about:blank with no agent marker in its title.
// `release` (and the daemon reaper) park a window by navigating it here, which
// both tears down its TLDraw page (reclaiming ~all of its memory) and clears
// the marker — returning it to the pool for the next agent to reuse.
function freeParkedWindow(tabs) {
  return tabs.find(t => /^about:blank/i.test(t.url || '') && !/pwtab=/.test(t.title || ''))
}

function isFreeParkedWindow(t) {
  return /^about:blank/i.test(t.url || '') && !/pwtab=/.test(t.title || '')
}

function tabMarkerKey(t) {
  const titleMatch = String(t.title || '').match(/pwtab=([^&\s]+)/)
  if (titleMatch) return titleMatch[1]
  try {
    const u = new URL(t.url)
    return u.searchParams.get('pwtab') || u.searchParams.get('name') || null
  } catch {
    return null
  }
}

function tabReclaimReason(tab, touches, { now = Date.now(), maxIdleMs = PW_STALE_TAB_MS, aggressive = false } = {}) {
  if (isMine(tab) || isFreeParkedWindow(tab)) return null
  const key = tabMarkerKey(tab)
  if (key) {
    const touch = touches.get(key)
    const age = touch?.ts ? now - touch.ts : Infinity
    if (!touch) return `no touch record for ${key}`
    if (age > maxIdleMs) return `idle ${Math.round(age / 60000)}m for ${key}`
  }
  if (aggressive && /^chrome-error:\/\//i.test(tab.url || '')) return 'chrome-error tab under pressure'
  return null
}

// `tabs` comes from the caller, which has already established the session is up
// — sweep checked sessionOpen() one line earlier, and selectMyTab holds a
// non-empty stableTabs() list, which is itself proof. Re-deriving either here
// cost two more `playwright-cli` invocations, and on the Mini one invocation is
// ~6-8s of process startup: that duplication alone put `pw sweep` over the dev
// bot's budget, so the bot SIGTERMed a sweep that was working and the pool was
// never reclaimed. If the session drops in between, listTabs() is empty and the
// loop does nothing — the same result the removed guard produced.
function reclaimTabs(tabs, { maxIdleMs = PW_STALE_TAB_MS, aggressive = false } = {}) {
  const touches = readTouchRecords()
  const reclaimed = []
  for (const tab of tabs) {
    const reason = tabReclaimReason(tab, touches, { maxIdleMs, aggressive })
    if (!reason) continue
    const key = tabMarkerKey(tab)
    // Clear the record only once the park has actually happened. Clearing it
    // regardless is what turned a transient failure into a permanent one: the
    // tab kept its URL, lost its record, and so matched the recordless branch on
    // every later sweep, with no age grace, forever. A park that did not happen
    // leaves the record alone, so the tab keeps its ordinary idle clock.
    const selected = pw(['tab-select', String(tab.index)], { stdio: 'ignore' })
    const parked = selected.status === 0 ? pw(['goto', 'about:blank'], { stdio: 'ignore' }) : selected
    if (parked.status !== 0) {
      console.error(`pw: could not park tab #${tab.index}${key ? ` (${key})` : ''} — leaving it and its touch record intact`)
      continue
    }
    clearTouchKey(key)
    reclaimed.push({ index: tab.index, key, reason })
  }
  return reclaimed
}

// Claim the daemon's CURRENT page as mine by stamping the marker into its title
// (same-origin about:blank → settable). Lets isMine find it before first goto.
//
// Stamping the touch record HERE is what makes `tabReclaimReason`'s
// "no touch record" branch sound. That branch reclaims without consulting the
// clock, so it is only correct if a marked tab always has a record — otherwise
// it fires on a live agent, and it did: app-chief3's tab was parked to
// about:blank while they were awake and using it. The claim and the record are
// the same event, so they are written in the same place.
function claimCurrentWindow() {
  const result = pw(['eval', `() => { document.title = 'pwtab=${myTabKey()}'; window.name = '${tabStamp(myTabKey(), myTabNonce())}'; return 'PWCLAIM_OK'; }`])
  if (result.status !== 0 || !/^### Result[ \t]*\r?\n"PWCLAIM_OK"(?=\r?\n|$)/m.test(result.stdout || '')) return false
  touchMine()
  return true
}

// Parse `tab-list` → [{ index, current, title, url }]. Format per line:
//   - 0: [title](https://…)
//   - 1: (current) [title](about:blank)
function listTabs() {
  const out = pw(['tab-list']).stdout || ''
  const tabs = []
  for (const line of out.split('\n')) {
    const m = line.match(/^- (\d+):\s*(\(current\)\s*)?\[([^\]]*)\]\(([^)]*)\)/)
    if (m) tabs.push({ index: parseInt(m[1], 10), current: !!m[2], title: m[3], url: m[4] })
  }
  return tabs
}

// A tab is mine if my marker is in its URL (after a real goto, which stamps
// pwtab=) OR in its title (a brand-new about:blank window whose title we set to
// the marker before the agent's first goto).
function isMine(t) {
  const marker = myMarker()
  return tabMarkerKey(t) === myTabKey() || (!!t.url && t.url.includes(marker)) || (!!t.title && t.title.includes(marker))
}

// Which tab is key's, by live marker only. The marker is stamped into the
// title and the goto URL, and BOTH are page-controlled: an app that sets
// document.title or redirects without preserving unknown query parameters
// (the fleet app does both) erases it on the first navigation. What finds
// the tab after that is NOT its URL — a URL is not ownership, and matching
// one claimed another agent's tab that happened to sit at the recorded
// address. It is the durable identity in the touch record: probeCandidate
// names the one tab selectMyTab may probe, and the probe reads that tab's
// window.name stamp back and matches it against the recorded nonce.
export function resolveMyTab(tabs, { key } = {}) {
  const marker = `pwtab=${key}`
  return tabs.find(t => tabMarkerKey(t) === key)
    || tabs.find(t => !!t.url && t.url.includes(marker))
    || tabs.find(t => !!t.title && t.title.includes(marker))
}

// The single tab a nonce probe may examine: the tab at my recorded index,
// and only while it does not declare another owner. A tab carrying someone
// else's marker is never probed and never claimed, whatever its URL or
// index; a free parked window is pool stock, claimed through the pool path
// instead. The candidate is a place to LOOK, not a claim — selectMyTab
// accepts it only when its window.name carries my stamp.
export function probeCandidate(tabs, { key, lastIndex = null } = {}) {
  if (!Number.isInteger(lastIndex)) return undefined
  const candidate = tabs.find(t => t.index === lastIndex)
  if (!candidate || isFreeParkedWindow(candidate)) return undefined
  const owner = tabMarkerKey(candidate)
  if (owner && owner !== key) return undefined
  return candidate
}

function findMyTab(tabs) {
  return resolveMyTab(tabs, { key: myTabKey() })
}

// `tab-list` can come back EMPTY during the intermittent snapshot hang even
// though tabs exist. selectMyTab must never read that transient empty as "no
// tab of mine — spawn one" (that's how an about:blank stray is born). Returns a
// non-empty list when the session is up; returns [] only when the session is
// genuinely DOWN (crashed context → caller re-opens, don't retry) or the daemon
// stays wedged past the retry budget (→ caller fails clean, never spawns).
// Bounded retries so the wrapper never piles onto a wedged daemon.
function stableTabs(retries = 5) {
  for (let i = 0; i < retries; i++) {
    const tabs = listTabs()
    if (tabs.length > 0) return tabs
    if (!sessionOpen()) return [] // genuinely down — re-open path, not retry
    spawnSync('sleep', ['0.2'])
  }
  return [] // session up but tab-list stayed empty — wedged; fail clean
}

// Decides what a release may truthfully report when no owned tab is found.
// NEVER reports absence on an unreadable list: an empty list with the browser
// up (or in an unknown state) is a read failure that exits nonzero, not proof
// of no tab. Only a readable non-empty list without a match, or a browser
// confirmed down, may report nothing-to-park with exit 0.
// What `release` asks the page, and how its answer is said. The page's hook is
// defined only on a `pw=1` app page (src/pills/FleetIconPill.tsx).
export const RELEASE_FLEET_SHAPES_EVAL = 'async () => JSON.stringify(window.__tldaReleaseFleetShapes ? await window.__tldaReleaseFleetShapes() : { missing: true })'

export function fleetShapeReleaseLine(evalStdout) {
  let result = null
  for (const line of String(evalStdout).split('\n')) {
    const text = line.trim()
    if (!text.startsWith('"')) continue
    try { result = JSON.parse(JSON.parse(text)); break } catch { /* not the result line */ }
  }
  if (!result) return `fleet shapes: the page gave no answer to the release check (${JSON.stringify(String(evalStdout).trim().slice(0, 160))})`
  if (result.missing) return 'fleet shapes: none removed: this page has no release hook (not a pw=1 app page, or a build before it)'
  const where = `${result.userId} on ${result.project || 'no project'}`
  if (!result.removed) return `fleet shapes: ${where} owned none`
  if (!result.unconfirmed?.length) return `fleet shapes: removed ${result.removed} owned by ${where}; the server confirmed all ${result.removed} gone`
  return `fleet shapes: removed ${result.removed} owned by ${where}, but after 15 s the server still had ${result.unconfirmed.length}: ${result.unconfirmed.join(', ')}`
}

export function releaseMissVerdict({ found, tabCount, sessionState, session }) {
  if (found) return null // caller parks; no verdict needed
  if (tabCount > 0) return { text: 'no window of mine to park', error: false, exit: 0 }
  if (sessionState === false) return { text: `browser for session "${session}" went down; nothing to park`, error: false, exit: 0 }
  const state = sessionState === true ? 'is up' : 'state unknown'
  return { text: `could not read tabs for session "${session}" though the browser ${state} (empty tab-list after exhausted read) — refusing to report an absence; try again`, error: true, exit: 1 }
}

// Find this agent's page, creating its own TAB if absent, make it the daemon's
// current page, and CONFIRM the switch before returning. Confirmation matters
// because `tab-select` runs in its own playwright-cli process and can lag the
// next process's verb — without the check, a verb could execute against
// whatever page was previously current (observed: a screenshot landing on a
// stray blank tab). Returns the confirmed index, or null if unresolved (the
// caller must NOT forward on null — see the forwarded-verb path).
// Verify the marker-erased tab at my recorded index is still mine, and
// return it confirmed-current, or null. Select and CONFIRM by index first,
// then read the stamp: eval runs against the current tab, so probing before
// the selection lands could read some other tab's window.name. A stamp read
// from the confirmed candidate, matched against the nonce only my record
// holds, is the only acceptance. Shared by selectMyTab (before claiming a
// fresh tab) and release (before reporting nothing to park): a page that
// erased the stamp makes the probe miss, never lets another tab be taken
// for mine.
function probeMyTab(tabs) {
  const touch = readMyTouch()
  const candidate = probeCandidate(tabs, { key: myTabKey(), lastIndex: touch?.lastIndex ?? null })
  if (!candidate || !touch?.tabNonce) return null
  let confirmed = candidate.current ? candidate : null
  for (let i = 0; i < 8 && !confirmed; i++) {
    pw(['tab-select', String(candidate.index)], { stdio: 'ignore' })
    spawnSync('sleep', ['0.15'])
    const now = listTabs().find(t => t.index === candidate.index)
    if (now?.current) confirmed = now
  }
  if (!confirmed) return null
  const out = pw(['eval', '() => window.name']).stdout || ''
  return isMyStamp(out, myTabKey(), touch.tabNonce) ? confirmed : null
}

function selectMyTab() {
  touchMine() // refresh idle clock — every verb runs through here
  let tabs = stableTabs()
  let mine = findMyTab(tabs)
  if (!mine) {
    // Never spawn off an empty list. stableTabs() returns [] only when the
    // session is genuinely down (crashed context — caller re-opens) or the
    // daemon stayed wedged past its budget. Reading that as "pool exhausted" is
    // exactly what spawned the stray. Fail clean; the agent retries when idle.
    if (tabs.length === 0) return null
    // Before claiming anything: my tab may be present with its marker erased
    // by navigation (title and URL query are both page-controlled).
    mine = probeMyTab(tabs)
    if (!mine) {
      let free = freeParkedWindow(tabs)
      if (!free) {
        const pressure = memoryPressure()
        const atLimit = tabs.length >= PW_MAX_TABS_PER_SESSION
        const underPressure = Number.isFinite(pressure) && pressure >= PW_BLOCK_OPEN_PRESSURE
        if (atLimit || underPressure) {
          const reclaimed = reclaimTabs(tabs, { aggressive: underPressure })
          if (reclaimed.length) {
            console.error(`pw: reclaimed ${reclaimed.length} stale/error tab(s) before creating new browser load`)
            tabs = stableTabs()
            free = freeParkedWindow(tabs)
          }
        }
      }
      if (free) {
        // Reuse a parked window from the pool — no window.open, so NO raise. This
        // is the common path once the fleet has warmed up: agents recycle windows
        // freed by agents that finished or were reaped.
        pw(['tab-select', String(free.index)], { stdio: 'ignore' })
        if (!claimCurrentWindow()) return null
      } else {
        // Pool exhausted — open a fresh TAB. `tab-new` can't be popup-blocked the
        // way window.open was; it becomes the current tab, so stamp my marker into
        // its title exactly as the parked-window-reuse path above does. The confirm
        // loop below re-selects by marker if tab-new's focus lagged.
        assertCanCreateBrowserLoad({ tabCount: tabs.length, action: `create another tab in session "${SESSION}"` })
        pw(['tab-new'], { stdio: 'ignore' })
        if (!claimCurrentWindow()) return null
      }
      mine = findMyTab(listTabs())
    }
  }
  if (!mine) return null
  // stableTabs already told us which tab is current. Re-listing immediately
  // made every command pay for a second identical daemon round trip.
  if (mine.current) { touchMine({ lastIndex: mine.index }); renewTabLease(mine.index); return mine.index }
  pw(['tab-select', String(mine.index)], { stdio: 'ignore' })
  spawnSync('sleep', ['0.15'])
  for (let i = 0; i < 8; i++) {
    const cur = findMyTab(listTabs())
    if (!cur) return null
    if (cur.current) { touchMine({ lastIndex: cur.index }); renewTabLease(cur.index); return cur.index } // confirmed: my page is the current one
    pw(['tab-select', String(cur.index)], { stdio: 'ignore' })
    spawnSync('sleep', ['0.15'])
  }
  // An unconfirmed selection cannot authorize a verb on the current tab.
  return null
}

// ---- verb rewriting ----

// After a goto, the navigation may have erased the marker (a redirect
// dropping the query, the app setting its own title). My tab is still the
// current one under the lock, so record its index and stamp window.name
// with this claim's nonce — window.name survives later same-tab navigation
// (though a page may overwrite it), and that index+nonce pair is what the
// selectMyTab probe verifies on the next verb.
function restampAfterGoto() {
  const landed = listTabs().find(t => t.current)
  if (!landed) {
    console.error(`pw: navigation completed on session "${SESSION}", but its current tab could not be read; tab ownership was not confirmed`)
    return 1
  }
  touchMine({ lastIndex: landed.index })
  const result = pw(['eval', `() => { window.name = '${tabStamp(myTabKey(), myTabNonce())}'; return 'PWNAME_OK'; }`])
  if (result.status === 0 && /^### Result[ \t]*\r?\n"PWNAME_OK"(?=\r?\n|$)/m.test(result.stdout || '')) return 0
  if (result.stderr) process.stderr.write(result.stderr)
  console.error(`pw: navigation completed on session "${SESSION}" tab #${landed.index}, but the tab-identity acknowledgement did not arrive at ${new Date().toISOString()}; its browser-side outcome is unconfirmed${result.stdout?.trim() ? `: ${result.stdout.trim()}` : ''}`)
  return result.status || 1
}

// Keep my tab markable: inject pwtab=<key> (and pw=1) into http(s) goto URLs so
// the tab stays identifiable after the agent navigates. Non-http URLs untouched.
function rewriteGoto(rest) {
  const i = rest.findIndex(a => /^https?:\/\//i.test(a))
  if (i === -1 || !URL.canParse(rest[i])) return rest // malformed URL → forward as-is
  const out = [...rest]
  const u = new URL(out[i])
  if (!u.searchParams.has('pwtab')) u.searchParams.set('pwtab', myTabKey())
  if (!u.searchParams.has('pw')) u.searchParams.set('pw', '1')
  const actor = myFleetAgentActor()
  if (actor && !u.searchParams.has('pwAgent')) u.searchParams.set('pwAgent', actor)
  out[i] = u.toString()
  return out
}

export function pwSetupUrl(args, serverUrl = getServerUrl(), env = process.env) {
  let project = null
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--project' && args[i + 1]) {
      project = args[++i]
      continue
    }
    throw new Error(`setup: unknown or incomplete argument "${args[i]}"`)
  }
  if (!project) throw new Error('setup: --project NAME is required; choose a project Skip is not using')
  const url = new URL(serverUrl)
  url.searchParams.set('project', project)
  url.searchParams.set('pw', '1')
  url.searchParams.set('name', myTabKey())
  const actor = myFleetAgentActor(env)
  if (actor) url.searchParams.set('pwAgent', actor)
  return url.toString()
}

// Screenshot guard: a filename with no image extension reads back as raw bytes
// (the exact footgun that wasted a session). Force a .png. Also absolutize a
// relative path against the AGENT's cwd — playwright-cli now runs with cwd pinned
// to the canonical workspace (PW_CWD), so a bare `foo.png` would otherwise be
// written into the main checkout instead of where the agent expects it.
function resolveArtifactFilename(rest, { image = false } = {}) {
  const out = [...rest]
  const i = out.findIndex(a => a === '--filename' || a === '-f')
  let resolved = null
  if (i !== -1 && out[i + 1]) {
    let f = out[i + 1]
    if (image && !IMG_EXT.test(f)) f = f.replace(/\.[^./]*$/, '') + '.png'
    if (!isAbsolute(f)) f = resolve(AGENT_CWD, f)
    out[i + 1] = f
    resolved = f
  }
  return { args: out, resolved }
}

function rewriteScreenshot(rest) {
  return resolveArtifactFilename(rest, { image: true })
}

function rewriteSnapshot(rest) {
  return resolveArtifactFilename(rest)
}

// `mousewheel <dx> <dy>` takes two numeric positionals and no options, but
// playwright-cli's argv parser reads a negative delta as clustered short
// flags (`-250` → "Unknown options: --0, --2, --5") and sends nothing.
// Terminate option parsing with `--` before the first negative delta, the
// same spelling `pw mousewheel -- -250 0` already needed by hand.
export function rewriteMousewheel(rest) {
  if (rest.includes('--')) return rest
  const i = rest.findIndex(a => /^-\d+(\.\d+)?$/.test(a))
  if (i === -1) return rest
  return [...rest.slice(0, i), '--', ...rest.slice(i)]
}

function parseConsoleArgs(rest) {
  let level = null
  let clear = false
  let lines = null
  const pass = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--clear') {
      clear = true
      continue
    }
    if (a === '--lines') {
      const n = Number(rest[i + 1])
      if (!Number.isInteger(n) || n < 1) return { error: 'console --lines requires a positive integer' }
      lines = n
      i++
      continue
    }
    if (a.startsWith('--lines=')) {
      const n = Number(a.slice('--lines='.length))
      if (!Number.isInteger(n) || n < 1) return { error: 'console --lines requires a positive integer' }
      lines = n
      continue
    }
    if (!level && CONSOLE_LEVELS.has(a)) {
      level = a
      pass.push(a)
      continue
    }
    return { error: `unexpected console argument: ${a}` }
  }
  if (clear) pass.push('--clear')
  return { pass, lines }
}

// Wait until the TLDraw editor has mounted, so a screenshot can't come back
// blank just because the page hadn't painted yet.
function waitForRender(maxMs = 8000) {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    const out = pw(['eval', '() => !!window.__tldraw_editor__']).stdout || ''
    if (/true/.test(out)) return true
    spawnSync('sleep', ['0.3'])
  }
  return false
}

// Forward every verb with the exit code its tool result deserves.
//
// playwright-cli reports a command that threw as an `### Error` section in its
// tool result and EXITS 0 -- measured 2026-09-12 on a live tab: a function
// returning a value printed `### Result` and exited 0, and one throwing printed
// `### Error` with the stack and also exited 0. So every walk script in this
// repo was writing `throw new Error('RED: ...')` as its assertion and getting a
// pass, which makes a green run evidence of nothing.
//
// The earlier eval-only check left run-code, goto and other verbs reporting
// success for the same failure. All forwarded verbs read the same result now.
function forward(verb, rest) {
  const result = pw([verb, ...rest], { encoding: 'utf8' })
  const out = result.stdout || ''
  if (out) process.stdout.write(out)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.error) process.stderr.write(`pw: ${verb} client failed: ${result.error.message}\n`)
  const status = result.status ?? 1
  if (status !== 0) return status
  return /^### Error\b/m.test(out) ? 1 : 0
}

function forwardConsole(rest) {
  const parsed = parseConsoleArgs(rest)
  if (parsed.error) {
    console.error(`${parsed.error}\nUsage: tlda-dev pw console [info|warning|error] [--clear] [--lines N]`)
    return 2
  }
  if (!parsed.lines) return forward('console', parsed.pass)
  const r = pw(['console', ...parsed.pass], { encoding: 'utf8' })
  const out = r.stdout || ''
  const err = r.stderr || ''
  if (err) process.stderr.write(err)
  const lines = out.trimEnd().split('\n')
  process.stdout.write(lines.slice(-parsed.lines).join('\n'))
  if (lines.length) process.stdout.write('\n')
  return r.status ?? 0
}

// Camera-centering snippets, run as eval on the agent's tab.
//
// A document page is drawn by the main canvas, so its page bounds and the main
// camera are in the same equation and solving it puts the page where you asked.
//
// The suppression flag matters here for a reason that has nothing to do with
// documents: ANY main-camera write the HUD sees as a deliberate pan makes it
// persist a displaced anchor through saveAnchorOffsets, into the synced room.
// `doc` is the most-used region, so it was the biggest producer of that debris
// while the fleet regions were the ones being discussed. The anchor id is per
// identity+device, so what it displaces is the HUD of the identity the pw tab
// runs as, and what it leaves behind is debris in the room it was pointed at --
// it does not move another participant's HUD.
const CENTER_DOC_EVAL = `() => { var ed=window.__tldraw_editor__; if(!ed) return 'no editor'; var ps=ed.getCurrentPageShapes().filter(function(s){return s.type==='svg-page'||s.type==='html-page'}); if(!ps.length) return 'no pages'; ps.sort(function(a,b){var ba=ed.getShapePageBounds(a.id),bb=ed.getShapePageBounds(b.id); return ba.y-bb.y||ba.x-bb.x}); var b=ed.getShapePageBounds(ps[0].id); var c=ed.getCamera(); window.__tldaFleetHudSuppressCameraTrackingUntil = Date.now() + 4000; ed.setCamera({x:-b.minX+32,y:-b.minY+32,z:c.z},{animation:{duration:0}}); return 'centered doc'; }`

/**
 * A fleet panel is NOT drawn by the main canvas when the HUD is open, so the
 * doc equation above is the wrong equation for it and quietly leaves the panel
 * tens of thousands of pixels out.
 *
 * The HUD is document-fixed across the document's flow axis: its camera sits at
 * `docNearScreen - marginGap - layoutFarEdge` (`src/overlays/fleet-hud-anchor.ts`),
 * and `docNearScreen` moves with the main camera. So panning the main camera
 * does move the HUD, 1:1 at z=1 — measured 2026-09-02 on a disposable room:
 * camera x 200 -> 1200 moved the HUD shape layer 20200 -> 21200 and the search
 * panel from x=-921 to x=79. Along the flow axis the HUD is screen-pinned and
 * does not move at all, which is why solving both axes from page coordinates
 * cannot work for these shapes in either orientation.
 *
 * Rather than reimplement that anchor here — it would work until the anchor rule
 * changed and then land the camera somewhere plausible and wrong — measure the
 * rendered element and pan by the residual. That is correct with the HUD open or
 * closed, on a paper or a deck, and it reports the rect it actually achieved
 * instead of the one it aimed at.
 *
 * Three agents read the old behaviour as "no fleet control can be driven by real
 * pointer input in an automated session". The panel was reachable the whole time;
 * the instrument was solving for the main canvas.
 */
function centerFleetEval(shapeTypes, label) {
  return `async () => {
  var ed = window.__tldraw_editor__
  if (!ed) return 'no editor'
  var want = ${JSON.stringify(shapeTypes)}
  var me = typeof window.__tldaFleetIdentity === 'function' ? window.__tldaFleetIdentity().id : null
  if (!me) return 'no fleet identity yet'

  // Mine only. A shared room carries every owner's layout, a lane apart, and the
  // old 'first fleet shape on the page' pick was usually somebody else's.
  var mine = ed.getCurrentPageShapes().filter(function (s) {
    return want.indexOf(s.type) !== -1 && s.props && s.props.userId === me
  })
  if (!mine.length) return 'no ${label} shape owned by ' + me

  // With the HUD open a fleet shape is in the DOM TWICE: the main-canvas copy,
  // which FleetHUD.css hides with visibility:hidden, and the HUD copy. They sit
  // under different cameras, so taking the first match measures the wrong one.
  // Filter on visibility — that is the same thing elementFromPoint honours, so
  // this selects the copy a real pointer would actually hit.
  var wanted = {}
  for (var i = 0; i < mine.length; i++) wanted[mine[i].id] = true

  function box() {
    var l = Infinity, t = Infinity, r = -Infinity, b = -Infinity, seen = 0
    var all = document.querySelectorAll('.fleet-shape')
    for (var j = 0; j < all.length; j++) {
      var el = all[j]
      var host = el.closest('[data-shape-id]')
      if (!host || !wanted[host.getAttribute('data-shape-id')]) continue
      if (getComputedStyle(el).visibility === 'hidden') continue
      var q = el.getBoundingClientRect()
      if (!q.width && !q.height) continue
      seen++
      if (q.left < l) l = q.left
      if (q.top < t) t = q.top
      if (q.right > r) r = q.right
      if (q.bottom > b) b = q.bottom
    }
    return seen ? { l: l, t: t, r: r, b: b, seen: seen } : null
  }

  var before = box()
  if (!before) return 'no ${label} element rendered (shape exists but is not in the DOM)'

  // Minimum move that brings it inside, per axis, and nothing when it already is.
  // A panel wider than the viewport cannot fit; align its near edge and say so.
  var pad = 24
  var vw = window.innerWidth, vh = window.innerHeight
  function shift(near, far, extent) {
    if (far - near > extent - 2 * pad) return pad - near
    if (near < pad) return pad - near
    if (far > extent - pad) return extent - pad - far
    return 0
  }
  var dx = shift(before.l, before.r, vw)
  var dy = shift(before.t, before.b, vh)

  if (dx || dy) {
    // Tell the HUD this is navigation, not a deliberate pan: without it the HUD
    // records the displaced anchor and persists it to Yjs for everyone in the room.
    window.__tldaFleetHudSuppressCameraTrackingUntil = Date.now() + 4000
    var c = ed.getCamera()
    ed.setCamera({ x: c.x + dx / c.z, y: c.y + dy / c.z, z: c.z }, { animation: { duration: 0 } })
    // setCamera writes the store; the panels move when React re-renders and the
    // browser lays out. Measuring straight after it reads the OLD rect and
    // reports onScreen:false for a camera that is already correct — which is a
    // verification tool manufacturing its own false negative. Two frames: one
    // for the render, one for the layout that follows it.
    await new Promise(function (res) { requestAnimationFrame(function () { requestAnimationFrame(res) }) })
  }

  var after = box() || before
  var onScreen = after.l >= 0 && after.t >= 0 && after.r <= vw && after.b <= vh
  // Stated, not left to be inferred from rect.w > viewport.w. An onScreen:false
  // that means "correctly aligned, too big to ever fit" is a different fact from
  // one that means "did not move", and reading them as the same is exactly the
  // false negative the frame-wait above exists to prevent.
  var fitsViewport = (after.r - after.l) <= vw - 2 * pad && (after.b - after.t) <= vh - 2 * pad
  return JSON.stringify({
    region: '${label}',
    owner: me,
    panels: after.seen,
    moved: { dx: Math.round(dx), dy: Math.round(dy) },
    rect: { x: Math.round(after.l), y: Math.round(after.t), w: Math.round(after.r - after.l), h: Math.round(after.b - after.t) },
    viewport: { w: vw, h: vh },
    onScreen: onScreen,
    fitsViewport: fitsViewport,
  })
}`
}

const FLEET_PANEL_TYPES = ['fleet-chat', 'fleet-agents', 'fleet-search', 'fleet-docview', 'fleet-inbox']

const CENTER_EVALS = {
  doc: CENTER_DOC_EVAL,
  fleet: centerFleetEval(FLEET_PANEL_TYPES, 'fleet'),
  chat: centerFleetEval(['fleet-chat'], 'chat'),
  agents: centerFleetEval(['fleet-agents'], 'agents'),
  search: centerFleetEval(['fleet-search'], 'search'),
  inbox: centerFleetEval(['fleet-inbox'], 'inbox'),
  docview: centerFleetEval(['fleet-docview'], 'docview'),
}

const CENTER_REGIONS = Object.keys(CENTER_EVALS).join(' | ')

// ---- entry point ----

export async function cmdPw(args, repoRoot) {
  const verb = args[0]
  const rest = args.slice(1)
  const me = who()

  if (!verb || verb === 'help' || verb === '--help') {
    console.log(
      [
        'tlda-dev pw — bounded shared browser pool, a private tab per agent',
        '',
        '  tlda-dev pw acquire           open my assigned shared browser + ensure my tab',
        '  tlda-dev pw setup --project NAME  real environment, unused project, default fleet layout (3-col; single-chat at a phone viewport)',
        '  tlda-dev pw release           remove my session\'s fleet shapes from the project, then close my tab (browser stays up for others)',
        '  tlda-dev pw status            session state + my tab + URL',
        '  tlda-dev pw sweep             park stale/error tabs in my assigned browser',
        '  tlda-dev pw reap              close my assigned shared browser',
        '  tlda-dev pw reap-cold [--dry-run] [--window-minutes N]',
        '                            reap cold per-agent MCP browsers box-wide',
        '  tlda-dev pw gc-profiles [--dry-run] [--root DIR] [--min-age-minutes N]',
        '                            collect orphaned MCP browser profiles box-wide',
        '  tlda-dev pw center <region>   bring into the pointer viewport: doc | fleet',
        '                            | chat | agents | search | inbox | docview',
        '  tlda-dev pw console [level]   print console messages; supports --lines N',
        '  tlda-dev pw <verb> [args]     forward a playwright-cli verb to MY tab',
        '                            (goto, click, snapshot, screenshot, eval, …)',
        '',
        `  my tab key: ${myTabKey()}   session: ${SESSION}   capacity: ${PW_CAPACITY}`,
        '  override identity with TLDA_PW_AS; override pool size with TLDA_PW_CAPACITY',
        '  TLDA_PW_BROWSER=webkit sends every verb to the one WebKit session (shared-webkit)',
      ].join('\n')
    )
    return
  }

  // Skip's kill switch: lock / unlock the whole pooled browser surface for everyone.
  if (verb === 'lock') {
    writeDisable(me, rest.join(' '))
    // Take the browser down too, so a lock issued while it's up clears the screen.
    if (sessionOpen()) { pw(['close'], { stdio: 'inherit' }); console.log('browser reaped') }
    spawnSync('bash', [lockScript(repoRoot), 'steal', `lock:${me}`], { encoding: 'utf8', env: lockEnv() })
    spawnSync('bash', [lockScript(repoRoot), 'release', `lock:${me}`], { encoding: 'utf8', env: lockEnv() })
    console.log('playwright LOCKED — `tlda-dev pw` will not open a browser for anyone. Unlock: tlda-dev pw unlock')
    return
  }
  if (verb === 'unlock') {
    if (!isDisabled()) { console.log('playwright was not locked'); return }
    clearDisable()
    console.log('playwright unlocked — `tlda-dev pw` can open pooled browsers again')
    return
  }

  // While locked, refuse anything that could open or drive the browser. Only
  // status / unlock / reap / reap-cold / gc-profiles / help / lock are
  // allowed through.
  if (isDisabled() && !['status', 'unlock', 'reap', 'reap-cold', 'gc-profiles', 'help', '--help', 'lock'].includes(verb)) {
    const info = disableInfo()
    const ago = info.ts ? `${Math.round((Date.now() - info.ts) / 1000)}s ago` : 'unknown when'
    console.error(
      `playwright is LOCKED by ${info.by || 'Skip'} (${ago})${info.reason ? ` — "${info.reason}"` : ''}.\n` +
        '  No browser will open. This is deliberate — Skip turned playwright off.\n' +
        '  Do NOT work around it. To re-enable: tlda-dev pw unlock'
    )
    process.exit(3)
  }

  if (!['status', 'reap', 'reap-cold', 'gc-profiles', 'sweep', 'help', '--help', 'lock', 'unlock'].includes(verb)) {
    enforceCanonicalSession()
  }

  if (verb === 'reap-cold') {
    // Box-wide, session-independent: evaluated from ps + roster, never from
    // my tab or session. Takes no lock: it only ever SIGTERMs a browser main
    // that re-verified cold past its owner window, and the pool lock governs
    // verbs on shared browsers, which this verb refuses by scope.
    const { runReapCold, formatReport, DEFAULT_REAP_LOG } = await import('./pw-reap-cold.mjs')
    const dryRun = rest.includes('--dry-run')
    const stateIdx = rest.indexOf('--state-file')
    const windowIdx = rest.indexOf('--window-minutes')
    const windowMinutes = windowIdx === -1 ? null : Number(rest[windowIdx + 1])
    if (windowIdx !== -1 && !(windowMinutes > 0)) {
      console.error('reap-cold: --window-minutes needs a positive number of minutes')
      process.exit(2)
    }
    const result = await runReapCold({
      ...(stateIdx === -1 ? {} : { stateFile: rest[stateIdx + 1] }),
      reapLog: DEFAULT_REAP_LOG,
      dryRun,
      windowMinutes,
    })
    console.log(formatReport(result))
    process.exit(result.decisions.some((d) => d.verdict === 'still-alive') ? 1 : 0)
  }

  if (verb === 'gc-profiles') {
    // Box-wide, session-independent, takes no lock: it only ever removes
    // candidate MCP temp profiles that no live command line references.
    // Pool/session/voice profiles are refused by name; the sweep shares the
    // reaper's allowlist but runs on a clock, not on the reap event.
    const { collectOrphanProfiles, defaultGcRoots, formatGcReport, ORPHAN_MIN_AGE_MS } = await import('./pw-profiles.mjs')
    const dryRun = rest.includes('--dry-run')
    const roots = [...defaultGcRoots()]
    const ageIdx = rest.indexOf('--min-age-minutes')
    let minAgeMs = ORPHAN_MIN_AGE_MS
    if (ageIdx !== -1) {
      const n = Number(rest[ageIdx + 1])
      if (!(n > 0)) {
        console.error('gc-profiles: --min-age-minutes needs a positive number of minutes')
        process.exit(2)
      }
      minAgeMs = n * 60 * 1000
    }
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--root' && rest[i + 1]) roots.push(rest[i + 1])
    }
    const ps = spawnSync('ps', ['-Ao', 'pid,ppid,rss,time,command'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    const psText = ps.status === 0 ? (ps.stdout || '') : ''
    // The instrument failed, the box is not empty: without a trustworthy
    // process list no profile is provably unreferenced, so refuse the run
    // rather than collect against a blind sweep.
    if (ps.status !== 0 || psText.split('\n').length < 6) {
      console.error('gc-profiles: ps snapshot failed or too thin; refusing to collect blind')
      process.exit(1)
    }
    const result = collectOrphanProfiles({ roots, psText, minAgeMs, dryRun })
    console.log(formatGcReport(result))
    process.exit(result.decisions.some((d) => d.verdict === 'error') ? 1 : 0)
  }

  if (verb === 'console') {
    const parsed = parseConsoleArgs(rest)
    if (parsed.error) {
      console.error(`${parsed.error}\nUsage: tlda-dev pw console [info|warning|error] [--clear] [--lines N]`)
      process.exit(2)
    }
  }

  if (verb === 'status') {
    const lk = lockStatus(repoRoot)
    const open = sessionOpen()
    const pressure = memoryPressure()
    if (isDisabled()) {
      const info = disableInfo()
      console.log(`DISABLED: playwright is LOCKED by ${info.by || 'Skip'}${info.reason ? ` — "${info.reason}"` : ''} (unlock: tlda-dev pw unlock)`)
    }
    console.log(`pool:    ${PW_CAPACITY} Chromium session${PW_CAPACITY === 1 ? '' : 's'} and one WebKit (${managedPoolSessions().join(', ')}); mine "${SESSION}"`)
    console.log(`limits:  ${PW_MAX_TABS_PER_SESSION} tab cap/session; open blocked at ${formatPressure(PW_BLOCK_OPEN_PRESSURE)} memory pressure`)
    console.log(`memory:  ${formatPressure(pressure)} pressure${Number.isFinite(pressure) && pressure >= PW_BLOCK_OPEN_PRESSURE ? ' (new load blocked)' : ''}`)
    console.log(`lock:    ${formatLockStatus(lk)}`)
    // `open === null` means the probe timed out. Saying "down" there would be
    // asserting a fact nobody established — the reader's next move differs
    // completely, so the display has to distinguish it.
    console.log(`browser: ${open === null ? 'UNKNOWN — session listing did not return' : open ? 'up' : 'down'} (session "${SESSION}")`)
    if (open) {
      const tabs = listTabs()
      const mine = findMyTab(tabs)
      // Status does not probe (probing selects a tab), so after an app
      // erases the marker it cannot certify ownership — but it must not
      // report "none mine" while the recorded tab is right there. Name the
      // recorded tab as recorded; verbs re-verify it by nonce before use.
      const unmarked = !mine ? probeCandidate(tabs, { key: myTabKey(), lastIndex: readMyTouch()?.lastIndex ?? null }) : null
      const parked = tabs.filter(isFreeParkedWindow)
      const tabDecision = pwCanCreateTab({ tabCount: tabs.length, pressure })
      const reuse = parked.length ? `; ${parked.length} parked reusable` : ''
      console.log(`tabs:    ${tabs.length} open${mine ? ` (mine: #${mine.index})` : unmarked ? ` (recorded tab #${unmarked.index} present, marker erased)` : ' (none mine yet)'}${reuse}${tabDecision.ok ? '' : ` (new load blocked: ${tabDecision.reason})`}`)
      if (mine) console.log(`url:     ${mine.url}`)
    }
    return
  }

  if (verb === 'sweep') {
    if (!sessionOpen()) { console.log('browser already down'); return }
    const sweepLock = lockWithWait(repoRoot, me)
    if (!sweepLock.ok) {
      if (sweepLock.filesystemError) {
        console.error(`could not take the pw lock for session "${SESSION}" — ${sweepLock.filesystemError}; sweep skipped`)
        process.exit(1)
      }
      const lk = lockStatus(repoRoot)
      console.error(`lock busy on session "${SESSION}" — ${lk ? `${formatLockStatus(lk)} holding` : 'another agent'}; sweep skipped`)
      process.exit(1)
    }
    try {
      const reclaimed = reclaimTabs(listTabs(), { aggressive: true })
      if (!reclaimed.length) console.log('no stale/error tabs to park')
      else {
        console.log(`parked ${reclaimed.length} stale/error tab(s):`)
        for (const item of reclaimed) console.log(`  #${item.index}${item.key ? ` ${item.key}` : ''} — ${item.reason}`)
      }
    } finally {
      unlock(repoRoot, me)
    }
    return
  }

  if (verb === 'acquire') {
    const acquireLock = lockWithWait(repoRoot, me)
    if (!acquireLock.ok) {
      if (acquireLock.filesystemError) {
        console.error(`could not take the pw lock for session "${SESSION}" — ${acquireLock.filesystemError}`)
        process.exit(1)
      }
      const lk = lockStatus(repoRoot)
      console.error(`could not take the pw lock for session "${SESSION}" — ${lk ? `${formatLockStatus(lk)} holding` : 'another agent is mid-verb'}; try again`)
      process.exit(1)
    }
    try {
      // ensureOpen runs INSIDE the lock so concurrent agents can't each launch /
      // recover the browser at once. That race is what produced the kill+reopen
      // thrash — every reopen raises a headed window over Skip. Serialized, only
      // the first agent opens; the rest find it up and reuse it (no raise).
      reapAlienSessionProcesses()
      ensureOpen(repoRoot)
      const idx = selectMyTab()
      if (idx == null) console.error("pw: couldn't resolve a tab (daemon wedged or session down) — try again when the page is idle")
      else console.log(`browser up; my tab #${idx} (key ${myTabKey()})`)
    } finally {
      unlock(repoRoot, me)
    }
    return
  }

  if (verb === 'release') {
    if (!sessionOpen()) { console.log('browser already down'); return }
    const releaseLock = lockWithWait(repoRoot, me)
    if (!releaseLock.ok) {
      if (releaseLock.filesystemError) {
        console.error(`could not take the pw lock for session "${SESSION}" — ${releaseLock.filesystemError}; window not parked`)
        process.exit(1)
      }
      const lk = lockStatus(repoRoot)
      console.error(`lock busy on session "${SESSION}" — ${lk ? `${formatLockStatus(lk)} holding` : 'another agent'}; window not parked`)
      process.exit(1)
    }
    let missExit = 0
    try {
      const tabs = stableTabs()
      // Marker first, then the same nonce probe selectMyTab uses: a tab
      // whose marker the app erased is still mine to park, and reporting
      // "no window of mine" while it sits there would leak it (and the
      // touch/lease with it) instead of returning it to the pool.
      const mine = findMyTab(tabs) || probeMyTab(tabs)
      if (mine) {
        // Park, don't close: navigating to about:blank tears down the TLDraw
        // page (reclaims its memory) and clears the marker, returning the window
        // to the pool for the next agent to claim — no churn, no new raise.
        pw(['tab-select', String(mine.index)], { stdio: 'ignore' })
        // The session's default layout wrote fleet shapes into the project's
        // room under this tab's fresh identity. Remove them through the page,
        // which confirms each with the server before the tab is parked (parking
        // cancels unsent changes).
        console.log(fleetShapeReleaseLine(pw(['eval', RELEASE_FLEET_SHAPES_EVAL]).stdout || ''))
        pw(['goto', 'about:blank'], { stdio: 'ignore' })
        clearTouch()
        console.log(`parked my window (#${mine.index}) back to the pool`)
      } else {
        const verdict = releaseMissVerdict({ found: false, tabCount: tabs.length, sessionState: sessionOpen(), session: SESSION })
        if (verdict.error) { console.error(verdict.text); missExit = verdict.exit }
        else console.log(verdict.text)
      }
    } finally {
      unlock(repoRoot, me)
    }
    if (missExit) process.exit(missExit)
    return
  }

  if (verb === 'reap') {
    // NO PROBE. reap kills this session's processes regardless, so asking a
    // wedged daemon whether the browser is up spends a full verb budget to learn
    // nothing that changes what happens next — and a wedged daemon is precisely
    // what reap exists for, so its slowest path was its most important one.
    // Attempt the graceful close directly on a short best-effort budget: it is
    // deliverable when the daemon is healthy, pointless when it is not, and the
    // kill below is what actually frees the session either way.
    // Output captured rather than inherited because `close` exits 0 whether it
    // closed a browser or found none, so the exit code cannot tell the two apart
    // — it says so in words instead, the same way `list` is read elsewhere here.
    // Reporting "browser reaped" for a session that was already down is a small
    // lie of exactly the kind the rest of this change exists to remove.
    const closed = pw(['close'], {
      timeout: PW_REAP_CLOSE_TIMEOUT_MS,
      budgetName: 'TLDA_PW_REAP_CLOSE_TIMEOUT_MS',
    })
    if (closed.stderr) process.stderr.write(closed.stderr)
    if (closed.timedOut) console.log('browser did not close gracefully — killing it')
    else if (/is not open/i.test(closed.stdout || '')) console.log('browser already down')
    else console.log('browser reaped')
    const killed = reapSessionProcesses(SESSION)
    try { releaseLeases(lease => lease.metadata?.session === SESSION) } catch (error) { warnLeaseFailure('release session leases', error) }
    if (killed.length) console.log(`killed ${killed.length} playwright ${SESSION} process(es)`)
    // Reaping frees the lock regardless of holder.
    spawnSync('bash', [lockScript(repoRoot), 'steal', `reaper:${me}`], { encoding: 'utf8', env: lockEnv() })
    spawnSync('bash', [lockScript(repoRoot), 'release', `reaper:${me}`], { encoding: 'utf8', env: lockEnv() })
    return
  }

  if (BLOCKED_VERBS.has(verb)) {
    console.error(
      `"${verb}" is managed for you — you get your own tab automatically.\n` +
        `  • start:  tlda-dev pw acquire\n` +
        `  • stop:   tlda-dev pw release   (or  tlda-dev pw reap  to close the browser)`
    )
    process.exit(2)
  }

  // ---- forwarded verb: short lock → ensure open → select my tab → forward ----
  // ensureOpen runs INSIDE the lock (not before it) so two agents arriving at
  // once can't both launch/recover the browser — that race is what kill+reopened
  // the window and raised it over Skip. The first holder opens; the rest wait,
  // then find it up and just reuse their tab.
  const verbLock = lockWithWait(repoRoot, me)
  if (!verbLock.ok) {
    if (verbLock.filesystemError) {
      console.error(`could not take the pw lock for session "${SESSION}" — ${verbLock.filesystemError}.`)
      process.exit(1)
    }
    const lk = lockStatus(repoRoot)
    console.error(`pw busy on session "${SESSION}" — ${lk ? `${formatLockStatus(lk)} holding` : 'another agent'}. Try again.`)
    process.exit(1)
  }
  let code = 0
  try {
    reapAlienSessionProcesses()
    ensureOpen(repoRoot)
    const idx = selectMyTab()
    if (idx == null) {
      // selectMyTab couldn't resolve my tab (daemon wedged or session down). Do
      // NOT forward — the verb would run on whatever tab is currently selected
      // (a stray or another agent's tab). Fail clean; retry when the page is idle.
      console.error("pw: couldn't resolve my tab (daemon wedged or session down); not forwarding — try again when the page is idle")
      code = 1
    } else if (verb === 'center') {
      const region = (rest[0] || 'doc').toLowerCase()
      const ev = CENTER_EVALS[region]
      if (!ev) { console.error(`center: unknown region "${region}" (use: ${CENTER_REGIONS})`); code = 2 }
      else code = forward('eval', [ev])
    } else if (verb === 'setup') {
      try {
        code = forward('goto', rewriteGoto([pwSetupUrl(rest)]))
        if (code === 0) code = restampAfterGoto()
      } catch (error) {
        console.error(error.message)
        code = 2
      }
    } else if (verb === 'goto') {
      code = forward('goto', rewriteGoto(rest))
      if (code === 0) code = restampAfterGoto()
    } else if (verb === 'screenshot') {
      waitForRender()
      const rewritten = rewriteScreenshot(rest)
      if (rewritten.resolved) console.error(`pw: artifact filename resolved to ${rewritten.resolved}`)
      code = forward('screenshot', rewritten.args)
    } else if (verb === 'snapshot') {
      const rewritten = rewriteSnapshot(rest)
      if (rewritten.resolved) console.error(`pw: artifact filename resolved to ${rewritten.resolved}`)
      code = forward('snapshot', rewritten.args)
    } else if (verb === 'mousewheel') {
      code = forward('mousewheel', rewriteMousewheel(rest))
    } else if (verb === 'console') {
      code = forwardConsole(rest)
    } else {
      code = forward(verb, rest)
    }
  } finally {
    unlock(repoRoot, me)
  }
  process.exit(code)
}

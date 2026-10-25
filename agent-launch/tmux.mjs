import { execFile } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import { randomUUID } from 'node:crypto'
import { exactTmuxTarget, exactTmuxTargets, exactTmuxWindowTarget } from '../shared/tmux-target.mjs'
import { AGY_APPROVAL_RE, AGY_TRUST_DIALOG_RE, claudeComposerBox, composerState as paneComposerState, dialogAwaitingKeypress, kickoffMarker } from '../agent-runtime/status-classifier.mjs'
import { AGY_STANDBY_MARKER, AGY_WAKE_LOGIN_TEXT } from './harness/agy.mjs'
import { parseProcessTree, walkSubtree } from './process-tree.mjs'
import { mcpToolsListed } from '../shared/mcp-ready.mjs'

const execFileP = promisify(execFile)
const AGENT_NICE_INCREMENT = 5

export function tmuxArgs(tmuxSocket, ...args) {
  return [...(tmuxSocket ? ['-L', tmuxSocket] : []), ...args]
}

async function tmux(tmuxSocket, ...args) {
  return execFileP('tmux', tmuxArgs(tmuxSocket, ...exactTmuxTargets(args)), {
    timeout: 5000,
    encoding: 'utf8',
    env: { ...process.env, TMUX: '' },
  })
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`
}

export function nicedAgentCommand(cmd) {
  return `exec /usr/bin/nice -n ${AGENT_NICE_INCREMENT} /bin/zsh -lc ${shellQuote(cmd)}`
}

// Prepare before fence wrapping: neither the outer login shell nor a nested
// fence shell should receive provider credentials in its command argument.
export function privateLaunchCommand(cmd) {
  const script = path.join(os.tmpdir(), `tlda-launch-command-${randomUUID()}.sh`)
  fs.writeFileSync(script, `/bin/rm -f -- ${shellQuote(script)} || return $?\n${cmd}\n`, { mode: 0o600, flag: 'wx' })
  return {
    cmd: `source ${shellQuote(script)}`,
    cleanup: () => fs.rmSync(script, { force: true }),
  }
}

async function enableCrashCapture(session, logPath, { tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  if (!logPath) return
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  fs.appendFileSync(logPath, `\n=== spawn ${new Date().toISOString()} session=${session} ===\n`)
  try { await tmux(tmuxSocket, 'pipe-pane', '-o', '-t', exactTmuxTarget(session), `cat >> ${shellQuote(logPath)}`) } catch {
    // Diagnostic only; startup probing still provides the slower fallback.
  }
}

async function pasteLiteral(session, text, { tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  const buffer = `tlda-prompt-${process.pid}-${Date.now()}`
  await tmux(tmuxSocket, 'set-buffer', '-b', buffer, text)
  await tmux(tmuxSocket, 'paste-buffer', '-dp', '-b', buffer, '-t', exactTmuxTarget(session))
}

export async function uniqueSessionName(base, { tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  let session = base
  let n = 2
  while (true) {
    try {
      await tmux(tmuxSocket, 'has-session', '-t', exactTmuxTarget(session))
      session = `${base}-${n++}`
    } catch {
      return session
    }
  }
}

export function runtimeStateFromProcessList(panePids, psText) {
  const { children, argsByPid } = parseProcessTree(psText)
  // FIRST match in traversal order, not a uniqueness requirement -- unlike the
  // harness resolvers, which share the walk but demand exactly one.
  for (const pid of walkSubtree(panePids, children)) {
    const args = argsByPid.get(pid) || ''
    if (/(?:^|\s|[/\\])(agy|claude|codex|goose|muse(?:-bin-[\w.-]+)?)(?:\.exe)?(?:\s|$)/.test(args)
      || /(?:^|\s|[/\\])node(?:\.exe)?(?:\s|$).*?\.mjs\b/.test(args)) {
      const envValue = name => {
        const match = args.match(
          new RegExp(`(?:^|\\s)(?:mcp_servers\\.tlda\\.env\\.)?${name}=(?:"([^"]+)"|'([^']+)'|([^\\s]+))`),
        )
        return match ? (match[1] || match[2] || match[3] || null) : null
      }
      const daemonKey = envValue('FLEET_DAEMON_KEY')
      const fleetId = envValue('FLEET_ID')
      const envName = envValue('TLDA_ENV')
      const mcp = walkSubtree(children.get(pid) || [], children)
        .some(child => /mcp-server[/\\](?:index|fleet-server)\.mjs|(?:^|[/\\])tlda-mcp(?:\s|$)/.test(argsByPid.get(child) || ''))
      return { runtime: true, mcp, daemonKey, fleetId, envName }
    }
  }
  return { runtime: false, mcp: false, daemonKey: null, fleetId: null, envName: null }
}

// `probed` says whether this answer is an observation or a failure to observe.
// `runtime: false` alone cannot tell those apart: it is returned both when tmux
// answered and the session has no runtime, and when the catch below fired
// because tmux was missing or `ps` blew its 5s timeout. Every caller that only
// reads `runtime` treats "I could not look" as "nothing is there", which is
// safe for a retry and unsafe for anything destructive -- and the two diverge
// exactly under load, when `ps` is slowest and the wrong answer is likeliest.
// A caller about to do something irreversible must require `probed`.
export async function sessionRuntimeState(session, { tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  try {
    const panes = await tmux(tmuxSocket, 'list-panes', '-t', exactTmuxTarget(session), '-F', '#{pane_pid}')
    const panePids = panes.stdout.trim().split(/\s+/).filter(Boolean)
    // tmux answered and the session has no panes. That is an observation.
    if (!panePids.length) return { runtime: false, mcp: false, daemonKey: null, fleetId: null, envName: null, probed: true }
    const ps = await execFileP('ps', ['-eo', 'pid,ppid,args'], { timeout: 5000, encoding: 'utf8' })
    return { ...runtimeStateFromProcessList(panePids, ps.stdout), probed: true }
  } catch {
    // Missing tmux sessions or ps failures mean no confirmed runtime.
  }
  return { runtime: false, mcp: false, daemonKey: null, fleetId: null, envName: null, probed: false }
}

export async function sessionHasRuntime(session, options = {}) {
  return (await sessionRuntimeState(session, options)).runtime
}

// Do the session's pane pids exist, regardless of what they run? This is the
// P1 never-joined alive-test — the design's own "pane pid dead / session
// vanished" (air-settle §5), NOT agent-runtime detection. A pane holding a
// live non-agent process (a stray shell, a bare sleep) is a live process, and
// AWAKE=PROCESS forbids the interpretation layer that would call it dead.
// `alive` is any pane pid signalling OK (EPERM counts: the process exists but
// is un-signallable); `probed: false` is a failure to look (tmux unreachable
// or an indeterminate signal check), never an observation of death.
export async function sessionPaneAlive(session, { tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  let panes
  try {
    panes = await tmux(tmuxSocket, 'list-panes', '-t', exactTmuxTarget(session), '-F', '#{pane_pid}')
  } catch {
    return { probed: false, alive: false, pids: [] }
  }
  const pids = panes.stdout.trim().split(/\s+/).filter(Boolean).map(Number).filter(n => Number.isInteger(n) && n > 0)
  // tmux answered and the session has no panes. That is an observation.
  if (!pids.length) return { probed: true, alive: false, pids: [] }
  let alive = false
  for (const pid of pids) {
    try {
      process.kill(pid, 0)
      alive = true
      break
    } catch (error) {
      // ESRCH is the observation (no such process); EPERM is existence
      // without permission. Anything else is a failure to look, not death.
      if (error?.code === 'EPERM') { alive = true; break }
      if (error?.code !== 'ESRCH') return { probed: false, alive: false, pids }
    }
  }
  return { probed: true, alive, pids }
}

// Which tmux sessions exist, and whether that list is an observation.
//
// `sessionRuntimeState` cannot answer "this session does not exist": its probe
// starts with `list-panes -t <session>`, which fails identically for a session
// that is absent and for a tmux that could not be reached, so both come back
// `probed: false`. A caller deciding whether to spawn needs those apart -- the
// first is proof of absence and the second is proof of nothing.
//
// `no server running` is tmux answering the question: there are no sessions at
// all. Any other failure is a failure to look.
export async function listSessionNames({ tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  try {
    const { stdout } = await tmux(tmuxSocket, 'list-sessions', '-F', '#{session_name}')
    return { probed: true, names: stdout.split('\n').map(line => line.trim()).filter(Boolean) }
  } catch (error) {
    const text = `${error?.stderr || ''} ${error?.message || ''}`
    if (/no server running|no sessions/i.test(text)) return { probed: true, names: [] }
    // A caller that has to refuse because the count is unknown should be able to
    // say what tmux actually reported, rather than sending the reader to a log.
    return { probed: false, names: [], error: text.trim() || 'tmux list-sessions failed' }
  }
}

// Which tmux sessions still have something running in them.
//
// Under `remain-on-exit` a session outlives the process it was started for: the
// pane goes `dead` and the session name stays. So a name in `listSessionNames`
// answers "does this session exist", which is the right question when deciding
// whether a seat can be reclaimed, and the wrong one when asking what the box is
// carrying -- an exited pane holds a name and no process.
//
// Same probe contract as `listSessionNames`: `probed: false` is a failure to
// look, not an observation of an idle box.
// Splits `#{session_name}\t#{pane_dead}` pane rows into the sessions that still
// have a running pane and the sessions that exist at all. A session is running
// if any one of its panes is.
export function splitRunningSessions(stdout) {
  const running = new Set()
  const seen = new Set()
  for (const line of String(stdout || '').split('\n')) {
    const [name, deadFlag] = line.split('\t')
    const session = (name || '').trim()
    if (!session) continue
    seen.add(session)
    if (deadFlag?.trim() !== '1') running.add(session)
  }
  return { names: [...running], sessions: [...seen] }
}

export async function listRunningSessionNames({ tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  try {
    const { stdout } = await tmux(tmuxSocket, 'list-panes', '-a', '-F', '#{session_name}\t#{pane_dead}')
    return { probed: true, ...splitRunningSessions(stdout) }
  } catch (error) {
    const text = `${error?.stderr || ''} ${error?.message || ''}`
    if (/no server running|no sessions/i.test(text)) return { probed: true, names: [], sessions: [] }
    return { probed: false, names: [], sessions: [], error: text.trim() || 'tmux list-panes failed' }
  }
}

// Did we observe that nothing is running, as opposed to failing to observe?
// Only a completed probe can answer yes. Callers about to do something
// irreversible -- retiring an identity, marking a seat dead -- must ask this
// rather than negating `runtime`, because `!runtime` is also true when the probe
// never ran.
export function sessionConfirmedDead(state) {
  return !!state?.probed && !state.runtime
}

export async function terminateTmuxSession(session, { tmuxSocket = process.env.TMUX_SOCKET || null } = {}) {
  if (!session) return true
  try {
    await tmux(tmuxSocket, 'kill-session', '-t', exactTmuxTarget(session))
    return true
  } catch {
    try {
      await tmux(tmuxSocket, 'has-session', '-t', exactTmuxTarget(session))
      return false
    } catch {
      return true
    }
  }
}

const listProcessStarts = async () => (await execFileP('ps', ['-eo', 'pid=,ppid=,lstart='], { timeout: 5000, encoding: 'utf8' })).stdout

// pid -> { ppid, start } from `ps -eo pid=,ppid=,lstart=`. The start time is
// what tells a process from a later one that reused its pid.
function processStarts(text) {
  const table = new Map()
  for (const line of String(text || '').split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
    if (match) table.set(Number(match[1]), { ppid: Number(match[2]), start: match[3].trim() })
  }
  return table
}

function subtreeOf(root, table) {
  const out = [root]
  for (let i = 0; i < out.length; i += 1) {
    for (const [pid, entry] of table) if (entry.ppid === out[i] && !out.includes(pid)) out.push(pid)
  }
  return out
}

const RUNTIME_FORMAT = '#{session_id} #{pane_id} #{pane_pid}'

async function readRuntime(target, { tmuxSocket, tmuxExec, listProcesses }) {
  const { stdout } = await tmuxExec(tmuxSocket, 'display-message', '-p', '-t', target, RUNTIME_FORMAT)
  const [sessionId, paneId, pid] = stdout.trim().split(/\s+/)
  if (!/^\$\d+$/.test(sessionId || '') || !/^%\d+$/.test(paneId || '') || !/^\d+$/.test(pid || '')) {
    throw new Error(`tmux described ${target} as ${JSON.stringify(stdout.trim())}`)
  }
  const table = processStarts(await listProcesses())
  return { sessionId, paneId, panePid: Number(pid), panePidStart: table.get(Number(pid))?.start || null, table }
}

// What a launch started, named so that nothing else can be mistaken for it:
// the pane the spawn ran in (spawnTmux's report.paneId), its session's id (a
// later session of the same name gets new ones) and the pane process with its
// start time.
export async function captureSessionRuntime(session, paneId, {
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  listProcesses = listProcessStarts,
} = {}) {
  if (!/^%\d+$/.test(String(paneId || ''))) throw new Error(`the spawn of ${session} did not report its pane`)
  const { table: _table, ...runtime } = await readRuntime(paneId, { tmuxSocket, tmuxExec, listProcesses })
  if (runtime.paneId !== paneId) throw new Error(`tmux described pane ${paneId} as ${runtime.paneId}`)
  if (!runtime.panePidStart) throw new Error(`pane process ${runtime.panePid} of ${session} is not in the process table`)
  return { session, ...runtime }
}

// Whether the pane captureSessionRuntime named still holds that runtime: the
// same session, pane process and start time. Unreadable is not ours.
export async function runtimeStillOwned(owned, {
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  listProcesses = listProcessStarts,
} = {}) {
  try {
    const now = await readRuntime(owned.paneId, { tmuxSocket, tmuxExec, listProcesses })
    return now.sessionId === owned.sessionId && now.panePid === owned.panePid && now.panePidStart === owned.panePidStart
  } catch {
    return false
  }
}

// The session's current pane, for reporting what holds a seat; ownership is
// captureSessionRuntime's.
export async function describeSessionRuntime(session, {
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  listProcesses = listProcessStarts,
} = {}) {
  const { table: _table, ...runtime } = await readRuntime(exactTmuxTarget(session), { tmuxSocket, tmuxExec, listProcesses })
  return { session, ...runtime }
}

// Stop the runtime a launch started (captureSessionRuntime) and confirm its
// processes are gone. It acts only on that runtime: the pane must still be
// the same pane of the same session with the same process, or nothing is
// touched. Only that pane is killed; other panes and windows of the session
// stay (tmux removes the session itself when it was the last pane). Survivors
// get SIGTERM only while their start time still matches.
export async function stopSessionRuntime(owned, {
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  listProcesses = listProcessStarts,
  signal = (pid, sig) => process.kill(pid, sig),
  waitMs = 5000,
} = {}) {
  const refuse = (error, found = null) => ({ stopped: false, refused: true, pids: [], remaining: [], error, ...(found ? { found } : {}) })
  if (!owned?.sessionId || !owned.paneId || !owned.panePid || !owned.panePidStart) {
    return refuse(`the runtime this launch started was never identified${owned?.error ? ` (${owned.error})` : ''}`)
  }
  let now
  try {
    now = await readRuntime(owned.paneId, { tmuxSocket, tmuxExec, listProcesses })
  } catch (error) {
    return refuse(`pane ${owned.paneId} of session ${owned.sessionId} could not be read: ${error.message}`)
  }
  const found = { sessionId: now.sessionId, paneId: now.paneId, panePid: now.panePid, panePidStart: now.panePidStart }
  if (now.sessionId !== owned.sessionId || now.panePid !== owned.panePid || now.panePidStart !== owned.panePidStart) {
    return refuse(`pane ${owned.paneId} no longer holds the runtime this launch started (session ${owned.sessionId}, pid ${owned.panePid} started ${owned.panePidStart})`, found)
  }
  const starts = new Map(subtreeOf(owned.panePid, now.table).map((pid) => [pid, now.table.get(pid).start]))
  const pids = [...starts.keys()]
  const stillOurs = async () => {
    const table = processStarts(await listProcesses())
    return pids.filter((pid) => table.get(pid)?.start === starts.get(pid))
  }
  const settle = async (ms) => {
    const until = Date.now() + ms
    let remaining = await stillOurs()
    while (remaining.length && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      remaining = await stillOurs()
    }
    return remaining
  }
  let error = null
  try {
    await tmuxExec(tmuxSocket, 'kill-pane', '-t', owned.paneId)
  } catch (killError) {
    error = `tmux kill-pane -t ${owned.paneId} failed: ${killError.message}`
  }
  let remaining = await settle(waitMs)
  if (remaining.length) {
    for (const pid of await stillOurs()) {
      try { signal(pid, 'SIGTERM') } catch { /* gone in between */ }
    }
    remaining = await settle(2000)
  }
  return { stopped: remaining.length === 0, pids, remaining, ...(error ? { error } : {}) }
}

// Whether the launch that started a Claude runtime has delivered its kickoff,
// kept on the tmux session itself so it goes when the runtime goes.
const KICKOFF_OPTION = '@tlda-kickoff'

export async function setKickoffMark(owned, value, { tmuxSocket = process.env.TMUX_SOCKET || null, tmuxExec = tmux } = {}) {
  const args = value ? ['set-option', '-t', owned.sessionId, KICKOFF_OPTION, value] : ['set-option', '-u', '-t', owned.sessionId, KICKOFF_OPTION]
  await tmuxExec(tmuxSocket, ...args)
}

export async function readKickoffMark(session, { tmuxSocket = process.env.TMUX_SOCKET || null, tmuxExec = tmux } = {}) {
  const { stdout } = await tmuxExec(tmuxSocket, 'show-options', '-qv', '-t', exactTmuxTarget(session), KICKOFF_OPTION)
  return stdout.trim() || null
}

// `report.paneId` is the pane the launch ran in: the one respawned, resolved
// before respawning it, or the one tmux created with the session.
//
// `markPending` sets the session's @tlda-kickoff=pending, and reads it back,
// before the command starts: on a dead seat before respawning it, on a new
// session while its pane runs a placeholder. A mark that does not take means
// the command is never started.
export async function spawnTmux(session, cwd, cmd, { autoDismiss = true, sendKeys = false, tmuxSocket = process.env.TMUX_SOCKET || null, crashLogPath = null, report = {}, markPending = false, tmuxExec = tmux } = {}) {
  const launchViaShell = sendKeys || !!crashLogPath
  const launchCommand = nicedAgentCommand(cmd)
  const markOrRefuse = async (sessionId, paneId, { created }) => {
    let failure = null
    try {
      await tmuxExec(tmuxSocket, 'set-option', '-t', sessionId, KICKOFF_OPTION, 'pending')
      const { stdout } = await tmuxExec(tmuxSocket, 'show-options', '-qv', '-t', sessionId, KICKOFF_OPTION)
      if (stdout.trim() !== 'pending') failure = `it reads back as ${JSON.stringify(stdout.trim())}`
    } catch (error) {
      failure = error.message
    }
    if (!failure) return
    // A pane this launch created holds only the placeholder or a bare shell.
    if (created) await tmuxExec(tmuxSocket, 'kill-pane', '-t', paneId).catch(() => {})
    const error = new Error(`nothing was launched in ${session}: ${KICKOFF_OPTION}=pending could not be set on ${sessionId} (${failure})`)
    error.kickoffMarkFailed = true
    throw error
  }
  let seat = null
  try {
    const { stdout } = await tmuxExec(tmuxSocket, 'display-message', '-p', '-t', exactTmuxTarget(session), '#{session_id} #{pane_id} #{pane_dead}')
    const [sessionId, paneId, dead] = stdout.trim().split(/\s+/)
    if (/^\$\d+$/.test(sessionId || '') && /^%\d+$/.test(paneId || '')) seat = { sessionId, paneId, dead: dead === '1' }
  } catch {
    // No such session.
  }
  if (seat) {
    // A generic launch operation never replaces or deletes a live pane, even a
    // shell-only or otherwise unusable one. Its owner must decide whether an
    // explicitly destructive lifecycle operation is appropriate.
    if (!seat.dead) return false
    if (markPending) await markOrRefuse(seat.sessionId, seat.paneId, { created: false })
    const args = ['respawn-pane', '-t', seat.paneId, '-c', cwd]
    if (!launchViaShell) args.push(launchCommand)
    try {
      await tmuxExec(tmuxSocket, ...args)
    } catch {
      // The mark stays: the pane may now hold another launch's marked runtime
      // (it won the dead seat), and a stray mark only makes wakes refuse.
      return false
    }
    report.paneId = seat.paneId
  } else {
    const args = ['new-session', '-d', '-P', '-F', '#{session_id} #{pane_id}', '-s', session, '-c', cwd]
    // Marked first: the pane holds a placeholder (or the bare shell the launch
    // script is typed into) until the mark has taken.
    if (!launchViaShell) args.push(markPending ? 'exec sleep 2147483647' : launchCommand)
    const { stdout } = await tmuxExec(tmuxSocket, ...args)
    const [sessionId, paneId] = stdout.trim().split(/\s+/)
    if (/^%\d+$/.test(paneId || '')) report.paneId = paneId
    if (markPending) {
      if (!report.paneId) throw new Error(`tmux did not name the pane it created for ${session}: ${JSON.stringify(stdout.trim())}`)
      await markOrRefuse(sessionId, paneId, { created: true })
      if (!launchViaShell) await tmuxExec(tmuxSocket, 'respawn-pane', '-k', '-t', paneId, '-c', cwd, launchCommand)
    }
  }
  await enableCrashCapture(session, crashLogPath, { tmuxSocket })
  await tmux(tmuxSocket, 'set-option', '-t', exactTmuxTarget(session), 'window-size', 'manual')
  await tmux(tmuxSocket, 'resize-window', '-t', exactTmuxTarget(session), '-x', '120', '-y', '40')
  if (launchViaShell) {
    const script = path.join(os.tmpdir(), `tlda-launch-${process.pid}-${Date.now()}.sh`)
    fs.writeFileSync(script, `${launchCommand}\n`, { mode: 0o600 })
    const target = report.paneId || exactTmuxTarget(session)
    await tmux(tmuxSocket, 'send-keys', '-t', target, '--', `source ${script}`)
    await tmux(tmuxSocket, 'send-keys', '-t', target, 'Enter')
  }
  if (autoDismiss) dismissDevchannels(session, { tmuxSocket }).catch(() => {})
  return true
}

export function claudeStartupDialogAction(pane = '') {
  // The dev-channels dialog has two measured wordings: one carrying
  // 'Enter to confirm', one showing only the numbered choice
  // ('I am using this for local development' / 'Exit') with no footer.
  // Match both — the choice text alone identifies it. Anything else showing
  // 'Enter to confirm' is NOT dismissed (see agent-experience.md): pressing
  // Enter at an unread dialog answers an unknown question.
  if (/development[- ]channels/i.test(pane) && /I am using this for local development/i.test(pane)) return 'devchannels'
  if (pane.includes('Resume from summary')) return 'resume-full'
  if (pane.includes('Allow external CLAUDE.md file imports') && pane.includes('Enter to confirm')) return 'allow-external-imports'
  return null
}

async function dismissClaudeStartupDialog(session, action, {
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (action === 'devchannels' || action === 'allow-external-imports') {
    await tmuxExec(tmuxSocket, 'send-keys', '-t', exactTmuxTarget(session), '1')
  } else if (action === 'resume-full') {
    await tmuxExec(tmuxSocket, 'send-keys', '-t', exactTmuxTarget(session), '2')
  } else {
    return false
  }
  await sleep(500)
  // The dev-channels dialog is submitted with C-m (carriage return), not
  // Enter: measured on five wedged panes, Enter only moved the selection or
  // added a checkmark while the dialog stayed, and one C-m cleared each
  // (1, 1, 2, 2, 3 presses). Scope is this dialog path only — Enter submits
  // composer prompts fine and every injection path keeps it.
  const submitKey = action === 'devchannels' ? 'C-m' : 'Enter'
  await tmuxExec(tmuxSocket, 'send-keys', '-t', exactTmuxTarget(session), submitKey)
  // The stop condition is the dialog being gone, never a count: one dismissal
  // may not take (measured: drag-and-hud wedged 70 minutes after a single
  // send that something swallowed; marking-v2 needed two C-m; publish-state
  // needed three). Re-read immediately and confirm.
  // A loaded agent answers slower than the wait: toc-panel at 16.7% CPU took
  // eight C-m at four seconds apart before one landed, and a later re-wedge
  // took ten presses over 80 seconds at load 60 — past this loop's old
  // 60-second deadline, which gave up before the dialog answered. So the
  // settle here is generous and the outer loop's deadline must clear 80s.
  await sleep(4000)
  try {
    const { stdout } = await tmuxExec(tmuxSocket, 'capture-pane', '-t', exactTmuxTarget(session), '-p')
    if (claudeStartupDialogAction(stdout) === action) return false
  } catch {
    // A failed re-read proves nothing; report the attempt, not the outcome.
  }
  return true
}

export async function dismissDevchannels(session, {
  // Deadline clears the measured maximum: a loaded box took 80 seconds
  // (ten presses over 80s at load 60) to clear one dialog, so anything at
  // or under 80s gives up before the dialog answers and reports a working
  // fix as failed. The exit is still the dialog being gone, never a count.
  timeoutMs = 300_000,
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  noDialogGraceMs = 8000,
} = {}) {
  const deadline = Date.now() + timeoutMs
  const noDialogOkAt = Date.now() + noDialogGraceMs
  // Once an attempt has gone out, a dialog-gone read is the dismissal
  // working, not an agent that never showed a dialog: the no-dialog exit
  // below exists for clean startup, where no dialog yet may mean the agent
  // is still booting. After an attempt has gone out, the loop can only exit
  // while the same dialog persists (keep trying) or when it is gone (done).
  // Still no count: the stop condition is the dialog being gone, however
  // many attempts that took.
  let attempted = false
  while (Date.now() < deadline) {
    try {
      const { stdout } = await tmuxExec(tmuxSocket, 'capture-pane', '-t', exactTmuxTarget(session), '-p')
      const action = claudeStartupDialogAction(stdout)
      if (action) {
        // The stop condition is the dialog being gone, never the attempt:
        // keep dismissing while the SAME dialog persists, give up the loop
        // (not the agent) when it clears, and never report a dismissal that
        // did not take. Dismissing a DIFFERENT action than the one matched
        // above is answering a new question — re-read instead of acting.
        attempted = true
        const dismissed = await dismissClaudeStartupDialog(session, action, { tmuxSocket, tmuxExec, sleep })
        if (!dismissed) continue
        return true
      }
      // No dialog on this read. After an attempt went out, the dialog we saw
      // may just have cleared between reads — confirm with one more read
      // rather than trusting a single glance or waiting out the deadline.
      if (attempted) {
        await sleep(500)
        try {
          const { stdout: again } = await tmuxExec(tmuxSocket, 'capture-pane', '-t', exactTmuxTarget(session), '-p')
          if (!claudeStartupDialogAction(again)) return true
        } catch {
          // A failed confirm proves nothing; fall through and keep polling.
        }
        continue
      }
      if (Date.now() > noDialogOkAt && claudeComposerBox(stdout) && !stdout.includes('Enter to confirm')) return false
    } catch {
      // Dialog polling tolerates transient tmux capture failures until timeout.
    }
    await sleep(500)
  }
  return false
}

// Codex drives its composer through the window target; Claude through the plain
// session target. The injectors have always differed here, so anything else
// reading the same composer has to differ the same way or it reads a pane the
// keypresses are not going to.
function composerTarget(harnessKind, session) {
  return harnessKind === 'codex' ? exactTmuxWindowTarget(session) : exactTmuxTarget(session)
}

// A live harness whose composer still holds OUR kickoff never started. Press
// Enter -- that is the entire remedy -- and report what was seen and whether it
// took.
//
// It reports the pane it read and when, because the caller's job is to show that
// rather than to name a symptom: a kickoff sitting at the prompt is obvious on
// sight and opaque as a description. And it is bounded to the marker we sent, so
// it never submits a placeholder hint or something a person typed and has not
// sent.
export async function submitParkedKickoff(session, harnessKind, prompt, {
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  confirmMs = 4000,
} = {}) {
  const target = composerTarget(harnessKind, session)
  const marker = kickoffMarker(prompt)
  // `-e` keeps the attributes, and they are the only thing that distinguishes a
  // parked kickoff from a DIM GHOST of one -- a restored unsent draft or a
  // placeholder hint. Without it this function would press Enter at an empty
  // buffer and then report a healthy agent as never started.
  const read = async () => {
    const { stdout } = await tmuxExec(tmuxSocket, 'capture-pane', '-t', target, '-p', '-e')
    return String(stdout || '')
  }
  const composer = (pane) => paneComposerState(harnessKind, pane, marker, { escapes: true })
  let pane
  try {
    pane = await read()
  } catch (error) {
    // Could not look. That is not an observation of a healthy agent, and saying
    // so is the whole point of carrying it separately.
    return { observed: false, observedAt: new Date().toISOString(), pane: null, parked: false, submitted: false, error: error?.message || String(error) }
  }
  const observedAt = new Date().toISOString()
  const state = composer(pane)
  if (!state.containsMarker || state.busyAfter) {
    return { observed: true, observedAt, pane, parked: false, submitted: false }
  }
  // Our kickoff is there. That still does not say the composer has FOCUS.
  // Enter goes to the focused widget, so if a dialog is up this keystroke
  // answers the dialog -- measured on a probe with three queued kickoffs and a
  // dev-channels prompt whose highlighted default was "I am using this for local
  // development". Refuse, name it, and let the caller show the pane: a launcher
  // may not answer a question it cannot read, and that ruling has to bind the
  // code and not just the plan.
  //
  // RAW `pane`, deliberately -- not the ghost-stripped text `composer()` reads
  // two lines up. These two lines read the same variable through different
  // filters on purpose: a safety check does not take a lossily filtered input.
  // It was load-bearing while a greyscale range lived in the ghost filter, which
  // deleted the trust dialog's own `1.` and let this check pass on the pane it
  // exists to catch; that range is reverted, so today it is belt-and-braces.
  if (dialogAwaitingKeypress(pane)) {
    return { observed: true, observedAt, pane, parked: true, submitted: false, blockedByDialog: true }
  }
  await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'Enter').catch(() => {})
  const deadline = Date.now() + confirmMs
  while (Date.now() < deadline) {
    await sleep(500)
    let after
    try {
      after = await read()
    } catch {
      continue
    }
    const post = composer(after)
    if (post.busyAfter || (post.promptIndex >= 0 && !post.containsMarker)) {
      return { observed: true, observedAt, pane, parked: true, submitted: true, paneAfter: after }
    }
  }
  // Still parked. Enter-only on purpose: Meta+Enter was tried as the agy
  // fallback and measured dead (one success in six attempts on identical
  // input, unreproducible after). A long single line parked in agy's
  // composer is unsubmittable from here; the spawn path never parks one
  // (the kickoff rides --prompt-interactive), so this is the wake path
  // looking at short text or at a failure it reports honestly.
  // The kickoff stays where it is: this is the one place that
  // must NOT clear the composer, because nothing else holds the text and
  // clearing it would destroy the only copy of what the agent was asked to do.
  return { observed: true, observedAt, pane, parked: true, submitted: false, paneAfter: await read().catch(() => null) }
}

export async function injectCodexPrompt(session, prompt, {
  timeoutMs = 60_000,
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const deadline = Date.now() + timeoutMs
  const promptMarker = kickoffMarker(prompt)
  const composerState = (pane = '') => paneComposerState('codex', pane, promptMarker)
  // The status line says `model: loading` until the model is up. Read the LAST
  // status line, never the whole pane: a resumed Codex pane carries the previous
  // process's transcript, so a stale `model: loading` sits in scrollback under a
  // live ready footer and a whole-pane test blocks forever on it.
  //
  // Asking whether the last status line says loading -- rather than whether it
  // says ready -- is deliberate. `model: loading` is the only positive not-ready
  // signal Codex emits; a loaded model's footer varies with effort and provider,
  // so treating an absent ` default ·` as not-ready hangs on every model that
  // never prints one.
  // Padding is part of this. Codex's STARTUP SPLASH aligns its fields --
  // `model:     loading`, beside `directory: loading` -- while the bottom status
  // line writes the compact `model: loading`. A literal match on the compact
  // form sees nothing during the splash, and "no status line at all" then reads
  // as ready, so the paste went in while the model was genuinely still loading.
  // Measured: 1 run in 6 at a 3s deadline, with the splash still on screen.
  const MODEL_LOADING_RE = /model:\s+loading/
  const modelLoading = (pane = '') => {
    const status = pane.split('\n').findLast((line) =>
      MODEL_LOADING_RE.test(line) || (line.includes(' default') && line.includes('·')))
    return !!status && MODEL_LOADING_RE.test(status)
  }
  // Nothing may abandon this function with the prompt sitting in the composer.
  // A parked prompt is indistinguishable from a dead mint from the outside --
  // the process is alive, the session exists, and no turn was ever produced --
  // so an attempt that cannot finish leaves the composer as it found it, and the
  // caller's launch failure is then the truth about the agent.
  //
  // The keystrokes are in the composer from the moment they are sent, whether or
  // not a capture has rendered them yet -- so this is tracked on having pasted,
  // never on having SEEN the paste. Measured: gating it on the capture left 1 run
  // in 3 parked at a 3s deadline, because the retry path below abandons a paste
  // the capture had not caught up with.
  let pasted = false
  const abandonAfterPaste = async () => {
    if (!pasted) return false
    await tmuxExec(tmuxSocket, 'send-keys', '-t', exactTmuxWindowTarget(session), 'C-u').catch(() => {})
    return false
  }
  while (Date.now() < deadline) {
    try {
      const { stdout } = await tmuxExec(tmuxSocket, 'capture-pane', '-t', exactTmuxWindowTarget(session), '-p')
      const visibleTail = stdout.split('\n').slice(-20).join('\n')
      const updateDialog = visibleTail.includes('Update available!')
        && visibleTail.includes('Skip until next version')
        && visibleTail.includes('Press enter to continue')
      if (updateDialog) {
        await tmuxExec(tmuxSocket, 'send-keys', '-t', exactTmuxWindowTarget(session), '2')
        await sleep(200)
        await tmuxExec(tmuxSocket, 'send-keys', '-t', exactTmuxWindowTarget(session), 'Enter')
        await sleep(500)
        continue
      }
      // A resumed Codex pane contains its durable transcript. Startup warnings
      // in that transcript may belong to the previous process, so they cannot
      // decide whether this prompt delivery succeeded. The paste-marker check
      // below is the authority for delivery in the current process.
      const promptReady = stdout.split('\n').some((line) => line.trimStart().startsWith('›'))
      const busy = ['Working', 'Transmuting', 'Thinking', 'esc to interrupt', 'ESC to interrupt'].some((marker) => stdout.includes(marker))
      const mcpStarting = stdout.includes('Starting MCP servers')
      // Wait for the model BEFORE pasting, not after. Waiting after the paste is
      // what parked prompts in the composer: the wait shared one deadline with
      // harness startup, MCP startup and the paste, so on a loaded box it was
      // the wait that ran out of budget -- and it ran out holding a full
      // composer that nothing ever submitted. Gating the paste on the same
      // signal costs the same wait and cannot produce that state.
      if (promptReady && !busy && !mcpStarting && !modelLoading(stdout)) {
        // Escape cancels Codex MCP startup even after the prompt first appears.
        // A directly observed ready prompt is cleared with C-u; Escape is never a startup action.
        await tmuxExec(tmuxSocket, 'send-keys', '-t', exactTmuxWindowTarget(session), 'C-u')
        await sleep(200)
        pasted = true
        for (let offset = 0; offset < prompt.length; offset += 800) {
          await tmuxExec(tmuxSocket, 'send-keys', '-t', exactTmuxWindowTarget(session), '-l', prompt.slice(offset, offset + 800))
          await sleep(25)
        }
        await sleep(500)
        const shown = await tmuxExec(tmuxSocket, 'capture-pane', '-t', exactTmuxWindowTarget(session), '-p').catch(() => ({ stdout: '' }))
        // Not visible yet. Retrying is safe -- the next attempt opens with C-u --
        // but the text is already in there, so the exit below has to clear it.
        if (!composerState(shown.stdout).containsMarker) continue
        await tmuxExec(tmuxSocket, 'send-keys', '-t', exactTmuxWindowTarget(session), 'Enter')
        while (Date.now() < deadline) {
          await sleep(500)
          let submitted
          try {
            submitted = await tmuxExec(tmuxSocket, 'capture-pane', '-t', exactTmuxWindowTarget(session), '-p')
          } catch {
            continue
          }
          const state = composerState(submitted.stdout)
          if (state.busyAfter) return true
          if (state.promptIndex >= 0 && !state.containsMarker) return true
          // Still in the composer. Re-send Enter rather than waiting it out: a
          // submitted prompt has already left the composer, so Enter on an empty
          // one does nothing, which makes the retry safe to repeat.
          await tmuxExec(tmuxSocket, 'send-keys', '-t', exactTmuxWindowTarget(session), 'Enter').catch(() => {})
        }
        return await abandonAfterPaste()
      }
    } catch {
      // Prompt polling tolerates transient tmux capture failures until timeout.
    }
    await sleep(1000)
  }
  // Out of budget. If anything was ever pasted it is still in the composer, and
  // this is the last chance to take it back out.
  return await abandonAfterPaste()
}

// What the kickoff injector may clear from a composer: blank rows, and the
// lone `1` a dev-channels dismissal leaves when it lands after the dialog has
// closed. Anything else may be a person's draft and is never touched.
function claudeStartupResidue(rows) {
  const filled = rows.filter(Boolean)
  return filled.length === 0 || (filled.length === 1 && filled[0] === '1')
}

// `owned` is the runtime the launch started (captureSessionRuntime). Given
// it, every read and keystroke goes to that pane, and every keystroke of any
// kind (a dialog answer, a C-u, the kickoff) waits on a check that the pane
// still holds that process; the first failed check ends the injection with
// nothing sent. A lone `1` is cleared only on that verified runtime.
export async function injectClaudePrompt(session, prompt, {
  timeoutMs = 60_000,
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  listProcesses = listProcessStarts,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  dialogGraceMs = null,
  // Typed before Claude has listed the tlda tools, the kickoff runs without
  // them (shared/mcp-ready.mjs); the prompt is drawn seconds earlier.
  mcpReadyFile = null,
  owned = null,
  report = {},
} = {}) {
  const deadline = Date.now() + timeoutMs
  const target = exactTmuxTarget(owned ? owned.paneId : session)
  const promptMarker = kickoffMarker(prompt)
  const composerState = (pane = '') => paneComposerState('claude', pane, promptMarker)
  let lostOwnership = false
  const exec = owned
    ? async (socket, command, ...args) => {
      if (command === 'send-keys' && (lostOwnership || !(await runtimeStillOwned(owned, { tmuxSocket, tmuxExec, listProcesses })))) {
        lostOwnership = true
        throw new Error(`pane ${owned.paneId} no longer holds the runtime this launch started`)
      }
      return tmuxExec(socket, command, ...args)
    }
    : tmuxExec
  const keys = (key) => exec(tmuxSocket, 'send-keys', '-t', target, key)
  const notOwned = () => {
    report.stage = 'runtime-not-owned'
    return false
  }
  report.stage = 'prompt-not-seen'
  await dismissDevchannels(target, {
    timeoutMs: Math.min(15_000, timeoutMs),
    tmuxSocket,
    tmuxExec: exec,
    sleep,
    ...(dialogGraceMs === null ? {} : { noDialogGraceMs: dialogGraceMs }),
  })
  let blankRowsCleared = false
  while (Date.now() < deadline) {
    if (lostOwnership) return notOwned()
    try {
      const { stdout } = await tmuxExec(tmuxSocket, 'capture-pane', '-t', target, '-p')
      const action = claudeStartupDialogAction(stdout)
      if (action) {
        await dismissClaudeStartupDialog(target, action, { tmuxSocket, tmuxExec: exec, sleep })
        await sleep(3000)
        continue
      }
      const lower = stdout.toLowerCase()
      if (stdout.includes('Paste text') || lower.includes('paste mode')) {
        await keys('Enter')
        await sleep(500)
        continue
      }
      // Idle is read from the plain pane (the footer's `esc to interrupt` is
      // dim); the input rows from an `-e` one, so a dim placeholder is not
      // taken for input.
      const box = claudeComposerBox(stdout)
      if (!box || box.busy) {
        await sleep(1000)
        continue
      }
      if (mcpReadyFile && !mcpToolsListed(mcpReadyFile)) {
        report.stage = 'mcp-tools-not-listed'
        await sleep(250)
        continue
      }
      const { stdout: shown } = await tmuxExec(tmuxSocket, 'capture-pane', '-t', target, '-p', '-e')
      const rows = claudeComposerBox(shown, { escapes: true })?.rows
      if (!rows) {
        await sleep(250)
        continue
      }
      if (!claudeStartupResidue(rows)) {
        report.stage = 'composer-occupied'
        report.composerChars = rows.join('\n').trim().length
        await sleep(500)
        continue
      }
      // One C-u takes one row out of the box. After clearing, the loop reads
      // the pane again from the top, so the reads just above are always the
      // last look before typing: idle, tools listed, composer empty.
      const filled = rows.some(Boolean)
      if (filled || (rows.length > 1 && !blankRowsCleared)) {
        if (!filled) blankRowsCleared = true
        for (const _row of rows) {
          await keys('C-u')
          await sleep(100)
        }
        await sleep(200)
        continue
      }
      // From the first key of the prompt on, a failure cannot say how much
      // reached the pane, so nothing here types again.
      report.stage = 'submit-unconfirmed'
      let promptSent = false
      try {
        await keys(prompt)
        promptSent = true
        await sleep(300)
        await keys('Enter')
      } catch (error) {
        // Refused before the first key: nothing was typed.
        if (lostOwnership && !promptSent) return notOwned()
        report.error = `tmux send-keys failed: ${error.message}`
        await keys('C-u').catch(() => {})
        return false
      }
      // Confirm the submission instead of assuming it. This used to `return
      // true` here, having looked at nothing after the keypress -- so a
      // kickoff parked in Claude's composer reported as delivered and every
      // caller believed it. Codex at least knew when it had failed.
      while (Date.now() < deadline) {
        await sleep(500)
        let submitted
        try {
          submitted = await tmuxExec(tmuxSocket, 'capture-pane', '-t', target, '-p')
        } catch {
          continue
        }
        const state = composerState(submitted.stdout)
        if (state.busyAfter || (state.promptIndex >= 0 && !state.containsMarker)) {
          report.stage = 'submitted'
          return true
        }
        // A submitted prompt has already left the composer, so Enter on an
        // empty one does nothing, which makes the retry safe to repeat.
        await keys('Enter').catch(() => {})
      }
      // Never abandon a loaded composer: see injectCodexPrompt.
      await keys('C-u').catch(() => {})
      return false
    } catch {
      // Prompt polling tolerates transient tmux capture failures until timeout.
    }
    await sleep(1000)
  }
  return lostOwnership ? notOwned() : false
}

// agy shows a workspace trust dialog on first launch per cwd ("Do you trust
// the contents of this project?", default-highlight Yes). Confirming it is
// safe to automate: the cwd is the daemon's own launch choice. Pre-trust
// (ensureAgyProjectTrusted) usually already covered the cwd, so this is the
// race net, not the path. Approval
// dialogs ("Run this command?", "Allow access to this file?") are NEVER
// confirmed here; they surface as blockedByDialog for a human or a bypass
// flag configured by the operator.
function agyTrustConfirmable(pane = '') {
  if (!AGY_TRUST_DIALOG_RE.test(pane)) return false
  if (AGY_APPROVAL_RE.test(pane)) return false
  return pane.split('\n').some((line) =>
    line.trimStart().startsWith('>') && line.includes('Yes, I trust this folder'))
}

function agyApprovalBlocking(pane = '') {
  return AGY_APPROVAL_RE.test(pane)
}

export async function injectAgyPrompt(session, prompt, {
  timeoutMs = 60_000,
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  report = null,
} = {}) {
  const deadline = Date.now() + timeoutMs
  const promptMarker = kickoffMarker(prompt)
  const composerState = (pane = '') => paneComposerState('agy', pane, promptMarker)
  const target = exactTmuxTarget(session)
  const read = async () => String((await tmuxExec(tmuxSocket, 'capture-pane', '-t', target, '-p')).stdout || '')
  let lastPane = ''
  const note = (stage, pane) => {
    if (!report || typeof report !== 'object') return
    report.stage = stage
    report.pane = String(pane || '').slice(-2000)
  }
  // Settle startup: confirm the workspace trust dialog when it is up, refuse
  // approval dialogs, and wait for the idle composer. The trust answer is the
  // only keystroke this function ever aims at a dialog. Readiness is POSITIVE
  // (a `>` composer line with no trust question and no live turn), never the
  // absence of a dialog: right after spawn the pane holds the launch shell,
  // which has neither, and pasting there types the prompt as a shell command.
  // Measured: the first e2e pasted E2E-PING into zsh while agy was still
  // booting, then sat unconfirmed at the trust dialog it never waited for.
  while (Date.now() < deadline) {
    let pane
    try {
      pane = await read()
      lastPane = pane
    } catch {
      await sleep(1000)
      continue
    }
    if (agyApprovalBlocking(pane)) {
      note('approval-blocked', pane)
      return false
    }
    if (agyTrustConfirmable(pane)) {
      await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'Enter').catch(() => {})
      await sleep(1000)
      continue
    }
    const state = composerState(pane)
    // Busy (a turn already running) means someone else is driving; do not
    // pile on. No composer line yet means the TUI is still booting; wait.
    if (state.busyAfter || state.promptIndex < 0) {
      await sleep(1000)
      continue
    }
    break
  }
  if (Date.now() >= deadline) {
    note('settle-timeout', lastPane)
    return false
  }
  // Paste literally in chunks (shell never sees the text) and submit with a
  // plain Enter -- measured 4/4 across idle and post-response states, and the
  // hostile prompt (quotes, vars, backticks, backslashes, Unicode, long)
  // arrived intact. No pre-clear: agy's C-u behavior is unverified, and a
  // blind control key is worse than appending; launch paths inject into a
  // fresh composer, and a non-empty composer holding foreign text fails the
  // marker check below rather than submitting someone else's words.
  for (let offset = 0; offset < prompt.length; offset += 800) {
    await tmuxExec(tmuxSocket, 'send-keys', '-t', target, '-l', prompt.slice(offset, offset + 800))
    await sleep(25)
  }
  // The keystrokes land instantly but the TUI paints asynchronously: 500ms
  // after a paste the composer can show a PREFIX of the text (measured: 18
  // of 46 chars), which reads as "not parked". Poll for the paint to catch
  // up; only the single paste above ever happens, so waiting cannot duplicate.
  let shown = ''
  const paintDeadline = Date.now() + 8000
  while (Date.now() < deadline && Date.now() < paintDeadline) {
    await sleep(500)
    try {
      shown = await read()
    } catch {
      continue
    }
    if (agyApprovalBlocking(shown)) {
      note('approval-blocked', shown)
      return false
    }
    if (composerState(shown).containsMarker || composerState(shown).busyAfter) break
  }
  if (agyApprovalBlocking(shown)) {
    note('approval-blocked', shown)
    return false
  }
  // Still not visibly parked and no turn started: a repaste would duplicate
  // the prompt, so report failure instead.
  if (!composerState(shown).containsMarker && !composerState(shown).busyAfter) {
    note('paint-timeout', shown)
    return false
  }
  await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'Enter')
  let submitted = ''
  while (Date.now() < deadline) {
    await sleep(500)
    try {
      submitted = await read()
    } catch {
      continue
    }
    if (agyApprovalBlocking(submitted)) {
      note('approval-blocked', submitted)
      return false
    }
    const state = composerState(submitted)
    if (state.busyAfter) {
      note('submitted', submitted)
      return true
    }
    if (state.promptIndex >= 0 && !state.containsMarker) {
      note('submitted', submitted)
      return true
    }
    // Still parked: Enter on an empty composer is a no-op once submitted, so
    // the retry is safe to repeat. It is NOT sent blindly at dialogs: the
    // approval check above runs first on every pass.
    await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'Enter').catch(() => {})
  }
  // Out of budget with our text in the composer. Enter-only on purpose:
  // Meta+Enter was tried as the fallback and measured dead (one success in
  // six attempts on identical input, unreproducible after). This injector
  // only ever carries short text now -- the rendezvous wake and the notify
  // path -- and short text submits on Enter; a long single line is
  // unsubmittable from the composer, which is why the kickoff rides
  // --prompt-interactive instead of coming through here.
  // Unlike the codex injector
  // this does not withdraw it: no verified composer-clear key exists for agy,
  // and destroying the only copy of the kickoff is worse than leaving it
  // parked where the wake path's submitParkedKickoff can see and resubmit it.
  note('submit-timeout', submitted || shown)
  return false
}

// The agy kickoff rendezvous: what the spawn paths call INSTEAD of pasting
// the kickoff. The kickoff already rode --prompt-interactive, so turn 1 is
// the standby reply; this waits for that turn to end (STANDBY42 in the
// transcript, idle composer) AND for the MCP server child to exist, sleeps
// past the handshake/injection margin, then injects the short login wake.
// Both waits run in one poll loop because they overlap in time (~15-25s
// each); sequential waits would blow the 60s server login deadline. Same
// (session, { tmuxSocket, report }) shape as the injector it replaces at
// the spawn sites, same true/false contract, richer stages.
export async function rendezvousAgyKickoff(session, {
  timeoutMs = 150_000,
  mcpSettleMs = 12_000,
  tmuxSocket = process.env.TMUX_SOCKET || null,
  tmuxExec = tmux,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  report = null,
  runtimeState = sessionRuntimeState,
  injectShort = (target, text, opts) => injectAgyPrompt(target, text, opts),
} = {}) {
  const deadline = Date.now() + timeoutMs
  const target = exactTmuxTarget(session)
  const read = async () => String((await tmuxExec(tmuxSocket, 'capture-pane', '-t', target, '-p')).stdout || '')
  const standbyState = (pane = '') => paneComposerState('agy', pane, AGY_STANDBY_MARKER)
  let lastPane = ''
  const note = (stage, pane) => {
    if (!report || typeof report !== 'object') return
    report.stage = stage
    report.pane = String(pane || '').slice(-2000)
  }
  let standbyDone = false
  let mcpDone = false
  let runtimePolls = 0
  while (Date.now() < deadline) {
    let pane
    try {
      pane = await read()
      lastPane = pane
    } catch {
      await sleep(1000)
      continue
    }
    if (agyApprovalBlocking(pane)) {
      note('approval-blocked', pane)
      return false
    }
    if (agyTrustConfirmable(pane)) {
      await tmuxExec(tmuxSocket, 'send-keys', '-t', target, 'Enter').catch(() => {})
      await sleep(1000)
      continue
    }
    if (!standbyDone) {
      const state = standbyState(pane)
      // STANDBY42 in the transcript AND an idle composer: the marker alone
      // also matches mid-turn (the -i prompt echoes it), and the composer
      // alone goes idle on boot before the turn starts.
      if (pane.includes(AGY_STANDBY_MARKER) && state.promptIndex >= 0 && !state.busyAfter) {
        standbyDone = true
        note('standby', pane)
      }
    }
    // The process probe costs a ps fork; the pane read above is the fast
    // loop, this rides every fifth pass.
    if (!mcpDone && runtimePolls++ % 5 === 0) {
      try {
        if ((await runtimeState(session, { tmuxSocket }))?.mcp) {
          mcpDone = true
          note('mcp-ready', pane)
        }
      } catch {
        // A failed look is not absence; keep polling.
      }
    }
    if (standbyDone && mcpDone) break
    await sleep(1000)
  }
  if (!standbyDone || !mcpDone) {
    note(!standbyDone ? 'standby-timeout' : 'mcp-timeout', lastPane)
    return false
  }
  // mcp:true leads usable tools by the node boot plus handshake (~9s
  // measured); the standby turn usually covers it, the margin covers the
  // rest. Waking into tools that are not there yet burns the wake.
  await sleep(mcpSettleMs)
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    note('wake-timeout', lastPane)
    return false
  }
  const wakeReport = {}
  const woken = await injectShort(session, AGY_WAKE_LOGIN_TEXT, {
    timeoutMs: Math.min(remaining, 60_000),
    tmuxSocket,
    tmuxExec,
    sleep,
    report: wakeReport,
  })
  if (!woken) {
    note(wakeReport.stage ? `wake-${wakeReport.stage}` : 'wake-failed', wakeReport.pane || lastPane)
    return false
  }
  note('woken', wakeReport.pane || lastPane)
  return true
}

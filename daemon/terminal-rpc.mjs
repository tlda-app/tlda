import { execFile } from 'child_process'
import { promisify } from 'util'
import { chmodSync, constants as fsConstants } from 'node:fs'
import { access as accessCb } from 'node:fs/promises'
import { arch as osArch, platform as osPlatform } from 'node:os'
import { dirname, join as joinPath } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  terminalBackscrollCaptureArgs,
  terminalVisibleCaptureArgs,
  trimTerminalSeedBlankRows,
} from '../shared/terminal-seed.mjs'
import { acquirePaneInputLock } from '../shared/pane-input-lock.mjs'
import { agyComposerHoldsExactly, agyComposerRegion } from '../shared/agy-composer.mjs'
import { createTerminalNoticeGate } from '../mcp-server/lib/terminal-notice-gate.mjs'
import { assertTerminalTextInputAllowed } from '../shared/terminal-input-policy.mjs'
import { systemMessage } from '../shared/terminal-system-markers.mjs'
import { exactTmuxTarget, exactTmuxTargets, exactTmuxWindowTarget } from '../shared/tmux-target.mjs'
import { mspInterruptSession, readMuseServeSessionState } from '../agent-runtime/muse-serve-ops.mjs'
import { findLiveSessionProcess as defaultFindLiveSessionProcess } from '../agent-launch/tmux.mjs'

const execFileP = promisify(execFile)
const SAFE_SESSION_RE = /^[^\s:\x00-\x1f]+$/
const QUEUED_LINE_RE = /^\s*←\s/
const ANSI_SGR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const AGY_QUEUED_HINT_RE = /\(alt\+m to send immediately\)|Press up to edit queued messages/i
const AGY_QUEUED_ITEM_RE = /^\s*▸\s+\S/m
const AGY_WORKING_HINT_RE = /esc to cancel|\(alt\+m to send immediately\)|Press up to edit queued messages/i
const AGY_BRAILLE_SPINNER_RE = /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⢿⣻⣽⣾⣷⣯⣟⡿]\s+\S/m
const AGY_APPROVAL_PROMPT_RE = /Waiting for approval|Allow once/i

function cleanPaneText(pane, stripAnsi = null) {
  const raw = String(pane || '')
  return typeof stripAnsi === 'function' ? stripAnsi(raw) : raw.replace(ANSI_SGR_RE, '')
}
function tmuxSessionAlreadyGone(error) {
  const text = `${error?.stderr || ''}\n${error?.stdout || ''}\n${error?.message || ''}`
  return /no server running/i.test(text)
    || /no sessions?/i.test(text)
    || /can't find session/i.test(text)
    || /no session/i.test(text)
}

// node-pty shells process setup through a prebuilt spawn-helper binary, and
// the bit must be set or every spawn fails `posix_spawnp failed` -- which is
// exactly a terminal hover that seeds (capture-pane works) and then never
// updates (the PTY attach dies). The repo postinstall chmods it, but deploy
// releases install fresh without an effective postinstall (measured
// 2026-09-24: every retained release had -rw-r--r--), so the daemon heals its
// own dependency rather than trusting the install. Best-effort by design: if
// the chmod fails the spawn fails loudly as before. `helperPath` overrides
// the derived path for tests, so the suite never touches the real binary.
export function nodePtySpawnHelperPath() {
  const entryUrl = import.meta.resolve('node-pty')
  const pkgRoot = dirname(dirname(fileURLToPath(entryUrl)))
  return joinPath(pkgRoot, 'prebuilds', `${osPlatform()}-${osArch()}`, 'spawn-helper')
}

export async function ensureSpawnHelperExecutable({ log = null, helperPath = null } = {}) {
  const tell = (level, msg) => { try { log?.[level]?.(msg) } catch { /* logging never breaks PTY setup */ } }
  try {
    const helper = helperPath || nodePtySpawnHelperPath()
    try {
      await accessCb(helper, fsConstants.X_OK)
      return helper
    } catch {
      // Not executable (or missing): fall through to the chmod, whose own
      // failure is caught below and leaves today's loud failure in place.
    }
    chmodSync(helper, 0o755)
    tell('info', `terminal-watch: set +x on node-pty spawn-helper at ${helper}`)
    return helper
  } catch (e) {
    tell('warn', `terminal-watch: could not ensure spawn-helper executable: ${e?.message || e}`)
    return null
  }
}

// agy (1.5.3, measured 2026-11-09) cancels a running turn with Escape, like
// every other harness; its Alt+M (tmux 'M-m') sends a queued message
// immediately and leaves the turn running. So a hard interrupt is Escape
// everywhere, and only the soft interrupt, which promotes a queued message,
// uses Alt+M for agy.
export function softInterruptKeyForKind(sessionKind) {
  return sessionKind === 'agy' ? 'M-m' : 'Escape'
}

export function promptAcceptanceInput(acceptKey = '1') {
  if (acceptKey === 'Enter') return { pty: '\r', tmuxKeys: ['Enter'] }
  return { pty: `${acceptKey}\r`, tmuxKeys: [acceptKey, 'Enter'] }
}

export function createTerminalRpc({
  tmuxArgs,
  log,
  sendMsg,
  detectPrompt,
  stripAnsi,
  promptCooldowns,
  surfacedPrompts,
  alivenessCache,
  thinkingSpinnerRe,
  interruptHintRe,
  thinkingScanLines,
  terminalSizePollMs,
  decideTerminalWatchExit,
  ptyModuleImpl = null,
  onArmAgent,
  onArmBySession,
  onSessionInventoryChanged,
  onSessionKilled = null,
  onPlanModeSeen,
  onPlanModeGone,
  hasPlanMode,
  resolveAgentRoute,
  validateTmuxOwner,
  resolveTerminalAgent,
  daemonKey = null,
  resolveMintSession = null,
  resolveMuseServeSend = null,
  resolveMuseServeInterrupt = mspInterruptSession,
  resolveMuseServeState = readMuseServeSessionState,
  guardAutomaticHibernation = null,
  terminalInputAllowed = false,
  execFileImpl = execFileP,
  findLiveSessionProcess = null,
  observeSessionOwner = null,
  killExitTimeoutMs = 2500,
  killExitPollMs = 50,
  noticeGate = () => createTerminalNoticeGate(),
  agyDoorbellSettlePollMs = 500,
  agyDoorbellSettlePolls = 6,
}) {
  if (typeof onSessionInventoryChanged !== 'function') {
    throw new Error('createTerminalRpc requires onSessionInventoryChanged')
  }
  const TMUX_ARGS = tmuxArgs || []
  const TERMINAL_SIZE_POLL_MS = terminalSizePollMs || 5000
  const terminalWatchPtys = new Map()
  let ptyModule = ptyModuleImpl

  function checkSession(session) {
    if (!session || !SAFE_SESSION_RE.test(session)) {
      throw new Error(`unsafe tmux session name: ${session}`)
    }
  }

  function checkTmuxOwner(agentId, sessionId, tmuxSession) {
    if (!agentId || !validateTmuxOwner) return
    const result = validateTmuxOwner({ agentId, sessionId, tmuxSession })
    if (result === false) throw new Error(`tmux endpoint ownership rejected for ${agentId}/${tmuxSession}`)
  }

  function resolveTerminalEndpoint({ agent_id, agentId } = {}, { allowUnavailable = false } = {}) {
    const fleetId = agent_id || agentId
    if (!fleetId) throw new Error('agent id required')
    if (!resolveTerminalAgent) throw new Error('terminal agent resolution unavailable')
    const row = resolveTerminalAgent({ agentId: fleetId })
    if (!row) {
      if (allowUnavailable) return { unavailable: true, reason: 'terminal already unavailable', agentId: fleetId }
      throw new Error(`terminal unavailable for ${fleetId}`)
    }
    if (!row.tmuxSession || !row.sessionId) {
      if (allowUnavailable) return { unavailable: true, reason: 'terminal already unavailable', agentId: row.id || fleetId }
      throw new Error(`terminal unavailable for ${fleetId}`)
    }
    return { tmuxSession: row.tmuxSession, sessionId: row.sessionId, agentId: row.id, sessionKind: row.sessionKind || null }
  }

  async function tmux(...args) {
    return execFileImpl('tmux', [...TMUX_ARGS, ...exactTmuxTargets(args)], {
      timeout: 5000,
      encoding: 'utf8',
      env: { ...process.env, TMUX: '', TMUX_PANE: '' },
    })
  }

  async function autoAcceptPrompt(tmuxSession, reason, acceptKey = '1', opts = {}) {
    // Serialized with every other synthetic writer to this pane. A busy lock
    // skips this accept rather than waiting it out: accepts retry naturally
    // (cooldowns, capture polling, the prompt sweep), so waiting would only
    // stall those loops behind an unrelated transaction. Callers already
    // inside a transaction pass lockHeld to avoid self-deadlock.
    const lockHeld = opts.lockHeld === true
    let lock = null
    if (!lockHeld) {
      try {
        lock = await acquirePaneInputLock(tmuxSession, { timeoutMs: 5000, op: 'daemon-auto-accept', log })
      } catch (e) {
        if (e?.code === 'PANE_INPUT_LOCK_TIMEOUT') {
          log.info(`auto-accept skipped in ${tmuxSession}: pane input lock busy`)
          return false
        }
        throw e
      }
    }
    try {
      const input = promptAcceptanceInput(acceptKey)
      const ptyState = terminalWatchPtys.get(tmuxSession)
      if (ptyState?.alive) {
        ptyState.pty.write(input.pty)
      } else {
        for (const [index, key] of input.tmuxKeys.entries()) {
          if (index > 0) await new Promise(r => setTimeout(r, 100))
          await tmux('send-keys', '-t', tmuxSession, key)
        }
      }
      log.info(`auto-accepted prompt (${reason}, key=${acceptKey}) in ${tmuxSession}`)
      return true
    } catch (e) {
      log.error(`auto-accept failed in ${tmuxSession}: ${e.message}`)
      return false
    } finally {
      lock?.release()
    }
  }

  // Order, not distance, is what makes a prompt current: the last prompt glyph
  // on screen is ready input as long as no busy marker printed after it. A
  // fixed last-6-lines tail was clipping the prompt out of consideration
  // whenever footer/status content (a context-usage line, a rotating tip, a
  // permission-mode indicator) rendered below the input box, misreporting a
  // genuinely ready terminal as not-ready. Scanning the full (already-bounded,
  // see capturePaneTail's own -S limit) capture preserves the "stale busy text
  // above the prompt doesn't block" guarantee via ordering alone.
  function terminalInputReady(pane, { requireEmpty = false } = {}) {
    const text = stripAnsi ? stripAnsi(pane || '') : String(pane || '')
    const lines = text.split('\n').filter(line => line.trim())
    const promptIndex = lines.findLastIndex(line => line.includes('❯') || line.trimStart().startsWith('›'))
    const busyIndex = lines.findLastIndex(line =>
      ['Thinking', 'Working', 'Transmuting', 'ESC to interrupt', 'esc to interrupt', 'Starting MCP servers'].some(marker => line.includes(marker)) ||
      line.includes('✻'))
    if (promptIndex < 0 || promptIndex <= busyIndex) return false
    if (requireEmpty) {
      const promptLine = lines[promptIndex]
      const glyphIndex = Math.max(promptLine.lastIndexOf('❯'), promptLine.lastIndexOf('›'))
      if (promptLine.slice(glyphIndex + 1).trim()) return false
    }
    return true
  }

  async function waitForTerminalInputReady(tmuxSession, timeoutMs = 0, { requireEmpty = false, lockHeld = false } = {}) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
    while (Date.now() < deadline) {
      try {
        const pane = await capturePaneTail(tmuxSession)
        const prompt = detectPrompt(pane)
        if (prompt.type === 'auto-accept') {
          await autoAcceptPrompt(tmuxSession, prompt.reason, prompt.acceptKey, { lockHeld })
        } else if (terminalInputReady(pane, { requireEmpty })) {
          return true
        }
      } catch {
        // Prompt polling tolerates transient tmux capture failures until timeout.
      }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    return false
  }

  async function pasteLiteralText(tmuxSession, text) {
    const buffer = `tlda-notify-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    await tmux('set-buffer', '-b', buffer, text)
    await tmux('paste-buffer', '-dp', '-b', buffer, '-t', tmuxSession)
  }

  async function rpcSendKey(args = {}) {
    if (!resolveAgentRoute) throw new Error('agent route resolution unavailable')
    const { tmux_session: tmuxSession } = resolveAgentRoute(args)
    const { key } = args
    checkSession(tmuxSession)
    if (!key) throw new Error('missing key')
    assertTerminalTextInputAllowed(terminalInputAllowed, 'send-key', { key })
    onArmBySession(tmuxSession)
    const tmuxKey = key.replace(/^ctrl\+(.)/i, (_, c) => `C-${c}`)
    const lock = await acquirePaneInputLock(tmuxSession, { timeoutMs: 30000, op: 'daemon-send-key', log })
    try {
      await tmux('send-keys', '-t', tmuxSession, tmuxKey)
    } finally {
      lock.release()
    }
    return { ok: true }
  }

  async function rpcSendText(args = {}) {
    assertTerminalTextInputAllowed(terminalInputAllowed, 'send-text')
    // Muse agents take the MSP path when a serve session is bound: text becomes
    // a turn over the bridge socket, never terminal keystrokes. Every other
    // kind keeps the pty/tmux path below untouched.
    if (resolveMuseServeSend && args?.agent_id) {
      const routed = await resolveMuseServeSend({ agentId: args.agent_id, text: args.text })
      if (routed) return routed
    }
    return writeTextToTerminal(args)
  }

  async function notifyConnectionDisconnected({ agent_id } = {}) {
    return writeTextToTerminal({
      agent_id,
      text: systemMessage(`The tlda connection seems disconnected. Consider running: tlda-dev restart-mcp ${agent_id}`),
      enter: true,
      enter_delay_ms: 0,
      literal_text: true,
      ready_timeout_ms: 1,
      require_ready: true,
      require_empty_prompt: true,
      // Recovery nudge for a silent agent: may steal a stuck input lock.
      break_glass: true,
    })
  }

  // The actual write. `rpcSendText` is the user-input door and is gated; this
  // is not, because a server-originated notification is not terminal text
  // input. Gating both meant the policy that stops the browser typing into a
  // terminal also stopped agents being notified at all.
  async function writeTextToTerminal(args = {}) {
    if (!resolveAgentRoute) throw new Error('agent route resolution unavailable')
    const { tmux_session: tmuxSession } = resolveAgentRoute(args)
    const { text, enter, enter_delay_ms, literal_text, ready_timeout_ms, clear_before_text, use_pty = true, require_ready = false, require_empty_prompt = false } = args
    checkSession(tmuxSession)
    onArmBySession(tmuxSession)
    // Serialized with every other synthetic writer to this pane -- agent
    // sidecars waking their own agent included. Recovery callers (disconnect
    // nudges) pass break_glass to steal a stuck lock sooner.
    let paneLock = null
    try {
      paneLock = await acquirePaneInputLock(tmuxSession, {
        timeoutMs: 30000,
        op: 'daemon-send-text',
        breakGlass: args.break_glass === true,
        log,
      })
    } catch (e) {
      if (e?.code === 'PANE_INPUT_LOCK_TIMEOUT') return { ok: false, reason: 'pane-input-lock-busy', via: 'none' }
      throw e
    }
    try {
      const readyTimeoutMs = Math.max(0, Number(ready_timeout_ms) || 0)
      if (readyTimeoutMs > 0) {
        const ready = await waitForTerminalInputReady(tmuxSession, readyTimeoutMs, { requireEmpty: require_empty_prompt, lockHeld: true })
        if (!ready && require_ready) return { ok: false, reason: 'terminal-not-ready', via: 'none' }
      }
      // A live tmux can still be unable to consume task text. Clear only prompts
      // already classified as safe auto-accepts before injecting the queued text;
      // unknown, permission, and choice prompts remain untouched.
      try {
        const pane = await capturePaneTail(tmuxSession)
        const prompt = detectPrompt(pane)
        if (prompt.type === 'auto-accept') {
          await autoAcceptPrompt(tmuxSession, prompt.reason, prompt.acceptKey, { lockHeld: true })
        }
      } catch {
        // Capture is advisory. Preserve the existing send path when unavailable.
      }
      const pty = use_pty && terminalWatchPtys.get(tmuxSession)?.alive
        ? terminalWatchPtys.get(tmuxSession).pty
        : null
      if (pty) {
        if (clear_before_text) pty.write('\x15')
        if (text) pty.write(text)
        if (enter !== false) {
          const delay = Number(enter_delay_ms ?? 120)
          if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
          await tmux('send-keys', '-t', tmuxSession, 'Enter')
        }
        return { ok: true, via: 'pty' }
      }
      if (clear_before_text) await tmux('send-keys', '-t', tmuxSession, 'C-u')
      if (text) {
        if (literal_text) await pasteLiteralText(tmuxSession, text)
        else await tmux('send-keys', '-t', tmuxSession, '--', text)
      }
      if (enter !== false) {
        const delay = Number(enter_delay_ms ?? 120)
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
        await tmux('send-keys', '-t', tmuxSession, 'Enter')
      }
      return { ok: true, via: 'tmux' }
    } finally {
      paneLock.release()
    }
  }

  async function gooseKickSend({ tmux_session, text }) {
    checkSession(tmux_session)
    const lock = await acquirePaneInputLock(tmux_session, { timeoutMs: 30000, op: 'daemon-goose-kick', log })
    try {
      if (text) await tmux('send-keys', '-t', tmux_session, '--', text)
      await new Promise(r => setTimeout(r, 300))
      await tmux('send-keys', '-t', tmux_session, 'Enter')
    } finally {
      lock.release()
    }
    return { ok: true, via: 'tmux-sendkeys' }
  }

  async function rpcCapturePane(args = {}) {
    if (!resolveAgentRoute) throw new Error('agent route resolution unavailable')
    const route = resolveAgentRoute(args, { requireSession: false })
    const tmuxSession = route.tmux_session
    const sessionId = route.session_id
    const agentId = route.agent_id
    const { lines, visible } = args
    checkSession(tmuxSession)
    const captureArgs = visible
      ? terminalVisibleCaptureArgs(tmuxSession, { ansi: true })
      : terminalBackscrollCaptureArgs(tmuxSession, lines, { ansi: true })
    const { stdout } = await execFileImpl('tmux',
      [...TMUX_ARGS, ...captureArgs],
      { timeout: 5000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
    const prompt = detectPrompt(stdout)
    if (prompt.type === 'auto-accept') {
      const lastAction = promptCooldowns.get(tmuxSession)
      if (!lastAction || Date.now() - lastAction >= 10_000) {
        promptCooldowns.set(tmuxSession, Date.now())
        autoAcceptPrompt(tmuxSession, prompt.reason, prompt.acceptKey)
        if (agentId) sendMsg({ type: 'prompt-auto-accepted', agent_id: agentId, reason: prompt.reason, ts: new Date().toISOString() })
      }
    } else if (prompt.type === 'surface' && agentId) {
      if (surfacedPrompts.get(tmuxSession) !== prompt.reason) {
        surfacedPrompts.set(tmuxSession, prompt.reason)
        sendMsg({ type: 'terminal_attention', agent_id: agentId, text: prompt.reason, reason: prompt.reason, snippet: prompt.snippet || null })
      }
    } else {
      surfacedPrompts.delete(tmuxSession)
    }
    return { ok: true, pane: stdout }
  }

  async function capturePaneTail(tmux_session, lines = 50) {
    const cap = await execFileImpl('tmux',
      [...TMUX_ARGS, ...terminalBackscrollCaptureArgs(tmux_session, lines)],
      { timeout: 3000, encoding: 'utf8' })
    return cap.stdout
  }

  function paneIsWorking(pane, sessionKind = null) {
    const cleaned = cleanPaneText(pane, stripAnsi)
    const tail = cleaned.split('\n').slice(-thinkingScanLines).join('\n')
    if (sessionKind === 'agy') {
      if (AGY_WORKING_HINT_RE.test(tail)) return true
      if (AGY_BRAILLE_SPINNER_RE.test(tail) && !AGY_APPROVAL_PROMPT_RE.test(tail)) return true
      return false
    }
    return thinkingSpinnerRe.test(tail) || interruptHintRe.test(tail)
  }

  function agyHasQueuedMessage(pane) {
    const cleaned = cleanPaneText(pane, stripAnsi)
    const tail = cleaned.split('\n').slice(-thinkingScanLines).join('\n')
    return AGY_QUEUED_HINT_RE.test(tail) || AGY_QUEUED_ITEM_RE.test(tail)
  }

  // agy 1.5.18, measured 2026-11-28: Escape on a turn with a queued
  // `📬 Check your inbox()` doorbell stops the turn and puts the doorbell back
  // in the composer, unsubmitted. The notice gate then holds every later
  // doorbell behind a composer that is not empty. When the composer holds
  // exactly a doorbell the gate typed into this pane, it is settled: submitted
  // with Enter if mail behind it is unread, cleared with C-u if inbox() has
  // already read it (submitting would only run an empty turn). Anything else in
  // the composer is not ours and is left alone.
  async function settleParkedAgyDoorbell(tmuxSession, agentId) {
    const composer = async () => agyComposerRegion(cleanPaneText(await capturePaneTail(tmuxSession), stripAnsi))
    let lock
    try {
      lock = await acquirePaneInputLock(tmuxSession, { timeoutMs: 5000, op: 'daemon-agy-interrupt-doorbell', log })
    } catch (e) {
      if (e?.code === 'PANE_INPUT_LOCK_TIMEOUT') return { settled: false, reason: 'pane input lock busy' }
      throw e
    }
    try {
      let region = null
      try { region = await composer() } catch { return { settled: false, reason: 'pane unreadable' } }
      let parked = null
      try {
        parked = noticeGate().parkedDoorbell({ agentId, session: tmuxSession, holds: text => agyComposerHoldsExactly(region, text) })
      } catch (e) {
        return { settled: false, reason: `notice gate unreadable: ${e.message}` }
      }
      if (!parked) return null
      const action = parked.read ? 'cleared' : 'submitted'
      const key = parked.read ? 'C-u' : 'Enter'
      try { await tmux('send-keys', '-t', tmuxSession, key) } catch (e) {
        return { settled: false, action, text: parked.text, reason: `${key} could not be sent: ${e.message}` }
      }
      for (let i = 0; i < agyDoorbellSettlePolls; i++) {
        await new Promise(r => setTimeout(r, agyDoorbellSettlePollMs))
        try { region = await composer() } catch { continue }
        if (!agyComposerHoldsExactly(region, parked.text)) return { settled: true, action, text: parked.text }
      }
      return { settled: false, action, text: parked.text, reason: `the doorbell was still in the composer after ${key}: ${JSON.stringify(String(region).slice(-300))}` }
    } finally {
      lock.release()
    }
  }

  async function rpcInterrupt(args = {}) {
    if (!resolveAgentRoute) throw new Error('agent route resolution unavailable')
    const route = resolveAgentRoute(args)
    const tmuxSession = route.tmux_session
    const sessionKind = route.session_kind || null
    const interruptKey = 'Escape'
    checkSession(tmuxSession)
    if (sessionKind === 'muse' && typeof resolveMuseServeInterrupt === 'function') {
      const mspResult = await resolveMuseServeInterrupt({ tmuxSession }).catch(() => null)
      if (mspResult) {
        return { ok: true, stopped: Boolean(mspResult.stopped) }
      }
    }
    try { await tmux('send-keys', '-t', tmuxSession, interruptKey) } catch {
      // Interrupt is best-effort; the capture loop below reports whether it stopped.
    }
    let stopped = false
    for (let i = 0; i < 3; i++) {
      await new Promise(r => setTimeout(r, 1200))
      let pane = ''
      try { pane = await capturePaneTail(tmuxSession) } catch {
        // Capture is best-effort.
      }
      if (sessionKind === 'agy' && !pane.trim()) continue
      if (!paneIsWorking(pane, sessionKind)) { stopped = true; break }
      // AGY can already be running a queued chat by the first capture. Escape
      // targets whichever turn is running now. Observe without cancelling again.
      if (sessionKind === 'agy') continue
      try { await tmux('send-keys', '-t', tmuxSession, interruptKey) } catch {
        // Repeated interrupt is best-effort; stopped=false reports remaining uncertainty.
      }
    }
    const doorbell = stopped && sessionKind === 'agy' ? await settleParkedAgyDoorbell(tmuxSession, route.agent_id || null) : null
    return { ok: true, stopped, ...(doorbell ? { doorbell } : {}) }
  }

  function pendingQueuedIdx(lines) {
    let s = -1
    for (let i = lines.length - 1; i >= 0; i--) {
      if (thinkingSpinnerRe.test(lines[i]) || interruptHintRe.test(lines[i])) { s = i; break }
    }
    if (s < 0) return -1
    for (let i = s + 1; i < lines.length; i++) if (QUEUED_LINE_RE.test(lines[i])) return i
    return -1
  }

  async function rpcSoftInterrupt(args = {}) {
    if (!resolveAgentRoute) throw new Error('agent route resolution unavailable')
    const route = resolveAgentRoute(args)
    const tmuxSession = route.tmux_session
    const agentId = route.agent_id
    const sessionKind = route.session_kind || null
    const interruptKey = softInterruptKeyForKind(sessionKind)
    checkSession(tmuxSession)
    if (agentId) onArmAgent(agentId); else onArmBySession(tmuxSession)
    if (sessionKind === 'muse' && typeof resolveMuseServeState === 'function') {
      const mspState = resolveMuseServeState({ tmuxSession })
      if (mspState) {
        return { ok: true, promoted: false, reason: 'nothing-queued' }
      }
    }
    let pane = ''
    try { pane = await capturePaneTail(tmuxSession) } catch {
      // Missing capture means there is no queued prompt to promote.
    }
    let lines = cleanPaneText(pane, stripAnsi).split('\n').slice(-thinkingScanLines)
    if (sessionKind === 'agy') {
      if (!paneIsWorking(pane, sessionKind) || !agyHasQueuedMessage(pane)) {
        return { ok: true, promoted: false, reason: 'nothing-queued' }
      }
    } else if (!paneIsWorking(pane, sessionKind) || pendingQueuedIdx(lines) < 0) {
      return { ok: true, promoted: false, reason: 'nothing-queued' }
    }
    try { await tmux('send-keys', '-t', tmuxSession, interruptKey) } catch {
      // Soft interrupt is best-effort; queued-state polling below determines result.
    }
    for (let i = 0; i < 5; i++) {
      await new Promise(r => setTimeout(r, 700))
      try { pane = await capturePaneTail(tmuxSession) } catch {
        // Missing capture leaves the queued state unknown for this iteration.
      }
      lines = cleanPaneText(pane, stripAnsi).split('\n').slice(-thinkingScanLines)
      if (sessionKind === 'agy' ? !agyHasQueuedMessage(pane) : pendingQueuedIdx(lines) < 0) {
        return { ok: true, promoted: true }
      }
    }
    return { ok: true, promoted: false, reason: 'timeout' }
  }

  async function rpcListSessions() {
    try {
      const { stdout } = await tmux('list-sessions', '-F', '#{session_name}\t#{pane_pid}')
      const processes = stdout.trim().split('\n').filter(Boolean).map(line => {
        const [session, pidText] = line.split('\t')
        return { session, pid: Number(pidText) || null }
      })
      return { ok: true, sessions: processes.map(row => row.session), processes }
    } catch (e) {
      if (/no server running|no sessions/i.test(e.stderr || '')) return { ok: true, sessions: [], processes: [] }
      throw e
    }
  }

  async function rpcCheckAlive(args = {}) {
    const { tmuxSession } = resolveTerminalEndpoint(args)
    if (!tmuxSession) return { alive: false }
    const cached = alivenessCache.get(tmuxSession)
    if (cached !== undefined) return { alive: cached }
    try {
      const r = await rpcListSessions()
      const alive = (r.sessions || []).includes(tmuxSession)
      alivenessCache.set(tmuxSession, alive)
      return { alive }
    } catch {
      return { alive: true }
    }
  }

  // Two different things used to answer `already_unavailable: true`, and only one
  // of them means the agent is down. An unresolved terminal — no ledger row for
  // this agent on this daemon, or a row with no tmux/session recorded — means
  // this daemon did nothing and knows nothing: the process is very likely still
  // running. A tmux session that is already gone means the agent really is down.
  // Callers that mark an agent hibernating on the strength of this reply need to
  // tell those apart, so the unresolved case says so in its own field.
  // Sessions other than the kill's primary target that this agent is
  // observed running in. Candidates are the mint row's recorded session and a
  // name the caller passes (the refused login's own tmux session); each is
  // killed only when its processes carry this agent's fleet id. Without an
  // observer nothing extra is killed, so a bound agent still kills by its
  // binding alone.
  async function observedExtraSessions({ agentId, primary, resolvedViaMintRow, hint }) {
    if (typeof observeSessionOwner !== 'function') return []
    const candidates = []
    if (!resolvedViaMintRow && typeof resolveMintSession === 'function') {
      const row = resolveMintSession({ agentId })
      if (row?.tmuxSession && (!daemonKey || row.daemonKey === daemonKey)) candidates.push(row.tmuxSession)
    }
    if (hint) candidates.push(String(hint))
    const out = []
    for (const session of candidates) {
      if (session === primary || out.includes(session) || !SAFE_SESSION_RE.test(session)) continue
      const observed = await Promise.resolve(observeSessionOwner({ tmuxSession: session })).catch(() => null)
      if (observed?.fleetId === agentId) out.push(session)
    }
    return out
  }

  async function survivingSessions(sessions) {
    if (!sessions.length) return []
    const { sessions: live = [] } = await rpcListSessions().catch(() => ({ sessions: [] }))
    return sessions.filter(session => live.includes(session))
  }

  function stillRunning(sessions) {
    return {
      ok: false,
      still_running: sessions,
      error: `tmux session${sessions.length === 1 ? '' : 's'} ${sessions.join(', ')} still listed after kill-session`,
      observedAtMs: Date.now(),
    }
  }

  async function rpcKillSession(args = {}) {
    const endpoint = resolveTerminalEndpoint(args, { allowUnavailable: true })
    const { unavailable, reason, agentId } = endpoint
    let tmuxSession = endpoint.tmuxSession
    let resolvedViaMintRow = false
    let mint = null
    if (unavailable) {
      // F2 mint-row fallback, kill only: no ledger binding — resolve the
      // target from the durable mint row instead of answering unresolved.
      // Ownership is the row's own daemon_key, the check the ledger normally
      // provides; a row for another daemon, or no row, stays unresolved.
      // Conventional names are never guessed — recorded session or nothing.
      mint = typeof resolveMintSession === 'function'
        ? resolveMintSession({ agentId: agentId || args?.agent_id || args?.agentId })
        : null
      const mintSession = mint?.tmuxSession || null
      if (!mintSession) {
        // No record of this agent here, but the caller names a session and
        // the session's own processes say they are this agent: that is
        // observation, not a guess, and it is what a refused login carries.
        const observed = await observedExtraSessions({
          agentId: agentId || args?.agent_id || args?.agentId,
          primary: null,
          resolvedViaMintRow: true,
          hint: args.tmux_session || args.tmuxSession || null,
        })
        if (!observed.length) {
          await onSessionInventoryChanged('kill-session-unavailable')
          return { ok: true, already_unavailable: true, terminal_unresolved: true, reason }
        }
        mint = { tmuxSession: observed[0], daemonKey }
      }
      if (!daemonKey || mint?.daemonKey !== daemonKey) {
        await onSessionInventoryChanged('kill-session-unavailable')
        return { ok: true, already_unavailable: true, terminal_unresolved: true, reason: 'mint row belongs to another daemon' }
      }
      tmuxSession = mint.tmuxSession
      resolvedViaMintRow = true
    }
    checkSession(tmuxSession)
    if (args.automatic_hibernation !== undefined) {
      const thresholdSeconds = args.automatic_hibernation?.idle_seconds
      if (!Number.isSafeInteger(thresholdSeconds) || thresholdSeconds <= 0 || !guardAutomaticHibernation) {
        return { ok: true, held: true, reason: 'automatic-hibernation-condition-unavailable', observedAtMs: Date.now() }
      }
      let decision
      try {
        decision = await guardAutomaticHibernation({ agentId: agentId || args.agent_id || args.agentId, tmuxSession, thresholdSeconds })
      } catch (error) {
        return { ok: true, held: true, reason: 'automatic-hibernation-probe-failed', error: error.message, observedAtMs: Date.now() }
      }
      if (!decision || decision.held !== false) return { ok: true, held: true, ...decision }
      const current = resolveTerminalEndpoint(args, { allowUnavailable: true })
      if (current.unavailable || current.tmuxSession !== tmuxSession || current.sessionId !== endpoint.sessionId) {
        return { ok: true, held: true, reason: 'terminal-binding-changed', observedAtMs: Date.now() }
      }
      checkTmuxOwner(current.agentId, current.sessionId, tmuxSession)
    }
    const killedAgentId = endpoint.agentId || args?.agent_id || args?.agentId || null
    // The binding names one session, and during startup it is not the only
    // record of where this agent runs: the mint row names the session the
    // launch created, and a refused login names the session the process
    // itself is in. A kill that stopped at the binding answered `ok` while the
    // agent's real session kept running (2026-11-14, an agy mint killed 30s
    // after launch went on to log in). Those other names are killed too, but
    // only once the session's own processes are observed carrying this
    // agent's fleet id -- a recorded name alone never authorises a kill.
    const extraSessions = args.automatic_hibernation === undefined && killedAgentId
      ? await observedExtraSessions({ agentId: killedAgentId, primary: tmuxSession, resolvedViaMintRow, hint: args.tmux_session || args.tmuxSession || null })
      : []
    for (const extra of extraSessions) {
      try {
        await tmux('kill-session', '-t', extra)
      } catch (e) {
        if (!tmuxSessionAlreadyGone(e)) throw e
      }
      alivenessCache.set(extra, false)
    }
    try {
      await tmux('kill-session', '-t', tmuxSession)
    } catch (e) {
      if (!tmuxSessionAlreadyGone(e)) throw e
      alivenessCache.set(tmuxSession, false)
      if (killedAgentId) onSessionKilled?.(killedAgentId)
      await onSessionInventoryChanged('kill-session-already-absent')
      const survivors = await survivingSessions(extraSessions)
      if (survivors.length) return stillRunning(survivors)
      if (extraSessions.length) return { ok: true, killed_sessions: extraSessions, reason: `recorded session ${tmuxSession} was already absent` }
      return { ok: true, already_unavailable: true, reason: 'tmux session already absent' }
    }
    // `tmux kill-session` sends SIGHUP and returns before the child harness
    // process finishes exiting in `ps`. A caller that wakes the session right
    // after `kill-session` (e.g. `move-account` or `restart-agent-mcp`) checks
    // `assertSessionNotAlreadyRunning` via `findLiveSessionProcess`; wait
    // briefly for the killed process to leave the process table first.
    const probeLiveProcess = findLiveSessionProcess ?? (execFileImpl === execFileP ? defaultFindLiveSessionProcess : null)
    if (typeof probeLiveProcess === 'function') {
      const targetSessionId = endpoint.sessionId || mint?.sessionId || args?.session_id || args?.sessionId || null
      const targetMintId = mint?.mintId || args?.mint_id || args?.mintId || null
      const targetHarness = endpoint.sessionKind || mint?.harness || null
      if (targetSessionId || targetMintId || killedAgentId) {
        const deadline = Date.now() + Math.max(0, Number(killExitTimeoutMs) || 0)
        const pollMs = Math.max(5, Number(killExitPollMs) || 50)
        while (Date.now() < deadline) {
          const live = await probeLiveProcess({
            harness: targetHarness,
            sessionId: targetSessionId,
            mintId: targetMintId,
            fleetId: killedAgentId,
            daemonKey,
          }).catch(() => null)
          if (!live) break
          await new Promise(resolve => setTimeout(resolve, pollMs))
        }
      }
    }
    alivenessCache.set(tmuxSession, false)
    if (killedAgentId) onSessionKilled?.(killedAgentId)
    await onSessionInventoryChanged('kill-session')
    if (extraSessions.length) {
      const survivors = await survivingSessions([tmuxSession, ...extraSessions])
      if (survivors.length) return stillRunning(survivors)
      return { ok: true, killed_sessions: [tmuxSession, ...extraSessions], ...(resolvedViaMintRow ? { resolved_via: 'mint-row' } : {}) }
    }
    if (args.automatic_hibernation !== undefined) {
      const inventory = await rpcListSessions()
      if (inventory.sessions.includes(tmuxSession)) {
        return { ok: false, unknown: true, reason: 'automatic-hibernation-process-still-observed', observedAtMs: Date.now() }
      }
      return { ok: true, hibernated: true, observedAtMs: Date.now() }
    }
    return resolvedViaMintRow ? { ok: true, resolved_via: 'mint-row' } : { ok: true }
  }

  async function getPty() {
    if (!ptyModule) {
      try {
        const mod = await import('node-pty')
        ptyModule = mod.default || mod
        await ensureSpawnHelperExecutable({ log })
      } catch (e) { throw new Error('node-pty not available: ' + e.message) }
    }
    return ptyModule
  }

  function detectPromptFromPty(agentId, tmuxSession, state) {
    const result = detectPrompt(state.recentOutput)
    if (result.type === 'auto-accept') {
      const lastAccept = promptCooldowns.get(tmuxSession)
      if (lastAccept && Date.now() - lastAccept < 10_000) return
      promptCooldowns.set(tmuxSession, Date.now())
      state.lastPromptSurfaced = ''
      if (state.alive) {
        const acceptKey = result.acceptKey || '1'
        state.pty.write(`${acceptKey}\r`)
        log.info(`pty auto-accepted prompt (${result.reason}, key=${acceptKey}) in ${tmuxSession}`)
        sendMsg({ type: 'prompt-auto-accepted', agent_id: agentId, reason: result.reason, ts: new Date().toISOString() })
      }
    } else if (result.type === 'surface') {
      if (state.lastPromptSurfaced === result.reason) return
      state.lastPromptSurfaced = result.reason
      log.info(`pty surfacing prompt for ${agentId}: ${result.reason}`)
      sendMsg({ type: 'terminal_attention', agent_id: agentId, text: result.reason, reason: result.reason, snippet: result.snippet || null })
    } else {
      state.lastPromptSurfaced = ''
    }
    if (state.recentOutput.includes("Here is Claude's plan") && state.recentOutput.includes('Would you like to')) {
      if (!hasPlanMode(agentId)) onPlanModeSeen(agentId)
    } else {
      onPlanModeGone(agentId)
    }
  }

  async function sendTerminalSnapshot(agentId, tmuxSession, state) {
    try {
      const { stdout } = await execFileImpl('tmux',
        [...TMUX_ARGS, ...terminalVisibleCaptureArgs(tmuxSession)],
        { timeout: 3000, encoding: 'utf8' })
      const snapshot = trimTerminalSeedBlankRows(stdout).replace(/\n/g, '\r\n')
      if (snapshot.trim()) {
        sendMsg({
          type: 'terminal-data',
          agent_id: agentId,
          data: Buffer.from(snapshot).toString('base64'),
        })
        state.recentOutput = stripAnsi(snapshot).slice(-4000)
        detectPromptFromPty(agentId, tmuxSession, state)
      }
    } catch (e) {
      // Initial snapshot is optional; live PTY data follows after attach.
      log.warn(`terminal-watch: initial capture failed for ${tmuxSession}: ${e?.message || e}`)
    }
  }

  async function queryWindowSize(tmux_session) {
    try {
      const { stdout } = await tmux('display-message', '-p', '-t', tmux_session, '#{window_width} #{window_height}')
      const [w, h] = stdout.trim().split(/\s+/).map(n => parseInt(n, 10))
      if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) return { cols: w, rows: h }
    } catch {
      // Size probing is optional; terminal watch falls back to its pinned dimensions.
    }
    return null
  }

  async function tmuxPaneIsLive(tmux_session) {
    try {
      const { stdout } = await tmux('display-message', '-p', '-t', tmux_session, '#{pane_dead}')
      return stdout.trim() === '0'
    } catch {
      // A failed probe is not evidence that the pane died. Treat it as unknown
      // so a transient tmux routing failure cannot erase a live terminal.
      return null
    }
  }

  async function rpcStartTerminalWatch(args = {}) {
    const { tmuxSession, agentId } = resolveTerminalEndpoint(args)
    checkSession(tmuxSession)
    {
      const existing = terminalWatchPtys.get(tmuxSession)
      if (existing) {
        sendMsg({ type: 'terminal-size', agent_id: agentId, cols: existing.cols, rows: existing.rows })
        await sendTerminalSnapshot(agentId, tmuxSession, existing)
        return { ok: true, already: true, cols: existing.cols, rows: existing.rows }
      }
    }

    try { await execFileImpl('tmux', [...TMUX_ARGS, 'set-option', '-t', exactTmuxWindowTarget(tmuxSession), 'status', 'off'], { timeout: 3000 }) } catch {
      // Hiding tmux status is cosmetic; terminal streaming still works.
    }

    const PINNED_COLS = 120, PINNED_ROWS = 40
    try {
      await execFileImpl('tmux', [...TMUX_ARGS, 'set-option', '-t', exactTmuxWindowTarget(tmuxSession), 'window-size', 'manual'], { timeout: 3000 })
      await execFileImpl('tmux', [...TMUX_ARGS, 'resize-window', '-t', exactTmuxWindowTarget(tmuxSession), '-x', String(PINNED_COLS), '-y', String(PINNED_ROWS)], { timeout: 3000 })
    } catch (e) {
      // Pinning improves stable rendering; existing tmux size remains usable.
      log.warn(`terminal-watch: failed to pin window for ${tmuxSession}: ${e?.message || e}`)
    }

    const size = await queryWindowSize(tmuxSession) || { cols: PINNED_COLS, rows: PINNED_ROWS }
    const nodePty = await getPty()
    const pty = nodePty.spawn('tmux', [...TMUX_ARGS, 'attach-session', '-t', exactTmuxTarget(tmuxSession)], {
      name: 'xterm-256color',
      cols: size.cols,
      rows: size.rows,
      env: { ...process.env, TERM: 'xterm-256color', TMUX: '', TMUX_PANE: '' },
    })

    const state = { agentId, pty, alive: true, recentOutput: '', lastPromptSurfaced: '', cols: size.cols, rows: size.rows, sizePoll: null }
    terminalWatchPtys.set(tmuxSession, state)

    sendMsg({ type: 'terminal-size', agent_id: agentId, cols: size.cols, rows: size.rows })
    await sendTerminalSnapshot(agentId, tmuxSession, state)

    state.sizePoll = setInterval(async () => {
      if (!state.alive) return
      const cur = await queryWindowSize(tmuxSession)
      if (!cur || (cur.cols === state.cols && cur.rows === state.rows)) return
      state.cols = cur.cols
      state.rows = cur.rows
      try { state.pty.resize(Math.max(1, cur.cols), Math.max(1, cur.rows)) } catch {
        // Resize failures are transient; next poll can retry.
      }
      sendMsg({ type: 'terminal-size', agent_id: agentId, cols: cur.cols, rows: cur.rows })
    }, TERMINAL_SIZE_POLL_MS)

    pty.onData((data) => {
      if (!state.alive) return
      sendMsg({
        type: 'terminal-data',
        agent_id: agentId,
        data: Buffer.from(data).toString('base64'),
      })
      state.recentOutput += stripAnsi(data)
      if (state.recentOutput.length > 8000) state.recentOutput = state.recentOutput.slice(-4000)
      detectPromptFromPty(agentId, tmuxSession, state)
    })

    pty.onExit(({ exitCode }) => {
      state.alive = false
      if (state.sizePoll) { clearInterval(state.sizePoll); state.sizePoll = null }
      terminalWatchPtys.delete(tmuxSession)
      void (async () => {
        const decision = decideTerminalWatchExit({ paneLive: await tmuxPaneIsLive(tmuxSession) })
        if (!decision.terminalDead) {
          log.warn(`terminal-watch exited without positive pane-death evidence: agent=${agentId} exitCode=${exitCode}; suppressing terminal-dead`)
          return
        }
        log.info(`terminal exited: agent=${agentId} exitCode=${exitCode}`)
        sendMsg({ type: 'terminal-dead', agent_id: agentId, exitCode })
      })()
    })

    return { ok: true, streaming: true, cols: size.cols, rows: size.rows }
  }

  function rpcStopTerminalWatch(args = {}) {
    const agentId = args.agent_id || args.agentId
    if (!agentId) throw new Error('agent id required')
    // Stop the watches we own, even if the agent's terminal binding has gone
    // away or moved. No watch means there is nothing to stop; resolving a live
    // terminal here would turn that successful no-op into an incident.
    const watches = [...terminalWatchPtys].filter(([, state]) => state.agentId === agentId)
    if (!watches.length) return { ok: true, already: true }
    for (const [tmuxSession, state] of watches) {
      try { state.pty.kill() } catch (error) {
        if (error?.code !== 'ESRCH') throw error
      }
      state.alive = false
      if (state.sizePoll) { clearInterval(state.sizePoll); state.sizePoll = null }
      terminalWatchPtys.delete(tmuxSession)
    }
    return { ok: true }
  }

  async function rpcTerminalResize(args = {}) {
    const { tmuxSession } = resolveTerminalEndpoint(args)
    checkSession(tmuxSession)
    const state = terminalWatchPtys.get(tmuxSession)
    if (!state || !state.alive) return { ok: false, reason: 'no active pty' }
    const size = await queryWindowSize(tmuxSession)
    const target = size || { cols: state.cols, rows: state.rows }
    state.cols = target.cols
    state.rows = target.rows
    try {
      state.pty.resize(Math.max(1, target.cols), Math.max(1, target.rows))
    } catch (e) {
      // Resize failure is reported but should not close the watch.
      log.warn(`terminal-watch: failed to resize watcher PTY for ${tmuxSession}: ${e?.message || e}`)
    }
    return { ok: true, cols: target.cols, rows: target.rows }
  }

  function rpcTerminalInput(args = {}) {
    const { tmuxSession } = resolveTerminalEndpoint(args)
    const { data } = args
    checkSession(tmuxSession)
    assertTerminalTextInputAllowed(terminalInputAllowed, 'terminal-input')
    const state = terminalWatchPtys.get(tmuxSession)
    if (!state || !state.alive) return { ok: false, reason: 'no active pty' }
    state.pty.write(data)
    return { ok: true }
  }

  function hasActiveWatch(tmuxSession) {
    return !!terminalWatchPtys.get(tmuxSession)?.alive
  }

  function stopAllTerminalWatches() {
    for (const [, s] of terminalWatchPtys) {
      s.alive = false
      if (s.sizePoll) { clearInterval(s.sizePoll); s.sizePoll = null }
      try { s.pty.kill() } catch {
        // PTY may already be closed while stopping all watches.
      }
    }
    terminalWatchPtys.clear()
  }

  return {
    autoAcceptPrompt,
    checkAlive: rpcCheckAlive,
    checkSession,
    gooseKickSend,
    hasActiveWatch,
    notifyConnectionDisconnected,
    handlers: {
      'send-key': rpcSendKey,
      'send-text': rpcSendText,
      'capture-pane': rpcCapturePane,
      'interrupt': rpcInterrupt,
      'soft-interrupt': rpcSoftInterrupt,
      'check-alive': rpcCheckAlive,
      'list-sessions': rpcListSessions,
      'kill-session': rpcKillSession,
      'start-terminal-watch': rpcStartTerminalWatch,
      'stop-terminal-watch': rpcStopTerminalWatch,
      'terminal-resize': rpcTerminalResize,
      'terminal-input': rpcTerminalInput,
    },
    listSessions: rpcListSessions,
    capabilities: Object.freeze({
      terminalInputAllowed,
    }),
    stopAllTerminalWatches,
    tmux,
  }
}

import { execFile } from 'child_process'
import { promisify } from 'util'
import { classifyPane, paneReadyForInput, paneAllowsCompletedTurn, shouldDisarm, THINKING_SCAN_LINES } from '../agent-runtime/status-classifier.mjs'
import { isObservableDaemonProcessBinding } from '../agent-runtime/daemon-process-binding.mjs'
import { captureTmuxPanes } from './tmux-pane-batch.mjs'
import { BACKGROUND_TASK_CAP_MS } from './harness-background-work.mjs'

const execFileP = promisify(execFile)

const STATUS = Object.freeze({
  THINKING: 'thinking',
  COMPACTING: 'compacting',
  IDLE: 'idle',
  UNKNOWN: 'unknown',
})

const LIVE = new Set([STATUS.THINKING, STATUS.COMPACTING])

function paneActivity(harnessKind, pane, prevState, now) {
  const classified = classifyPane(harnessKind, pane, prevState, now)
  const activity = classified.compacting
    ? STATUS.COMPACTING
    : classified.thinking || classified.approval
      ? STATUS.THINKING
      : STATUS.IDLE
  return { activity, state: classified.state || null }
}

// Claude Code's interactive rate-limit menu (CLI 2.1.325; frame captured from
// a live pane, daemon/fixtures/claude-rate-limit-menu.pane.txt). The turn has
// ended; the session waits for a person to pick an option, so the menu is an
// idle frame. Only the whole frame counts: below the last rule there is the
// title, numbered options whose first is "Stop and wait for limit to reset",
// and the input guide -- nothing else.
const PANE_ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g
const RATE_LIMIT_MENU_TITLE = 'What do you want to do?'
const RATE_LIMIT_MENU_FIRST_RE = /^(?:❯ )?1\. Stop and wait for limit to reset$/
const RATE_LIMIT_MENU_OPTION_RE = /^(?:❯ )?\d+\. \S.*$/
const RATE_LIMIT_MENU_GUIDE = 'Enter to confirm · Esc to cancel'
export function claudeRateLimitMenu(pane = '') {
  const lines = String(pane).replace(PANE_ANSI_RE, '').split('\n').map(line => line.trim())
  const rule = lines.findLastIndex(line => /^─+$/.test(line))
  if (rule < 0) return false
  const frame = lines.slice(rule + 1).filter(Boolean)
  if (frame.length < 3 || frame[0] !== RATE_LIMIT_MENU_TITLE || frame.at(-1) !== RATE_LIMIT_MENU_GUIDE) return false
  const options = frame.slice(1, -1)
  return RATE_LIMIT_MENU_FIRST_RE.test(options[0])
    && options.every((line, i) => RATE_LIMIT_MENU_OPTION_RE.test(line) && line.replace(/^❯ /, '').startsWith(`${i + 1}. `))
    && options.filter(line => line.startsWith('❯ ')).length === 1
}

function decideActivityEdge(prev, pending, next, confirm = 2) {
  if (next === prev) return { emit: null, prev, pending: null }
  if (LIVE.has(next)) return { emit: next, prev: next, pending: null }
  const count = (pending?.activity === next ? pending.count : 0) + 1
  if (count >= confirm) return { emit: next, prev: next, pending: null }
  return { emit: null, prev, pending: { activity: next, count } }
}

export function createAgentStatus({
  tmuxArgs,
  sendMsg,
  log,
  getAgents,
  getAgent = agentId => getAgents().find(row => row.id === agentId),
  getAdmit,
  getTranscriptEvidence = null,
  // What a session is waiting on: open background tasks and a due wakeup
  // (harness-background-work.mjs). Null when the harness has none to report.
  getBackgroundWork = null,
  harnessForAgent,
  isConnected,
  statusScanMs,
  statusLingerMs = 30_000,
  idleConfirmScans = 2,
  now = () => Date.now(),
  setIntervalFn = setInterval,
  listSessions = async () => {
    const { stdout } = await execFileP('tmux', [...(tmuxArgs || []), 'list-sessions', '-F', '#{session_name}'],
      { timeout: 3000, encoding: 'utf8' })
    return { sessions: stdout.trim().split('\n').filter(Boolean) }
  },
  capturePane = null,
  capturePanes = sessions => captureTmuxPanes(sessions, { tmuxArgs, lines: THINKING_SCAN_LINES, escapes: true }),
} = {}) {
  if (!Number.isFinite(statusScanMs) || statusScanMs <= 0) {
    throw new Error(`createAgentStatus requires statusScanMs (got ${JSON.stringify(statusScanMs)})`)
  }
  if (typeof getAdmit !== 'function') throw new Error('agent status requires getAdmit')

  let interval = null
  let scanInFlight = false
  let scanAgain = false
  const armedSince = new Map()
  const pendingActivity = new Map()
  const classifierState = new Map()
  const prevActivity = new Map()
  const latestTool = new Map()
  // Transcript-declared open turns, one per agent. A turn opens on
  // transcript+thinking and closes on transcript+idle; those pairs are
  // exactly harness turn edges; the generic transcript admission only says
  // 'active' and cannot establish completion.
  // While a turn is open, pane non-busy readings are held, not voted:
  // reasoning phases show no pane spinner at all, so the pane would
  // otherwise flip a mid-turn verdict idle within two scans.
  const openTurn = new Map()
  // Agents whose confirmed idle rests on the present-tense store reading
  // rather than on a completion this daemon watched.
  const presentTenseReady = new Set()
  // Local work/idle evidence belongs to this activity machine. Delivery to
  // the server and passive liveness probes never advance the work clock.
  const local = new Map()

  function factsFor(agentId) {
    const agent = getAgent(agentId)
    if (!isObservableDaemonProcessBinding(agent)) return null
    const binding = `${agent.tmux_session}\0${agent.session_id || ''}`
    let facts = local.get(agentId)
    if (facts?.binding !== binding) {
      openTurn.delete(agentId)
      facts = { binding, activity: STATUS.UNKNOWN, atMs: 0, evidenceAtMs: 0, idleSince: null, lastWorkAt: null, confirmedIdle: false, revision: 0,
        transcriptBinding: null, recordKey: -1, turnCanComplete: false, completed: null, pendingInput: false, pendingTools: new Set() }
      local.set(agentId, facts)
    }
    return facts
  }

  function isArmed(agentId) {
    return armedSince.has(agentId)
  }

  function armAgent(agentId) {
    if (agentId) armedSince.set(agentId, now())
  }

  function armBySession(tmuxSession) {
    if (!tmuxSession) return
    for (const agent of getAgents()) {
      if (agent.tmux_session === tmuxSession && isObservableDaemonProcessBinding(agent)) armAgent(agent.id)
    }
  }

  function noteToolActivity(agentId, tool) {
    if (agentId && tool) latestTool.set(agentId, tool)
  }

  function disarmAgent(agentId, { forget = false } = {}) {
    armedSince.delete(agentId)
    pendingActivity.delete(agentId)
    classifierState.delete(agentId)
    prevActivity.delete(agentId)
    latestTool.delete(agentId)
    if (forget) {
      openTurn.delete(agentId)
      local.delete(agentId)
    }
  }

  // Close an open turn without voting. Called on confirmed process death
  // (admitEvidence, when the liveness machine reaches hibernating): a dead
  // process ends the turn, so a crashed agent cannot pin thinking forever.
  // Idempotent; closing a turn that was never opened is a no-op.
  function closeTurn(agentId, turnId = null) {
    if (turnId != null && openTurn.get(agentId) != null && openTurn.get(agentId) !== turnId) return false
    openTurn.delete(agentId)
    return true
  }

  function invalidateIdle(agentId = null) {
    if (agentId) presentTenseReady.delete(agentId); else presentTenseReady.clear()
    const entries = agentId ? [local.get(agentId)].filter(Boolean) : local.values()
    for (const facts of entries) {
      facts.idleSince = null
      facts.confirmedIdle = false
      facts.activity = STATUS.UNKNOWN
      facts.completed = null
      facts.turnCanComplete = false
      facts.revision++
    }
  }

  function emitActivityEdge(agentId, next) {
    const decision = decideActivityEdge(
      prevActivity.get(agentId) || null,
      pendingActivity.get(agentId) || null,
      next,
      idleConfirmScans,
    )
    if (decision.prev) prevActivity.set(agentId, decision.prev)
    if (decision.pending) pendingActivity.set(agentId, decision.pending)
    else pendingActivity.delete(agentId)
    if (decision.emit !== null) {
      log?.info?.(`agent activity transition: agent=${agentId} activity=${decision.emit}`)
      sendActivity(agentId, decision.emit)
    }
    return decision.prev
  }

  // An idle reading names when idle began, so a server that restarted since
  // measures idle from then and not from when it first heard.
  function sendActivity(agentId, activity) {
    const tool = LIVE.has(activity) ? latestTool.get(agentId) || null : null
    const facts = local.get(agentId)
    const idleSince = activity === STATUS.IDLE && facts?.confirmedIdle && Number.isFinite(facts.idleSince)
      ? new Date(Math.max(facts.idleSince, facts.lastWorkAt ?? 0)).toISOString() : null
    sendMsg({ type: 'agent-status', agent_id: agentId, activity, tool, ts: new Date(now()).toISOString(),
      ...(idleSince ? { idle_since: idleSince } : {}) })
  }

  // Re-declare every current activity reading. Runs on (re)connect beside the
  // liveness declaration: edges are sent only on change, so a server that
  // restarted would otherwise know no agent's activity until it next changed.
  function declareActivity() {
    let declared = 0
    for (const [agentId, activity] of prevActivity) {
      sendActivity(agentId, activity)
      declared += 1
    }
    return declared
  }

  // Consume one activity reading admitted as evidence. Pane classifications
  // move the edge machine exactly as the scanner did; 'active' (transcript:
  // observed doing something, classification pending) arms and notes the
  // tool without emitting. Transcript thinking/idle are turn edges: they
  // open/close the agent's turn as well as voting. While a turn is open,
  // pane idle AND pane unknown are held — unknown is a failed capture,
  // not a reading, and both would otherwise outvote the transcript's
  // positive claim of work. Pane thinking/compacting still flow; they
  // agree with the open turn. Returns whether the agent reads busy.
  function consumeActivity(agentId, activity, meta = {}) {
    if (!agentId) return false
    const facts = factsFor(agentId)
    const atMs = Number.isFinite(meta.atMs) ? meta.atMs : now()
    let orderedTranscript = false
    if (facts && meta.transcriptBinding) {
      if (facts.transcriptBinding !== meta.transcriptBinding) {
        facts.transcriptBinding = meta.transcriptBinding
        facts.recordKey = -1
        facts.completed = null
        facts.turnCanComplete = false
        facts.pendingTools.clear()
        openTurn.delete(agentId)
      }
      if (meta.recordKey <= facts.recordKey) return LIVE.has(facts.activity) || openTurn.has(agentId)
      facts.recordKey = meta.recordKey
      orderedTranscript = meta.source === 'transcript'
    }
    // A delayed harness edge may precede a newer pane observation. Order it
    // against other harness evidence, not against the scanner's clock. Within
    // a bound transcript, increasing ordinals establish order: an input can
    // be appended after API metadata with a slightly earlier source timestamp.
    // Admission still checks source freshness before this method is called.
    if (facts && !orderedTranscript && atMs < (meta.source === 'pane-scrape' ? facts.lastWorkAt ?? 0 : facts.evidenceAtMs)) {
      return LIVE.has(facts.activity) || openTurn.has(agentId)
    }
    if (facts && meta.source === 'transcript') {
      if (activity === STATUS.THINKING) {
        facts.pendingTools.clear()
        facts.pendingInput = false
        facts.turnCanComplete = !!meta.transcriptBinding && typeof meta.turnId === 'string'
      }
      for (const call of meta.openedToolIds || []) facts.pendingTools.add(call)
      for (const call of meta.closedToolIds || []) facts.pendingTools.delete(call)
      if (typeof meta.pendingInput === 'boolean') facts.pendingInput = meta.pendingInput
    }
    if (meta.source === 'transcript' && activity === STATUS.IDLE) {
      if (meta.completed && (!facts?.turnCanComplete || openTurn.get(agentId) !== meta.turnId
        || facts.pendingInput || facts.pendingTools.size > 0)) {
        if (facts) { facts.completed = null; facts.confirmedIdle = false; facts.idleSince = null; facts.revision++ }
        return true
      }
      if (!closeTurn(agentId, meta.turnId)) return true
      if (facts && meta.completed) facts.completed = { transcriptBinding: meta.transcriptBinding, turnId: meta.turnId, recordKey: meta.recordKey }
    }
    if (facts) {
      facts.atMs = Math.max(facts.atMs, atMs)
      if (meta.source !== 'pane-scrape') facts.evidenceAtMs = Math.max(facts.evidenceAtMs, atMs)
      facts.revision++
      if (activity === 'active' || LIVE.has(activity)) {
        facts.completed = null
        facts.lastWorkAt = Math.max(facts.lastWorkAt ?? 0, atMs)
        facts.idleSince = null
        facts.confirmedIdle = false
        facts.activity = activity
      } else if (activity === STATUS.IDLE && (meta.ready === true || meta.source === 'transcript' || meta.source === 'hook')) {
        facts.confirmedIdle = true
        facts.idleSince ??= Math.max(Number.isFinite(meta.idleSinceMs) ? meta.idleSinceMs : atMs, facts.lastWorkAt ?? 0)
        facts.activity = STATUS.IDLE
      } else {
        facts.completed = null
        if (meta.source !== 'pane-scrape') facts.turnCanComplete = false
        facts.activity = STATUS.UNKNOWN
        facts.idleSince = null
        facts.confirmedIdle = false
      }
    }
    if (activity === 'active') {
      armAgent(agentId)
      noteToolActivity(agentId, meta?.tool)
      return false
    }
    if (meta?.source === 'transcript' && activity === STATUS.THINKING) {
      openTurn.set(agentId, meta.turnId || null)
    }
    if (meta?.source === 'pane-scrape' && openTurn.has(agentId)
      && (activity === STATUS.IDLE || activity === STATUS.UNKNOWN)) {
      // No spinner is not a turn end. Only a positive ready observation can
      // recover a missed close; silent reasoning and failed captures hold.
      if (meta.ready !== true) return true
      closeTurn(agentId)
    }
    const effective = emitActivityEdge(agentId, activity)
    return LIVE.has(activity) || LIVE.has(effective)
  }

  async function scanAgent(agent, batch = null) {
    let atMs = batch?.atMs ?? now()
    const initialFacts = batch?.facts?.get(agent.id)?.facts ?? factsFor(agent.id)
    const initialRevision = batch?.facts?.get(agent.id)?.revision ?? initialFacts?.revision
    const freshPane = async () => capturePane
      ? (await capturePane(agent.tmux_session)).stdout
      : (await capturePanes([agent.tmux_session])).get(agent.tmux_session)
    let pane = null
    try {
      if (batch) {
        if (!batch.panes.has(agent.tmux_session)) throw new Error('pane capture unavailable')
        pane = batch.panes.get(agent.tmux_session)
      } else if (capturePane) {
        ;({ stdout: pane } = await capturePane(agent.tmux_session))
      } else {
        const panes = await capturePanes([agent.tmux_session])
        if (!panes.has(agent.tmux_session)) throw new Error('pane capture unavailable')
        pane = panes.get(agent.tmux_session)
      }
    } catch {
      const admitted = getAdmit()({ agentId: agent.id, source: 'pane-scrape', atMs, activity: STATUS.UNKNOWN })
      return admitted?.activity === true
    }

    if (factsFor(agent.id) !== initialFacts || initialFacts?.revision !== initialRevision) return true
    const proofResult = initialFacts?.completed || !openTurn.has(agent.id) ? getTranscriptEvidence?.(agent.id) : null
    const proof = proofResult && typeof proofResult.then === 'function' ? await proofResult : proofResult
    if (factsFor(agent.id) !== initialFacts || initialFacts?.revision !== initialRevision) return true
    if (proofResult && typeof proofResult.then === 'function') {
      // A sweep can wait for historical indexing. Take a fresh pane after it,
      // rather than certifying readiness from pre-flush bytes. Synchronous
      // readers retain their original capture-then-proof order.
      atMs = now()
      try {
        pane = await freshPane()
        if (pane == null) throw new Error('pane capture unavailable')
      } catch {
        const admitted = getAdmit()({ agentId: agent.id, source: 'pane-scrape', atMs, activity: STATUS.UNKNOWN })
        return admitted?.activity === true
      }
      if (factsFor(agent.id) !== initialFacts || initialFacts?.revision !== initialRevision) return true
    }
    const classified = paneActivity(
      harnessForAgent(agent).kind,
      pane,
      classifierState.get(agent.id) || null,
      atMs,
    )
    if (classified.state) classifierState.set(agent.id, classified.state)
    else classifierState.delete(agent.id)
    const facts = factsFor(agent.id)
    // A recorded completion is the ordinary case: this daemon watched the turn
    // close. A restart loses it, and nothing replays one, so an agent that
    // finished before the restart could never be confirmed idle again and
    // never hibernated -- measured 2026-10-30, twelve agents stuck awake at
    // `unknown` filling the cap. `completedTurnNow` is the present-tense
    // answer instead: the reader is caught up with the store and the store, as
    // it stands, ends on a completed turn. It replays nothing and restamps
    // nothing. Either way the pane still has to agree, and an open turn still
    // vetoes both.
    const caughtUp = proof?.held === false
    const recorded = !!facts?.completed && caughtUp && proof.binding === facts.completed.transcriptBinding
    const endsCompleted = !facts?.completed && caughtUp && proof.completedTurnNow === true
    const completedQuiet = (recorded || endsCompleted) && !openTurn.has(agent.id)
      && paneAllowsCompletedTurn(harnessForAgent(agent).kind, pane)
    // Which condition actually made it ready. A cleared pane establishes
    // readiness on its own, so "no recorded completion" does NOT mean the
    // present-tense reading was what did it -- and demanding that reading of
    // every such case broke the quiet-ready path for harnesses that
    // deliberately never supply it (pic-route-reviewer, 9997580).
    if (completedQuiet && endsCompleted) presentTenseReady.add(agent.id)
    else presentTenseReady.delete(agent.id)
    const kind = harnessForAgent(agent).kind
    const ready = paneReadyForInput(kind, pane)
      || (kind === 'claude' && claudeRateLimitMenu(pane))
      || !!completedQuiet
    // The store says when its completed turn ended. Idle began then, not at
    // this scan: after a restart the scan is the first look, and starting the
    // clock there reset every agent's idle time on every deploy.
    const idleSinceMs = completedQuiet && endsCompleted && Number.isFinite(proof.completedAtMs)
      && proof.completedAtMs <= atMs ? proof.completedAtMs : undefined
    const admitted = getAdmit()({
      agentId: agent.id,
      source: 'pane-scrape',
      atMs,
      // A previous idle observation cannot classify a new unknown frame.
      activity: classified.activity === STATUS.IDLE && !ready ? STATUS.UNKNOWN : classified.activity,
      ready,
      ...(idleSinceMs !== undefined ? { idleSinceMs } : {}),
    })
    return admitted?.activity === true
  }

  async function scanStatus() {
    if (scanInFlight) {
      scanAgain = true
      return
    }
    if (!isConnected?.()) return
    if (!armedSince.size) return
    scanInFlight = true
    try {
      do {
        scanAgain = false
        const atMs = now()
        const agents = getAgents()
        const candidates = []
        for (const agentId of [...armedSince.keys()]) {
          const agent = agents.find(row => row.id === agentId)
          if (!isObservableDaemonProcessBinding(agent)) {
            disarmAgent(agentId, { forget: true })
            continue
          }
          candidates.push(agent)
        }
        let batch = null
        if (!capturePane) {
          const capturedFacts = new Map(candidates.map(agent => {
            const facts = factsFor(agent.id)
            return [agent.id, { facts, revision: facts?.revision }]
          }))
          let panes = new Map()
          try {
            panes = await capturePanes(candidates.map(agent => agent.tmux_session))
          } catch (error) {
            // Failed capture is unknown activity for every candidate. Never
            // retain a prior pane or infer that a missing reading is idle.
            panes = new Map()
            log?.warn?.(`agent status capture failed: ${error?.message || error}`)
          }
          batch = { panes, atMs, facts: capturedFacts }
        }
        for (const agent of candidates) {
          const agentId = agent.id
          let busy = false
          try { busy = await scanAgent(agent, batch) } catch { busy = false }
          if (busy) armedSince.set(agentId, atMs)
          else if (shouldDisarm(atMs, armedSince.get(agentId) || 0, false, statusLingerMs)) disarmAgent(agentId)
        }
      } while (scanAgain && isConnected?.() && armedSince.size)
    } finally {
      scanInFlight = false
      if (scanAgain && isConnected?.() && armedSince.size) void scanStatus()
    }
  }

  // Arming is driven by work: an agent enters the scan when evidence says it
  // is active or its terminal reports something. That is right while the
  // daemon runs, and wrong the moment it restarts or the connection drops,
  // because an agent that is NOT working emits neither, so it is never looked
  // at, its activity never leaves `unknown`, `confirmedIdle` is never set, and
  // inspectIdle can never confirm idle. Automatic hibernation then never fires
  // for it -- not after the threshold, not ever, until it happens to do some
  // work. Measured on 2026-10-30: after a daemon restart, twelve agents in
  // different lanes on different models sat awake at `unknown` with one
  // identical last-seen, filling the 33-slot cap while doing nothing.
  //
  // Liveness already solves its half of this. agent-liveness.mjs states it:
  // "A restart observes and declares: the first sweep states what it sees."
  // This is the same first sweep for the status machine, and the caller runs
  // it in the same place -- on the server welcome, beside declareAll -- which
  // is why it is not run from start(). Two reasons: a welcome arrives on every
  // reconnect and not only at boot, so a dropped connection re-arms too; and
  // arming there stamps the linger clock at the moment observation becomes
  // possible rather than before the connection exists, so a slow startup
  // cannot disarm an agent before its first reading has been taken
  // (pic-route-reviewer, 9996144).
  //
  // Only an agent whose tmux session exists right now can be awake and holding
  // a slot, so only those are armed. A process binding outlives its session --
  // this daemon's ledger keeps every agent ever bound to the machine, and their
  // stale `tmux_session` values outnumber the live ones by two orders of
  // magnitude (measured on mini:testing, 2026-10-30: the daemon logged
  // `agent status watcher sync: armed=4757` against 26 live tmux sessions).
  // Arming on the binding alone made the welcome sweep take a pane capture,
  // and emit an activity edge, for every one of those 4,757.
  // The session list is read once per sweep; if it cannot be read, nothing is
  // armed and the reason is logged, because arming everything is the failure
  // this guards against.
  async function armAllObservable() {
    let live = null
    try {
      live = new Set((await listSessions()).sessions || [])
    } catch (e) {
      log?.warn?.(`agent status watcher sync: session list failed, armed=0: ${e?.message || e}`)
      return 0
    }
    let armed = 0
    for (const agent of getAgents()) {
      if (!isObservableDaemonProcessBinding(agent)) continue
      if (!live.has(agent.tmux_session)) continue
      armAgent(agent.id)
      armed++
    }
    return armed
  }

  function start() {
    if (interval) return
    log?.info?.('agent status watcher sync: armed=0')
    interval = setIntervalFn(scanStatus, statusScanMs)
    interval?.unref?.()
  }

  // Called after a fresh process probe, even for a disarmed candidate. Work
  // admitted while capture is in flight must win over that capture's answer.
  async function inspectIdle(agentId, thresholdSeconds, tmuxSession) {
    const agent = getAgent(agentId)
    const facts = factsFor(agentId)
    const hold = reason => ({
      held: true, reason, observedAtMs: now(),
      activity: facts?.activity || STATUS.UNKNOWN,
      turnOpen: openTurn.has(agentId),
      lastWorkAtMs: facts?.lastWorkAt ?? null,
      idleSinceMs: facts?.idleSince ?? null,
    })
    if (!facts || agent.tmux_session !== tmuxSession) return hold('activity-binding-unknown')
    const beforeProofRevision = facts.revision
    const proof = await getTranscriptEvidence?.(agentId)
    if (factsFor(agentId) !== facts) return hold('activity-binding-changed')
    if (facts.revision !== beforeProofRevision) return hold('activity-changed-during-probe')
    if (getTranscriptEvidence && (!proof || proof.held !== false)) {
      invalidateIdle(agentId)
      return hold(proof?.reason || 'transcript-evidence-unavailable')
    }
    const revision = facts.revision
    await scanAgent(agent)
    if (factsFor(agentId) !== facts) return hold('activity-binding-changed')
    if (facts.revision > revision + 1) return hold('activity-changed-during-probe')
    const beforeFinalProofRevision = facts.revision
    const latestProof = await getTranscriptEvidence?.(agentId)
    if (factsFor(agentId) !== facts) return hold('activity-binding-changed')
    if (facts.revision !== beforeFinalProofRevision) return hold('activity-changed-during-probe')
    if (getTranscriptEvidence && (!latestProof || latestProof.held !== false || latestProof.binding !== proof.binding)) {
      invalidateIdle(agentId)
      return hold(latestProof?.reason || 'transcript-binding-changed')
    }
    if (openTurn.has(agentId)) return hold('harness-turn-open')
    if (facts.activity !== STATUS.IDLE || !facts.confirmedIdle || facts.idleSince == null) return hold('local-idle-unconfirmed')
    // When the present-tense reading is what confirmed idle, it has to still
    // hold at the last gate. Checking the binding alone let a store that had stopped ending on
    // a completed turn pass on a stale readiness (pic-route-reviewer,
    // 9997095). Asked after the other refusals so each keeps its own reason.
    if (getTranscriptEvidence && presentTenseReady.has(agentId) && latestProof.completedTurnNow !== true) {
      invalidateIdle(agentId)
      return hold('transcript-completion-lost')
    }
    // Composer input need not produce a transcript or activity revision. The
    // last proof may have waited for an entire sweep, so its preceding pane
    // cannot authorize hibernation. No proof wait follows this final veto.
    const beforePaneRevision = facts.revision
    let finalPane
    try {
      finalPane = capturePane ? (await capturePane(agent.tmux_session)).stdout
        : (await capturePanes([agent.tmux_session])).get(agent.tmux_session)
    } catch {
      invalidateIdle(agentId)
      return hold('pane-unavailable')
    }
    if (factsFor(agentId) !== facts) return hold('activity-binding-changed')
    if (facts.revision !== beforePaneRevision) return hold('activity-changed-during-probe')
    const kind = harnessForAgent(agent).kind
    const completed = latestProof?.held === false && (facts.completed || latestProof.completedTurnNow === true)
    if (finalPane == null || !(paneReadyForInput(kind, finalPane)
      || (kind === 'claude' && claudeRateLimitMenu(finalPane))
      || (completed && paneAllowsCompletedTurn(kind, finalPane)))) {
      invalidateIdle(agentId)
      return hold('pane-not-ready')
    }
    const idleSeconds = Math.max(0, Math.floor((now() - Math.max(facts.idleSince, facts.lastWorkAt ?? 0)) / 1000))
    if (idleSeconds < thresholdSeconds) return { ...hold('local-idle-threshold'), idleSeconds, thresholdSeconds }
    // A session waiting on its own background job or wakeup has closed its
    // turn and looks idle, and is not: hibernating it kills that work. Asked
    // last, after every other gate, so its cost is paid once per hibernate.
    const work = getBackgroundWork ? await getBackgroundWork(agentId, now()) : null
    // An unreadable transcript is not evidence of work: it holds only while the
    // session has been idle for less than the background-task cap, and past it
    // the hibernate goes ahead with the reason named on its result.
    const unreadablePastCap = work?.unreadable && idleSeconds * 1000 >= BACKGROUND_TASK_CAP_MS
    if (work?.unreadable && !unreadablePastCap) return { ...hold('background-work-unreadable'), detail: work.unreadable, idleSeconds, thresholdSeconds }
    if (work?.openTasks?.length) {
      return { ...hold('background-task-open'), tasks: work.openTasks.map(t => t.id), idleSeconds, thresholdSeconds }
    }
    if (work?.wakeupDueAtMs) return { ...hold('wakeup-scheduled'), wakeupDueAtMs: work.wakeupDueAtMs, idleSeconds, thresholdSeconds }
    return {
      held: false, reason: 'local-idle-confirmed', observedAtMs: now(), idleSeconds, thresholdSeconds,
      // Open past the cap: a task that never reported, no longer holding the seat.
      ...(work?.pastCap?.length ? { backgroundTasksPastCap: work.pastCap.map(t => t.id) } : {}),
      ...(unreadablePastCap ? { backgroundWorkUnreadablePastCap: work.unreadable } : {}),
    }
  }

  return { armAgent, armAllObservable, armBySession, isArmed, noteToolActivity, consumeActivity, closeTurn, scanStatus, start, inspectIdle, invalidateIdle, declareActivity }
}

import {
  RUNTIME_KIND,
  RUNTIME_STATUS,
  runtimeState,
} from '../../shared/fleet-runtime-status.mjs'

export { RUNTIME_KIND, RUNTIME_STATUS }

export const LIVENESS = Object.freeze({
  ALIVE: 'alive',
  DEAD: 'dead',
  WEDGED: 'wedged',
  UNKNOWN: 'unknown',
})

export const HOSTED_TURN_AWAKE_MS = 30 * 60 * 1000

export function createAgentRuntimeStatusStore({
  now = () => Date.now(),
  onChange = () => {},
  onHostedExpiry = () => {},
  schedule = setTimeout,
  cancel = clearTimeout,
} = {}) {
  const evidenceByAgent = new Map()
  let expiryTimer

  function scheduleExpiry() {
    if (expiryTimer) cancel(expiryTimer)
    const deadlines = [...evidenceByAgent.values()]
      .filter(e => e.liveness === LIVENESS.ALIVE && Number.isFinite(e.hosted_turn_expires_at_ms))
      .map(e => e.hosted_turn_expires_at_ms)
    if (!deadlines.length) { expiryTimer = undefined; return }
    expiryTimer = schedule(() => {
      expiryTimer = undefined
      for (const [id, e] of evidenceByAgent) {
        if (e.liveness !== LIVENESS.ALIVE || !Number.isFinite(e.hosted_turn_expires_at_ms) || e.hosted_turn_expires_at_ms > now()) continue
        const deadline = e.hosted_turn_expires_at_ms
        markNotAlive(id, 'hosted-turn-expired', { atMs: deadline, reason: 'hosted-turn-expired' })
        onHostedExpiry(id, deadline)
      }
      scheduleExpiry()
    }, Math.max(0, Math.min(...deadlines) - now()))
    expiryTimer?.unref?.()
  }

  function evidenceFor(agentId) {
    if (!agentId) return null
    return evidenceByAgent.get(agentId) || null
  }

  function aliveAgentIds() {
    return [...evidenceByAgent.entries()]
      .filter(([, evidence]) => evidence?.liveness === LIVENESS.ALIVE
        && (!Number.isFinite(evidence.hosted_turn_expires_at_ms) || evidence.hosted_turn_expires_at_ms > now()))
      .map(([agentId]) => agentId)
  }

  function update(agentId, patch = {}, { notify = true } = {}) {
    if (!agentId) return null
    const previous = evidenceByAgent.get(agentId) || {}
    const ts = Number.isFinite(patch.atMs) ? patch.atMs : now()
    const next = {
      ...previous,
      ...patch,
      agent_id: agentId,
      updated_at_ms: ts,
      updated_at: new Date(ts).toISOString(),
    }
    delete next.atMs
    evidenceByAgent.set(agentId, next)
    if ((previous.hosted_turn_expires_at_ms ?? null) !== (next.hosted_turn_expires_at_ms ?? null)) scheduleExpiry()
    if (notify) onChange(agentId)
    return next
  }

  function markAlive(agentId, source, detail = {}) {
    const atMs = Number.isFinite(detail.atMs) ? detail.atMs : now()
    const previous = evidenceFor(agentId)
    if (Number.isFinite(previous?.liveness_at_ms) && atMs < previous.liveness_at_ms) return previous
    const previousAliveAt = Number(previous?.liveness_at_ms)
    const continuouslyAlive = previous?.liveness === LIVENESS.ALIVE
      && Number.isFinite(previousAliveAt)
    const livenessAtMs = continuouslyAlive ? Math.max(atMs, previousAliveAt) : atMs
    return update(agentId, {
      liveness: LIVENESS.ALIVE,
      liveness_source: source,
      liveness_reason: detail.reason || null,
      liveness_at_ms: livenessAtMs,
      liveness_at: new Date(livenessAtMs).toISOString(),
      alive_since_ms: continuouslyAlive ? (previous.alive_since_ms || previousAliveAt) : atMs,
      alive_since: new Date(continuouslyAlive ? (previous.alive_since_ms || previousAliveAt) : atMs).toISOString(),
      pid: detail.pid || null,
      liveness_generation: detail.liveness_generation || null,
      liveness_daemon_key: detail.daemon_key || null,
      liveness_daemon_boot_id: detail.daemon_boot_id ?? null,
      liveness_report_seq: detail.report_seq ?? null,
      hosted_turn_expires_at_ms: detail.hostedExpiresAtMs ?? null,
      hosted_prompt_id: detail.hostedPromptId ?? null,
    }, { notify: previous?.liveness !== LIVENESS.ALIVE })
  }

  function markNotAlive(agentId, source, detail = {}) {
    const atMs = Number.isFinite(detail.atMs) ? detail.atMs : now()
    const previous = evidenceFor(agentId)
    if (Number.isFinite(previous?.liveness_at_ms) && atMs < previous.liveness_at_ms) return previous
    const state = detail.state === LIVENESS.WEDGED ? LIVENESS.WEDGED : LIVENESS.DEAD
    return update(agentId, {
      liveness: state,
      liveness_source: source,
      liveness_reason: detail.reason || null,
      liveness_at_ms: atMs,
      liveness_at: new Date(atMs).toISOString(),
      alive_since_ms: null,
      alive_since: null,
      pid: detail.pid || null,
      liveness_generation: detail.liveness_generation || null,
      liveness_daemon_key: detail.daemon_key || null,
      liveness_daemon_boot_id: detail.daemon_boot_id ?? null,
      liveness_report_seq: detail.report_seq ?? null,
      hosted_turn_expires_at_ms: null,
    }, { notify: previous?.liveness === LIVENESS.ALIVE })
  }

  function markUnknown(agentId, source, detail = {}) {
    const atMs = Number.isFinite(detail.atMs) ? detail.atMs : now()
    const previous = evidenceFor(agentId)
    if (Number.isFinite(previous?.liveness_at_ms) && atMs < previous.liveness_at_ms) return previous
    return update(agentId, {
      liveness: LIVENESS.UNKNOWN,
      liveness_source: source,
      liveness_reason: detail.reason || null,
      liveness_at_ms: atMs,
      liveness_at: new Date(atMs).toISOString(),
      alive_since_ms: null,
      alive_since: null,
      pid: detail.pid || null,
      liveness_generation: detail.liveness_generation || null,
      liveness_daemon_key: detail.daemon_key || null,
      liveness_daemon_boot_id: detail.daemon_boot_id ?? null,
      liveness_report_seq: detail.report_seq ?? null,
    }, { notify: previous?.liveness === LIVENESS.ALIVE })
  }

  function updateActivity(agentId, activity, detail = {}) {
    const previous = evidenceFor(agentId)
    const previousGeneration = previous?.activity_generation
    const nextGeneration = detail.generation || null
    if (previousGeneration && nextGeneration
      && previousGeneration.daemon_key === nextGeneration.daemon_key
      && previousGeneration.daemon_boot_id === nextGeneration.daemon_boot_id
      && nextGeneration.report_seq <= previousGeneration.report_seq) return previous
    const atMs = Number.isFinite(detail.atMs) ? detail.atMs : now()
    if (!nextGeneration && Number.isFinite(previous?.activity_at_ms) && atMs < previous.activity_at_ms) return previous
    const nextActivity = activity || 'unknown'
    const nextTool = detail.tool || null
    return update(agentId, {
      activity: nextActivity,
      activity_tool: nextTool,
      activity_at_ms: atMs,
      activity_at: new Date(atMs).toISOString(),
      activity_generation: nextGeneration,
      // When the daemon says idle began; only an idle reading carries one.
      idle_since_ms: nextActivity === 'idle' && Number.isFinite(detail.idleSinceMs) ? detail.idleSinceMs : null,
    }, {
      notify: previous?.activity !== nextActivity || previous?.activity_tool !== nextTool,
    })
  }

  function markHumanPresence(agentId, status, source, detail = {}) {
    runtimeState(RUNTIME_KIND.HUMAN, status)
    const atMs = Number.isFinite(detail.atMs) ? detail.atMs : now()
    const previous = evidenceFor(agentId)
    return update(agentId, {
      human_presence: status,
      human_presence_source: source,
      human_presence_at_ms: atMs,
      human_presence_at: new Date(atMs).toISOString(),
    }, { notify: previous?.human_presence !== status })
  }

  function clear(agentId) {
    if (!agentId) return
    if (evidenceByAgent.delete(agentId)) { scheduleExpiry(); onChange(agentId) }
  }

  function reportHostedTurn(agentId, phase, promptId) {
    if (!['start', 'end'].includes(phase) || typeof promptId !== 'string' || !/^[\w-]{1,100}$/.test(promptId)) throw new Error('Invalid hosted turn report')
    const previous = evidenceFor(agentId)
    // A delayed Stop for an earlier prompt must not end its successor.
    if (phase === 'end' && (previous?.hosted_prompt_id !== promptId || previous?.liveness !== LIVENESS.ALIVE)) return { applied: false }
    const atMs = now()
    if (phase === 'start') markAlive(agentId, 'hosted-turn-start', { atMs, hostedPromptId: promptId, hostedExpiresAtMs: atMs + HOSTED_TURN_AWAKE_MS })
    else markNotAlive(agentId, 'hosted-turn-end', { atMs, reason: 'hosted-turn-end' })
    return { applied: true, atMs, status: phase === 'start' ? RUNTIME_STATUS.AWAKE : RUNTIME_STATUS.HIBERNATING,
      expires_at: phase === 'start' ? new Date(atMs + HOSTED_TURN_AWAKE_MS).toISOString() : null }
  }

  // Projects the agent ROW it is given. It does not look anything up: the seat
  // facts ride the row and the liveness evidence is right here. There is no
  // isAwake(agentId) beside it any more — an id is not enough to project from,
  // and the two callers that used one already held the agent row.
  function project(agent) {
    return projectAgentRuntimeStatus(agent, evidenceFor(agent?.id), {
      nowMs: now(),
    })
  }

  return {
    evidenceFor,
    aliveAgentIds,
    update,
    markAlive,
    markNotAlive,
    markUnknown,
    markHumanPresence,
    updateActivity,
    clear,
    reportHostedTurn,
    project,
  }
}

export function projectAgentRuntimeStatus(agent, evidence = null, {
  nowMs = Date.now(),
} = {}) {
  const metadata = agent?.metadata || {}
  const baseEvidence = {
    liveness: evidence?.liveness || LIVENESS.UNKNOWN,
    liveness_source: evidence?.liveness_source || null,
    liveness_reason: evidence?.liveness_reason || null,
    liveness_at: evidence?.liveness_at || null,
    hosted_turn_expires_at: Number.isFinite(evidence?.hosted_turn_expires_at_ms) ? new Date(evidence.hosted_turn_expires_at_ms).toISOString() : null,
    activity: evidence?.activity || 'unknown',
    activity_tool: evidence?.activity_tool || null,
    activity_at: evidence?.activity_at || null,
    activity_generation: evidence?.activity_generation || null,
    activity_health: metadata.activityHealth || null,
    liveness_generation: evidence?.liveness_generation || null,
    liveness_daemon_key: evidence?.liveness_daemon_key || null,
    liveness_daemon_boot_id: evidence?.liveness_daemon_boot_id ?? null,
    liveness_report_seq: evidence?.liveness_report_seq ?? null,
    human_presence: evidence?.human_presence || null,
    human_presence_source: evidence?.human_presence_source || null,
    human_presence_at: evidence?.human_presence_at || null,
  }

  if (!agent) {
    return runtimeProjection({
      kind: RUNTIME_KIND.AI,
      status: RUNTIME_STATUS.HIBERNATING,
      activity: 'unknown',
      evidence: baseEvidence,
      reason: 'agent-missing',
      nowMs,
    })
  }

  if (agent.human) {
    const here = evidence?.human_presence === RUNTIME_STATUS.HERE
    return runtimeProjection({
      kind: RUNTIME_KIND.HUMAN,
      status: here ? RUNTIME_STATUS.HERE : RUNTIME_STATUS.AWAY,
      activity: baseEvidence.activity,
      evidence: baseEvidence,
      reason: here
        ? evidence?.human_presence_source || 'browser-connection-count-positive'
        : evidence?.human_presence_source || 'browser-connection-count-zero',
      nowMs,
    })
  }

  if (agent.dead) {
    return runtimeProjection({
      kind: RUNTIME_KIND.AI,
      status: RUNTIME_STATUS.DEAD,
      activity: baseEvidence.activity,
      evidence: baseEvidence,
      reason: 'agent-marked-dead',
      nowMs,
    })
  }

  if (metadata.shell) {
    return runtimeProjection({
      kind: RUNTIME_KIND.AI,
      status: RUNTIME_STATUS.HIBERNATING,
      activity: baseEvidence.activity,
      evidence: baseEvidence,
      reason: 'reserved-shell-unclaimed',
      nowMs,
    })
  }

  if (evidence?.liveness === LIVENESS.DEAD || evidence?.liveness === LIVENESS.WEDGED) {
    return runtimeProjection({
      kind: RUNTIME_KIND.AI,
      status: RUNTIME_STATUS.HIBERNATING,
      activity: baseEvidence.activity,
      evidence: baseEvidence,
      reason: evidence.liveness_reason || `runtime-${evidence.liveness}`,
      nowMs,
    })
  }

  if (evidence?.liveness === LIVENESS.ALIVE) {
    if (Number.isFinite(evidence.hosted_turn_expires_at_ms) && evidence.hosted_turn_expires_at_ms <= nowMs) return runtimeProjection({
      kind: RUNTIME_KIND.AI, status: RUNTIME_STATUS.HIBERNATING, activity: baseEvidence.activity,
      evidence: baseEvidence, reason: 'hosted-turn-expired', nowMs,
    })
    return runtimeProjection({
      kind: RUNTIME_KIND.AI,
      status: RUNTIME_STATUS.AWAKE,
      activity: baseEvidence.activity,
      evidence: baseEvidence,
      reason: evidence.liveness_source || 'positive-runtime-evidence',
      nowMs,
    })
  }

  return runtimeProjection({
    kind: RUNTIME_KIND.AI,
    status: RUNTIME_STATUS.HIBERNATING,
    activity: baseEvidence.activity,
    evidence: baseEvidence,
    reason: baseEvidence.liveness_reason || 'no-current-positive-runtime-evidence',
    nowMs,
  })
}

function runtimeProjection({ kind, status, activity, evidence, reason, nowMs }) {
  return runtimeState(kind, status, {
    activity: activity || 'unknown',
    evidence,
    reason,
    updated_at: new Date(nowMs).toISOString(),
  })
}

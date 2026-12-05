// Muse's durable run terminal, rather than assistant text or a vanished
// spinner, closes a turn. Pending intents and execution tasks veto completion.
export function createMuseStatusState() {
  return { runId: null, pendingIntents: new Set(), tasks: new Set(), namingTasks: new Set() }
}

export function extractMuseStatusFacts(record, state) {
  const at = Number(record?.recorded_at)
  const ts = Number.isFinite(at) ? new Date(Math.floor(at / 1000)).toISOString() : null
  const type = record?.payload_type
  const p = record?.payload || {}
  const e = p.event || {}
  const work = () => ({ ts, work: true, pendingInput: state.pendingIntents.size > 0 })
  const unknown = () => ({ ts, turn: 'unknown' })
  if (type === 'runtime.user_intent.accepted') {
    if (typeof p.intent_id !== 'string') return unknown()
    state.pendingIntents.add(p.intent_id)
    return work()
  }
  if (type === 'runtime.user_intent.materialized') {
    if (typeof p.intent_id !== 'string' || !state.pendingIntents.delete(p.intent_id)) return unknown()
    return work()
  }
  if (type === 'runtime.session' && p.kind === 'run') {
    if (typeof p.run_id !== 'string') return unknown()
    if (e.kind === 'started') {
      state.runId = p.run_id
      return { ts, turn: 'open', turnId: p.run_id, pendingInput: state.pendingIntents.size > 0 }
    }
    if (e.kind === 'terminal') {
      // A failed or cancelled run is over exactly as a completed one is:
      // measured in real stores, an API error writes its durable terminal
      // (terminal: 'failed', the API error as reason) and nothing follows
      // until the next input. It counts as completed for idle purposes only;
      // the outcome rides the fact so the close is never read as success.
      // An unrecognized terminal names no outcome anyone has measured, so it
      // still holds.
      const ended = e.terminal === 'completed' || e.terminal === 'failed' || e.terminal === 'cancelled'
      const complete = ended && p.run_id === state.runId
        && state.pendingIntents.size === 0 && state.tasks.size === 0
      state.runId = null
      return { ts, turn: complete ? 'close' : 'unknown', turnId: p.run_id,
        ...(complete && e.terminal !== 'completed' ? { outcome: e.terminal } : {}) }
    }
    // A workflow's subagent is a task that never gets a task-level terminal:
    // muse records its end on the run, as a child lifecycle `terminal`
    // naming the task (measured in a real store: 24 of 24 subagent tasks
    // ended this way and no other). Without this the task stays open for
    // the rest of the session and every later run terminal reads unknown.
    if (e.kind === 'workflow_child_lifecycle' && e.status === 'terminal' && typeof e.task_id === 'string') {
      state.tasks.delete(e.task_id)
    }
    // Later activity always invalidates an earlier terminal, including queued
    // inbox deliveries, compaction and background execution updates.
    return work()
  }
  if (type === 'runtime.session' && p.kind === 'task' || type === 'runtime.session.task') {
    if (typeof e.task_id !== 'string') return unknown()
    // The harness allocates a session name outside its execution run; its
    // retained stream may never carry a terminal for that bookkeeping task.
    if (e.kind === 'proposed' && e.task_kind === 'session_name.allocate') state.namingTasks.add(e.task_id)
    if (state.namingTasks.has(e.task_id)) {
      if (['completed', 'failed', 'cancelled', 'rejected', 'timed_out'].includes(e.kind)) state.namingTasks.delete(e.task_id)
      return null
    }
    if (['proposed', 'accepted', 'scheduled', 'started', 'side_effect_intent'].includes(e.kind)) state.tasks.add(e.task_id)
    else if (['completed', 'failed', 'cancelled', 'rejected', 'timed_out'].includes(e.kind)) state.tasks.delete(e.task_id)
    return work()
  }
  if (type === 'tool_batch.effect.started' || type === 'tool_batch.effect.terminal') return work()
  // The retained stream replaces ephemeral task deltas with an explicit
  // omission marker. It contains no turn outcome; a later durable task/run
  // terminal is still required. Unknown omissions must invalidate completion.
  if (record?.retained_marker === 'omitted_live_only'
    && record.omitted_record?.payload_type === 'runtime.session'
    && record.omitted_record?.payload_kind === 'task'
    && record.omitted_record?.omission_class === 'task_tool_delta_v1') return work()
  // These are session bookkeeping, not run transitions. Permission records
  // are stored inside a retained transaction envelope, not duplicated leaves.
  if (record?.retained_frame === 'session_permission_transaction' || [
    'runtime.session.metadata', 'runtime.session.route_facts', 'runtime.session.capture_selection',
    'runtime.command_intake.received', 'runtime.command_intake.settled',
    'runtime.command_intake.session_name.received', 'runtime.session_start.intake_v3',
    'runtime.session.task_source_committed', 'runtime.mcp_tool_identity_catalog',
    'runtime.retained_fact', 'run.model.configured', 'session.started',
    'session.workspace_branch.observed', 'session.opened.observed', 'session.startup_phases.observed',
    'session.name.changed', 'session.subscription_entrypoint.impression', 'session.resource_pressure.observed',
    'reminder.cleanup_effect.started', 'reminder.cleanup_effect.terminal',
  ].includes(type)) return null
  return unknown()
}

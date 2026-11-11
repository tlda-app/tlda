// Current turn state from the same ordered facts used for live activity.
// This is volatile reader state, pinned to the reader's acknowledged byte
// offset. A completion is invalidated by any later work or unknown record.
// completedAtMs is when the completed turn ended: the store's own record of
// when the agent went idle, which no daemon or server restart can move.
export function createTranscriptStatusState() {
  return { turnId: null, correlated: false, completed: false, completedAtMs: null, pendingInput: false, tools: new Set() }
}

export function applyTranscriptStatusFacts(state, facts) {
  if (!facts) return
  if (facts.turn === 'open') {
    state.turnId = facts.turnId
    state.correlated = typeof facts.turnId === 'string' && !!facts.turnId
    state.completed = false
    state.completedAtMs = null
    state.pendingInput = facts.pendingInput === true
    state.tools.clear()
    return
  }
  if (facts.turn === 'unknown') {
    state.correlated = false
    state.completed = false
    state.completedAtMs = null
    return
  }
  if (typeof facts.pendingInput === 'boolean') state.pendingInput = facts.pendingInput
  for (const call of facts.openedToolIds || []) state.tools.add(call)
  for (const call of facts.closedToolIds || []) state.tools.delete(call)
  if (facts.tool === 'open') state.tools.add(facts.callId)
  if (facts.tool === 'close') state.tools.delete(facts.callId)
  if (facts.turn === 'close') {
    state.completed = state.correlated && state.turnId === facts.turnId
      && !state.pendingInput && state.tools.size === 0
    const endedAtMs = Date.parse(facts.ts)
    state.completedAtMs = state.completed && Number.isFinite(endedAtMs) ? endedAtMs : null
    state.turnId = null
    state.correlated = false
    return
  }
  if (facts.work || facts.tool || facts.pendingInput || facts.openedToolIds || facts.closedToolIds) {
    state.completed = false
    state.completedAtMs = null
  }
}

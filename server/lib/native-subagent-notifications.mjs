// Filter grammar TOKEN forbids whitespace and `& | ! ( )` (see
// server/lib/fleet-store.mjs and shared/fleet-labels.mjs). AGY `invoke_subagent`
// Role values are multi-word job titles (e.g. "Codebase Researcher"), so
// normalize child_name into a valid token before allocating `${parent}:${child}`.
export function sanitizeNativeSubagentNamePart(raw) {
  const cleaned = String(raw ?? '').trim().replace(/[\s&|!()]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || 'subagent'
}

// Pending native-subagent notifications for a parent agent, each joined with
// the native agent id its daemon routes it to. Read by the hook endpoint and
// by GET /api/fleet/native-subagent-notifications/:parentAgentId.
//
// `seatFor()` is asked for the parent's daemon route only when something is
// pending; it returns the seat, or null when the caller has already reported
// the missing route, in which case this returns null.
export async function pendingNativeSubagentNotifications({ fleetStore, sendDaemonEphemeral, seatFor }, parentAgentId) {
  const pending = await fleetStore.getPendingNativeSubagentNotifications(parentAgentId)
  if (!pending.length) return []
  const seat = await seatFor()
  if (!seat) return null
  const routes = await sendDaemonEphemeral(seat.daemon_key, 'native-subagent-routes', {
    parent_agent_id: parentAgentId,
    child_agent_ids: [...new Set(pending.map(item => item.child_agent_id))],
  })
  const byChild = new Map((routes || []).map(route => [route.child_agent_id, route]))
  return pending.flatMap(item => {
    const route = byChild.get(item.child_agent_id)
    return route ? [{
      event_id: item.event_id,
      child_agent_id: item.child_agent_id,
      child_name: item.child_name || item.child_agent_id,
      sender_agent_id: item.sender_agent_id,
      sender_name: item.sender_name || item.sender_agent_id,
      created_at: item.created_at,
      native_agent_id: route.native_agent_id,
      harness: route.harness,
    }] : []
  })
}

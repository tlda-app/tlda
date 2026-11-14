// A kill that lands while an agent is still starting.
//
// The mint or wake that started it is still waiting: a spawn mailbox for its
// owner and, for a fresh mint, a login waiter whose deadline sends "has not
// logged in yet". Left alone, both outlive the kill. The launch then fails
// against the session the kill removed, and its owner is told "mint failed,
// wake-settle-timeout" about an agent they had just killed (2026-11-14).
//
// The kill is the outcome. These settle the waiters with it, as a record and
// without a chat, so a later daemon verdict finds them already settled and
// delivers nothing.
export function cancelStartupWaiters({ mailboxLibrarian, spawnLibrarian, record }, agentId, { requestedBy = null } = {}) {
  if (!agentId) return []
  spawnLibrarian?.failPending?.(agentId, 'killed')
  const error = `killed during startup${requestedBy ? ` by ${requestedBy}` : ''}`
  const cancelled = []
  for (const entry of mailboxLibrarian?.entries?.all?.() || []) {
    if (entry.kind !== 'spawn' || entry.meta?.agentId !== agentId) continue
    if (entry.status !== 'pending' && entry.status !== 'expired') continue
    const settled = mailboxLibrarian.fail(entry.id, error, { reason: 'killed', error, requested_by: requestedBy })
    if (!settled) continue
    cancelled.push(settled.id)
    record?.(settled, 'failed', { reason: 'killed', error, agentId, requested_by: requestedBy })
  }
  return cancelled
}

// A launch the daemon stopped because its identity was retired mid-start
// (daemon/mint-core.mjs retiredLaunchError). Its failure is the kill, already
// reported to whoever killed it; it is not a launch failure to deliver.
export function isRetiredDuringLaunch(detail = {}) {
  const reason = detail?.reason || detail?.code || ''
  if (reason === 'retired-during-launch' || reason === 'killed') return true
  return /retired \(killed\) during startup|retired before spawn/.test(String(detail?.error || detail?.message || ''))
}

// A process logged in for an identity someone retired.
//
// This is the one instant at which the disagreement is knowable: the row says
// dead because a human asked for it, and a login attempt is the process itself
// attesting that it is alive. Until now the server answered with an error and
// stopped there -- an error delivered to the only party that can do nothing
// about it. Nobody who could resolve it was told, and nothing reconciled the
// two authorities, so the state persisted indefinitely: on 2026-10-03
// ba-synthesis-read-opus ran for 27 minutes reading awake on every surface
// Skip checks while six of his messages were refused "recipient is dead".
//
// The daemon cannot raise this. It reads process existence, which is its own
// authority and is correct here; the `dead` flag is the server's. Only the
// server holds both facts, and only at this moment.
//
// Exactly one notice per death episode. The marker is written here and cleared
// by `markAlive`, so `reanimate` -- the operation that makes the fact untrue --
// is what re-arms it. There is no clock in this: a second refusal while the
// state is unchanged is the same fact, not a new one.
export const DEAD_LOGIN_MARKER = 'deadIdentityLoginRefused'

// The refusal text, to the refused process. A retired identity's process is
// one somebody meant to stop -- a kill that did not reach it, typically one
// made while it was still starting -- so the server stops it rather than
// inviting it to be revived. Split from the no-row case deliberately: "spawn
// must create the shell" names the wrong operation for a dead row.
export function deadIdentityRefusal(agent) {
  const label = agent.friendly_name || agent.id
  return `Agent "${agent.id}" was retired (killed), so this login is refused and no messages are delivered to ${label}. `
    + `This process outlived the kill; the server is asking its daemon to stop it.`
}

export function alreadyAnnounced(agent) {
  return !!(agent?.metadata && typeof agent.metadata === 'object' && agent.metadata[DEAD_LOGIN_MARKER])
}

// Who hears about it.
//
// `retiredNoticeOwner` is written at death, and it is the only one of these
// that can be relied on: death retires the agent's tasks, so by the time a
// process turns up and gets refused, the open task that named the waiting party
// is gone. Resolving from active tasks here looks right and reaches nobody --
// measured on the live testing server 2026-10-03 09:52:43Z, which is why the
// record is taken before the death rather than reconstructed after it.
//
// The live-task and parent lookups stay as fallbacks for a row that died before
// this record existed. With none of the three, the lifecycle event is the
// announcement: it carries no recipient and still surfaces in the monitoring
// views, so this never ends in silence.
async function resolveOwner(store, agent) {
  const recorded = agent.metadata?.retiredNoticeOwner?.id || null
  if (recorded) return recorded
  const tasks = await store.getActiveTasksByAgent?.(agent.id) || []
  return tasks[0]?.delegated_by || agent.parent_agent_id || null
}

// `daemonKey` is the box the process is on: the refused login's own route
// proof, else the agent's live route, else the key recorded at mint.
// `tmuxSession` is the session the process reports it runs in.
//
// `stop` asks that daemon to kill the process (kill-session, which accepts the
// named session only once it observes the session's processes carrying this
// agent's fleet id) and resolves to what the daemon answered. The notice says
// what happened; it no longer tells the owner to reanimate an agent they
// killed.
export function stopOutcomeLine(outcome, { daemonKey, tmuxSession }) {
  const where = `${tmuxSession ? `tmux \`${tmuxSession}\`` : 'its session'}${daemonKey ? ` on \`${daemonKey}\`` : ''}`
  if (!outcome) return `No daemon could be named for it, so nothing stopped it: ${where} may still be running.`
  if (outcome.error) return `Stopping it failed: ${outcome.error}. ${where} may still be running.`
  const result = outcome.result || {}
  if (result.ok === false) return `Stopping it did not finish: ${result.error || result.reason || 'the daemon answered ok:false'}.`
  if (result.terminal_unresolved) return `${daemonKey} has no record of it and could not confirm ${where} as this agent, so nothing was stopped: ${result.reason || 'terminal unresolved'}.`
  if (result.already_unavailable) return `${daemonKey} found ${where} already gone.`
  const killed = Array.isArray(result.killed_sessions) && result.killed_sessions.length
    ? result.killed_sessions.map(name => `\`${name}\``).join(', ')
    : where
  return `The server had ${daemonKey} stop it: killed ${killed}.`
}

export async function announceDeadIdentityLogin({ store, chat, event, log, stop = null }, agent, { daemonKey: loginDaemonKey = null, tmuxSession = null } = {}) {
  const warn = message => { try { log?.warn?.(message) } catch { /* log sink is best-effort */ } }
  try {
    if (!agent?.id || !agent.dead) return { announced: false, ignored: 'not-dead' }
    const route = await store.getAgentDaemonRoute?.(agent.id)
    const daemonKey = loginDaemonKey || route?.daemon_key || agent.metadata?.spawn_daemon_key || null
    // Every refused login is a running process, so every one is stopped; the
    // notice below stays once per death episode.
    let outcome = null
    if (stop && daemonKey) {
      try { outcome = { result: await stop({ daemonKey, agentId: agent.id, tmuxSession }) } } catch (error) { outcome = { error: error?.message || String(error) } }
    }
    if (alreadyAnnounced(agent)) return { announced: false, duplicate: true, stopped: outcome }
    const label = agent.friendly_name || agent.id
    const ts = new Date().toISOString()
    const where = daemonKey ? ` a live process on \`${daemonKey}\`` : ' a live process'
    const text = `**\`${label}\` was killed, but its process was still running** —${where}${tmuxSession ? ` in tmux \`${tmuxSession}\`` : ''} just tried to log in and was refused because the identity is retired. `
      + `${stopOutcomeLine(outcome, { daemonKey, tmuxSession })}\n\n`
      + `agent_id: \`${agent.id}\` · observed at ${ts}`

    await event?.({
      type: 'lifecycle',
      timestamp: ts,
      from: agent.id,
      to: agent.id,
      text: `${label} refused login: identity retired while its process runs; ${outcome ? 'stop requested' : 'not stopped'}`,
      unread: false,
    })

    const ownerId = await resolveOwner(store, agent)
    if (ownerId) {
      await chat?.('fleet:tlda', ownerId, text,
        { type: 'dead_identity_login', agent_id: agent.id, daemon_key: daemonKey, tmux_session: tmuxSession, stop: outcome })
    }
    // Marked only once the announcement is out. Marking first would dedupe a
    // notice that was never sent: a throw in the event or the chat would leave
    // the flag set, no notice delivered, and every later login silently
    // suppressed -- the original defect rebuilt one layer up. Written last, a
    // failure costs a duplicate attempt on the next login, which is cheap and
    // self-correcting, and the logins keep coming while the state persists.
    await store.updateAgentMeta?.(agent.id, { [DEAD_LOGIN_MARKER]: { ts, daemon_key: daemonKey } })
    return { announced: true, ownerId, stopped: outcome }
  } catch (error) {
    // Total by contract, the same contract as `notifyOwningDaemonOfFailure`:
    // this reports a refusal that has already been decided, so a failure here
    // must not turn a correct refusal into a 500. It is not a fallback for the
    // refusal -- the refusal still happens and still says what is wrong. The
    // notice is retried by the next login, because the marker that suppresses
    // it is only written after a send that returned.
    warn(`dead-identity login notice for ${agent?.id} failed: ${error?.message || error}`)
    return { announced: false, error: error?.message || String(error) }
  }
}

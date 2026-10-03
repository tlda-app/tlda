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

// The refusal text. Split from the no-row case deliberately: for a dead row
// "spawn must create the shell" is not merely unhelpful, it names the wrong
// operation -- spawn cannot revive a retired identity and reanimate can. A
// failure message that sends the reader to the wrong verb is worse than one
// that says nothing.
export function deadIdentityRefusal(agent) {
  const label = agent.friendly_name || agent.id
  return `Agent "${agent.id}" was retired (marked dead), so no messages are delivered to this process. `
    + `A process is running for a retired identity. Restore delivery with `
    + `lifecycle(agent: "${label}", action: "reanimate"), which clears the flag and lets this login through; `
    + `the process does not need to restart. Until then every message to ${label} is refused "recipient is dead".`
}

export function alreadyAnnounced(agent) {
  return !!(agent?.metadata && typeof agent.metadata === 'object' && agent.metadata[DEAD_LOGIN_MARKER])
}

// Who hears about it. The agent's open task names the party who is waiting on
// it, which is the one reader for whom this is actionable; its parent is the
// next best. With neither, the event below is the announcement -- it carries no
// recipient and still surfaces in the monitoring views, which is why this
// function never ends in silence.
async function resolveOwner(store, agent) {
  const tasks = await store.getActiveTasksByAgent?.(agent.id) || []
  return tasks[0]?.delegated_by || agent.parent_agent_id || null
}

// `daemonKey` is the box the process is on, read from the agent's live route or
// the key recorded at mint. It is named rather than a tmux session because the
// session name is not recorded on this row -- the column was dropped -- and a
// conventional name reconstructed from the friendly name would be a guess
// dressed as evidence. The reader needs to know which machine to look on; that
// much is recorded.
export async function announceDeadIdentityLogin({ store, chat, event, log }, agent) {
  const warn = message => { try { log?.warn?.(message) } catch { /* log sink is best-effort */ } }
  try {
    if (!agent?.id || !agent.dead) return { announced: false, ignored: 'not-dead' }
    if (alreadyAnnounced(agent)) return { announced: false, duplicate: true }
    const label = agent.friendly_name || agent.id
    const ts = new Date().toISOString()
    const route = await store.getAgentDaemonRoute?.(agent.id)
    const daemonKey = route?.daemon_key || agent.metadata?.spawn_daemon_key || null
    const where = daemonKey ? ` a live process on \`${daemonKey}\`` : ' a live process'
    const text = `**\`${label}\` is running but retired** —${where} just tried to log in and was refused because the identity is marked dead, `
      + `so every message to it is being dropped and it looks awake on the roster. `
      + `Restore it with \`lifecycle(agent: "${label}", action: "reanimate")\` — the running process logs in on its own afterwards and keeps its work.\n\n`
      + `agent_id: \`${agent.id}\` · observed at ${ts}`

    await event?.({
      type: 'lifecycle',
      timestamp: ts,
      from: agent.id,
      to: agent.id,
      text: `${label} refused login: identity retired while its process runs`,
      unread: false,
    })

    const ownerId = await resolveOwner(store, agent)
    if (ownerId) {
      await chat?.('fleet:tlda', ownerId, text,
        { type: 'dead_identity_login', agent_id: agent.id, daemon_key: daemonKey })
    }
    // Marked only once the announcement is out. Marking first would dedupe a
    // notice that was never sent: a throw in the event or the chat would leave
    // the flag set, no notice delivered, and every later login silently
    // suppressed -- the original defect rebuilt one layer up. Written last, a
    // failure costs a duplicate attempt on the next login, which is cheap and
    // self-correcting, and the logins keep coming while the state persists.
    await store.updateAgentMeta?.(agent.id, { [DEAD_LOGIN_MARKER]: { ts, daemon_key: daemonKey } })
    return { announced: true, ownerId }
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

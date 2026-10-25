import { restartPreflight, retiredRefusal } from './retired-refusal.mjs'

/**
 * The daemon's restart: kill the agent's session and wake it, as one operation,
 * so an agent can restart itself. The dependencies are the daemon's own
 * handlers, passed in so the sequence can be exercised with its awaits paused.
 */
export function createRestart({ store, killSession, listSessions, wakeMint, announceWake = async () => {} }) {
  return async function restart(params = {}) {
    // Refuse a retired identity before the kill: the wake below goes straight to
    // wakeMint, which does not ask, and a restart must not revive an agent Skip
    // killed.
    const { agentId, mintId } = restartPreflight({ store, params })
    const killed = await killSession({
      agent_id: agentId,
      mint_id: mintId,
    }).catch(e => ({ ok: false, error: e?.message || String(e) }))
    // BOTH HALVES DECIDE, and the kill is the one that was silently optional.
    // A restart exists to replace the process, so if the kill did not happen there
    // is nothing to wake: `wakeMint` finds the session already alive, returns ok,
    // and the caller is told the restart succeeded. That is not a hypothetical —
    // `really-able-to-do-stuff` was reported restarted twice while its codex
    // process ran unbroken from 17:18:41, and its missing tlda MCP survived both
    // because no process ever ended. Stop before the wake so the kill's own error
    // is what the caller sees.
    if (killed?.ok === false) {
      throw new Error(`restart did not kill the session: ${killed.error || 'kill-session refused'}`)
    }
    // And `ok` is not enough, because kill-session answers `{ ok: true,
    // already_unavailable: true }` whenever resolveTerminalEndpoint cannot place
    // the agent — correct for a hibernate, whose goal is "not running", and wrong
    // here, whose goal is a replaced process. That is the path that reported
    // really-able-to-do-stuff restarted while tmux still held its session. So ask
    // tmux, rather than believing the handler: if the session is still listed,
    // nothing was killed and there is nothing to wake.
    // The caller supplies the session name because the daemon cannot derive it
    // here: resolveTerminalEndpoint reads it off the agent row, and a row missing
    // it is exactly the `already_unavailable` case this check exists to catch.
    const sessionName = params.tmux_session || params.tmuxSession
    if (sessionName) {
      const listed = await listSessions().catch(() => null)
      if (listed?.sessions?.includes(sessionName)) {
        throw new Error(`restart did not kill the session: tmux still lists "${sessionName}"${killed?.already_unavailable ? ' (the daemon could not place this agent, so kill-session was a no-op)' : ''}`)
      }
    }
    // Retirement can land while the kill and the inventory are awaited; the check
    // above saw the mint before them. Read it again right before the wake, and if
    // it was retired meanwhile, leave it hibernated: the kill is done, the wake is
    // what would have revived a killed agent.
    const nowRetired = retiredRefusal(store.resolve(mintId || agentId), mintId || agentId)
    if (nowRetired) {
      return { ok: false, killed, woke: null, retired_during_restart: true, error: `retired while restarting, so left hibernated: ${nowRetired.message}` }
    }
    const woke = await wakeMint(params)
    await announceWake(woke)
    // And a restart that killed and did not wake is a hibernate.
    return { ok: woke?.ok !== false, killed, woke }
  }
}

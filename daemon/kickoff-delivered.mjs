// A live Claude runtime whose launch never delivered its kickoff is still
// marked on its tmux session (agent-launch/tmux.mjs spawnTmux markPending): it
// is running and has never been told to log in, so a wake must not report it
// awake. Throws with what was found; returns when the kickoff was delivered or
// the runtime is not a Claude seat.
export function createAssertKickoffDelivered({ readKickoffMark, tmuxSocket = null }) {
  return async function assertKickoffDelivered(facts) {
    const tmuxSession = facts.processState?.tmux_session
    if (!tmuxSession || (facts.processState?.harness || facts.launchRecipe?.kind) !== 'claude') return
    const who = facts.friendlyName || facts.mintId
    let mark
    try {
      mark = await readKickoffMark(tmuxSession, { tmuxSocket })
    } catch (error) {
      throw new Error(`wake of ${who}: the Claude runtime in ${tmuxSession} is up, and whether its kickoff was delivered could not be read: ${error.message}`)
    }
    if (mark === 'pending') {
      throw new Error(`wake of ${who}: the launch that started the Claude runtime in ${tmuxSession} has not delivered its kickoff; runtime still present (tmux session ${tmuxSession} marked @tlda-kickoff=pending)`)
    }
  }
}

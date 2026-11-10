// One handler for every harness hook. The hook command is a curl that posts
// the harness's raw hook payload to /api/fleet/agent-hook and prints the
// response body (agent-launch/harness/agent-hook-command.mjs), so a hook costs
// a curl, not a node start. The response is exactly what the harness reads on
// stdout, or nothing:
//
// - the activity edge (agent-runtime/hook-status.mjs) goes to the owning
//   daemon as hook evidence, without the response waiting for it;
// - SessionStart, UserPromptSubmit and PreToolUse get the presence line
//   (server/lib/presence-context.mjs), turn and session start always, a tool
//   call only when it changed; Stop never does, because a Stop hook's context
//   is feedback that starts another turn;
// - UserPromptSubmit also gets the parent's pending native-subagent delivery
//   obligations, the text the notification hook script used to print.

import { hookStatusTransition } from '../../agent-runtime/hook-status.mjs'
import { nativeSubagentObligationsText } from '../../shared/native-subagent-obligations.mjs'

export const PRESENCE_HOOK_EVENTS = new Set(['UserPromptSubmit', 'SessionStart', 'PreToolUse'])
export const PRESENCE_FORCED_HOOK_EVENTS = new Set(['UserPromptSubmit', 'SessionStart'])

export function createAgentHookHandler({ forwardEvidence, presenceLineFor, nativeNotificationsFor, logError = console.error }) {
  const quietly = (what, agentId) => error => {
    logError(`agent-hook ${what} failed: agent=${agentId} error=${error?.message || error}`)
    return null
  }

  return async function handleAgentHook({ agentId, event, presenceOnly = false, authenticated = false }) {
    const name = event?.hook_event_name
    const transition = presenceOnly ? null : hookStatusTransition(event)
    // The forward to the daemon runs on its own: the hook's output never
    // depends on it, and its round trip was the slow tail of a tool-call hook.
    if (transition) {
      forwardEvidence({ agent_id: agentId, hook_event_name: name, activity: transition.activity, tool: transition.tool })
        .catch(quietly('forward', agentId))
    }
    const presence = authenticated && PRESENCE_HOOK_EVENTS.has(name)
      ? presenceLineFor(agentId, { force: PRESENCE_FORCED_HOOK_EVENTS.has(name) }).catch(quietly('presence', agentId))
      : null
    const native = name === 'UserPromptSubmit'
      ? nativeNotificationsFor(agentId).then(items => nativeSubagentObligationsText(items || [])).catch(quietly('native notifications', agentId))
      : null
    const context = [await presence, await native].filter(Boolean).join('\n')
    return context ? JSON.stringify({ hookSpecificOutput: { hookEventName: name, additionalContext: context } }) : ''
  }
}

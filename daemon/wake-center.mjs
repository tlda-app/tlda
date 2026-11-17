import { claudeCenterChoices, readClaudeCenter, validateClaudeCenter } from '../agent-launch/claude-center.mjs'

function accountSelectionRefusal(facts) {
  const recipe = facts?.launchRecipe
  if (recipe?.kind !== 'claude' || facts?.processState?.harness !== 'claude'
    || !facts?.sessionId || !facts?.sessionPath) {
    return 'Account selection requires an existing Claude-native session'
  }
  return null
}

// The person a new agent is minted for. The app names the person when a human
// mints. An agent minting without naming one passes on the person its own mint
// recorded, so a coordinator working for someone mints that person's agents.
// Who made the request is not who the agent is for, and is never read as it.
export function mintForPerson({ requestedFor, requester, recordedFor } = {}) {
  if (typeof requestedFor === 'string' && requestedFor) return requestedFor
  if (requester?.id && !requester.human) return recordedFor?.(requester.id) || null
  return null
}

export function resolveWakeClaudeCenter({ facts, requestedCenter, accounts } = {}) {
  if (requestedCenter === undefined) return undefined
  const center = validateClaudeCenter(requestedCenter, { accounts })
  const refusal = accountSelectionRefusal(facts)
  if (refusal) throw Object.assign(new Error(refusal), { permanent: true })
  return center
}

// What the agents panel offers for one agent: the accounts it can be moved to
// and the one it runs on now. An agent with no explicit selection runs on the
// configured default account, so that is what it reports.
export function agentAccountChoices({ facts, home, accounts } = {}) {
  const refusal = accountSelectionRefusal(facts)
  if (refusal) return { ok: true, harness: facts?.processState?.harness || facts?.launchRecipe?.kind || null, accounts: [], current: null, reason: refusal }
  return {
    ok: true,
    harness: 'claude',
    accounts: claudeCenterChoices(home, accounts),
    current: facts.launchRecipe.claudeCenter || readClaudeCenter(home, accounts),
  }
}

export function recordWakeClaudeCenter({ store, mintId, center, result } = {}) {
  if (center === undefined) return
  if (!result?.ok || !result.resumed) {
    throw new Error(`Account selection did not occur: wake did not resume mint ${mintId}; the requested account was not saved`)
  }
  const current = store.get(mintId)
  store.updateLaunchRecipe(mintId, { ...current.launchRecipe, claudeCenter: center })
}

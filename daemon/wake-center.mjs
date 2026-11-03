import { validateClaudeCenter } from '../agent-launch/claude-center.mjs'

export function resolveWakeClaudeCenter({ facts, requestedCenter } = {}) {
  if (requestedCenter === undefined) return undefined
  const center = validateClaudeCenter(requestedCenter)
  const recipe = facts?.launchRecipe
  if (recipe?.kind !== 'claude' || facts?.processState?.harness !== 'claude'
    || !facts?.sessionId || !facts?.sessionPath) {
    throw Object.assign(new Error('Account selection requires an existing Claude-native session'), { permanent: true })
  }
  return center
}

export function recordWakeClaudeCenter({ store, mintId, center, result } = {}) {
  if (center === undefined) return
  if (!result?.ok || !result.resumed) {
    throw new Error(`Account selection did not occur: wake did not resume mint ${mintId}; the requested account was not saved`)
  }
  const current = store.get(mintId)
  store.updateLaunchRecipe(mintId, { ...current.launchRecipe, claudeCenter: center })
}

import { validateClaudeCenter } from '../agent-launch/claude-center.mjs'

export function resolveWakeClaudeCenter({ facts, requestedCenter } = {}) {
  if (requestedCenter === undefined) return undefined
  const center = validateClaudeCenter(requestedCenter)
  const recipe = facts?.launchRecipe
  if (recipe?.kind !== 'claude' || facts?.processState?.harness !== 'claude'
    || !facts?.sessionId || !facts?.sessionPath) {
    throw Object.assign(new Error('Account selection requires an existing Claude-native session'), { permanent: true })
  }
  const providerEnv = recipe.modelSpec?.harnessOptions?.env || {}
  if (/^muse-/i.test(recipe.modelSpec?.id || '') || providerEnv.ANTHROPIC_BASE_URL) {
    throw Object.assign(new Error('Claude account selection is unavailable for a provider-routed model'), { permanent: true })
  }
  return center
}

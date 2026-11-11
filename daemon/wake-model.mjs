import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { resolveLaunchModelSpec } from '../agent-launch/models.mjs'
import { resolveClaudeSessionBase } from '../agent-launch/resume.mjs'
import { compilePermissionGrant, permissionSetLte } from '../server/lib/permission-grants.mjs'
import { assertWakeModelPermissionRequest } from './wake-permission-profile.mjs'

// An explicit selection changes this launch, never the durable mint recipe.
// An ordinary wake (including an assertion of its saved alias) still replays
// the recorded spec, even if today's catalog has changed that alias.
export function resolveWakeModelOverride({ facts, requestedModel, config, resolveSessionBase = resolveClaudeSessionBase } = {}) {
  if (!requestedModel || requestedModel === facts?.launchRecipe?.model) return null
  const label = facts?.friendlyName || facts?.mintId || '(unknown)'
  const refuse = reason => {
    const error = new Error(`wake refused for "${label}": ${reason}`)
    error.permanent = true
    return error
  }
  const recipe = facts?.launchRecipe
  if (typeof requestedModel !== 'string' || !requestedModel.trim()) throw refuse('model selection must be a configured alias')
  if (!recipe?.model || recipe.kind !== 'claude' || recipe.modelSpec?.harness !== 'claude'
    || facts?.processState?.harness !== 'claude') {
    throw refuse('a different model requires an existing Claude-native recipe and process binding; cross-harness continuation is not supported')
  }
  if (!facts.fleetId || !facts.joinedAt || !facts.sessionId || !facts.sessionPath || !recipe.cwd) {
    throw refuse('a different model requires a joined fleet identity and an observed native session with its original path and cwd')
  }
  if ((facts.processState.session_id && facts.processState.session_id !== facts.sessionId)
    || (facts.processState.cwd && resolve(facts.processState.cwd) !== resolve(recipe.cwd))) {
    throw refuse('the process binding no longer agrees with the recorded session and cwd')
  }
  let modelSpec
  try {
    modelSpec = resolveLaunchModelSpec(requestedModel, { config, allowDefaultModel: false })
  } catch (error) {
    throw refuse(error.message)
  }
  if (modelSpec.harness !== 'claude' || !modelSpec.available || !modelSpec.verified) {
    throw refuse(`model "${requestedModel}" is not an available, verified Claude-native model`)
  }
  const resolved = resolveSessionBase(facts.sessionId, { configuredAgentConfigDir: config?.agentConfigDir || null, accounts: config?.accounts })
  let samePath = false
  try {
    samePath = !!resolved?.found?.sessionPath && realpathSync(resolved.found.sessionPath) === realpathSync(facts.sessionPath)
  } catch {
    // Missing/unreadable paths are a refusal, never a fresh conversation.
  }
  if (!samePath) {
    const error = refuse(`session ${facts.sessionId} is missing or no longer resolves to its recorded path; no conversation was started`)
    error.code = 'stale-session'
    throw error
  }
  return { model: modelSpec.alias, modelSpec, modelOptions: modelSpec.normalizedOptions, effort: modelSpec.normalizedOptions?.effort }
}

export function assertWakeModelGrant({ override, permissionGrant, permissionSet, config, cwd } = {}) {
  if (!override) return
  if (!permissionGrant || !permissionSet) throw Object.assign(new Error('wake refused: model continuation requires the existing durable ledger grant'), { permanent: true })
  // A model declaration cannot grant new authority. A tighter model cap is a
  // refusal rather than an implicit change to this agent's durable grant.
  if (override.modelSpec.cap && !permissionSetLte(permissionSet, compilePermissionGrant(config, override.modelSpec.cap, { cwd }))) {
    throw Object.assign(new Error(`wake refused: model "${override.model}" does not permit the existing durable grant`), { permanent: true })
  }
}

export async function validateWakeModelContinuation({ facts, requestedModel, wakeParams = {}, config, permissionGrant, processAlive } = {}) {
  const override = resolveWakeModelOverride({ facts, requestedModel, config })
  if (!override) return
  assertWakeModelPermissionRequest({ facts, wakeParams: { ...wakeParams, model: requestedModel }, ledgerGrant: permissionGrant })
  const cwd = facts.launchRecipe.cwd
  assertWakeModelGrant({ override, permissionGrant, permissionSet: permissionGrant ? compilePermissionGrant(config, permissionGrant, { cwd }) : null, config, cwd })
  if (await processAlive(facts)) {
    throw new Error(`wake refused for "${facts.friendlyName}": the existing runtime is still alive; hibernate it before waking with a different model`)
  }
}

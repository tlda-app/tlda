import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// A lane is a config bundle (~/.tlda/configs/<lane>: guidance surface, history,
// settings). A center is the Claude account a launch bills to: Max (~/.claude,
// lanes under ~/.tlda/configs) or Team Premium (lanes under
// ~/.tlda/configs-team, one shared account file and setup token under
// ~/.tlda/centers/team). Launches follow ~/.tlda/centers/current unless the
// agent has an explicit center selection. A resume keeps its original session
// tree but uses the selected account, preserving the conversation.
export function readClaudeCenter(home = os.homedir()) {
  try {
    return fs.readFileSync(path.join(home, '.tlda', 'centers', 'current'), 'utf8').trim().toLowerCase() === 'team' ? 'team' : 'max'
  } catch {
    return 'max'
  }
}

// The same lane exists once per center. Session routing needs the other
// center's copy of a lane (a session started on Team lives in the Team tree
// even when the project still names the Max lane), so the mapping is by the
// `.tlda` path segments and works in both directions.
export function counterpartConfigDir(agentConfigDir) {
  if (typeof agentConfigDir !== 'string' || !agentConfigDir) return null
  const parts = agentConfigDir.split(path.sep)
  const tlda = parts.indexOf('.tlda')
  if (tlda < 0 || (parts[tlda + 1] !== 'configs' && parts[tlda + 1] !== 'configs-team')) return null
  const swapped = [...parts]
  swapped[tlda + 1] = parts[tlda + 1] === 'configs' ? 'configs-team' : 'configs'
  return swapped.join(path.sep) || path.sep
}

function centerToken(center, home) {
  const tokenPath = center === 'team'
    ? path.join(home, '.tlda', 'centers', 'team', 'oauth-token')
    : path.join(home, '.claude', '.fleet-oauth-token')
  let oauthToken = ''
  try { oauthToken = fs.readFileSync(tokenPath, 'utf8').trim() } catch { /* reported below */ }
  if (!oauthToken) throw new Error(`Claude center is '${center}' but no OAuth token is readable at ${tokenPath}; run the ${center} setup-token login`)
  return oauthToken
}

export function validateClaudeCenter(center) {
  if (center !== 'max' && center !== 'team') {
    throw Object.assign(new Error('Claude center must be max or team'), { permanent: true })
  }
  return center
}

export function assertClaudeCenterModel({ center, kind = 'claude', model, harnessOptions } = {}) {
  if (center === undefined) return
  validateClaudeCenter(center)
  if (kind !== 'claude' || /^muse-/i.test(model || '') || harnessOptions?.env?.ANTHROPIC_BASE_URL) {
    throw Object.assign(new Error('Claude account selection requires a native Anthropic model; a provider-routed model cannot consume that account'), { permanent: true })
  }
}

export function resolveClaudeCenterLaunch({ agentConfigDir, home = os.homedir(), resume = false, center: requestedCenter } = {}) {
  const center = requestedCenter === undefined ? readClaudeCenter(home) : validateClaudeCenter(requestedCenter)
  const explicit = requestedCenter !== undefined
  const unsupported = () => {
    if (explicit) throw Object.assign(new Error(`Claude center '${center}' requires a configured Claude lane; got ${agentConfigDir || '(none)'}`), { permanent: true })
    return null
  }
  const selectedToken = () => {
    try { return centerToken(center, home) } catch (error) {
      if (explicit) error.permanent = true
      throw error
    }
  }
  if (!agentConfigDir) return unsupported()
  if (resume) {
    const laneRoots = ['configs', 'configs-team'].map(root => path.join(home, '.tlda', root))
    const inLane = laneRoots.some(root => {
      const relative = path.relative(root, agentConfigDir)
      return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    })
    if (!inLane) return unsupported()
    return { center, agentConfigDir, oauthToken: selectedToken() }
  }
  if (center !== 'team') return null
  const configsRoot = path.join(home, '.tlda', 'configs')
  const relative = path.relative(configsRoot, agentConfigDir)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null
  const teamDir = path.join(home, '.tlda', 'configs-team', relative)
  if (!fs.existsSync(path.join(teamDir, 'claude'))) {
    throw new Error(`Claude center is 'team' but lane '${relative}' has no Team lane at ${teamDir}; generate it or switch ~/.tlda/centers/current back to 'max'`)
  }
  return { center: 'team', agentConfigDir: teamDir, oauthToken: selectedToken() }
}

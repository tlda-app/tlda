import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// A lane is a config bundle (~/.tlda/configs/<lane>: guidance surface, history,
// settings). A center is the Claude account a launch bills to: Max (~/.claude,
// lanes under ~/.tlda/configs) or Team Premium (lanes under
// ~/.tlda/configs-team, one shared account file and setup token under
// ~/.tlda/centers/team). The switch is time-of-week, not per-project: the
// operator writes ~/.tlda/centers/current ('max' or 'team') and fresh Claude
// launches follow it. A resume keeps its original session tree but uses the
// selected account, so a quota switch preserves the conversation.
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

export function resolveClaudeCenterLaunch({ agentConfigDir, home = os.homedir(), resume = false } = {}) {
  if (!agentConfigDir) return null
  const center = readClaudeCenter(home)
  if (resume) {
    const laneRoots = ['configs', 'configs-team'].map(root => path.join(home, '.tlda', root))
    const inLane = laneRoots.some(root => {
      const relative = path.relative(root, agentConfigDir)
      return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    })
    if (!inLane) return null
    return { center, agentConfigDir, oauthToken: centerToken(center, home) }
  }
  if (center !== 'team') return null
  const configsRoot = path.join(home, '.tlda', 'configs')
  const relative = path.relative(configsRoot, agentConfigDir)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null
  const teamDir = path.join(home, '.tlda', 'configs-team', relative)
  if (!fs.existsSync(path.join(teamDir, 'claude'))) {
    throw new Error(`Claude center is 'team' but lane '${relative}' has no Team lane at ${teamDir}; generate it or switch ~/.tlda/centers/current back to 'max'`)
  }
  return { center: 'team', agentConfigDir: teamDir, oauthToken: centerToken('team', home) }
}

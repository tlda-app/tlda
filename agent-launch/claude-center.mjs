import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// A lane is a config bundle (<configRoot>/<lane>: guidance surface, history,
// settings). An account (a "center") is the Claude login a launch bills to.
// Each account has its own copy of every lane under its config root, and its
// own OAuth token. daemon.yaml declares them, in the `{ default, values }`
// shape `models:` uses:
//
//   accounts:
//     claude:
//       default: max
//       values:
//         max:  { configRoot: ~/.tlda/configs,      token: ~/.claude/.fleet-oauth-token }
//         team: { configRoot: ~/.tlda/configs-team, token: ~/.tlda/centers/team/oauth-token }
//
// A launch uses the default account unless the agent has an explicit
// selection. A resume keeps its original session tree but uses the selected
// account's token, preserving the conversation.

function expandHome(value, home) {
  const text = String(value || '').trim()
  if (text === '~') return home
  if (text.startsWith('~/')) return path.join(home, text.slice(2))
  return text
}

// ROLLOUT STAGE 1 (docs: AGENTS.md "Source and synchronization"): until the
// live daemon.yaml declares `accounts.claude`, the accounts are the two that
// existed before the key, laid out as they were, with the default read from
// ~/.tlda/centers/current. Remove this, and make the key required, once every
// daemon.yaml declares it.
function stageOneClaudeAccounts(home) {
  let current = 'max'
  try {
    current = fs.readFileSync(path.join(home, '.tlda', 'centers', 'current'), 'utf8').trim().toLowerCase() === 'team' ? 'team' : 'max'
  } catch { /* no switch file: max, as before the key */ }
  return {
    default: current,
    values: [
      { name: 'max', configRoot: path.join(home, '.tlda', 'configs'), token: path.join(home, '.claude', '.fleet-oauth-token') },
      { name: 'team', configRoot: path.join(home, '.tlda', 'configs-team'), token: path.join(home, '.tlda', 'centers', 'team', 'oauth-token') },
    ],
  }
}

// The Claude accounts this daemon can launch on, from daemon.yaml's
// `accounts.claude`. `accounts` is the parsed top-level `accounts:` value.
export function claudeAccounts({ accounts, home = os.homedir() } = {}) {
  const declared = accounts && typeof accounts === 'object' && !Array.isArray(accounts) ? accounts.claude : undefined
  if (declared === undefined) return stageOneClaudeAccounts(home)
  const where = 'daemon.yaml accounts.claude'
  const values = declared && typeof declared === 'object' && !Array.isArray(declared) ? declared.values : null
  if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length) {
    throw new Error(`${where}: "values" must map each account name to { configRoot, token }`)
  }
  const rows = Object.entries(values).map(([name, row]) => {
    const configRoot = expandHome(row?.configRoot, home)
    const token = expandHome(row?.token, home)
    if (!path.isAbsolute(configRoot) || !path.isAbsolute(token)) {
      throw new Error(`${where}.values.${name}: "configRoot" and "token" must be absolute or ~/ paths; got configRoot=${JSON.stringify(row?.configRoot)}, token=${JSON.stringify(row?.token)}`)
    }
    return { name, configRoot, token }
  })
  if (!rows.some(row => row.name === declared.default)) {
    throw new Error(`${where}: "default" is ${JSON.stringify(declared.default)}, which is not one of ${rows.map(row => row.name).join(', ')}`)
  }
  return { default: declared.default, values: rows }
}

export function readClaudeCenter(home = os.homedir(), accounts) {
  return claudeAccounts({ accounts, home }).default
}

function laneOf(agentConfigDir, list) {
  for (const account of list.values) {
    const relative = path.relative(account.configRoot, agentConfigDir)
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return { account, relative }
  }
  return null
}

// The same lane exists once per account. Session routing needs the other
// accounts' copies of a lane (a session started on Team lives in the Team tree
// even when the project still names the Max lane), so this returns the lane
// under every other account's config root.
export function counterpartConfigDirs(agentConfigDir, { accounts, home = os.homedir() } = {}) {
  if (typeof agentConfigDir !== 'string' || !agentConfigDir) return []
  const list = claudeAccounts({ accounts, home })
  const lane = laneOf(agentConfigDir, list)
  if (!lane) return []
  return list.values.filter(account => account !== lane.account).map(account => path.join(account.configRoot, lane.relative))
}

// Every account's config root, for scans that look in all lanes.
export function claudeAccountConfigRoots({ accounts, home = os.homedir() } = {}) {
  return claudeAccounts({ accounts, home }).values.map(account => account.configRoot)
}

function accountNamed(list, name) {
  const account = list.values.find(row => row.name === name)
  if (!account) {
    throw Object.assign(new Error(`Claude account must be one of ${list.values.map(row => row.name).join(', ')}; got ${JSON.stringify(name)}`), { permanent: true })
  }
  return account
}

function accountToken(account) {
  let oauthToken = ''
  try { oauthToken = fs.readFileSync(account.token, 'utf8').trim() } catch { /* reported below */ }
  if (!oauthToken) throw new Error(`Claude account '${account.name}' has no OAuth token readable at ${account.token}; run the ${account.name} setup-token login`)
  return oauthToken
}

// The accounts this machine can launch on, each marked available when its
// OAuth token is readable. An account without its token is listed with the
// reason, so a chooser can say why it cannot be picked instead of omitting it.
export function claudeCenterChoices(home = os.homedir(), accounts) {
  return claudeAccounts({ accounts, home }).values.map(account => {
    try {
      accountToken(account)
      return { name: account.name, available: true }
    } catch (error) {
      return { name: account.name, available: false, reason: error.message }
    }
  })
}

export function validateClaudeCenter(center, { accounts, home = os.homedir() } = {}) {
  return accountNamed(claudeAccounts({ accounts, home }), center).name
}

export function assertClaudeCenterModel({ center, kind = 'claude', model, harnessOptions, accounts } = {}) {
  if (center === undefined) return
  validateClaudeCenter(center, { accounts })
  if (kind !== 'claude' || /^muse-/i.test(model || '') || harnessOptions?.env?.ANTHROPIC_BASE_URL) {
    throw Object.assign(new Error('Claude account selection requires a native Anthropic model; a provider-routed model cannot consume that account'), { permanent: true })
  }
}

export function resolveClaudeCenterLaunch({ agentConfigDir, home = os.homedir(), resume = false, center: requestedCenter, accounts } = {}) {
  const list = claudeAccounts({ accounts, home })
  const explicit = requestedCenter !== undefined
  const account = accountNamed(list, explicit ? requestedCenter : list.default)
  const center = account.name
  const unsupported = () => {
    if (explicit) throw Object.assign(new Error(`Claude account '${center}' requires a configured Claude lane; got ${agentConfigDir || '(none)'}`), { permanent: true })
    return null
  }
  const selectedToken = () => {
    try { return accountToken(account) } catch (error) {
      if (explicit) error.permanent = true
      throw error
    }
  }
  if (!agentConfigDir) return unsupported()
  const lane = laneOf(agentConfigDir, list)
  if (resume) {
    if (!lane) return unsupported()
    return { center, agentConfigDir, oauthToken: selectedToken() }
  }
  // A fresh launch already in the selected account's tree is left as it is.
  if (!lane || lane.account === account) return null
  const accountDir = path.join(account.configRoot, lane.relative)
  if (!fs.existsSync(path.join(accountDir, 'claude'))) {
    throw new Error(`Claude account is '${center}' but lane '${lane.relative}' has no copy for it at ${accountDir}; generate it or select another account`)
  }
  return { center, agentConfigDir: accountDir, oauthToken: selectedToken() }
}

// Where a launch on this machine finds each harness's login.
//
// The availability probe and the usage probe ask the questions a launch
// answers, so they read the login the launch would use, through the same
// rules the launch applies (agent-launch/index.mjs spawnEnv and
// agent-launch/claude-center.mjs):
//   - Codex runs with CODEX_HOME = <agentConfigDir>/codex when the project
//     names a lane, otherwise the inherited CODEX_HOME or Codex's own default.
//   - A Claude launch bills a declared account's OAuth token when it selects an
//     account; a fresh launch in its own account's lane, or a machine with no
//     lane, uses the Claude login already in place.
//   - agy keeps its token under its own app-data directory, which the launch
//     does not move.
// Nothing here is a path chosen for one user.
import os from 'node:os'
import path from 'node:path'
import { claudeAccounts } from './claude-center.mjs'

/** The CODEX_HOME a Codex launch from this config gets. */
export function codexHomeFor(config = {}, env = process.env, home = os.homedir()) {
  if (config?.agentConfigDir) return path.join(config.agentConfigDir, 'codex')
  return env.CODEX_HOME || path.join(home, '.codex')
}

/**
 * The declared Claude accounts a launch from this config can select, with the
 * token file each one bills through. Accounts apply only to a launch from a
 * lane (resolveClaudeCenterLaunch), so a config with no lane has none here.
 * A malformed declaration is reported, not guessed around.
 */
export function claudeAccountTokens(config = {}, home = os.homedir(), { includeWithoutLane = false } = {}) {
  if (!includeWithoutLane && !config?.agentConfigDir) return { accounts: [] }
  if (!config?.accounts?.claude) return { accounts: [] }
  try {
    return { accounts: claudeAccounts({ accounts: config.accounts, home }).values.map(({ name, token }) => ({ name, token })) }
  } catch (error) {
    return { accounts: [], error: error.message }
  }
}

/** agy's token directory: its own app-data default unless the environment moves it. */
export function agyAppDataDirFor(env = process.env, home = os.homedir()) {
  return env.ANTIGRAVITY_APP_DATA_DIR || path.join(home, '.gemini', 'antigravity-cli')
}

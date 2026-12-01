// Imported first by every wire test: removes the agent session's identity from
// the test process's environment before anything reads it.
//
// A test run from an agent session inherits that session's identity: its tlda
// environment (TLDA_ENV), daemon route (FLEET_DAEMON_KEY), tmux pane
// (FLEET_TMUX_SESSION, TMUX), harness session and credentials (CLAUDE*,
// CODEX_*), and its permission fence (TLDA_PERMISSION_*). Code that reads them,
// in the test process or in a child spawned with its environment, runs as that
// session instead of as the test: it looks for the wrong environment, logs in
// on the wrong route, and reads or writes the live pane's notice-gate state.
//
// Removing them here, before the test sets its own, means every such variable
// the test or its children later see was set by the test.

const IDENTITY_PREFIXES = ['TLDA_', 'FLEET_', 'CLAUDE', 'CODEX_', 'TMUX']

export function isSessionIdentityKey(key) {
  return IDENTITY_PREFIXES.some(prefix => key.startsWith(prefix))
}

export function scrubSessionIdentity(env = process.env) {
  for (const key of Object.keys(env)) if (isSessionIdentityKey(key)) delete env[key]
}

scrubSessionIdentity()

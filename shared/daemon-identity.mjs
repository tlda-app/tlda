// Daemon identity & isolation guards (behavior-spec §4b: a dev-rig / worktree
// daemon must never join the LIVE fleet as an already-live machine id).
//
// Two complementary moves, both pure + unit-tested here:
//   1. resolveDaemonIsolation() — daemon-side startup guard. Refuses to start
//      when an isolation signal is set but isolation is INCOMPLETE, instead of
//      silently falling through to the live config + shared machine_id.
//   2. daemonHelloDecision() — server-side backstop. When a daemon-hello arrives
//      for a machine_id that another daemon ALREADY holds live, refuse the
//      newcomer unless it's the same install restarting. Two distinct installs
//      can never share one machine_id, no matter how the rig is misconfigured.

import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveRepoIdentity } from './repo-identity.mjs'
import { runtimeRootsMatch } from './runtime-root.mjs'

// A daemon script path that lives inside a git worktree — main-tree daemons run
// from <repo>/bin, worktree daemons from <repo>/.worktrees/<name>/bin,
// ~/.claude/worktrees/<name>/..., or a sibling linked checkout.
export function isWorktreePath(p) {
  if (!p) return false
  return /\/\.worktrees\//.test(p) || /\/\.claude\/worktrees\//.test(p)
}

function isDaemonWorktree(scriptPath, resolveIdentity = resolveRepoIdentity) {
  if (isWorktreePath(scriptPath)) return true
  try {
    return !!resolveIdentity(scriptPath).isWorktree
  } catch {
    return false
  }
}

export function resolveMainDaemonScript(scriptPath, resolveIdentity = resolveRepoIdentity) {
  try {
    const identity = resolveIdentity(scriptPath)
    if (identity.isWorktree && identity.mainCheckoutPath) {
      return fileURLToPath(new URL('bin/fleet-daemon.mjs', `file://${identity.mainCheckoutPath}/`))
    }
  } catch {
    // Fall through to the path-only fallback below.
  }
  const match = String(scriptPath || '').match(/^(.+?)\/(?:\.claude\/worktrees|\.worktrees)\//)
  if (match) return `${match[1]}/bin/fleet-daemon.mjs`
  return null
}

// Decide whether a daemon may start, and whether it is properly isolated.
// Inputs are plain values so this is fully testable without process/env state.
//   env:        { TLDA_CONFIG_DIR?, PROJECTS_DIR?, TLDA_DEV_DAEMON? }
//   scriptPath: the daemon's own resolved script path (import.meta path)
// Returns { usingCustomConfigDir, isolated, refuseReason }. refuseReason is a
// string when the daemon must abort with a loud error, or null when it's safe.
//
// A daemon is "isolated" from the live fleet when EITHER signal is present:
//   - TLDA_CONFIG_DIR + PROJECTS_DIR — its own config and JSONL roots.
// The leak is a WORKTREE daemon with NEITHER: it falls through to live Fly with
// the shared machine_id ("air") and evicts the real daemon. That one is refused.
// The deploy hook materialises every release with `git worktree add --detach`,
// so the sanctioned runtime tree IS a worktree. That is the opposite of a dev
// rig: it is the tree daemon.yaml declares as environments.<env>.runtimeRoot and
// the tree the plist invokes. Refusing it made the release mechanism unable to
// start a daemon at all — the guard, written when a worktree could only mean
// someone's rig, blocked the mechanism that replaced that world.
//
// So a declared runtime root is itself an isolation signal: this daemon is where
// it was deployed to be. An undeclared worktree is still refused, which is the
// case the guard was written for.
function isDeclaredRuntimeTree(scriptPath, declaredRuntimeRoot) {
  if (!scriptPath || !declaredRuntimeRoot) return false
  const norm = (p) => {
    try { return realpathSync(p) } catch { return resolve(p) }
  }
  const root = norm(declaredRuntimeRoot)
  const script = norm(scriptPath)
  return script === root || script.startsWith(root.endsWith('/') ? root : root + '/')
}

export function resolveDaemonIsolation({ env = {}, scriptPath = '', declaredRuntimeRoot = null, resolveIdentity = resolveRepoIdentity } = {}) {
  const usingCustomConfigDir = !!env.TLDA_CONFIG_DIR
  const usingCustomProjectsDir = !!env.PROJECTS_DIR
  const customDataIsolated = usingCustomConfigDir && usingCustomProjectsDir
  const inDeclaredRuntime = isDeclaredRuntimeTree(scriptPath, declaredRuntimeRoot)
  const isolated = customDataIsolated || inDeclaredRuntime
  const worktree = isDaemonWorktree(scriptPath, resolveIdentity)

  if (usingCustomConfigDir && !usingCustomProjectsDir) {
    return {
      usingCustomConfigDir,
      usingCustomProjectsDir,
      isolated,
      refuseReason:
        'This daemon has TLDA_CONFIG_DIR but no PROJECTS_DIR. A custom ' +
        'daemon config dir must also use an isolated JSONL projects directory; ' +
        'otherwise it can bypass the singleton lock while tailing the live ' +
        'agent sessions.',
    }
  }

  if (worktree && !isolated) {
    return {
      usingCustomConfigDir,
      usingCustomProjectsDir,
      isolated,
      refuseReason:
        'This daemon is running from a git worktree (' + scriptPath + ') with no ' +
        'isolation signal. A worktree/dev-rig daemon must not join the live fleet ' +
        'as the shared machine_id (it would evict the real daemon). Set ' +
        'TLDA_CONFIG_DIR plus PROJECTS_DIR (own config + JSONLs) to isolate it.',
    }
  }

  return { usingCustomConfigDir, usingCustomProjectsDir, isolated, refuseReason: null }
}

// The install path a daemon reports to the server, which daemonHelloDecision
// compares to tell one install from another. A release cut by the deploy hook
// is a new directory per commit behind one declared symlink
// (environments.<env>.runtimeRoot), so the script's real path made every
// upgrade "a different install": refused until the old daemon's goodbye
// arrived or its boot went unheard for 45 s (2026-11-11 21:46Z, a daemon-only
// ship refused and down for four minutes). A daemon running from its declared
// root reports that root's path, the same across releases, so an upgrade is
// the same install with a newer boot. Any other tree -- a dev rig, another
// checkout -- reports its real path and is still told apart.
//   scriptRealPath: the daemon script's real path
//   actualRoot:     the tree it runs from
//   runtimeRoot, declared: getRuntimeRoot() for its environment
export function daemonInstallIdentity({ scriptRealPath, actualRoot, runtimeRoot, declared }) {
  if (declared && runtimeRoot && runtimeRootsMatch(runtimeRoot, actualRoot)) return join(runtimeRoot, 'bin', 'fleet-daemon.mjs')
  return scriptRealPath
}

// Server-side backstop for the daemon-hello handler. Given the currently-held
// connection for a machine_id (if any) and the incoming hello, decide the action.
//   existing: null, or { open: boolean, bootId: number, installPath: string }
//   incoming: { bootId: number, installPath: string }
// Returns one of:
//   'accept'         — no live holder; take the slot.
//   'evict-existing' — same install restarting with a newer boot; replace it.
//   'refuse'         — a DIFFERENT install is live on this machine_id (rogue), or
//                      this incoming is the stale/older one; reject the newcomer.
export function daemonHelloDecision({ existing, incoming } = {}) {
  if (!existing || !existing.open) return 'accept'

  // Hard refuse ONLY when we can prove two DIFFERENT installs (both report a
  // path and they differ) — that's the rogue-worktree case. When either side
  // omits install_path (an un-upgraded daemon mid-rollout), we can't prove a
  // rogue, so fall back to the prior boot_id newer-wins behavior rather than
  // risk refusing a legitimate restart.
  const bothKnown = !!existing.installPath && !!incoming?.installPath
  if (bothKnown && existing.installPath !== incoming.installPath) {
    return 'refuse'
  }

  // Same install (or unknown) — genuine restart. Keep the newer boot, drop older.
  const existingBoot = existing.bootId || 0
  const incomingBoot = incoming?.bootId || 0
  return incomingBoot >= existingBoot ? 'evict-existing' : 'refuse'
}

// A path inside the running release, as the environment's stable runtime root
// names it.
//
// The daemon starts through the runtime root (deploy/testing-current, a
// symlink to the current release), but Node resolves module paths through the
// symlink, so a path built from import.meta.url names the release directory
// itself. Baked into an agent's launch config, that path outlives the release:
// release GC deleted it under a running session, and every tool call then
// failed in its hook (tuesday-fixer, 2026-12-02: "Cannot find module
// …/testing-releases/f63cebbe5…/bin/agent-mode-hook.mjs"). Named through the
// runtime root, the same file follows the current release.
//
// Only when the runtime root is declared and points at the release this
// process runs from; a developer checkout or worktree keeps its own paths.
import fs from 'node:fs'
import path from 'node:path'
import { getActiveEnvName, getRuntimeRoot } from '../shared/config.mjs'
import { repoRoot } from './identity.mjs'

export function stableRuntimePath(realPath, {
  runtime = getRuntimeRoot(getActiveEnvName(), null),
  releaseRoot = repoRoot(),
} = {}) {
  const root = runtime?.declared ? runtime.runtimeRoot : null
  if (!root) return realPath
  let target
  let release
  try {
    target = fs.realpathSync(root)
    release = fs.realpathSync(releaseRoot)
  } catch {
    return realPath
  }
  if (target !== release) return realPath
  const rel = path.relative(releaseRoot, realPath)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return realPath
  return path.join(root, rel)
}

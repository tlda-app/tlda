import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getActiveEnvName, getRuntimeRoot } from './config.mjs'
import { resolveRepoIdentity } from './repo-identity.mjs'
import { runtimeRootsMatch } from './runtime-root.mjs'

const MODULE_ROOT = fileURLToPath(new URL('..', import.meta.url))

// Use the daemon's environment declaration. The undeclared case is for an
// installed package, never a developer checkout or a branch worktree.
export function managedMcpCommand({
  envName = getActiveEnvName(),
  runtime = getRuntimeRoot(envName, MODULE_ROOT),
  nodePath = process.execPath,
} = {}) {
  const root = runtime.runtimeRoot
  const entry = root && join(root, 'mcp-server', 'index.mjs')
  const context = `environment ${envName}; ${runtime.declared ? 'declared' : 'module-location'} runtimeRoot=${root || '(absent)'}`
  if (root && !isAbsolute(root)) throw new Error(`Refusing tlda MCP: runtime path ${root} is not absolute (${context}).`)
  if (!root || !existsSync(entry)) throw new Error(`Refusing tlda MCP: ${entry || '(no entry path)'} is absent (${context}).`)
  const actualRoot = realpathSync(root)
  if (existsSync(join(actualRoot, '.git'))) {
    let identity
    try { identity = resolveRepoIdentity(actualRoot) }
    catch (error) { throw new Error(`Refusing tlda MCP at ${entry}: cannot establish runtime identity for ${actualRoot} (${context}): ${error.message}`) }
    if (!runtime.declared || !identity.isWorktree || identity.checkoutBranch) {
      throw new Error(`Refusing tlda MCP at ${entry}: ${actualRoot} is a source checkout (branch=${identity.checkoutBranch || 'detached'}; ${context}).`)
    }
  } else {
    let pkg
    try { pkg = JSON.parse(readFileSync(join(actualRoot, 'package.json'), 'utf8')) }
    catch (error) { throw new Error(`Refusing tlda MCP at ${entry}: cannot read installed package metadata in ${actualRoot} (${context}): ${error.message}`) }
    if (pkg?.name !== 'tlda') throw new Error(`Refusing tlda MCP at ${entry}: ${actualRoot} is not an installed tlda runtime (${context}).`)
  }
  if (realpathSync(entry) !== join(actualRoot, 'mcp-server', 'index.mjs')) {
    throw new Error(`Refusing tlda MCP at ${entry}: it resolves to ${realpathSync(entry)}, outside the environment runtime (${context}).`)
  }
  return { command: nodePath, args: [entry] }
}

export function assertManagedMcpEntry(entry, expected, location) {
  if (entry?.command && Array.isArray(entry.args) && entry.args.length === 1
      && runtimeRootsMatch(entry.command, expected.command)
      && runtimeRootsMatch(entry.args[0], expected.args[0]) && !entry.url) return
  throw new Error(`Refusing tlda MCP launch from ${location}: command=${entry?.command || '(absent)'} args=${JSON.stringify(entry?.args || [])}; expected command=${expected.command} args=${JSON.stringify(expected.args)} from the environment runtime. Configuration has not been applied.`)
}

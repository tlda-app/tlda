import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claudeAccounts, claudeLaneName } from './claude-center.mjs'
import { projectDaemonOverridePath, readDaemonConfigForCwd } from './permission-ledger.mjs'

// Paper checkouts run on the math lane (Skip, chat#10664669). A paper is a
// project with a TeX document root.

function rootPath(root) {
  return typeof root === 'string' ? root : root?.path
}

export function hasTexRoot(roots = []) {
  return roots.some(root => /\.tex$/i.test(String(rootPath(root) || '')))
}

// The math lane under the first declared account's config root: the tree that
// Codex and Goose read directly, and that a Claude launch maps onto the
// selected account's copy of the same lane.
export function mathLaneDir({ accounts, home = os.homedir() } = {}) {
  return path.join(claudeAccounts({ accounts, home }).values[0].configRoot, 'math')
}

// Bind a paper checkout to the math lane in its `.tlda-daemon.yaml`. Never
// replaces a lane the checkout already resolves, and never writes over an
// override that governs the checkout from another directory: a new file here
// would shadow that override's other keys.
export function bindPaperCheckoutLane({ checkoutDir, daemonConfigFile, home = os.homedir() }) {
  const file = path.join(checkoutDir, '.tlda-daemon.yaml')
  const effective = readDaemonConfigForCwd(checkoutDir, daemonConfigFile)
  if (effective.agentConfigDir) {
    return { action: 'kept', file: projectDaemonOverridePath(checkoutDir), agentConfigDir: effective.agentConfigDir }
  }
  const governing = projectDaemonOverridePath(checkoutDir)
  if (governing && path.resolve(governing) !== path.resolve(file)) {
    return { action: 'inherited', file: governing, agentConfigDir: null }
  }
  const agentConfigDir = mathLaneDir({ accounts: effective.accounts, home })
  const line = `agentConfigDir: ${agentConfigDir}\n`
  if (governing) {
    const text = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}`)
    return { action: 'appended', file, agentConfigDir }
  }
  fs.writeFileSync(file, line)
  return { action: 'wrote', file, agentConfigDir }
}

// The link-time entry: null for a project with no TeX root, else the binding result.
export function bindLinkedProjectLane({ project, checkoutDir, daemonConfigFile, home }) {
  if (!hasTexRoot([project?.mainFile, ...(project?.documentRoots || [])].filter(Boolean))) return null
  return bindPaperCheckoutLane({ checkoutDir, daemonConfigFile, home })
}

// The binding a mint runs in: the named project, else the bound checkout that
// most closely encloses cwd.
function bindingForMint({ project, cwd, bindings }) {
  if (project) return bindings.find(binding => binding.project === project) || null
  const target = path.resolve(cwd)
  let best = null
  for (const binding of bindings) {
    if (!binding?.sourceDir) continue
    const dir = path.resolve(binding.sourceDir)
    const rel = path.relative(dir, target)
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue
    if (!best || dir.length > path.resolve(best.sourceDir).length) best = binding
  }
  return best
}

// One line when a paper project's mint resolves to the base lane, else null.
// Warns only; the launch proceeds on the lane it resolved.
export function paperBaseLaneWarning({ project, cwd, bindings = [], agentConfigDir, accounts, home = os.homedir() }) {
  const binding = bindingForMint({ project, cwd, bindings })
  if (!binding || !hasTexRoot(binding.documentRoots)) return null
  const lane = agentConfigDir ? claudeLaneName(agentConfigDir, { accounts, home }) : 'base'
  if (lane !== 'base') return null
  const governing = projectDaemonOverridePath(cwd)
  return `paper project "${binding.project}" (TeX root) mint in ${cwd} resolves to the base lane: `
    + `agentConfigDir=${agentConfigDir || '(unset)'}, project override=${governing || '(none)'}; `
    + `the math lane is agentConfigDir: ${mathLaneDir({ accounts, home })}`
}

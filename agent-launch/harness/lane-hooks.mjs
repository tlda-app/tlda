import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stableRuntimePath } from '../stable-runtime-path.mjs'

const HARNESS_SUBDIRS = new Set(['claude', 'codex', 'muse', 'agy', 'goose'])
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../..')

// Hooks run on every tool call for the life of a session, so they are named
// through the stable runtime root, never the release directory (see
// stable-runtime-path.mjs).
export function agentModeHookPath(options) {
  return stableRuntimePath(path.join(REPO_ROOT, 'bin', 'agent-mode-hook.mjs'), options)
}

export function laneHookBridgePath(options) {
  return stableRuntimePath(path.join(REPO_ROOT, 'bin', 'lane-hook-bridge.mjs'), options)
}

function sq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

// The Node that runs hooks: the nodejs.org build in ~/.local/node-hooks when
// this machine has it, else the daemon's own. Homebrew's Node is built without
// the startup snapshot, so every hook paid ~330 ms of CPU just to start
// (measured on the Mini, 2026-12-02; the nodejs.org build pays ~150 ms), and
// the mode hook runs on every tool call. A machine without the install runs its
// hooks on the daemon's Node, as before; no hook stops running.
export function hookNodePath(home = os.homedir(), fallback = process.execPath) {
  const installed = path.join(home, '.local', 'node-hooks', 'bin', 'node')
  try { fs.accessSync(installed, fs.constants.X_OK); return installed } catch { return fallback }
}

export function agentModeHookCommand(execPath = hookNodePath()) {
  return `${sq(execPath)} ${sq(agentModeHookPath())}`
}

export function nativeSpawnHookCommand() {
  return `${sq(hookNodePath())} ${sq(stableRuntimePath(path.join(REPO_ROOT, 'bin', 'education-hook.mjs')))} --native-spawn`
}

export function laneHookBridgeCommand({
  event,
  harness,
  agentConfigDir = null,
  codexComplementOnly = false,
  execPath = hookNodePath(),
} = {}) {
  const parts = [
    sq(execPath),
    sq(laneHookBridgePath()),
    event,
    harness,
  ]
  if (codexComplementOnly) parts.push('--codex-complement')
  if (agentConfigDir) parts.push(sq(agentConfigDir))
  return parts.join(' ')
}

function readJsonObject(file) {
  try {
    if (!file || !fs.existsSync(file)) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function isManagedOrStatusHookCommand(command) {
  const cmd = String(command || '')
  if (!cmd.trim()) return true
  if (cmd.includes('agent-mode-hook.mjs')) return true
  if (cmd.includes('lane-hook-bridge.mjs')) return true
  if (cmd.includes('/api/fleet/agent-hook')) return true
  return false
}

function extractHookGroupsFromConfigObject(obj) {
  const out = { PreToolUse: [], PostToolUse: [] }
  if (!obj || typeof obj !== 'object') return out

  const absorbEventMap = (hooksObj) => {
    if (!hooksObj || typeof hooksObj !== 'object' || Array.isArray(hooksObj)) return
    for (const event of ['PreToolUse', 'PostToolUse']) {
      const entries = hooksObj[event]
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue
        const matcher = typeof entry.matcher === 'string' ? entry.matcher : ''
        const handlers = Array.isArray(entry.hooks) ? entry.hooks : []
        for (const handler of handlers) {
          const command = typeof handler?.command === 'string' ? handler.command.trim() : ''
          if (isManagedOrStatusHookCommand(command)) continue
          out[event].push({
            matcher,
            command,
            timeout: Number.isFinite(handler?.timeout) ? handler.timeout : undefined,
          })
        }
      }
    }
  }

  if (obj.hooks && typeof obj.hooks === 'object' && !Array.isArray(obj.hooks)) {
    absorbEventMap(obj.hooks)
    return out
  }

  // Agy top-level named hook groups: { "<group-name>": { enabled?, PreToolUse?, PostToolUse? } }
  for (const value of Object.values(obj)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    if (value.enabled === false) continue
    absorbEventMap(value)
  }
  return out
}

function firstExistingFile(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue
    const stat = fs.statSync(candidate, { throwIfNoEntry: false })
    if (stat?.isFile()) return candidate
  }
  return null
}

function firstExistingDir(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue
    const stat = fs.statSync(candidate, { throwIfNoEntry: false })
    if (stat?.isDirectory()) return candidate
  }
  return null
}

export function resolveLaneRoot(agentConfigDir) {
  if (!agentConfigDir) return null
  const clean = path.resolve(String(agentConfigDir))
  const base = path.basename(clean).toLowerCase()
  return HARNESS_SUBDIRS.has(base) ? path.dirname(clean) : clean
}

/**
 * Resolve lane guidance (`AGENTS.md`), `skills/`, `qualifications.json`, and
 * merged `PreToolUse` / `PostToolUse` hook definitions for any harness from
 * `agentConfigDir` (whether `agentConfigDir` points at `<lane>/<harness>` or
 * `<lane>`).
 */
export function resolveLaneArtifacts(agentConfigDir) {
  if (!agentConfigDir) {
    return {
      laneRoot: null,
      agentsMdPath: null,
      skillsDir: null,
      qualificationsPath: null,
      hooks: { PreToolUse: [], PostToolUse: [] },
      codexNativeHooks: { PreToolUse: [], PostToolUse: [] },
    }
  }
  const dir = path.resolve(String(agentConfigDir))
  const laneRoot = resolveLaneRoot(dir)

  const agentsMdPath = firstExistingFile([
    path.join(dir, 'AGENTS.md'),
    laneRoot && path.join(laneRoot, 'codex', 'AGENTS.md'),
    laneRoot && path.join(laneRoot, 'AGENTS.md'),
    path.join(dir, 'CLAUDE.md'),
    laneRoot && path.join(laneRoot, 'claude', 'CLAUDE.md'),
  ])

  const skillsDir = firstExistingDir([
    path.join(dir, 'skills'),
    laneRoot && path.join(laneRoot, 'codex', 'skills'),
    laneRoot && path.join(laneRoot, 'claude', 'skills'),
    laneRoot && path.join(laneRoot, 'skills'),
  ])

  const qualificationsPath = firstExistingFile([
    path.join(dir, 'qualifications.json'),
    laneRoot && path.join(laneRoot, 'codex', 'qualifications.json'),
    laneRoot && path.join(laneRoot, 'claude', 'qualifications.json'),
    laneRoot && path.join(laneRoot, 'qualifications.json'),
  ])

  const sources = [
    laneRoot && path.join(laneRoot, 'claude', 'settings.json'),
    laneRoot && path.join(laneRoot, 'codex', 'hooks.json'),
    path.join(dir, 'settings.json'),
    path.join(dir, 'hooks.json'),
  ].filter(Boolean)

  const seenSources = new Set()
  const merged = { PreToolUse: [], PostToolUse: [] }
  const seenCommands = { PreToolUse: new Set(), PostToolUse: new Set() }

  for (const file of sources) {
    const resolved = path.resolve(file)
    if (seenSources.has(resolved)) continue
    seenSources.add(resolved)
    const parsed = readJsonObject(resolved)
    if (!parsed) continue
    const extracted = extractHookGroupsFromConfigObject(parsed)
    for (const event of ['PreToolUse', 'PostToolUse']) {
      for (const item of extracted[event]) {
        if (seenCommands[event].has(item.command)) continue
        seenCommands[event].add(item.command)
        merged[event].push(item)
      }
    }
  }

  const codexHooksFile = firstExistingFile([
    path.join(dir, 'hooks.json'),
    laneRoot && path.join(laneRoot, 'codex', 'hooks.json'),
  ])
  const codexNativeHooks = codexHooksFile
    ? extractHookGroupsFromConfigObject(readJsonObject(codexHooksFile))
    : { PreToolUse: [], PostToolUse: [] }

  return {
    laneRoot,
    agentsMdPath,
    skillsDir,
    qualificationsPath,
    hooks: merged,
    codexNativeHooks,
  }
}

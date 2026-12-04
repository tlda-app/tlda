#!/usr/bin/env node
/**
 * Lane hook bridge for non-Claude harnesses (`codex`, `muse`, `agy`).
 *
 * Reads the lane's configured `PreToolUse` / `PostToolUse` hook entries (from
 * `<lane>/claude/settings.json` + `<lane>/codex/hooks.json` via `lane-hooks.mjs`),
 * normalizes each harness's tool-call stdin payload to the canonical Claude
 * hook JSON shape expected by `bin/education-hook.mjs` and `dot-claude/bin/*.mjs`,
 * runs only matching hooks, and translates block/ask/additionalContext outputs
 * back into the calling harness's wire contract.
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveLaneArtifacts } from '../agent-launch/harness/lane-hooks.mjs'

export function matcherMatchesTool(matcher, toolName) {
  const m = String(matcher ?? '').trim()
  if (!m || m === '*') return true
  const name = String(toolName ?? '').trim()
  if (!name) return false
  const branches = m.split('|').map(s => s.trim()).filter(Boolean)
  if (!branches.length) return true
  for (const branch of branches) {
    if (branch === '*') return true
    const pattern = branch
      .replace(/\.\*/g, '\0DOTSTAR\0')
      .replace(/\*/g, '\0STAR\0')
      .replace(/[+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\0DOTSTAR\0/g, '.*')
      .replace(/\0STAR\0/g, '.*')
    if (new RegExp(`^${pattern}$`).test(name)) return true
  }
  return false
}

export function extractPatchTargetFile(patchText = '') {
  const text = String(patchText || '')
  const addMatch = text.match(/^\*\*\*\s+Add File:\s+(.+?)\s*$/m)
  if (addMatch) return { kind: 'add', filePath: addMatch[1].trim() }
  const updateMatch = text.match(/^\*\*\*\s+Update File:\s+(.+?)\s*$/m)
  if (updateMatch) return { kind: 'update', filePath: updateMatch[1].trim() }
  return { kind: 'update', filePath: '' }
}

function coerceObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/**
 * Normalize a harness PreToolUse/PostToolUse stdin payload into canonical
 * Claude tool name(s) and `tool_input` / `tool_response`.
 */
export function normalizeBridgeInput(raw = {}) {
  const input = coerceObject(raw)
  const isAgyShape = Boolean(input.toolCall && typeof input.toolCall === 'object' && !input.tool_name)
  const rawToolName = String(
    isAgyShape ? (input.toolCall?.name || '') : (input.tool_name || ''),
  ).trim()
  const rawArgs = isAgyShape ? input.toolCall?.args : input.tool_input
  const argsObj = coerceObject(rawArgs)
  const cwd = input.cwd || (Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : undefined) || process.cwd()
  const sessionId = input.session_id || input.conversationId || undefined
  const toolResponse = input.tool_response ?? input.toolOutput ?? input.result ?? (input.error ? { error: input.error } : undefined)

  // 1. Agy lazy MCP wrapper: call_mcp_tool({ ServerName, ToolName, Arguments })
  if (rawToolName === 'call_mcp_tool') {
    const server = String(argsObj.ServerName || argsObj.serverName || argsObj.server || '').trim()
    const tool = String(argsObj.ToolName || argsObj.toolName || argsObj.tool || '').trim()
    const innerArgs = coerceObject(argsObj.Arguments ?? argsObj.arguments)
    const canonical = server && tool ? `mcp__${server}__${tool}` : rawToolName
    return {
      rawToolName,
      canonicalToolName: canonical,
      fallbackToolName: null,
      toolInput: innerArgs,
      cwd,
      sessionId,
      toolResponse,
    }
  }

  // 2. Agy eager MCP naming: mcp_<server>_<tool> (single underscore) -> mcp__<server>__<tool>
  if (rawToolName.startsWith('mcp_') && !rawToolName.startsWith('mcp__')) {
    const rest = rawToolName.slice(4)
    const idx = rest.indexOf('_')
    if (idx > 0) {
      const server = rest.slice(0, idx)
      const tool = rest.slice(idx + 1)
      return {
        rawToolName,
        canonicalToolName: `mcp__${server}__${tool}`,
        fallbackToolName: null,
        toolInput: argsObj,
        cwd,
        sessionId,
        toolResponse,
      }
    }
  }

  // 3. Shell tools across harnesses (`run_command`, `bash`, `exec_command`, `shell`, `local_shell`, `exec`)
  if (['Bash', 'bash', 'run_command', 'exec_command', 'shell', 'local_shell', 'exec'].includes(rawToolName)) {
    const command = argsObj.command ?? argsObj.CommandLine ?? argsObj.cmd ?? (typeof rawArgs === 'string' ? rawArgs : '')
    return {
      rawToolName,
      canonicalToolName: 'Bash',
      fallbackToolName: null,
      toolInput: { ...argsObj, command: String(command || '') },
      cwd,
      sessionId,
      toolResponse,
    }
  }

  // 4. File read tools (`Read`, `read_file`, `view_file`)
  if (['Read', 'read_file', 'view_file'].includes(rawToolName)) {
    const filePath = argsObj.file_path ?? argsObj.Path ?? argsObj.path ?? ''
    const startLine = argsObj.offset ?? argsObj.StartLine ?? undefined
    const endLine = argsObj.EndLine
    const limit = argsObj.limit ?? (
      endLine != null
        ? Math.max(1, Number(endLine) - (Number(startLine) || 1) + 1)
        : undefined
    )
    return {
      rawToolName,
      canonicalToolName: 'Read',
      fallbackToolName: null,
      toolInput: {
        ...argsObj,
        file_path: String(filePath || ''),
        ...(startLine != null ? { offset: Number(startLine) } : {}),
        ...(limit != null && Number.isFinite(limit) ? { limit: Number(limit) } : {}),
      },
      cwd,
      sessionId,
      toolResponse,
    }
  }

  // 5. Skill tools (`Skill`, `read_skill`)
  if (['Skill', 'read_skill'].includes(rawToolName)) {
    const skill = argsObj.skill ?? argsObj.name ?? ''
    return {
      rawToolName,
      canonicalToolName: 'Skill',
      fallbackToolName: null,
      toolInput: { ...argsObj, skill: String(skill || '') },
      cwd,
      sessionId,
      toolResponse,
    }
  }

  // 6. Edit tools (`Edit`, `edit_file`)
  if (['Edit', 'edit_file'].includes(rawToolName)) {
    const filePath = argsObj.file_path ?? argsObj.Path ?? argsObj.path ?? ''
    const oldString = argsObj.old_string ?? argsObj.Target ?? undefined
    const newString = argsObj.new_string ?? argsObj.Replacement ?? undefined
    const isAgyEditFile = rawToolName === 'edit_file'
    const normalizedEdits = Array.isArray(argsObj.Edits)
      ? argsObj.Edits.map(entry => {
        if (!entry || typeof entry !== 'object') return entry
        const entryOld = entry.old_string ?? entry.Target ?? undefined
        const entryNew = entry.new_string ?? entry.Replacement ?? undefined
        return {
          ...entry,
          ...(entryOld !== undefined ? { old_string: entryOld } : {}),
          ...(entryNew !== undefined ? { new_string: entryNew } : {}),
          ...(isAgyEditFile && entry.replace_all === undefined ? { replace_all: true } : {}),
        }
      })
      : undefined
    return {
      rawToolName,
      canonicalToolName: 'Edit',
      fallbackToolName: null,
      toolInput: {
        ...argsObj,
        file_path: String(filePath || ''),
        ...(oldString !== undefined ? { old_string: oldString } : {}),
        ...(newString !== undefined ? { new_string: newString } : {}),
        ...(normalizedEdits !== undefined ? { edits: normalizedEdits } : {}),
        ...(isAgyEditFile && argsObj.replace_all === undefined ? { replace_all: true } : {}),
      },
      cwd,
      sessionId,
      toolResponse,
    }
  }

  // 7. Write tools (`Write`, `write_file`)
  if (['Write', 'write_file'].includes(rawToolName)) {
    const filePath = argsObj.file_path ?? argsObj.Path ?? argsObj.path ?? ''
    const content = argsObj.content ?? argsObj.Content ?? undefined
    return {
      rawToolName,
      canonicalToolName: 'Write',
      fallbackToolName: null,
      toolInput: {
        ...argsObj,
        file_path: String(filePath || ''),
        ...(content !== undefined ? { content } : {}),
      },
      cwd,
      sessionId,
      toolResponse,
    }
  }

  // 8. Patch tool (`apply_patch`)
  if (rawToolName === 'apply_patch') {
    const patchText = typeof rawArgs === 'string'
      ? rawArgs
      : (argsObj.patch || argsObj.input || argsObj.raw || '')
    const { kind, filePath } = extractPatchTargetFile(patchText)
    return {
      rawToolName,
      canonicalToolName: 'apply_patch',
      fallbackToolName: kind === 'add' ? 'Write' : 'Edit',
      toolInput: {
        ...argsObj,
        ...(patchText && !argsObj.patch ? { patch: patchText } : {}),
        ...(filePath && !argsObj.file_path ? { file_path: filePath } : {}),
      },
      cwd,
      sessionId,
      toolResponse,
    }
  }

  // 9. Subagent spawn tools (`Agent`, `invoke_subagent`, `spawn_agent`, `task`)
  if (['Agent', 'invoke_subagent', 'spawn_agent', 'task'].includes(rawToolName)) {
    return {
      rawToolName,
      canonicalToolName: 'Agent',
      fallbackToolName: null,
      toolInput: argsObj,
      cwd,
      sessionId,
      toolResponse,
    }
  }

  return {
    rawToolName,
    canonicalToolName: rawToolName,
    fallbackToolName: null,
    toolInput: argsObj,
    cwd,
    sessionId,
    toolResponse,
  }
}

/**
 * Parse stdout from a child Claude-schema hook script into a structured action.
 */
export function parseChildHookStdout(stdoutText = '', event = 'PreToolUse') {
  const trimmed = String(stdoutText || '').trim()
  if (!trimmed) return { action: 'none', reason: '', context: '' }

  let parsed = null
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    parsed = null
  }

  if (!parsed || typeof parsed !== 'object') {
    if (event === 'PostToolUse') {
      return { action: 'context', reason: '', context: trimmed }
    }
    return { action: 'none', reason: '', context: '' }
  }

  const hso = coerceObject(parsed.hookSpecificOutput)
  const permDecision = String(hso.permissionDecision || '').toLowerCase()
  const topDecision = String(parsed.decision || '').toLowerCase()
  const reason = String(
    hso.permissionDecisionReason
    || parsed.reason
    || parsed.systemMessage
    || '',
  ).trim()

  if (topDecision === 'block' || topDecision === 'deny' || permDecision === 'deny' || permDecision === 'block') {
    return { action: 'deny', reason: reason || 'Blocked by lane hook.', context: '' }
  }
  if (topDecision === 'ask' || permDecision === 'ask') {
    return { action: 'ask', reason: reason || 'Confirmation requested by lane hook.', context: '' }
  }

  const context = String(hso.additionalContext || parsed.additionalContext || '').trim()
  if (context) {
    return { action: 'context', reason: '', context }
  }
  return { action: 'none', reason: '', context: '' }
}

export function formatHarnessPreToolOutput(harness, outcome) {
  const h = String(harness || '').toLowerCase()
  if (outcome.action === 'deny') {
    if (h === 'agy') {
      return { decision: 'deny', reason: outcome.reason }
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: outcome.reason,
      },
    }
  }
  if (outcome.action === 'ask') {
    if (h === 'agy') {
      return { decision: 'ask', reason: outcome.reason }
    }
    if (h === 'codex') {
      // Codex rejects non-deny permissionDecision strings; advisory prompts fail open.
      return {}
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: outcome.reason,
      },
    }
  }
  if (h === 'agy') {
    return { decision: 'allow' }
  }
  if (outcome.context && h !== 'codex') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: outcome.context,
      },
    }
  }
  return {}
}

function agyPostQueueFile(sessionId) {
  const key = encodeURIComponent(String(sessionId || process.env.FLEET_ID || process.env.FLEET_LOCAL_ID || 'default'))
  return path.join(os.tmpdir(), `tlda-agy-post-hook-${key}.json`)
}

export function queueAgyPostHookContext(sessionId, messages = []) {
  const clean = messages.map(m => String(m || '').trim()).filter(Boolean)
  if (!clean.length) return
  const file = agyPostQueueFile(sessionId)
  let existing = []
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (Array.isArray(parsed)) existing = parsed
    }
  } catch {
    existing = []
  }
  const merged = [...existing, ...clean]
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(merged), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch { /* fail open */ }
}

export function drainAgyPostHookContext(sessionId) {
  const file = agyPostQueueFile(sessionId)
  try {
    if (!fs.existsSync(file)) return []
    const raw = fs.readFileSync(file, 'utf8')
    fs.unlinkSync(file)
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.map(m => String(m || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

function runChildHookCommand(command, childPayload, timeoutSeconds = 15) {
  try {
    const res = spawnSync('/bin/sh', ['-c', command], {
      input: JSON.stringify(childPayload),
      encoding: 'utf8',
      timeout: Math.max(1, Number(timeoutSeconds) || 15) * 1000,
      env: process.env,
    })
    if (res.error) return ''
    return res.stdout || ''
  } catch {
    return ''
  }
}

export function executeBridge({
  event = 'PreToolUse',
  harness = 'claude',
  agentConfigDir = null,
  codexComplementOnly = false,
  rawInput = {},
  runCommand = runChildHookCommand,
} = {}) {
  const h = String(harness || '').toLowerCase()
  if (event === 'PostInvocation') {
    const sessionId = rawInput?.conversationId || rawInput?.session_id
    const messages = drainAgyPostHookContext(sessionId)
    if (!messages.length) return {}
    return {
      injectSteps: [{
        systemMessage: {
          systemMessage: messages.join('\n\n'),
        },
      }],
    }
  }

  const lane = resolveLaneArtifacts(agentConfigDir)
  const entries = lane.hooks[event] || []
  if (!entries.length) {
    return event === 'PreToolUse'
      ? formatHarnessPreToolOutput(h, { action: 'none', reason: '', context: '' })
      : {}
  }

  const norm = normalizeBridgeInput(rawInput)
  const codexAlreadyRan = new Set()
  if (codexComplementOnly) {
    for (const nativeEntry of lane.codexNativeHooks[event] || []) {
      if (matcherMatchesTool(nativeEntry.matcher, norm.rawToolName)) {
        codexAlreadyRan.add(nativeEntry.command)
      }
    }
  }

  const contexts = []
  let pendingAsk = null

  for (const entry of entries) {
    if (codexAlreadyRan.has(entry.command)) continue
    let toolNameForHook = null
    if (matcherMatchesTool(entry.matcher, norm.canonicalToolName)) {
      toolNameForHook = norm.canonicalToolName
    } else if (norm.fallbackToolName && matcherMatchesTool(entry.matcher, norm.fallbackToolName)) {
      toolNameForHook = norm.fallbackToolName
    }
    if (!toolNameForHook) continue

    const childPayload = {
      hook_event_name: event,
      tool_name: toolNameForHook,
      tool_input: norm.toolInput,
      cwd: norm.cwd,
      ...(norm.sessionId ? { session_id: norm.sessionId } : {}),
      ...(norm.toolResponse !== undefined ? { tool_response: norm.toolResponse } : {}),
    }
    const stdout = runCommand(entry.command, childPayload, entry.timeout)
    const parsed = parseChildHookStdout(stdout, event)
    if (event === 'PreToolUse') {
      if (parsed.action === 'deny') {
        return formatHarnessPreToolOutput(h, parsed)
      }
      if (parsed.action === 'ask' && !pendingAsk) {
        pendingAsk = parsed
      }
      if (parsed.context) contexts.push(parsed.context)
    } else if (event === 'PostToolUse' && parsed.context) {
      contexts.push(parsed.context)
    }
  }

  if (event === 'PreToolUse') {
    if (pendingAsk) return formatHarnessPreToolOutput(h, pendingAsk)
    return formatHarnessPreToolOutput(h, {
      action: 'none',
      reason: '',
      context: contexts.join('\n\n'),
    })
  }

  if (!contexts.length) return {}
  if (h === 'agy') {
    queueAgyPostHookContext(norm.sessionId, contexts)
    return {}
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: contexts.join('\n\n'),
    },
  }
}

async function main() {
  const args = process.argv.slice(2)
  const event = args[0] || 'PreToolUse'
  const harness = args[1] || process.env.FLEET_HARNESS || 'claude'
  let codexComplementOnly = false
  let agentConfigDir = process.env.TLDA_AGENT_CONFIG_DIR || null
  for (const arg of args.slice(2)) {
    if (arg === '--codex-complement') codexComplementOnly = true
    else if (arg) agentConfigDir = arg
  }

  let rawInput = {}
  try {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    if (raw) rawInput = JSON.parse(raw)
  } catch {
    rawInput = {}
  }

  const out = executeBridge({
    event,
    harness,
    agentConfigDir,
    codexComplementOnly,
    rawInput,
  })
  process.stdout.write(`${JSON.stringify(out)}\n`)
}

// On Node releases without import.meta.main, resolve the runtime symlink on
// both paths before deciding whether the harness invoked this file directly.
const entry = process.argv[1]
const isMain = import.meta.main ?? (entry && fs.existsSync(entry) &&
  fs.realpathSync(entry) === fs.realpathSync(new URL(import.meta.url)))
if (isMain) {
  main().catch(() => {
    const harness = (process.argv[3] || process.env.FLEET_HARNESS || '').toLowerCase()
    const event = process.argv[2] || 'PreToolUse'
    process.stdout.write(`${JSON.stringify(harness === 'agy' && event === 'PreToolUse' ? { decision: 'allow' } : {})}\n`)
  })
}

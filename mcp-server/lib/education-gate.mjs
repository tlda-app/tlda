import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveAgentSurface } from '../../shared/agent-surface.mjs'

// ---- MCP-boundary education gate ----
//
// Enforces the fleet's skill qualification rules at the MCP boundary for
// harnesses whose MCP server owns GATED_MCP_TOOLS (`codex`, `muse`, `agy`, etc.;
// `claude` enforces them via its PreToolUse hook and skips this gate so tools
// are never double-gated). Checked against the tlda server's
// `/api/education/check` endpoint. On a gated call the tool is BLOCKED and the
// owed skill(s) are named. Agents clear that by reading the SKILL.md natively
// (or loading it with native Summon when applicable). An agent may instead call
// `dismiss(skills:[…], reason:"…")` if it judges one irrelevant, which records
// the dismissal and shows Skip the reason — except while a chat to Skip is held
// by the block: that debt is cleared only by reading the skill. The block is
// sticky: the server re-derives the owed set each call, so it lifts only once
// every required skill is loaded/read or dismissed.
//
// Fail-OPEN by design: when the endpoint is unreachable, times out or answers
// non-200, or when a required skill's SKILL.md is missing from every candidate
// path (a block nobody could clear), the gate lets the call through and writes a
// warning to stderr. No agent is ever stopped from answering Skip by a missing
// file or a down server.
//
// `chat` is gated because Skip ordered it gated on `talking-to-people`, and
// `delegate` on `staffing`. A blocked chat or delegate sends nothing, so its
// block text says so first, in words that cannot be read as a soft warning.
export const GATED_MCP_TOOLS = {
  report: { tool: 'tlda/report' },
  chat: { tool: 'tlda/chat', content: args => typeof args?.message === 'string' ? args.message : '' },
  delegate: { tool: 'tlda/delegate' },
}

export const GATED_MCP_TOOL_NORMS = new Set(
  Object.values(GATED_MCP_TOOLS).map(spec => spec.tool),
)

// Normalize MCP tool names across Claude/Codex/Muse (`mcp__tlda__chat`),
// Antigravity eager (`mcp_tlda_chat`), and normalized (`tlda/chat`)
// representations so a PreToolUse hook enabled on harnesses with `educationGate`
// can skip the exact set this MCP gate already enforces (including `tlda/dismiss`
// for `skipChatHold`).
export function normalizeMcpToolName(toolName) {
  const raw = String(toolName || '').trim()
  if (!raw) return ''
  if (raw.startsWith('mcp__')) {
    const rest = raw.slice('mcp__'.length)
    const idx = rest.indexOf('__')
    if (idx > 0) return `${rest.slice(0, idx)}/${rest.slice(idx + 2)}`
  }
  if (raw.startsWith('mcp_tlda_')) {
    return `tlda/${raw.slice('mcp_tlda_'.length)}`
  }
  return raw
}

export function isMcpEducationGatedTool(toolName, toolInput = {}) {
  const norm = normalizeMcpToolName(toolName)
  if (GATED_MCP_TOOL_NORMS.has(norm) || norm === 'tlda/dismiss') return true
  const base = String(toolName || '').split('/').pop()
  const args = toolInput?.toolCall?.args && typeof toolInput.toolCall.args === 'object'
    ? { ...toolInput.toolCall.args, ...toolInput }
    : (toolInput || {})
  if (base === 'call_mcp_tool' && String(args.ServerName || '') === 'tlda') {
    const lazyNorm = `tlda/${String(args.ToolName || '').trim()}`
    if (GATED_MCP_TOOL_NORMS.has(lazyNorm) || lazyNorm === 'tlda/dismiss') return true
  }
  return false
}

// First line of a block on a tool whose call would otherwise have sent
// something, so the block cannot be mistaken for a warning on a sent call.
export const NOT_SENT_LINES = {
  chat: '⛔ MESSAGE NOT SENT — your chat() call did NOT deliver anything. Clear the required skill(s) below and call chat() again immediately.',
  delegate: '⛔ DELEGATION NOT SENT — your delegate() call did NOT delegate anything. Clear the required skill(s) below and call delegate() again immediately.',
}
export const CHAT_NOT_SENT_LINE = NOT_SENT_LINES.chat

const addressesSkip = args => /\bskip\b/i.test(String(args?.to || ''))

export function createEducationGate({
  server,
  authHeaders = {},
  harnessFromEnv,
  sharedSkillsDir,
  env = process.env,
  fetchImpl = (...a) => globalThis.fetch(...a),
  stderr = process.stderr,
  homedir = os.homedir,
}) {
  // Skills owed by the most recent blocked chat to Skip, with their files. While
  // set, `dismiss` may not clear them: the message to Skip waits on a read.
  let skipChatHold = null

  async function checkOwedSkills(toolNorm, { file = '', content = '' } = {}) {
    const agentId = env.FLEET_ID
    if (!agentId || !server) return []
    try {
      const qs = new URLSearchParams({ tool: toolNorm })
      if (file) qs.set('file', file)
      if (content) qs.set('content', content.slice(0, 2000))
      const surface = resolveAgentSurface(env)
      if (surface) qs.set('surface', surface)
      const res = await fetchImpl(`${server}/api/education/check/${encodeURIComponent(agentId)}?${qs}`, { headers: authHeaders, signal: AbortSignal.timeout(3000) })
      if (!res.ok) { stderr.write(`[education-gate] check returned ${res.status} for ${toolNorm} — failing open\n`); return [] }
      const j = await res.json()
      if (Array.isArray(j?.skills) && j.skills.length) return j.skills
      if (j?.skill) return [j.skill]
      return []
    } catch (e) {
      stderr.write(`[education-gate] check unreachable for ${toolNorm} (${e.message}) — failing open\n`)
      return []
    }
  }

  function skillCandidates(harness, skill) {
    const nativeDir = harness.skillsDir.startsWith('~/')
      ? path.join(homedir(), harness.skillsDir.slice(2))
      : path.resolve(harness.skillsDir)
    return [
      env.TLDA_AGENT_CONFIG_DIR && path.join(env.TLDA_AGENT_CONFIG_DIR, 'skills', skill, 'SKILL.md'),
      path.join(nativeDir, skill, 'SKILL.md'),
      sharedSkillsDir && path.join(sharedSkillsDir, skill, 'SKILL.md'),
    ].filter(Boolean)
  }

  function readableFile(file) {
    try { return fs.statSync(file).isFile() && (fs.accessSync(file, fs.constants.R_OK), true) } catch { return false }
  }

  // Returns a blocked-tool result (named owed skills + clearing instructions) or
  // null to proceed. A `dismiss` is refused here while it would clear the debt
  // holding a chat to Skip.
  async function gate(name, args) {
    const harness = harnessFromEnv(env)
    if (!harness.educationGate) return null          // claude has its own hook; never double-gate
    if (name === 'dismiss') return guardDismiss(args)
    const spec = GATED_MCP_TOOLS[name]
    if (!spec) return null
    const toSkip = name === 'chat' && addressesSkip(args)
    const input = { file: spec.file ? spec.file(args) : '', content: spec.content ? spec.content(args) : '' }
    let owed = await checkOwedSkills(spec.tool, input)
    const isGoose = harness.kind === 'goose'
    const files = new Map()
    if (!isGoose) {
      owed = owed.filter(skill => {
        const candidates = skillCandidates(harness, skill)
        const found = candidates.find(readableFile)
        if (found) { files.set(skill, found); return true }
        stderr.write(`[education-gate] ${name}: required skill ${skill} has no readable SKILL.md at ${candidates.join(', ')} — failing open for it\n`)
        return false
      })
    }
    if (!owed.length) {
      if (toSkip) skipChatHold = null
      return null
    }
    if (toSkip) skipChatHold = { skills: owed.slice(), files }
    const list = owed.map(s => `\`${s}\``).join(', ')
    const dismissArg = owed.map(s => `"${s}"`).join(', ')
    const satisfyLines = isGoose
      ? [
          `• Load each named skill with Goose Summon.`,
          `  Example: ask Summon to load ${owed.map(s => `"${s}"`).join(', ')}.`,
        ]
      : [
          '• Read each entire skill file using your native file-reading tools:',
          ...owed.map(skill => `  ${skill}: \`${files.get(skill)}\``),
        ]
    const dismissLines = toSkip
      ? [
          `This message is to Skip, so it cannot be dismissed past: read the skill(s), then send it.`,
        ]
      : [
          `• Or, if it genuinely does not apply to what you are doing, decline it —`,
          `  Use the tlda \`dismiss\` tool with \`skills: [${dismissArg}]\` and a nonempty \`reason\` explaining why.`,
          `  The dismissal and reason are recorded and shown to Skip.`,
        ]
    const text = [
      ...(NOT_SENT_LINES[name] ? [NOT_SENT_LINES[name], ``] : []),
      `⚠️ Before \`${name}\`, you must clear ${owed.length} required skill(s): ${list}.`,
      ``,
      `Do ${toSkip ? 'this' : 'ONE of these'} for each, then call \`${name}\` again:`,
      ...satisfyLines,
      ...dismissLines,
      ``,
      `The block lifts once every required skill is ${toSkip ? 'loaded/read' : 'loaded/read or dismissed'}.`,
    ].join('\n')
    return { content: [{ type: 'text', text }], isError: true }
  }

  // Refuses a `dismiss` that would clear the debt holding a chat to Skip.
  // Returns a refusal result, or null to let the dismiss proceed.
  function guardDismiss(args) {
    if (!skipChatHold) return null
    const requested = Array.isArray(args?.skills) ? args.skills.filter(Boolean) : null
    const held = requested ? skipChatHold.skills.filter(s => requested.includes(s)) : skipChatHold.skills
    if (!held.length) return null
    const text = [
      `Dismiss refused: your message to Skip is waiting on ${held.map(s => `\`${s}\``).join(', ')}, and that cannot be dismissed.`,
      `Read the skill file(s), then call chat() to Skip again:`,
      ...held.map(skill => `  ${skill}: \`${skipChatHold.files.get(skill) || skill}\``),
    ].join('\n')
    return { content: [{ type: 'text', text }], isError: true }
  }

  return { gate, guardDismiss, checkOwedSkills }
}

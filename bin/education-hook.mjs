#!/usr/bin/env node
/**
 * PreToolUse hook: skill qualification enforcement across Claude, Codex,
 * Antigravity, and Muse harnesses.
 *
 * Fail-open: if the server is down/slow/broken, exit 0. Never block a tool call
 * because the education system itself is broken.
 *
 * For file-read, shell-read, and Skill calls: notifies the server for tracking,
 * never blocks.
 * For harnesses where `mcp-server/lib/education-gate.mjs` already gates
 * `GATED_MCP_TOOLS` (`report`, `chat`, `delegate`) and `dismiss`, those MCP
 * tools exit 0 here so they are never double-gated.
 * For edit/write and other calls: checks if the agent has unread required
 * skills and blocks until each one is read, loaded, or explicitly dismissed.
 */

import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'fs'
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from 'path'
import { homedir } from 'os'
import http from 'http'
import https from 'https'
import { pathToFileURL } from 'url'
import { resolveAgentSurface } from '../shared/agent-surface.mjs'

// The hook runs on every edit, so its imports are paid per edit. The config
// loader and the read-tracking helpers both pull in the yaml parser (~200 ms
// of CPU each on the Mini, 2026-12-02); each is imported only on the path that
// needs it, and the launcher hands the server's address over as TLDA_FLEET_API.
const loadReadTracking = () => import('../shared/partial-skill-reads.mjs')
const loadCodexActivity = () => import('../agent-runtime/codex-activity.mjs')

const TRANSCRIPT_TAIL_BYTES = 512 * 1024

// Harnesses whose `mcp-server` process enforces `GATED_MCP_TOOLS` + `dismiss`
// (`HARNESS[kind].educationGate === true` in `shared/harness.ts`).
export const MCP_EDUCATION_GATED_HARNESSES = new Set(['codex', 'agy', 'muse', 'goose'])

const WRITE_TOOLS = new Set(['Write', 'write_file', 'write_to_file'])
const EDIT_TOOLS = new Set([
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
])

function resolveAgainstCwd(rawPath, cwd = '', home = homedir()) {
  const raw = String(rawPath || '').trim()
  if (!raw) return ''
  if (raw.startsWith('~/')) return join(home, raw.slice(2))
  if (cwd && !isAbsolute(raw)) return resolvePath(cwd, raw)
  return raw
}

export function extractHookCall(hookInput = {}) {
  const toolName = String(hookInput?.tool_name || hookInput?.toolCall?.name || '')
  const rawToolInput = hookInput?.tool_input
  const callArgs = hookInput?.toolCall?.args
  const toolInput = typeof rawToolInput === 'string'
    ? { command: rawToolInput, patch: rawToolInput }
    : (rawToolInput && typeof rawToolInput === 'object' && !Array.isArray(rawToolInput))
        ? (callArgs && typeof callArgs === 'object' && !Array.isArray(callArgs) ? { ...callArgs, ...rawToolInput } : rawToolInput)
        : (callArgs && typeof callArgs === 'object' && !Array.isArray(callArgs) ? callArgs : {})
  return { toolName, toolInput, cwd: typeof hookInput?.cwd === 'string' ? hookInput.cwd : '' }
}

export function nativeSpawnNeedsStaffing(harness, input) {
  const { toolName, toolInput } = extractHookCall(input)
  if (harness === 'claude') return ['Agent', 'Task'].includes(toolName) && toolInput.subagent_type !== 'Explore'
  if (harness === 'codex') return /^(?:(?:functions|collaboration)[.\/])?spawn_agent$/.test(toolName) && toolInput.agent_type !== 'explorer'
  return harness === 'agy' && toolName === 'invoke_subagent'
}

// Extract touched file paths from Codex `apply_patch` (`*** Update File:` /
// `*** Add File:` / `*** Delete File:` / `*** Move to:`, matching
// `dot-claude/bin/hook-lib.mjs`) as well as unified diff `+++ b/...` headers.
export function extractPatchTargets(patchText, cwd = '', home = homedir()) {
  const text = String(patchText || '')
  const seen = new Map()
  const record = (rawPath, tool) => {
    const cleaned = String(rawPath || '').trim()
    if (!cleaned || cleaned === '/dev/null' || cleaned === 'b/dev/null' || cleaned === 'a/dev/null') return
    const filePath = resolveAgainstCwd(cleaned, cwd, home)
    if (!filePath || seen.has(filePath)) return
    seen.set(filePath, { tool, filePath })
  }
  for (const m of text.matchAll(/^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/gm)) {
    record(m[2], m[1] === 'Add File' ? 'Write' : 'Edit')
  }
  for (const m of text.matchAll(/^\+\+\+ ([^\t\r\n]+)(?:\t.*)?$/gm)) {
    const raw = m[1].trim()
    if (raw === '/dev/null') continue
    record(raw.startsWith('b/') ? raw.slice(2) : raw, 'Edit')
  }
  return [...seen.values()]
}

// Files an edit/write tool call modifies across Claude (`Edit`/`Write`),
// Codex (`apply_patch`), and Antigravity/Muse (`Path`/`TargetFile`/`file_path`/`path`).
export function extractEditedTargets(hookInput = {}, home = homedir()) {
  const { toolName, toolInput, cwd } = extractHookCall(hookInput)
  if (toolName === 'apply_patch') {
    const patchBody = toolInput.command ?? toolInput.patch ?? toolInput.input ?? ''
    return extractPatchTargets(patchBody, cwd, home)
  }
  if (WRITE_TOOLS.has(toolName) || EDIT_TOOLS.has(toolName)) {
    const raw = toolInput.file_path
      ?? toolInput.notebook_path
      ?? toolInput.path
      ?? toolInput.AbsolutePath
      ?? toolInput.Path
      ?? toolInput.TargetFile
      ?? ''
    const filePath = resolveAgainstCwd(raw, cwd, home)
    if (!filePath) return []
    return [{ tool: WRITE_TOOLS.has(toolName) ? 'Write' : 'Edit', filePath }]
  }
  return []
}

export function skillCandidatePaths(skill, env = process.env, home = homedir()) {
  const raw = [
    env?.TLDA_AGENT_CONFIG_DIR && join(env.TLDA_AGENT_CONFIG_DIR, 'skills', skill, 'SKILL.md'),
    join(home, 'work', 'dot-claude', 'skills', skill, 'SKILL.md'),
    join(home, '.codex', 'skills', skill, 'SKILL.md'),
    join(home, '.gemini', 'config', 'skills', skill, 'SKILL.md'),
    join(home, '.claude', 'skills', skill, 'SKILL.md'),
    join(home, '.agents', 'skills', skill, 'SKILL.md'),
  ].filter(Boolean)
  return [...new Set(raw)]
}

function envFromDaemonKey(value) {
  const m = String(value || '').match(/^[^:]+:(.+)$/)
  return m?.[1] || null
}

function readTailLines(filePath, maxBytes = TRANSCRIPT_TAIL_BYTES) {
  let fd
  try {
    fd = openSync(filePath, 'r')
    const { size } = fstatSync(fd)
    if (size <= 0) return []
    const start = Math.max(0, size - maxBytes)
    const len = size - start
    const buf = Buffer.allocUnsafe(len)
    readSync(fd, buf, 0, len, start)
    let text = buf.toString('utf8')
    if (start > 0) {
      const nl = text.indexOf('\n')
      text = nl >= 0 ? text.slice(nl + 1) : ''
    }
    return text.split('\n').filter(Boolean)
  } catch {
    return []
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore fd close failure */ }
    }
  }
}

function resolveTranscriptPath(hookInput, harnessKind, env = process.env, home = homedir()) {
  if (typeof hookInput?.transcript_path === 'string' && hookInput.transcript_path.trim()) {
    return hookInput.transcript_path.trim()
  }
  if (harnessKind !== 'codex') return null
  const threadId = String(hookInput?.session_id || env?.CODEX_THREAD_ID || '').trim()
  if (!threadId) return null
  const codexHome = env?.CODEX_HOME || join(home, '.codex')
  const sessionsRoot = join(codexHome, 'sessions')
  const suffix = `-${threadId}.jsonl`
  const now = Date.now()
  for (let daysBack = 0; daysBack <= 2; daysBack++) {
    const d = new Date(now - daysBack * 86_400_000)
    const dayDir = join(
      sessionsRoot,
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0'),
      String(d.getDate()).padStart(2, '0'),
    )
    let entries
    try { entries = readdirSync(dayDir) } catch { continue }
    const hit = entries.find(name => name.endsWith(suffix))
    if (hit) return join(dayDir, hit)
  }
  return null
}

// A Claude session keeps each native subagent's transcript beside its own, in
// <session>/subagents/agent-<id>.jsonl. A subagent works under its agent's
// identity (the same FLEET_ID; its edits meet this gate as the agent's), so a
// skill it loads counts for the agent. The daemon credits a subagent
// transcript to the subagent's own child record, which this gate never asks
// about; these are the transcripts the about-to-block flush reads instead.
// `transcriptPath` may be the session's own transcript or one of its
// subagents'. Recently written subagent transcripts only, newest first.
const SUBAGENT_TRANSCRIPT_WINDOW_MS = 12 * 60 * 60 * 1000
const SUBAGENT_TRANSCRIPT_LIMIT = 32
export function sessionTranscriptPaths(transcriptPath, nowMs = Date.now()) {
  if (!transcriptPath) return []
  const parent = dirname(transcriptPath)
  const sessionDir = basename(parent) === 'subagents' ? dirname(parent) : transcriptPath.replace(/\.jsonl$/, '')
  const paths = [transcriptPath]
  const sessionTranscript = `${sessionDir}.jsonl`
  if (sessionTranscript !== transcriptPath) {
    try { if (statSync(sessionTranscript).isFile()) paths.push(sessionTranscript) } catch { /* no session transcript */ }
  }
  let names = []
  try { names = readdirSync(join(sessionDir, 'subagents')) } catch { return paths }
  const subagents = []
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const path = join(sessionDir, 'subagents', name)
    if (path === transcriptPath) continue
    let mtimeMs = 0
    try { mtimeMs = statSync(path).mtimeMs } catch { continue }
    if (nowMs - mtimeMs <= SUBAGENT_TRANSCRIPT_WINDOW_MS) subagents.push({ path, mtimeMs })
  }
  subagents.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return paths.concat(subagents.slice(0, SUBAGENT_TRANSCRIPT_LIMIT).map(s => s.path))
}

// Owed skills loaded whole with the native Skill tool anywhere in a Claude
// transcript. A load comes early in a long subagent run and is soon out of the
// tail the other reads use, so the whole file is searched; only the few Skill
// lines, and the result line that answers each, are parsed.
const SKILL_LOAD_SCAN_MAX_BYTES = 64 * 1024 * 1024
function completedSkillLoads(transcriptPath, matchesOwed) {
  let text
  try {
    if (statSync(transcriptPath).size > SKILL_LOAD_SCAN_MAX_BYTES) return []
    text = readFileSync(transcriptPath, 'utf8')
  } catch { return [] }
  if (!text.includes('"name":"Skill"')) return []
  const lineAt = (index) => {
    const start = text.lastIndexOf('\n', index) + 1
    const end = text.indexOf('\n', index)
    return text.slice(start, end < 0 ? text.length : end)
  }
  const wanted = new Map()
  for (let at = text.indexOf('"name":"Skill"'); at >= 0; at = text.indexOf('"name":"Skill"', at + 1)) {
    let obj
    try { obj = JSON.parse(lineAt(at)) } catch { continue }
    for (const block of obj?.message?.content || []) {
      const skill = block?.type === 'tool_use' && block.name === 'Skill' ? String(block.input?.skill || '') : ''
      if (skill && block.id && matchesOwed(skill)) wanted.set(block.id, skill)
    }
  }
  const loaded = []
  for (const [id, skill] of wanted) {
    const at = text.indexOf(`"tool_use_id":"${id}"`)
    if (at < 0) continue
    let obj
    try { obj = JSON.parse(lineAt(at)) } catch { continue }
    const result = (obj?.message?.content || []).find(block => block?.type === 'tool_result' && block.tool_use_id === id)
    if (result && !result.is_error && !loaded.includes(skill)) loaded.push(skill)
  }
  return loaded
}

// Recover skill reads and Skill loads already completed in the agent's local
// transcripts when the edit-only PreToolUse hook fires ahead of the daemon's
// async transcript tail, or when they were made by a subagent. Runs ONLY on the
// rare about-to-block edit path so unblocked edits pay zero I/O and ordinary
// shell/read calls need no hook. Returns `{ reads, skills }`: observed SKILL.md
// ranges, and owed skills loaded whole with the native Skill tool.
export async function collectCompletedTranscriptSkillReads({
  transcriptPath,
  transcriptPaths = transcriptPath ? [transcriptPath] : [],
  owedSet,
  cwd = '',
  harnessKind = '',
}) {
  const none = { reads: [], skills: [] }
  if (!transcriptPaths.length || !owedSet || owedSet.size === 0) return none
  const lines = transcriptPaths.flatMap(path => readTailLines(path))
  const skills = []
  if (harnessKind !== 'codex') {
    const owed = skill => owedSet.has(skill) || owedSet.has(`skill:${skill}`)
    for (const path of transcriptPaths) {
      for (const skill of completedSkillLoads(path, owed)) if (!skills.includes(skill)) skills.push(skill)
    }
  }
  if (!lines.length) return { reads: [], skills }
  const [{ skillReadRanges }, codexMod] = await Promise.all([
    loadReadTracking(),
    harnessKind === 'codex' ? loadCodexActivity() : Promise.resolve(null),
  ])
  const toolUses = []
  const okResults = new Set()
  for (const line of lines) {
    let parsed = null
    if (codexMod) parsed = codexMod.parseCodexLine(line)
    if (parsed?.type === 'assistant' && Array.isArray(parsed.blocks)) {
      for (const block of parsed.blocks) {
        if (block?.type === 'tool_use' && block.id) toolUses.push(block)
      }
      continue
    }
    if (parsed?.type === 'user' && Array.isArray(parsed.blocks)) {
      for (const block of parsed.blocks) {
        if (block?.type === 'tool_result' && block.id && !block.is_error) okResults.add(block.id)
      }
      continue
    }
    if (!codexMod) {
      // Only a call that names a SKILL.md can read a skill, and only results
      // are needed besides; every other line is skipped unparsed.
      const namesSkill = line.includes('SKILL.md')
      if (!namesSkill) {
        if (!line.includes('"tool_use_id"')) continue
        if (!line.includes('"is_error":true')) {
          for (const m of line.matchAll(/"tool_use_id":"([^"]+)"/g)) okResults.add(m[1])
          continue
        }
      }
      let obj
      try { obj = JSON.parse(line) } catch { continue }
      const content = obj?.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block?.type === 'tool_use' && block.id) {
          toolUses.push({ id: block.id, name: block.name, input: block.input })
        } else if (block?.type === 'tool_result' && block.tool_use_id && !block.is_error) {
          okResults.add(block.tool_use_id)
        }
      }
    }
  }
  const matchesOwed = (skillKey) => {
    const key = String(skillKey || '')
    if (!key) return false
    return owedSet.has(key) || (key.startsWith('skill:') && owedSet.has(key.slice(6)))
  }
  const deduped = []
  const seen = new Set()
  for (const block of toolUses) {
    const baseId = String(block.id).split('#')[0]
    if (!okResults.has(block.id) && !okResults.has(baseId)) continue
    const input = block.input && typeof block.input === 'object' ? block.input : {}
    const reads = skillReadRanges(block.name, input, { cwd: input.workdir || input.cwd || cwd })
    for (const r of reads) {
      if (!matchesOwed(r.skillKey)) continue
      const k = `${r.filePath}:${r.start}:${r.end}`
      if (seen.has(k)) continue
      seen.add(k)
      deduped.push(r)
    }
  }
  return { reads: deduped, skills }
}

function httpGet(url, { timeoutMs = 1000 } = {}) {
  const mod = url.startsWith('https') ? https : http
  return new Promise((resolve) => {
    const req = mod.get(url, { timeout: timeoutMs }, res => {
      let buf = ''
      res.on('data', c => buf += c)
      res.on('end', () => {
        try { resolve(JSON.parse(buf)) } catch { resolve({}) }
      })
    })
    req.on('error', () => resolve({}))
    req.on('timeout', () => { req.destroy(); resolve({}) })
  })
}

// The gate's verdict for one hook call: the object it prints, or null. Called in
// process by tlda's policy-hook runner, and by the command line below.
export async function evaluate(hookInput = {}, qualificationTool = null) {
  const FLEET_ID = process.env.FLEET_ID
  if (!FLEET_ID) return null
  const harnessKind = String(process.env.FLEET_HARNESS || '').trim().toLowerCase()

  // Education state is GLOBAL — it follows the agent onto the fleet (todd/eliza
  // watch fleet chat, set owed skills; the agent reads/dismisses). Check the fleet
  // server (config.fleetServer -> Fly), the same place tlda's dismiss tool writes.
  let SERVER = String(process.env.TLDA_FLEET_API || '').replace(/\/+$/, '')
  if (!SERVER) {
    try {
      const { getFleetServerUrl } = await import('../shared/config.mjs')
      SERVER = getFleetServerUrl(envFromDaemonKey(process.env.FLEET_DAEMON_KEY))
    } catch {
      return null
    }
  }

  const { toolName, toolInput, cwd } = extractHookCall(hookInput)
  const combinedInput = hookInput?.toolCall ? { ...toolInput, toolCall: hookInput.toolCall } : toolInput

  // Never double-gate `GATED_MCP_TOOLS` (`report`, `chat`, `delegate`) or `dismiss`
  // on harnesses where `mcp-server/lib/education-gate.mjs` already enforces them.
  if (MCP_EDUCATION_GATED_HARNESSES.has(harnessKind)) {
    const { isMcpEducationGatedTool } = await import('../mcp-server/lib/education-gate.mjs')
    if (isMcpEducationGatedTool(toolName, combinedInput)) return null
  }

  const surface = resolveAgentSurface(process.env)
  const checkBase = `${SERVER}/api/education/check/${encodeURIComponent(FLEET_ID)}`
  const buildUrl = (extraParams) => {
    const params = new URLSearchParams(extraParams)
    if (surface) params.set('surface', surface)
    const qs = params.toString()
    return `${checkBase}${qs ? '?' + qs : ''}`
  }

  // Edit and write calls carry no skill reads; only the other paths load the
  // read-tracking helpers.
  const editedTargets = extractEditedTargets(hookInput)
  const readTracking = editedTargets.length ? null : await loadReadTracking()
  const { extractShellCommandText, isFileReadTool, isShellReadTool } = readTracking || {}
  const skillReads = readTracking ? readTracking.skillReadRanges(toolName, combinedInput, { cwd }) : []

  // Shell read tools (`Bash`, Codex `exec_command`/`shell`, Agy `run_command`):
  // tracking-only. Ordinary shell commands make no gate request.
  if (readTracking && isShellReadTool(toolName)) {
    if (!skillReads.length) return null
    const cmdText = extractShellCommandText(toolInput.command ?? toolInput.cmd ?? toolInput.CommandLine)
    const params = { tool: 'Bash', skill_reads: JSON.stringify(skillReads) }
    if (cmdText) params.command = cmdText
    await httpGet(buildUrl(params), { timeoutMs: 10000 })
    return null
  }

  // Native file-read tools (`Read`, `read_file`, `view_file`): tracking-only, never block.
  if (readTracking && isFileReadTool(toolName)) {
    const rawReadPath = toolInput.file_path
      ?? toolInput.path
      ?? toolInput.AbsolutePath
      ?? toolInput.Path
      ?? toolInput.TargetFile
      ?? ''
    const readFilePath = resolveAgainstCwd(rawReadPath, cwd)
    if (!skillReads.length && !/[/\\]skills[/\\][^/\\]+[/\\]SKILL\.md$/.test(readFilePath)) {
      return null
    }
    const isPartialRange = skillReads.length > 0
      && skillReads.some(r => r.start > 1 || r.end < r.totalLines)
    const params = { tool: toolName === 'Read' ? 'Read' : 'read_file' }
    // Omit `file` on a strictly partial read so unified-server records the partial
    // range via `skill_reads` instead of crediting the whole skill immediately.
    if (readFilePath && !isPartialRange) params.file = readFilePath
    if (skillReads.length) params.skill_reads = JSON.stringify(skillReads)
    await httpGet(buildUrl(params), { timeoutMs: 10000 })
    return null
  }

  // Native Skill loader (`Skill` in Claude, `read_skill` in Muse): tracking-only.
  if (toolName === 'Skill' || toolName === 'read_skill') {
    const loadedSkill = toolInput.skill || toolInput.name || ''
    const params = { tool: 'Skill' }
    if (loadedSkill) params.skill = String(loadedSkill)
    await httpGet(buildUrl(params), { timeoutMs: 10000 })
    return null
  }

  // Edit/write tools (including multi-file `apply_patch` and Agy/Muse edit tools)
  // normalize to `Edit` / `Write` per touched file for the server's edit rules.
  const owedSkills = []
  const owedSet = new Set()
  const partialBySkill = new Map()

  const queryEditedTargets = async () => {
    owedSkills.length = 0
    owedSet.clear()
    partialBySkill.clear()
    for (const target of editedTargets) {
      const pending = await httpGet(buildUrl({ tool: target.tool, file: target.filePath }))
      const list = Array.isArray(pending?.skills) && pending.skills.length
        ? pending.skills
        : (pending?.skill ? [pending.skill] : [])
      for (const s of list) {
        if (!owedSet.has(s)) {
          owedSet.add(s)
          owedSkills.push(s)
        }
      }
      for (const p of pending?.partial || []) {
        if (p?.skill) partialBySkill.set(p.skill, p)
      }
    }
  }

  if (editedTargets.length > 0) {
    await queryEditedTargets()
    // When education-gate is edit-only (no per-Bash/Read hook), a shell read of
    // SKILL.md immediately before apply_patch/Edit can beat the daemon's async
    // transcript tail. Flush any already-completed matching reads from the
    // local transcript and re-check with the server before blocking.
    if (owedSkills.length > 0) {
      const transcriptPath = resolveTranscriptPath(hookInput, harnessKind, process.env)
      const { reads, skills } = await collectCompletedTranscriptSkillReads({
        transcriptPaths: harnessKind === 'codex' ? (transcriptPath ? [transcriptPath] : []) : sessionTranscriptPaths(transcriptPath),
        owedSet,
        cwd,
        harnessKind,
      })
      if (reads.length > 0) {
        await httpGet(buildUrl({ tool: 'Bash', skill_reads: JSON.stringify(reads) }), { timeoutMs: 5000 })
      }
      // A Skill load records the whole skill, as the tracking path below does.
      for (const skill of skills) await httpGet(buildUrl({ tool: 'Skill', skill }), { timeoutMs: 5000 })
      if (reads.length > 0 || skills.length > 0) await queryEditedTargets()
    }
  } else {
    const filePath = toolInput.file_path || toolInput.path || ''
    const params = {}
    if (toolName) params.tool = qualificationTool || toolName
    if (filePath) params.file = filePath
    if (skillReads.length) params.skill_reads = JSON.stringify(skillReads)
    if (toolName === 'mcp__tlda__chat' && toolInput.message) {
      params.content = String(toolInput.message).slice(0, 4000)
    }
    const pending = await httpGet(buildUrl(params))
    const list = Array.isArray(pending?.skills) && pending.skills.length
      ? pending.skills
      : (pending?.skill ? [pending.skill] : [])
    for (const s of list) {
      if (!owedSet.has(s)) {
        owedSet.add(s)
        owedSkills.push(s)
      }
    }
    for (const p of pending?.partial || []) {
      if (p?.skill) partialBySkill.set(p.skill, p)
    }
  }

  if (owedSkills.length === 0) return null

  const items = []
  const missing = []
  for (const skill of owedSkills) {
    const candidates = skillCandidatePaths(skill, process.env)
    let desc = '', foundPath = ''
    for (const p of candidates) {
      try {
        const content = readFileSync(p, 'utf8')
        const m = content.match(/^description:\s*"?(.+?)"?\s*$/m)
        desc = m ? m[1] : ''
        if (desc === '>-' || desc === '|' || desc === '|-') desc = ''
        foundPath = p
        break
      } catch { /* not present at this candidate path — try the next one */ }
    }
    if (foundPath) items.push({ skill, desc, foundPath })
    else missing.push({ skill, candidates })
  }

  function fmtRange(r) { return r.start === r.end ? String(r.start) : `${r.start}-${r.end}` }

  function missingWarning() {
    if (missing.length === 0) return ''
    let text = 'Skill gate configuration warning: the server requires '
    text += missing.length === 1 ? 'a skill that does not resolve to a readable SKILL.md.' : 'skills that do not resolve to readable SKILL.md files.'
    if (toolName) text += '\nTriggering tool: `' + toolName + '`.'
    text += '\n\n'
    for (const { skill, candidates } of missing) {
      text += '- `' + skill + '`\n'
      for (const p of candidates) text += '  - checked `' + p + '`\n'
    }
    text += '\nA missing required skill is a configuration problem. Report the skill name(s), triggering tool, and checked paths so the gate entry can be dropped or the skill can be made to resolve.\n'
    return text
  }

  if (missing.length > 0) {
    const warning = missingWarning()
    if (items.length === 0) {
      const result = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: warning,
        },
        systemMessage: 'Skill gate configuration warning: ' + missing.map(({ skill }) => skill).join(', '),
      }
      return result
    }
  }

  if (items.length === 0) return null

  let reason = missingWarning()
  if (reason) reason += '\n'
  reason += 'You must clear ' + (items.length === 1 ? 'this required skill' : 'these ' + items.length + ' required skills') + ' before continuing.\n\n'
  for (const { skill, desc, foundPath } of items) {
    reason += '- `' + skill + '`' + (desc ? ' - ' + desc : '') + '\n'
    if (harnessKind === 'claude') {
      reason += '  Load `' + skill + '` with Claude\'s Skill tool, or read the entire skill file at `' + foundPath + '`.'
    } else if (harnessKind === 'goose') {
      reason += '  Load `' + skill + '` with Goose Summon, or read the entire skill file at `' + foundPath + '`.'
    } else {
      reason += '  Read the entire skill file at `' + foundPath + '` using your native file-reading tools.'
    }
    const partial = partialBySkill.get(skill)
    if (partial?.ranges?.length && partial?.missing?.length) {
      reason += `\n  You read lines ${partial.ranges.map(fmtRange).join(', ')}, but you need the whole thing. Remaining lines: ${partial.missing.map(fmtRange).join(', ')}.`
    }
    reason += '\n'
  }

  reason += '\nThen retry the blocked action.'
  // A chat to Skip offers no dismiss: the message waits on the read (matching
  // mcp-server/lib/education-gate.mjs).
  const chatToSkip = toolName === 'mcp__tlda__chat' && /\bskip\b/i.test(String(toolInput.to || ''))
  if (chatToSkip) reason += '\n\nThis message is to Skip, so it cannot be dismissed past: read the skill(s), then send it.'
  else reason += '\n\nIf a skill genuinely does not apply to what you are doing, call the tlda `dismiss` tool with `skills: [' + items.map(({ skill }) => '"' + skill + '"').join(', ') + ']` and a nonempty `reason` explaining why, then retry. The dismissal and reason are recorded and shown to Skip.'
  return { decision: 'block', reason }
}

async function runEducationHook() {
  if (!process.env.FLEET_ID) process.exit(0)
  setTimeout(() => process.exit(0), 12000).unref()
  let hookInput = {}
  try {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    hookInput = JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    process.exit(0)
  }
  if (process.argv[2] === '--native-spawn') {
    const harness = process.env.FLEET_HARNESS
    const verdict = nativeSpawnNeedsStaffing(harness, hookInput)
      ? await evaluate(hookInput, 'tlda/delegate') : null
    const reason = verdict?.reason
    const output = harness === 'agy'
      ? (reason ? { decision: 'deny', reason } : { decision: 'allow' })
      : (reason ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } } : {})
    process.stdout.write(JSON.stringify(output))
    return
  }
  const verdict = await evaluate(hookInput)
  if (verdict) process.stdout.write(JSON.stringify(verdict))
  process.exit(0)
}

const isMain = (() => {
  if (!process.argv[1]) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href
  }
})()

if (isMain) {
  await runEducationHook()
}

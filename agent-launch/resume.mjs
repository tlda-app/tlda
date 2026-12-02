import fs from 'fs'
import os from 'os'
import path from 'path'
import { extractLoginMarkerFromText } from '../agent-runtime/daemon-jsonl-hot-path.mjs'
import { claudeAccountConfigRoots, counterpartConfigDirs } from './claude-center.mjs'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UUID_SCAN_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
const LOGIN_RE = /(?:Logged in|Registered) (fleet:[A-Za-z0-9_-]+)/
const NAME_RE = /Your name: "([^"]+)"/

function claudeProjectsBase(base) {
  return base || path.join(os.homedir(), '.claude', 'projects')
}

// Where a claude runtime launched under `config` writes its transcripts: the
// project's agent config folder when one is configured (spawnEnv sets
// CLAUDE_CONFIG_DIR to <agentConfigDir>/claude), else the default ~/.claude.
// Session binding must look where the runtime wrote, not where the default is.
export function claudeProjectsBaseForConfig(config = {}) {
  const dir = typeof config?.agentConfigDir === 'string' ? config.agentConfigDir.trim() : ''
  if (dir) return path.join(dir, 'claude', 'projects')
  return claudeProjectsBase()
}

// Every lane bundle that holds claude transcripts, in both centers. A launch
// whose project declares no `agentConfigDir` inherits its launcher's
// CLAUDE_CONFIG_DIR (spawnEnv starts from the daemon process's own env and
// only sets it when the project names a lane), so its transcript lands in
// whatever lane the launcher was on -- a lane the project itself never names.
// The session is there; only the search was too narrow. Read-only presence
// scan, same as every other candidate: nothing is copied between bases, and
// this runs last so a configured or default hit always wins.
function laneSweepCandidates(home, accounts) {
  const out = []
  for (const root of claudeAccountConfigRoots({ accounts, home })) {
    let entries
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const agentConfigDir = path.join(root, entry.name)
      const projectsBase = path.join(agentConfigDir, 'claude', 'projects')
      if (!fs.existsSync(projectsBase)) continue
      out.push({ kind: 'bundle', name: entry.name, agentConfigDir, projectsBase })
    }
  }
  return out
}

// Which config base owns a session id: the configured one, the default one,
// or neither. Per-lane agentConfigDir (live from the 2026-09-26 changeover)
// moved new sessions into bundle trees while pre-changeover sessions stay
// under the default base; a resume that assumes the configured base replays
// "No conversation found" for a session that exists elsewhere. Read-only:
// find the owning base and launch there, never copy transcripts between
// bases. Presence (not content) is the test — the harness is the authority
// on whether a file resumes, and this only answers where it would look.
export function resolveClaudeSessionBase(sessionId, { configuredAgentConfigDir = null, defaultBase = null, laneSweepHome = null, accounts } = {}) {
  const configuredDir = typeof configuredAgentConfigDir === 'string' && configuredAgentConfigDir.trim()
    ? configuredAgentConfigDir.trim()
    : null
  const candidates = []
  if (configuredDir) {
    candidates.push({
      kind: 'bundle',
      name: path.basename(configuredDir),
      agentConfigDir: configuredDir,
      projectsBase: claudeProjectsBaseForConfig({ agentConfigDir: configuredDir }),
    })
    // A session started under the other center (Max vs Team) lives in that
    // center's copy of the same lane; the configured lane alone cannot see
    // it. Presence of the exact session file decides, never a copy.
    for (const counterpart of counterpartConfigDirs(configuredDir, { accounts, home: laneSweepHome || os.homedir() })) {
      if (counterpart === configuredDir) continue
      candidates.push({
        kind: 'bundle',
        name: path.basename(counterpart),
        agentConfigDir: counterpart,
        projectsBase: claudeProjectsBaseForConfig({ agentConfigDir: counterpart }),
      })
    }
  }
  candidates.push({
    kind: 'default',
    name: null,
    agentConfigDir: null,
    projectsBase: claudeProjectsBase(defaultBase),
  })
  candidates.push(...laneSweepCandidates(laneSweepHome || os.homedir(), accounts))
  const searched = []
  const seen = new Set()
  for (const candidate of candidates) {
    if (seen.has(candidate.projectsBase)) continue
    seen.add(candidate.projectsBase)
    searched.push(candidate.projectsBase)
    if (!sessionId) continue
    const sessionPath = claudeJsonlPath(sessionId, { projectsBase: candidate.projectsBase })
    if (sessionPath) return { found: { ...candidate, sessionPath }, searched }
  }
  return { found: null, searched }
}

// Move a Claude session (its transcript and its <sid>/ folder) into another
// config base, under the same encoded-cwd folder, so a resume there finds it.
// Used when an agent with no lane is placed on an account: the session leaves
// the default ~/.claude tree for that account's copy of the project's lane.
// A move, never a copy, so exactly one transcript exists afterwards; a file
// already at the destination is refused, not overwritten.
export function moveClaudeSession(sessionPath, sessionId, projectsBase) {
  const destinationDir = path.join(projectsBase, path.basename(path.dirname(sessionPath)))
  const destination = path.join(destinationDir, `${sessionId}.jsonl`)
  if (fs.existsSync(destination)) {
    throw new Error(`cannot move session ${sessionId} to ${destination}: a transcript is already there (source ${sessionPath})`)
  }
  fs.mkdirSync(destinationDir, { recursive: true })
  fs.renameSync(sessionPath, destination)
  const folder = path.join(path.dirname(sessionPath), sessionId)
  if (fs.existsSync(folder)) fs.renameSync(folder, path.join(destinationDir, sessionId))
  return destination
}

function codexSessionsBase(base) {
  return base || path.join(os.homedir(), '.codex', 'sessions')
}

export function isRespawnIdentityCaughtUp(_options = {}) {
  return true
}

function indexedSessionRecord(_sessionId, _options = {}) {
  return null
}

function indexedSessionRecords(_agent, _kind, _options = {}) {
  return []
}

function validIdentityRecord(rec, agent, kind) {
  if (!rec?.session_id) return false
  if (kind && rec.harness_kind && rec.harness_kind !== kind) return false
  if (agent?.id && rec.fleet_id && rec.fleet_id !== agent.id) return false
  return true
}

function findClaudeSessionByFleetId(agent, { projectsBase } = {}) {
  const base = claudeProjectsBase(projectsBase)
  const fleetId = agent?.id
  if (!fleetId || !fs.existsSync(base)) return null
  const candidates = []
  for (const fpath of walkFiles(base, (_full, name) => name.endsWith('.jsonl'))) {
    const identity = scanClaudeJsonlIdentity(fpath)
    if (identity.fleetId !== fleetId) continue
    let st
    try {
      st = fs.statSync(fpath)
    } catch {
      continue
    }
    candidates.push({ sessionId: path.basename(fpath, '.jsonl'), mtime: st.mtimeMs, fpath, cwd: identity.cwd || jsonlPathToCwd(fpath) })
  }
  candidates.sort((a, b) => b.mtime - a.mtime)
  const best = candidates[0]
  return best ? { kind: 'claude', sessionId: best.sessionId, jsonlPath: best.fpath, cwd: best.cwd } : null
}

function walkFiles(root, accept) {
  const out = []
  function visit(dir) {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (accept(full, entry.name)) out.push(full)
    }
  }
  visit(root)
  return out
}

export function claudeJsonlPath(sessionId, { projectsBase } = {}) {
  const base = claudeProjectsBase(projectsBase)
  if (!sessionId || !fs.existsSync(base)) return null
  for (const dir of fs.readdirSync(base, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue
    const f = path.join(base, dir.name, `${sessionId}.jsonl`)
    if (fs.existsSync(f)) return f
  }
  return null
}

export function jsonlPathToCwd(jsonlPath) {
  const projectDir = path.basename(path.dirname(jsonlPath))
  if (!projectDir.startsWith('-')) return null
  const parts = projectDir.slice(1).split('-')
  let current = ''
  for (let i = 0; i < parts.length; i += 1) {
    const candidate = `${current}/${parts[i]}`
    if (fs.existsSync(candidate)) {
      current = candidate
      continue
    }
    const rest = parts.slice(i).join('-')
    const hyphenCandidate = `${current}/${rest}`
    if (fs.existsSync(hyphenCandidate)) return hyphenCandidate
    break
  }
  return fs.existsSync(current) ? current : null
}

function scanClaudeJsonlIdentity(fpath) {
  let fleetId = null
  let localAgentId = null
  let agentName = null
  let cwd = null
  try {
    for (const line of fs.readFileSync(fpath, 'utf8').split(/\n/)) {
      if (fleetId && cwd) break
      let parsed = null
      const hasLoginText = line.includes('Registered fleet:') || line.includes('Logged in fleet:') || line.includes('TLDA_LOGIN_MARKER')
      if ((cwd == null && line.includes('"cwd"')) || hasLoginText) {
        try {
          parsed = JSON.parse(line)
        } catch {
          parsed = null
        }
      }
      if (cwd == null && parsed?.cwd && fs.existsSync(parsed.cwd)) cwd = parsed.cwd
      if ((fleetId != null && localAgentId != null) || !hasLoginText) continue
      if (!parsed) continue
      const result = parsed.toolUseResult
      if (!result) continue
      const items = Array.isArray(result) ? result : [result]
      for (const item of items) {
        const text = item && typeof item === 'object' ? (item.text || '') : String(item)
        const login = parseLoginText(text)
        if (!login) continue
        if (login.ownId) fleetId = login.ownId
        if (login.localAgentId) localAgentId = login.localAgentId
        if (login.agentName) agentName = login.agentName
        break
      }
    }
  } catch (e) {
    // Only I/O on a corrupt/racing JSONL is skippable. A coding error here
    // silently blinded every claude wake for a week (REGISTER_RE ReferenceError
    // swallowed by a bare catch, 7/10–7/17) — never swallow those again.
    if (!(e && (e.code || e instanceof SyntaxError))) throw e
  }
  return { fleetId, localAgentId, agentName, cwd }
}

export function scanClaudeSessionIdentity(sessionId, { projectsBase } = {}) {
  const jsonlPath = claudeJsonlPath(sessionId, { projectsBase })
  if (!jsonlPath) return null
  const identity = scanClaudeJsonlIdentity(jsonlPath)
  return { ...identity, jsonlPath, cwd: identity.cwd || jsonlPathToCwd(jsonlPath) }
}

// The lane config dir that owns a session file:
// <agentConfigDir>/claude/projects/<project>/<session>.jsonl.
export function agentConfigDirForSessionPath(jsonlPath) {
  if (typeof jsonlPath !== 'string' || !jsonlPath) return null
  const projectsBase = path.dirname(path.dirname(jsonlPath))
  const claudeDir = path.dirname(projectsBase)
  if (path.basename(projectsBase) !== 'projects' || path.basename(claudeDir) !== 'claude') return null
  return path.dirname(claudeDir)
}

function counterpartProjectsBases(projectsBase, accounts) {
  const agentConfigDir = projectsBase ? agentConfigDirForSessionPath(path.join(projectsBase, 'x', 'x.jsonl')) : null
  return agentConfigDir
    ? counterpartConfigDirs(agentConfigDir, { accounts }).map(counterpart => path.join(counterpart, 'claude', 'projects'))
    : []
}

// The bases a session lookup searches, in order: the given base first (an
// omitted base is carried through as undefined, which the downstream
// lookups resolve to the default tree), then the other center's copy of
// the same lane when the given base names one.
function claudeSessionBases(projectsBase, accounts) {
  const bases = [projectsBase]
  for (const counterpart of counterpartProjectsBases(projectsBase, accounts)) {
    if (counterpart !== projectsBase) bases.push(counterpart)
  }
  return bases
}

// The exact-session lookup over the same bases `findClaudeSession` searches: a
// runtime that switched account center after its launch recipe was recorded
// writes under the other center's copy of the lane. Presence of the exact
// session file decides; nothing is copied between bases.
export function claudeJsonlPathAcrossCenters(sessionId, { projectsBase, accounts } = {}) {
  for (const base of claudeSessionBases(projectsBase, accounts)) {
    const found = claudeJsonlPath(sessionId, { projectsBase: base })
    if (found) return found
  }
  return null
}

export function findClaudeSession(agent, options = {}) {
  const { projectsBase, sessionOverride, accounts } = options
  const bases = claudeSessionBases(projectsBase, accounts)
  const primary = sessionOverride || agent?.session_id
  if (primary) {
    const rec = indexedSessionRecord(primary, options)
    if (rec) {
      if (!validIdentityRecord(rec, agent, 'claude')) {
        if (sessionOverride) return null
      } else {
        const p = rec.jsonl_path && fs.existsSync(rec.jsonl_path)
          ? rec.jsonl_path
          : claudeJsonlPath(primary, { projectsBase })
        if (p) return { kind: 'claude', sessionId: primary, jsonlPath: p, cwd: rec.cwd || jsonlPathToCwd(p) }
      }
    }
    for (const base of bases) {
      const p = claudeJsonlPath(primary, { projectsBase: base })
      if (p) {
        const identity = scanClaudeJsonlIdentity(p)
        if (sessionOverride || !identity.fleetId || !agent?.id || identity.fleetId === agent.id) {
          return { kind: 'claude', sessionId: primary, jsonlPath: p, cwd: identity.cwd || jsonlPathToCwd(p) }
        }
      }
    }
  }
  for (const rec of indexedSessionRecords(agent, 'claude', options)) {
    const p = rec.jsonl_path && fs.existsSync(rec.jsonl_path)
      ? rec.jsonl_path
      : claudeJsonlPath(rec.session_id, { projectsBase })
    if (p) return { kind: 'claude', sessionId: rec.session_id, jsonlPath: p, cwd: rec.cwd || jsonlPathToCwd(p) }
  }
  let ids = agent?.session_ids || agent?.sessions || []
  if (typeof ids === 'string') {
    try {
      ids = JSON.parse(ids || '[]')
    } catch {
      ids = []
    }
  }
  for (const base of bases) {
    for (const sid of [...(Array.isArray(ids) ? ids : [])].reverse()) {
      if (!sid || sid === primary) continue
      const p = claudeJsonlPath(sid, { projectsBase: base })
      if (p) {
        const identity = scanClaudeJsonlIdentity(p)
        if (!identity.fleetId || !agent?.id || identity.fleetId === agent.id) {
          return { kind: 'claude', sessionId: sid, jsonlPath: p, cwd: identity.cwd || jsonlPathToCwd(p) }
        }
      }
    }
  }
  for (const base of bases) {
    const owned = findClaudeSessionByFleetId(agent, { projectsBase: base })
    if (owned) return owned
  }
  if (!isRespawnIdentityCaughtUp(options)) return null
  return null
}

export function codexRolloutPath(rolloutId, { sessionsBase } = {}) {
  const base = codexSessionsBase(sessionsBase)
  if (!rolloutId || !fs.existsSync(base)) return null
  return walkFiles(base, (_full, name) => name.startsWith('rollout-') && name.endsWith(`${rolloutId}.jsonl`))[0] || null
}

function textPartsFromToolResult(value) {
  const out = []
  function visit(item) {
    if (item == null) return
    if (typeof item === 'string') {
      out.push(item)
      return
    }
    if (Array.isArray(item)) {
      for (const part of item) visit(part)
      return
    }
    if (typeof item !== 'object') return
    if (typeof item.text === 'string') out.push(item.text)
    if (typeof item.output === 'string') out.push(item.output)
    if (typeof item.content === 'string') out.push(item.content)
    if (Array.isArray(item.content)) visit(item.content)
    if (item.Ok) visit(item.Ok)
    if (item.Err) visit(item.Err)
  }
  visit(value)
  return out
}

function parseLoginText(text) {
  const marker = extractLoginMarkerFromText(text)
  if (marker) {
    return {
      ownId: marker.fleet_id || null,
      localAgentId: marker.mint_id || null,
      agentName: marker.friendly_name || null,
    }
  }
  const m = LOGIN_RE.exec(text || '')
  if (!m) return null
  return { ownId: m[1], localAgentId: null, agentName: NAME_RE.exec(text)?.[1] || null }
}

function parseFleetEnvText(text) {
  const ownId = /^FLEET_ID=(fleet:[A-Za-z0-9_-]+)/m.exec(text || '')?.[1] || null
  if (!ownId) return null
  const agentName = /^FLEET_NAME=([^\r\n]+)/m.exec(text || '')?.[1]?.trim() || null
  return { ownId, agentName }
}

function codexCommandReadsFleetEnv(payload) {
  if (payload?.type !== 'function_call' || payload.name !== 'exec_command') return false
  let args
  try {
    args = JSON.parse(payload.arguments || '{}')
  } catch {
    return false
  }
  const cmd = String(args.cmd || '').trim()
  if (!cmd) return false
  return /^(?:printenv|env)(?:\s|\||$)/.test(cmd) && /\bFLEET\b/.test(cmd)
}

function codexRolloutMatchesAgentLaunch(agent, sessionMeta) {
  if (!agent?.cwd || !sessionMeta?.cwd || agent.cwd !== sessionMeta.cwd) return false
  const launchTs = Date.parse(agent.registered_at || '')
  const rolloutTs = Date.parse(sessionMeta.timestamp || '')
  if (!Number.isFinite(launchTs) || !Number.isFinite(rolloutTs)) return false
  return codexRolloutLaunchDistanceMs(agent, sessionMeta) != null
}

function codexRolloutLaunchDistanceMs(agent, sessionMeta) {
  if (!agent?.cwd || !sessionMeta?.cwd || agent.cwd !== sessionMeta.cwd) return null
  const launchTs = Date.parse(agent.registered_at || '')
  const rolloutTs = Date.parse(sessionMeta.timestamp || '')
  if (!Number.isFinite(launchTs) || !Number.isFinite(rolloutTs)) return null
  const delta = rolloutTs - launchTs
  if (delta < -5_000 || delta > 10 * 60_000) return null
  return Math.abs(delta)
}

export function scanCodexRolloutIdentity(fpath) {
  let ownId = null
  let localAgentId = null
  let agentName = null
  let meta = null
  const loginCalls = new Set()
  const fleetEnvCalls = new Set()
  try {
    for (const line of fs.readFileSync(fpath, 'utf8').split(/\n/)) {
      if (meta == null && line.includes('"session_meta"')) {
        try {
          meta = JSON.parse(line).payload || {}
        } catch {
          meta = {}
        }
      }
      let parsed = null
      if ((ownId == null || localAgentId == null) && (line.includes('"function_call"') || line.includes('"function_call_output"') || line.includes('"mcp_tool_call_end"') || line.includes('"McpToolCall"') || line.includes('TLDA_LOGIN_MARKER'))) {
        try {
          parsed = JSON.parse(line)
        } catch {
          parsed = null
        }
      }
      const payload = parsed?.payload || {}
      if (payload.type === 'function_call' && payload.namespace === 'mcp__tlda' && payload.name === 'login' && payload.call_id) {
        loginCalls.add(payload.call_id)
      }
      if (payload.call_id && codexCommandReadsFleetEnv(payload)) {
        fleetEnvCalls.add(payload.call_id)
      }
      if (ownId == null && payload.type === 'function_call_output' && loginCalls.has(payload.call_id)) {
        const output = typeof payload.output === 'string' ? payload.output
          : (payload.output && typeof payload.output.content === 'string' ? payload.output.content : '')
        const login = parseLoginText(output)
        if (login) {
          if (login.ownId) ownId = login.ownId
          if (login.localAgentId) localAgentId = login.localAgentId
          if (login.agentName) agentName = login.agentName
        }
      }
      if (ownId == null && payload.type === 'function_call_output' && fleetEnvCalls.has(payload.call_id)) {
        const output = typeof payload.output === 'string' ? payload.output
          : (payload.output && typeof payload.output.content === 'string' ? payload.output.content : '')
        const envIdentity = parseFleetEnvText(output)
        if (envIdentity) {
          ownId = envIdentity.ownId
          agentName = envIdentity.agentName
        }
      }
      if (ownId == null && payload.type === 'mcp_tool_call_end' && payload.invocation?.server === 'tlda' && payload.invocation?.tool === 'login') {
        for (const text of textPartsFromToolResult(payload.result)) {
          const login = parseLoginText(text)
          if (!login) continue
          if (login.ownId) ownId = login.ownId
          if (login.localAgentId) localAgentId = login.localAgentId
          if (login.agentName) agentName = login.agentName
          break
        }
      }
      if ((ownId == null || localAgentId == null) && payload.item?.type === 'McpToolCall' && payload.item?.server === 'tlda' && payload.item?.tool === 'login') {
        for (const text of textPartsFromToolResult(payload.item.result)) {
          const login = parseLoginText(text)
          if (!login) continue
          if (login.ownId) ownId = login.ownId
          if (login.localAgentId) localAgentId = login.localAgentId
          if (login.agentName) agentName = login.agentName
          break
        }
      }
      if ((ownId != null || localAgentId != null) && meta != null) break
    }
  } catch {
    // Corrupt or racing rollout files are skipped; ownership falls back to null.
  }
  return { ownId, localAgentId, agentName, sessionMeta: meta || {} }
}

export function findCodexRollout(agent, options = {}) {
  const { sessionsBase, sessionOverride } = options
  if (sessionOverride) {
    const rec = indexedSessionRecord(sessionOverride, options)
    if (rec) {
      if (!validIdentityRecord(rec, agent, 'codex')) return null
      const fpath = rec.jsonl_path && fs.existsSync(rec.jsonl_path)
        ? rec.jsonl_path
        : codexRolloutPath(sessionOverride, { sessionsBase })
      if (!fpath) return null
      const { sessionMeta } = scanCodexRolloutIdentity(fpath)
      return { kind: 'codex', rolloutId: sessionOverride, jsonlPath: fpath, cwd: rec.cwd || sessionMeta.cwd, sessionMeta }
    }
    const fpath = codexRolloutPath(sessionOverride, { sessionsBase })
    if (!fpath) return null
    const { sessionMeta } = scanCodexRolloutIdentity(fpath)
    return { kind: 'codex', rolloutId: sessionOverride, jsonlPath: fpath, cwd: sessionMeta.cwd, sessionMeta }
  }
  for (const rec of indexedSessionRecords(agent, 'codex', options)) {
    const fpath = rec.jsonl_path && fs.existsSync(rec.jsonl_path)
      ? rec.jsonl_path
      : codexRolloutPath(rec.session_id, { sessionsBase })
    if (!fpath) continue
    const { sessionMeta } = scanCodexRolloutIdentity(fpath)
    return { kind: 'codex', rolloutId: rec.session_id, jsonlPath: fpath, cwd: rec.cwd || sessionMeta.cwd, sessionMeta }
  }
  if (!isRespawnIdentityCaughtUp(options)) return null
  const base = codexSessionsBase(sessionsBase)
  const fleetId = agent?.id
  if (!fleetId || !fs.existsSync(base)) return null

  let ids = agent?.session_ids || agent?.sessions || []
  if (typeof ids === 'string') {
    try {
      ids = JSON.parse(ids || '[]')
    } catch {
      ids = []
    }
  }
  const knownIds = []
  if (agent?.session_id) knownIds.push(agent.session_id)
  for (const sid of (Array.isArray(ids) ? ids : [])) {
    if (sid && !knownIds.includes(sid)) knownIds.push(sid)
  }
  for (const rolloutId of knownIds) {
    const fpath = codexRolloutPath(rolloutId, { sessionsBase })
    if (!fpath) continue
    const { ownId, sessionMeta } = scanCodexRolloutIdentity(fpath)
    if (ownId && ownId !== fleetId) continue
    return { kind: 'codex', rolloutId, jsonlPath: fpath, cwd: sessionMeta.cwd, sessionMeta }
  }

  const candidates = []
  const ownerlessLaunchCandidates = []
  for (const fpath of walkFiles(base, (_full, name) => name.startsWith('rollout-') && name.endsWith('.jsonl'))) {
    const { ownId, sessionMeta } = scanCodexRolloutIdentity(fpath)
    let st
    try {
      st = fs.statSync(fpath)
    } catch {
      continue
    }
    const rolloutId = sessionMeta.id || UUID_SCAN_RE.exec(path.basename(fpath))?.[1]
    if (!rolloutId) continue
    if (ownId === fleetId) {
      candidates.push({ rolloutId, fpath, mtime: st.mtimeMs, sessionMeta })
    } else if (ownId == null && codexRolloutMatchesAgentLaunch(agent, sessionMeta)) {
      ownerlessLaunchCandidates.push({
        rolloutId,
        fpath,
        mtime: st.mtimeMs,
        launchDistance: codexRolloutLaunchDistanceMs(agent, sessionMeta),
        sessionMeta,
      })
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime)
  ownerlessLaunchCandidates.sort((a, b) => (a.launchDistance - b.launchDistance) || (b.mtime - a.mtime))
  const best = candidates[0] || ownerlessLaunchCandidates[0]
  return best ? { kind: 'codex', rolloutId: best.rolloutId, jsonlPath: best.fpath, cwd: best.sessionMeta.cwd, sessionMeta: best.sessionMeta } : null
}

export function stripSyntheticTail(sessionId, { projectsBase } = {}) {
  const fpath = claudeJsonlPath(sessionId, { projectsBase })
  if (!fpath) return { stripped: 0, path: null }
  let lines
  try {
    lines = fs.readFileSync(fpath, 'utf8').split(/(?<=\n)/)
  } catch {
    return { stripped: 0, path: fpath }
  }
  let stripped = 0
  while (lines.length) {
    const line = lines[lines.length - 1].trim()
    if (!line) {
      lines.pop()
      stripped += 1
      continue
    }
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      break
    }
    const msg = entry?.message || {}
    if (entry?.type === 'assistant' && (String(msg.model || '').includes('<synthetic>') || (msg.id && UUID_RE.test(msg.id)))) {
      lines.pop()
      stripped += 1
      continue
    }
    break
  }
  if (stripped) fs.writeFileSync(fpath, lines.join(''))
  return { stripped, path: fpath }
}

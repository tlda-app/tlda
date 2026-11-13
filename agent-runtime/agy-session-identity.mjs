import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import Database from 'better-sqlite3'
import { parseProcessTree } from '../agent-launch/process-tree.mjs'

const execFileP = promisify(execFile)

export const AGY_CONVERSATION_ID_RE = /^[A-Za-z0-9_-]+$/
export const AGY_RUNTIME_RE = /(?:^|\s|[/\\])agy(?:\.exe)?(?:\s|$)/

const PRESENCE_LOCK_RE = /(?:^|[/\\])antigravity-cli[/\\]presence[/\\]([A-Za-z0-9_-]+)\.lock$/
const CONVERSATION_DB_RE = /(?:^|[/\\])antigravity-cli[/\\]conversations[/\\]([A-Za-z0-9_-]+)\.db$/

export function agyConversationIdFromLockPath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return null
  const match = PRESENCE_LOCK_RE.exec(filePath.trim())
  const id = match?.[1] || null
  return id && AGY_CONVERSATION_ID_RE.test(id) ? id : null
}

export function agyConversationIdFromDbPath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return null
  const match = CONVERSATION_DB_RE.exec(filePath.trim())
  const id = match?.[1] || null
  return id && AGY_CONVERSATION_ID_RE.test(id) ? id : null
}

export function isAgyPresenceLockPath(filePath) {
  return agyConversationIdFromLockPath(filePath) !== null
}

export function isAgyConversationDbPath(filePath) {
  return agyConversationIdFromDbPath(filePath) !== null
}

export function isAgyOpenIdentityPath(filePath) {
  return isAgyPresenceLockPath(filePath) || isAgyConversationDbPath(filePath)
}

export function agySessionIdFromPath(filePath) {
  return agyConversationIdFromLockPath(filePath) || agyConversationIdFromDbPath(filePath)
}

export function agyConversationIdFromArgs(args) {
  if (typeof args !== 'string' || !args) return null
  const match = args.match(/(?:^|\s)--conversation(?:=|\s+)(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_-]+))(?:\s|$)/)
  const id = match ? (match[1] || match[2] || match[3] || null) : null
  return id && AGY_CONVERSATION_ID_RE.test(id) ? id : null
}

// Parse `lsof -w -a -p <pids> -F pfan` (or single-PID `lsof -p <pid> -F fan`)
// output. Every running agy process holds an open read/write lock descriptor
// (`au` / `aw`) on `~/.gemini/antigravity-cli/presence/<conversation-id>.lock`
// for its entire lifetime, while `conversations/<conversation-id>.db` is
// opened transiently during turns.
export function parseAgyLsofOutput(stdout, defaultPid = null) {
  const locksByPid = new Map()
  const dbsByPid = new Map()
  let currentPid = defaultPid != null ? String(defaultPid) : null
  let currentFd = ''
  let access = ''
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    if (!rawLine) continue
    const tag = rawLine[0]
    const val = rawLine.slice(1)
    if (tag === 'p') {
      currentPid = val.trim()
      currentFd = ''
      access = ''
    } else if (tag === 'f') {
      currentFd = val.trim()
      access = ''
    } else if (tag === 'a') {
      access = val
    } else if (tag === 'n' && currentPid) {
      if (currentFd === 'txt') continue
      const lockId = agyConversationIdFromLockPath(val)
      if (lockId) {
        if (!locksByPid.has(currentPid)) locksByPid.set(currentPid, [])
        const list = locksByPid.get(currentPid)
        if (!list.includes(lockId)) list.push(lockId)
        continue
      }
      const writable = !access || access.includes('u') || access.includes('w')
      const dbId = writable ? agyConversationIdFromDbPath(val) : null
      if (dbId) {
        if (!dbsByPid.has(currentPid)) dbsByPid.set(currentPid, [])
        const list = dbsByPid.get(currentPid)
        if (!list.includes(dbId)) list.push(dbId)
      }
    }
  }
  return { locksByPid, dbsByPid }
}

export async function probeAgyOpenConversations({
  ownedPid,
  ownedArgs = '',
  psText = '',
  isAgyRuntime = args => AGY_RUNTIME_RE.test(args),
  execFile: runExecFile = execFileP,
  probeOpenFds = null,
} = {}) {
  const targetPid = ownedPid != null ? String(ownedPid).trim() : ''
  if (!targetPid) {
    return {
      probed: false,
      conversationId: null,
      heldByOtherPid: false,
      allAgyPids: [],
      otherLiveConversationIds: new Set(),
      locksByPid: new Map(),
      dbsByPid: new Map(),
    }
  }

  const { argsByPid } = parseProcessTree(psText)
  const allAgyPids = []
  for (const [pid, args] of argsByPid.entries()) {
    if (isAgyRuntime(args)) allAgyPids.push(String(pid))
  }
  if (!allAgyPids.includes(targetPid)) allAgyPids.unshift(targetPid)

  const otherLiveConversationIds = new Set()
  for (const pid of allAgyPids) {
    if (pid === targetPid) continue
    const argId = agyConversationIdFromArgs(argsByPid.get(pid) || '')
    if (argId) otherLiveConversationIds.add(argId)
  }

  let lsofOut = null
  let probed = false
  if (typeof probeOpenFds === 'function') {
    try {
      const res = await probeOpenFds({ ownedPid: targetPid, allAgyPids })
      lsofOut = typeof res === 'string' ? res : res?.stdout ?? ''
      probed = true
    } catch {
      probed = false
    }
  } else if (typeof runExecFile === 'function') {
    try {
      const { stdout } = await runExecFile(
        'lsof',
        ['-w', '-a', '-p', allAgyPids.join(','), '-F', 'pfan'],
        { timeout: 3000, encoding: 'utf8' },
      )
      lsofOut = stdout
      probed = true
    } catch {
      probed = false
    }
  }

  const { locksByPid, dbsByPid } = probed
    ? parseAgyLsofOutput(lsofOut, targetPid)
    : { locksByPid: new Map(), dbsByPid: new Map() }

  for (const [pid, ids] of locksByPid.entries()) {
    if (pid === targetPid) continue
    for (const id of ids) otherLiveConversationIds.add(id)
  }
  for (const [pid, ids] of dbsByPid.entries()) {
    if (pid === targetPid) continue
    for (const id of ids) otherLiveConversationIds.add(id)
  }

  const ownedLocks = locksByPid.get(targetPid) || []
  const ownedDbs = dbsByPid.get(targetPid) || []
  const argvId = agyConversationIdFromArgs(ownedArgs || argsByPid.get(targetPid) || '')

  let candidate = null
  if (ownedLocks.length === 1) {
    candidate = ownedLocks[0]
  } else if (ownedLocks.length > 1) {
    const unshared = ownedLocks.filter(id => !otherLiveConversationIds.has(id))
    candidate = unshared.length === 1 ? unshared[0] : null
  } else if (ownedDbs.length === 1) {
    candidate = ownedDbs[0]
  } else if (argvId) {
    candidate = argvId
  }

  const heldByOtherPid = Boolean(candidate && otherLiveConversationIds.has(candidate))
  return {
    probed,
    conversationId: candidate && !heldByOtherPid ? candidate : null,
    heldByOtherPid,
    allAgyPids,
    otherLiveConversationIds,
    locksByPid,
    dbsByPid,
  }
}

function readPrefixSync(filePath, readFileSync = fs.readFileSync, maxBytes = 256 * 1024) {
  if (readFileSync !== fs.readFileSync) {
    try {
      return String(readFileSync(filePath, 'utf8') || '').slice(0, maxBytes)
    } catch {
      return ''
    }
  }
  let fd = null
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(1, fs.fstatSync(fd).size || maxBytes)))
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0)
    return buf.toString('utf8', 0, bytesRead)
  } catch {
    return ''
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

export function extractAgyOwnerEvidenceFromText(text, into = { names: new Set(), fleetIds: new Set() }) {
  const src = String(text || '')
  if (!src) return into

  for (const m of src.matchAll(/Your name:\s*\\?"([^"\\\r\n]+)\\?"/g)) {
    const name = m[1]?.trim()
    if (name && !name.startsWith('fleet:')) into.names.add(name)
  }
  for (const m of src.matchAll(/\\?"friendly_name\\?"\s*:\s*\\?"([^"\\\r\n]+)\\?"/g)) {
    const name = m[1]?.trim()
    if (name && !name.startsWith('fleet:')) into.names.add(name)
  }
  for (const m of src.matchAll(/register\(\s*name\s*=\s*\\?"([^"\\\r\n]+)\\?"\s*\)/g)) {
    const name = m[1]?.trim()
    if (name && !name.startsWith('fleet:')) into.names.add(name)
  }
  for (const m of src.matchAll(/\bFLEET_NAME=(?:'([^'\r\n]+)'|"([^"\r\n]+)"|([A-Za-z0-9_.-]+))/g)) {
    const name = (m[1] || m[2] || m[3] || '').trim()
    if (name && !name.startsWith('fleet:')) into.names.add(name)
  }
  for (const m of src.matchAll(/\b(?:Logged in|Registered)\s+(fleet:[A-Za-z0-9_-]+)/g)) {
    if (m[1]) into.fleetIds.add(m[1])
  }
  for (const m of src.matchAll(/\\?"fleet_id\\?"\s*:\s*\\?"(fleet:[A-Za-z0-9_-]+)\\?"/g)) {
    if (m[1]) into.fleetIds.add(m[1])
  }
  for (const m of src.matchAll(/\bFLEET_ID=(?:'(fleet:[A-Za-z0-9_-]+)'|"(fleet:[A-Za-z0-9_-]+)"|(fleet:[A-Za-z0-9_-]+))/g)) {
    const id = m[1] || m[2] || m[3]
    if (id) into.fleetIds.add(id)
  }
  for (const m of src.matchAll(/\[tlda-agent:([^\]\r\n]+)\]/g)) {
    const tag = (m[1] || '').trim()
    if (!tag) continue
    if (tag.startsWith('fleet:')) into.fleetIds.add(tag)
    else if (!tag.startsWith('local:')) into.names.add(tag)
  }
  return into
}

export function normalizeExpectedAgentId(agent) {
  const raw = agent?.id || agent?.fleet_id || agent?.fleetId || null
  const id = typeof raw === 'string' ? raw.trim() : ''
  return id || null
}

export function normalizeExpectedAgentName(agent) {
  const expectedId = normalizeExpectedAgentId(agent)
  for (const raw of [agent?.friendly_name, agent?.friendlyName, agent?.name, agent?.agentName]) {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (!name) continue
    if (name.startsWith('fleet:') || (expectedId && name === expectedId)) continue
    return name
  }
  return null
}

export function agyTranscriptJsonlPath(conversationId, home = os.homedir()) {
  if (!conversationId || !AGY_CONVERSATION_ID_RE.test(String(conversationId))) return null
  return path.join(home, '.gemini', 'antigravity-cli', 'brain', String(conversationId), '.system_generated', 'logs', 'transcript.jsonl')
}

export function agyConversationDbPath(conversationId, home = os.homedir()) {
  if (!conversationId || !AGY_CONVERSATION_ID_RE.test(String(conversationId))) return null
  return path.join(home, '.gemini', 'antigravity-cli', 'conversations', `${conversationId}.db`)
}

const MAX_OWNER_EVIDENCE_CACHE = 4096
const ownerEvidenceCache = new Map()
const pointerFileCache = new Map()

function readAgyConversationEvidence(
  conversationId,
  {
    home = os.homedir(),
    transcriptPathAllowed = () => true,
    readFileSync = fs.readFileSync,
  } = {},
) {
  const useCache = readFileSync === fs.readFileSync
  const cacheKey = `${home}\0${conversationId}`
  const cached = useCache ? ownerEvidenceCache.get(cacheKey) : null
  if (cached?.immutable) {
    if (!cached.sourcePath || transcriptPathAllowed(cached.sourcePath)) {
      return cached
    }
    return { names: new Set(), fleetIds: new Set(), namesList: [], fleetIdsList: [], immutable: false }
  }

  const transcriptPath = agyTranscriptJsonlPath(conversationId, home)
  const dbPath = agyConversationDbPath(conversationId, home)
  const tStat = transcriptPath ? fs.statSync(transcriptPath, { throwIfNoEntry: false }) : null
  const dStat = dbPath ? fs.statSync(dbPath, { throwIfNoEntry: false }) : null
  const tAllowed = Boolean(tStat && transcriptPathAllowed(transcriptPath))
  const dAllowed = Boolean(dStat && (!tAllowed) && transcriptPathAllowed(dbPath))
  const sig = `${tStat?.mtimeMs ?? -1}:${tStat?.size ?? -1}:${dStat?.mtimeMs ?? -1}:${dStat?.size ?? -1}:${tAllowed ? 1 : 0}:${dAllowed ? 1 : 0}`
  if (cached && cached.sig === sig) {
    return cached
  }

  const evidence = { names: new Set(), fleetIds: new Set() }
  let sourcePath = null
  if (tStat && tAllowed) {
    sourcePath = transcriptPath
    const prefix = readPrefixSync(transcriptPath, readFileSync, 256 * 1024)
    const lines = prefix.split(/\r?\n/).filter(Boolean).slice(0, 25)
    let seenFirstUser = false
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      let parsed = null
      try {
        parsed = JSON.parse(line)
      } catch {
        if (i === 0) extractAgyOwnerEvidenceFromText(line, evidence)
        continue
      }
      const isUserStep = parsed?.type === 'USER_INPUT'
        || parsed?.role === 'user'
        || parsed?.source === 'USER_EXPLICIT'
        || parsed?.step_index === 0
      const content = typeof parsed?.content === 'string' ? parsed.content : JSON.stringify(parsed)
      if (isUserStep && !seenFirstUser) {
        seenFirstUser = true
        extractAgyOwnerEvidenceFromText(content, evidence)
      } else if (
        lines.length <= 5
        || content.includes('TLDA_LOGIN_MARKER')
        || content.includes('Logged in fleet:')
        || (i <= 3 && content.includes('Your name:'))
      ) {
        extractAgyOwnerEvidenceFromText(content, evidence)
      }
    }
  }

  if (evidence.names.size === 0 && evidence.fleetIds.size === 0 && dStat && transcriptPathAllowed(dbPath)) {
    sourcePath = dbPath
    let db = null
    try {
      db = new Database(dbPath, { readonly: true })
      const rows = db.prepare('SELECT idx, step_type, status, step_payload FROM steps ORDER BY idx ASC LIMIT 25').all()
      let seenFirstUser = false
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]
        const text = Buffer.isBuffer(row?.step_payload)
          ? row.step_payload.toString('utf8')
          : String(row?.step_payload || '')
        if (!text) continue
        if ((row.step_type === 14 || row.idx === 0) && !seenFirstUser) {
          seenFirstUser = true
          extractAgyOwnerEvidenceFromText(text, evidence)
        } else if (
          rows.length <= 5
          || text.includes('TLDA_LOGIN_MARKER')
          || text.includes('Logged in fleet:')
          || (i <= 3 && text.includes('Your name:'))
        ) {
          extractAgyOwnerEvidenceFromText(text, evidence)
        }
      }
    } catch {
      // Unreadable or uninitialized sqlite file yields no owner evidence yet.
    } finally {
      if (db) db.close()
    }
  }

  const namesList = [...evidence.names]
  const fleetIdsList = [...evidence.fleetIds]
  const immutable = namesList.length > 0 || fleetIdsList.length > 0
  const record = {
    names: evidence.names,
    fleetIds: evidence.fleetIds,
    namesList,
    fleetIdsList,
    immutable,
    sourcePath,
    sig,
  }
  if (useCache) {
    if (ownerEvidenceCache.size >= MAX_OWNER_EVIDENCE_CACHE && !ownerEvidenceCache.has(cacheKey)) {
      const oldestKey = ownerEvidenceCache.keys().next().value
      if (oldestKey !== undefined) ownerEvidenceCache.delete(oldestKey)
    }
    ownerEvidenceCache.set(cacheKey, record)
  }
  return record
}

// Inspect the kickoff prompt and initial login marker recorded in an agy
// conversation's transcript.jsonl or conversations/<uuid>.db.
// Only inspects early kickoff/login records so later file reads or chat quotes
// in the session cannot be mistaken for the conversation's own seat identity.
export function inspectAgyConversationOwner(
  conversationId,
  {
    home = os.homedir(),
    agent = null,
    transcriptPathAllowed = () => true,
    readFileSync = fs.readFileSync,
  } = {},
) {
  const empty = { status: 'unclaimed', reason: null, names: [], fleetIds: [] }
  if (!conversationId || !AGY_CONVERSATION_ID_RE.test(String(conversationId))) return empty

  const evidence = readAgyConversationEvidence(String(conversationId), {
    home,
    transcriptPathAllowed,
    readFileSync,
  })
  const names = evidence.namesList
  const fleetIds = evidence.fleetIdsList
  if (names.length === 0 && fleetIds.length === 0) {
    return { status: 'unclaimed', reason: null, names, fleetIds }
  }
  if (!agent) {
    return { status: 'claimed', reason: null, names, fleetIds }
  }

  const expectedName = normalizeExpectedAgentName(agent)
  const expectedId = normalizeExpectedAgentId(agent)
  if (names.length > 0 && expectedName && !evidence.names.has(expectedName)) {
    return { status: 'mismatch', reason: 'name-mismatch', names, fleetIds }
  }
  if (fleetIds.length > 0 && expectedId && !evidence.fleetIds.has(expectedId)) {
    return { status: 'mismatch', reason: 'fleet-id-mismatch', names, fleetIds }
  }
  if ((expectedName && evidence.names.has(expectedName)) || (expectedId && evidence.fleetIds.has(expectedId))) {
    return { status: 'verified', reason: null, names, fleetIds }
  }
  return { status: 'mismatch', reason: 'claimed-by-other', names, fleetIds }
}

export function readAgyLastConversationsPointer(
  cwd,
  {
    home = os.homedir(),
    lastConversationsPath = null,
    transcriptPathAllowed = () => true,
    readFileSync = fs.readFileSync,
  } = {},
) {
  if (!cwd) return null
  const pointerPath = lastConversationsPath || path.join(home, '.gemini', 'antigravity-cli', 'cache', 'last_conversations.json')
  if (!transcriptPathAllowed(pointerPath)) return null

  let parsed = null
  let cacheEntry = null
  if (readFileSync === fs.readFileSync) {
    const st = fs.statSync(pointerPath, { throwIfNoEntry: false })
    if (!st) return null
    const sig = `${st.mtimeMs}:${st.size}`
    const existing = pointerFileCache.get(pointerPath)
    if (existing && existing.sig === sig) {
      cacheEntry = existing
      parsed = existing.parsed
    } else {
      try {
        const text = fs.readFileSync(pointerPath, 'utf8')
        parsed = JSON.parse(text)
      } catch {
        return null
      }
      cacheEntry = { sig, parsed, byCwd: new Map() }
      if (pointerFileCache.size >= 256 && !pointerFileCache.has(pointerPath)) {
        const oldestKey = pointerFileCache.keys().next().value
        if (oldestKey !== undefined) pointerFileCache.delete(oldestKey)
      }
      pointerFileCache.set(pointerPath, cacheEntry)
    }
    if (cacheEntry.byCwd.has(cwd)) return cacheEntry.byCwd.get(cwd)
  } else {
    try {
      const text = readFileSync(pointerPath, 'utf8')
      parsed = JSON.parse(text)
    } catch {
      return null
    }
  }
  if (!parsed || typeof parsed !== 'object') return null

  let realCwd = null
  try {
    realCwd = fs.realpathSync(cwd)
  } catch {
    realCwd = null
  }
  const direct = (realCwd && parsed[realCwd]) || parsed[cwd] || null
  if (typeof direct === 'string' && AGY_CONVERSATION_ID_RE.test(direct)) {
    cacheEntry?.byCwd.set(cwd, direct)
    return direct
  }

  if (realCwd) {
    for (const key of Object.keys(parsed)) {
      let resolvedKey = null
      try {
        resolvedKey = fs.realpathSync(key)
      } catch {
        continue
      }
      if (resolvedKey === realCwd) {
        const candidate = parsed[key]
        const resolved = typeof candidate === 'string' && AGY_CONVERSATION_ID_RE.test(candidate) ? candidate : null
        cacheEntry?.byCwd.set(cwd, resolved)
        return resolved
      }
    }
  }
  cacheEntry?.byCwd.set(cwd, null)
  return null
}

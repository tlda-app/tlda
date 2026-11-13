// Vendor-agnostic transcript resolution — spec section K ("Transcript binding").
//
// THE CONTRACT (one signature, every runtime builds to it):
//
//     resolveTranscript({ pid, kind, agent, launchTs }) -> absolute transcript path | null
//
// The fleet id is the anchor (carried in the agent via $FLEET_ID; the daemon's
// process scan gives us the runtime PID + kind). We resolve the *current* transcript
// for that agent two ways, in order:
//
//   1. PRIMARY  — the transcript the runtime PID holds OPEN for writing (PID -> open write-fd).
//                 Confirmed for Codex (oai spike 2026-06-15: `lsof` shows the codex PID
//                 holding rollout-*.jsonl with a write fd for the whole session) and works
//                 for Claude. This is "maintain, don't trust a stored handle" (spec J).
//   2. FALLBACK — newest transcript under the runtime's transcript dir created at/after the
//                 launch timestamp. Used only for the brief window before the file is opened,
//                 or a runtime that append-closes per write.
//
// Each runtime supplies a small ADAPTER: { label, isTranscriptPath(path), findByLaunchWindow({agent, launchTs}) }.
// Internals stay independent — add a runtime by adding an adapter, nothing else changes.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs'
import {
  agyConversationDbPath,
  agySessionIdFromPath,
   inspectAgyConversationOwner,
  isAgyOpenIdentityPath,
} from './agy-session-identity.mjs'
import { agyConversationIdForCwd } from './agy-activity.mjs'

const execFileP = promisify(execFile)
const HOME = homedir()

// ---------------------------------------------------------------------------
// Shared PRIMARY resolver: the transcript file `pid` holds open for writing.
// ---------------------------------------------------------------------------
// Parses `lsof -p <pid> -F fan`: records are grouped per fd —
//   f<fd>\n  a<access>\n  n<name>\n   (access ∈ r|w|u; we want w or u = writable)
// Returns the first writable open file whose path the adapter recognizes as a transcript.
// NB: lsof returns the CANONICAL (realpath) path — e.g. macOS /var -> /private/var.
// That's why adapters match with substring/suffix checks, not strict equality. The
// returned path is the real file (authoritative); treat it as such, don't compare it
// against a non-canonical expected path.
async function findOpenTranscriptFd(pid, isTranscriptPath, acceptTranscript = () => true) {
  if (!pid) return null
  let stdout
  try {
    ;({ stdout } = await execFileP('lsof', ['-p', String(pid), '-F', 'fan'], { timeout: 3000 }))
  } catch {
    return null // pid gone, or lsof unavailable -> let the caller fall back
  }
  let access = ''
  for (const line of stdout.split('\n')) {
    const tag = line[0]
    const val = line.slice(1)
    if (tag === 'f') access = '' // new fd record
    else if (tag === 'a') access = val
    else if (tag === 'n') {
      const writable = access.includes('w') || access.includes('u')
      if (writable && isTranscriptPath(val) && acceptTranscript(val)) return val
    }
  }
  return null
}

// Generic newest-file-after-timestamp helper for adapter fallbacks.
function newestUnder(dirs, matches, sinceMs) {
  let best = null
  let bestMtime = sinceMs ? sinceMs - 1 : -Infinity
  const walk = (dir) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (matches(p)) {
        let st
        try { st = statSync(p) } catch { continue }
        if (st.mtimeMs > bestMtime) { bestMtime = st.mtimeMs; best = p }
      }
    }
  }
  for (const d of dirs) walk(d)
  return best
}

function readFilePrefix(path, maxBytes = 128 * 1024) {
  let fd
  try {
    fd = openSync(path, 'r')
    const buf = Buffer.alloc(maxBytes)
    const n = readSync(fd, buf, 0, maxBytes, 0)
    return buf.toString('utf8', 0, n)
  } catch {
    return ''
  } finally {
    if (fd != null) {
      try { closeSync(fd) } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// Adapter: Claude Code
// ---------------------------------------------------------------------------
const claudeAdapter = {
  label: 'claude',
  // ~/.claude/projects/<cwd-hash>/<session-uuid>.jsonl  (filename IS the session id)
  isTranscriptPath(p) {
    return p.includes('/.claude/projects/') && p.endsWith('.jsonl')
  },
  findByLaunchWindow({ agent, launchTs }) {
    // Fallback only. Newest jsonl under the agent's project dir(s) after launch.
    // (The daemon's syncSessionWatchers has the richer cwd-hash logic; this is the
    // adapter-local fallback so the resolver is self-contained.)
    const root = join(HOME, '.claude', 'projects')
    return newestUnder([root], (p) => p.endsWith('.jsonl'), launchTs)
  },
}

// ---------------------------------------------------------------------------
// Adapter: OpenAI Codex CLI
// ---------------------------------------------------------------------------
// Path scheme: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl
// PRIMARY (open-fd) already works via the shared resolver + isTranscriptPath below.
// The launch-window fallback must prove ownership from the rollout contents.
// A global "newest rollout" fallback misroutes live agents whenever several
// Codex sessions start close together.
function codexRolloutBelongsToAgent(path, agent) {
  if (!agent) return false
  if (!codexRolloutIsTopLevel(path)) return false
  // The injected project guidance can exceed the generic 128 KiB prefix before
  // the first login result records the durable fleet identity.
  const text = readFilePrefix(path, 1024 * 1024)
  if (!text) return false

  const ids = [agent.id, agent.fleet_id, agent.fleetId]
    .filter(id => typeof id === 'string' && id.length > 0)
  if (ids.some(id => text.includes(id))) return true

  const name = agent.friendly_name || agent.name
  if (typeof name !== 'string' || !name) return false
  const quoted = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:register\\(name=\\\\?"${quoted}\\\\?"\\)|Your name:\\s*\\\\?"${quoted}\\\\?")`).test(text)
}

function codexRolloutIsTopLevel(path) {
  const first = readFirstJson(path)
  if (first?.type !== 'session_meta') return false
  const payload = first.payload || {}
  return payload.thread_source !== 'subagent' && !payload.source?.subagent
}

function codexRolloutHasOwnerEvidence(path) {
  const text = readFilePrefix(path, 1024 * 1024)
  return /\bRegistered fleet:[a-f0-9]+\b/.test(text) || /\bYour name:\s*\\?"/.test(text)
}

function readFirstJson(path) {
  const text = readFilePrefix(path)
  if (!text) return null
  const firstLine = text.split(/\r?\n/, 1)[0]
  if (!firstLine) return null
  try {
    return JSON.parse(firstLine)
  } catch {
    return null
  }
}

function codexRolloutMatchesLaunch(path, agent, launchTs) {
  if (!agent?.cwd || !launchTs) return false
  const first = readFirstJson(path)
  if (first?.type !== 'session_meta') return false
  const payload = first.payload || {}
  if (payload.cwd !== agent.cwd) return false
  const ts = Date.parse(payload.timestamp || first.timestamp || '')
  if (!Number.isFinite(ts)) return false
  return ts >= launchTs - 5_000 && ts <= launchTs + 60_000
}

export function resolveCodexTranscriptByKnownRollout(agent, { root = join(HOME, '.codex', 'sessions') } = {}) {
  const knownIds = []
  if (agent?.session_id) knownIds.push(agent.session_id)
  for (const sid of (agent?.session_ids || [])) {
    if (sid && !knownIds.includes(sid)) knownIds.push(sid)
  }
  if (!knownIds.length) return null
  return newestUnder([root], (p) =>
    knownIds.some(id => p.endsWith(`-${id}.jsonl`))
      && (!codexRolloutHasOwnerEvidence(p) || codexRolloutBelongsToAgent(p, agent))
  )
}

const codexAdapter = {
  label: 'codex',
  isTranscriptPath(p) {
    // CODEX_HOME varies by account and lane. The writable descriptor proves
    // the process owns this file; acceptTranscript still checks seat ownership
    // and excludes collaboration subagents before it can become a resume id.
    return p.includes('/sessions/') && /\/rollout-[^/]+\.jsonl$/.test(p)
  },
  findByLaunchWindow({ agent, launchTs }) {
    const root = join(HOME, '.codex', 'sessions')
    const knownIds = []
    if (agent?.session_id) knownIds.push(agent.session_id)
    for (const sid of (agent?.session_ids || [])) {
      if (sid && !knownIds.includes(sid)) knownIds.push(sid)
    }
    const matches = knownIds.length
      ? (p) => knownIds.some(id => p.endsWith(`-${id}.jsonl`))
          && (!codexRolloutHasOwnerEvidence(p) || codexRolloutBelongsToAgent(p, agent))
      : (p) => this.isTranscriptPath(p)
          && (codexRolloutBelongsToAgent(p, agent)
            || (!codexRolloutHasOwnerEvidence(p) && codexRolloutMatchesLaunch(p, agent, launchTs)))
    return newestUnder([root], matches, launchTs)
  },
}

// ---------------------------------------------------------------------------
// Adapter: Muse
// ---------------------------------------------------------------------------
// A live muse process holds ~/.local/share/muse/runtime/muse/sessions/<uuid>.json
// open for writing -- one per session, and the FILENAME IS THE SESSION ID, the
// same shape as Claude's. So PRIMARY resolves it off a held descriptor and the
// launch-window fallback never runs.
//
// It has to be that file rather than the transcript. Measured 2026-09-13 on
// pid 18206 (muse-bin-1.1.1-R2514.1): the process's writable fds are
// `.session.lock`, `cron.db{,-shm,-wal}`, a tracing log and this runtime json.
// `session.jsonl` -- the actual transcript -- is held open ZERO times, because
// muse append-closes it per write.
//
// Which is why matching `session.jsonl` here would be wrong rather than merely
// slower: PRIMARY could never hit, every resolution would fall to
// `findByLaunchWindow`, and that scans one shared date-partitioned root
// holding 219 transcripts with 7 written in the last ten minutes. It cannot
// tell three concurrently-live agents apart -- the same misrouting the codex
// adapter's own comment warns about.
const MUSE_RUNTIME_SESSIONS = '/.local/share/muse/runtime/muse/sessions/'

const museAdapter = {
  label: 'muse',
  isTranscriptPath(p) {
    return p.includes(MUSE_RUNTIME_SESSIONS) && p.endsWith('.json')
  },
  findByLaunchWindow({ launchTs }) {
    // Unreachable while the process is alive, since PRIMARY resolves off the
    // held fd. Kept honest rather than clever: newest runtime session json
    // after launch, which is the best a dead process can support.
    const root = join(HOME, '.local', 'share', 'muse', 'runtime', 'muse', 'sessions')
    return newestUnder([root], (p) => p.endsWith('.json'), launchTs)
  },
}

// Muse is the one runtime whose IDENTITY file and TRANSCRIPT are different
// files, so resolving one does not give you the other:
//
//   identity   runtime/muse/sessions/<uuid>.json           held open
//   transcript sessions/<yyyy>/<mm>/<dd>/<uuid>/session.jsonl   never held open
//
// Claude and codex collapse these -- the open jsonl IS the transcript and its
// filename IS the id -- which is why `resolveTranscript` has one return value
// and why muse needs this second step. Anything tailing muse activity wants
// the transcript; the adapter can only bind the identity file.
//
// The date partition is not recoverable from the uuid, so the day directories
// are scanned for it. Bounded: three levels of a few dozen entries.
//
// Returns the path when the SESSION DIRECTORY exists, whether or not
// `session.jsonl` is there yet -- a session that has not written its first
// turn still has a transcript path, and a consumer tailing it wants the name
// before the bytes. Null only when no such session directory exists.
export function museTranscriptPathForSession(sessionId, { root = join(HOME, '.local', 'share', 'muse', 'sessions') } = {}) {
  if (!sessionId) return null
  const entries = (dir) => {
    try { return readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()) } catch { return [] }
  }
  for (const year of entries(root)) {
    for (const month of entries(join(root, year.name))) {
      for (const day of entries(join(root, year.name, month.name))) {
        const dir = join(root, year.name, month.name, day.name, sessionId)
        try {
          if (statSync(dir).isDirectory()) return join(dir, 'session.jsonl')
        } catch {
          // Not this day's partition; keep scanning rather than guessing.
        }
      }
    }
  }
  return null
}

// The id is the basename, so nothing has to regex the path apart.
export function museSessionIdFromPath(p) {
  if (!p) return null
  const base = p.slice(p.lastIndexOf('/') + 1)
  return base.endsWith('.json') ? base.slice(0, -'.json'.length) : null
}

// ---------------------------------------------------------------------------
// Adapter: Antigravity CLI (agy)
// ---------------------------------------------------------------------------
// A live agy process holds `~/.gemini/antigravity-cli/presence/<uuid>.lock`
// open (`au` / `aw`) for its entire lifetime and opens
// `~/.gemini/antigravity-cli/conversations/<uuid>.db` during turns.
const agyAdapter = {
  label: 'agy',
  isTranscriptPath(p) {
    return isAgyOpenIdentityPath(p)
  },
  findByLaunchWindow({ agent, home = HOME }) {
    if (!agent?.cwd) return null
    const convId = agyConversationIdForCwd(agent.cwd, home, () => true, {
      agent,
      requireVerifiedOwner: true,
    })
    return convId ? agyConversationDbPath(convId, home) : null
  },
}

// ---------------------------------------------------------------------------
// Kind dispatch
// ---------------------------------------------------------------------------
// `kind` comes from the daemon's process classification (it already does isClaude /
// isGoose off the pane process tree — extend that to detect 'codex' from `codex` in
// the runtime argv). Default to claude for back-compat.
const ADAPTERS = {
  claude: claudeAdapter,
  codex: codexAdapter,
  muse: museAdapter,
  agy: agyAdapter,
  // goose: gooseAdapter,  // (future — goose transcripts live in sqlite, not a jsonl file; see lib/goose-activity.mjs)
}

export function adapterForKind(kind) {
  return ADAPTERS[kind] || claudeAdapter
}

// The one signature every runtime builds to.
export async function resolveTranscript({
  pid,
  kind,
  agent,
  launchTs,
  processOwnedOnly = false,
  acceptTranscript = () => true,
  findOpenTranscript = findOpenTranscriptFd,
  findFallbackTranscript = null,
}) {
  const adapter = adapterForKind(kind)
  // Codex fallback ownership checks read rollout prefixes under ~/.codex/sessions.
  // That is acceptable as a rare fallback after a live runtime PID exists, but it
  // is unbounded when called for hibernating/stale roster rows. Without a PID
  // there is no live writer to bind, so do not scan the global Codex session tree.
  if (!pid && kind === 'codex') return null
  const acceptCandidate = (candidatePath) => {
    if (!acceptTranscript(candidatePath)) return false
    if (kind === 'agy' && agent) {
      const sessionId = agySessionIdFromPath(candidatePath)
      if (!sessionId) return false
      const owner = inspectAgyConversationOwner(sessionId, { agent })
      if (owner.status === 'mismatch') return false
    }
    return true
  }
  const open = await findOpenTranscript(pid, adapter.isTranscriptPath, acceptCandidate)
  if (open) return open // PRIMARY (K.39)
  if (processOwnedOnly) return null
  const fallback = await (findFallbackTranscript || adapter.findByLaunchWindow.bind(adapter))({ agent, launchTs })
  return fallback && acceptCandidate(fallback) ? fallback : null // FALLBACK
}

export { claudeAdapter, codexAdapter, museAdapter, agyAdapter, agySessionIdFromPath, codexRolloutBelongsToAgent, codexRolloutHasOwnerEvidence, codexRolloutIsTopLevel, codexRolloutMatchesLaunch, findOpenTranscriptFd }

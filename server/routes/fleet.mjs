/**
 * fleet.mjs — Fleet HTTP routes for tlda's unified server.
 *
 * Ported from fleet/dashboard/server.mjs.
 * Mounted at / (routes are already prefixed with /api/).
 *
 * createFleetRouter(deps) — factory that returns an Express router.
 * deps: { fleetStore, broadcastEvent, broadcastState, clearEphemeralState, ... }
 */

import { Router } from 'express'
import { pendingNativeSubagentNotifications } from '../lib/native-subagent-notifications.mjs'
import { announcePageJson } from '../../shared/pagination-announce.mjs'
import fs from 'fs'
import { missingLiteralLeanReference } from '../../shared/lean-line-reference.mjs'
import { sendLeanSourcePage } from '../lib/lean-source-page.mjs'
import { readMarkdownHover, renderMarkdownHover } from '../lib/markdown-hover-preview.mjs'
import path from 'path'
import os from 'os'
import { fileURLToPath } from 'url'
import { randomUUID } from 'crypto'
import { listProjects, projectRevisionActors } from '../lib/project-store.mjs'
import { deriveBookCollections } from '../lib/book-collections.mjs'
import { bookPickerParents } from '../../shared/project-picker.mjs'
import { shadowRepoDir } from '../lib/shadow-repo.mjs'
import { messageNamesPath, readHumanMessagePath, readSharedDocumentThroughOwner } from '../lib/document-association-sources.mjs'
import { fileWindow, parseCommitReference, resolveCommitReference } from '../lib/chat-reference-lookup.mjs'
import { DEFAULT_PORT, loadServerConfig, resolveConfig } from '../../shared/config.mjs'
import { parseFilter, evalExpr, labelsForAgent } from '../../shared/fleet-labels.mjs'
import { fleetRosterCategory } from '../../shared/fleet-runtime-status.mjs'
import { resolveSpawnMachine } from '../lib/spawn-routing.mjs'
import { observeRosterChannelHealth, summarizeFleetRosterTruth } from '../lib/fleet-roster-truth.mjs'
import { readFleetRoster, filterMentionsDead, filteredFleetRosterPage, rosterTruthLabelsForAgent } from '../lib/fleet-roster-page.mjs'
import { daemonAddress, describeAgentAddress } from '../../shared/agent-move-target.mjs'
import { transferTaskLifecycle } from '../lib/task-lifecycle.mjs'
import { emitAgentDiedEvent } from '../lib/agent-died-event.mjs'
import { projectAgentActivityPage } from '../lib/activity-dashboard-projection.mjs'
import { parsePermissionMode, permissionModeKeypresses } from '../../agent-runtime/status-classifier.mjs'
import { requireRead, requireOperatorWrite } from '../lib/auth.mjs'
import { classroomPrincipal } from './classroom.mjs'
import { quietWindowState } from '../../shared/teaching-guard.mjs'

// The app's own checkout: the history a bare app commit hash resolves in.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

// Server owner — the human running this server process. Browser users
// log in via the WS 'login' message or register via 'register'.
const SERVER_OWNER_NAME = process.env.TLDA_USER || os.userInfo().username || 'user'
const SERVER_OWNER_ID = `fleet:${SERVER_OWNER_NAME}`
const SERVER_OWNER_HOST = os.hostname()

// The unquote-file route awaits a 'rechat' RPC on the sender's daemon (path
// detection + upload + markdown render check). A healthy
// rechat answers in seconds (measured ~6s end to end); with no rpcOptions the
// durable sender waits forever on a daemon that holds its socket open and never
// answers, so the route never responds and the client's hourglass never clears
// (measured 2026-09-26: an unquote POST silent past 120s, the identical POST
// fine at 5.7s once the daemon answered). Bound the RPC so a dead daemon fails
// cleanly with a 502 the client renders, instead of parking the request.
// Sized with headroom: the attempt covers one exchange, the total covers
// slow-but-working uploads; the client aborts above the total so a working
// request is never killed first (see unquoteSpan in FleetChatShape.tsx).
const RECHAT_ATTEMPT_TIMEOUT_MS = Number(process.env.TLDA_RECHAT_ATTEMPT_TIMEOUT_MS) || 60000
const RECHAT_TOTAL_DEADLINE_MS = Number(process.env.TLDA_RECHAT_TOTAL_DEADLINE_MS) || 180000
// One capture-pane attempt: below the MCP's 10s tool-call budget (see the route).
export const CAPTURE_PANE_RPC_TIMEOUT_MS = 8000
const rechatRpcOptions = () => ({
  attemptTimeoutMs: RECHAT_ATTEMPT_TIMEOUT_MS,
  totalDeadlineMs: RECHAT_TOTAL_DEADLINE_MS,
})

// All inline tmux operations were removed — they now route through the
// fleet-daemon WS RPC layer (`sendDaemonEphemeral(machineId, op, params)` injected
// from unified-server.mjs). If no daemon is connected for an agent's
// machine, the handler returns 503.

const UPLOAD_DIR = loadServerConfig().uploadDir ||
  path.join(os.homedir(), '.config', 'tlda', 'uploads')
// The single source of truth for where uploaded/copied attachments live. On Fly
// server.yaml's `uploadDir` names the persistent volume, so files survive
// redeploys. Exported so the chat-send attachment-copy path in unified-server.mjs
// writes to the SAME dir as /api/upload instead of an ephemeral container path
// that Fly wipes on every deploy.
export const RESOLVED_UPLOAD_DIR = path.resolve(UPLOAD_DIR)

// An /api/file `path`: an absolute path, or a bare upload name, which names a
// file in the upload directory. The bare form keeps the server's filesystem
// path out of anything that stores the link.
export function resolveUploadPath(value) {
  const name = String(value || '')
  return /^[^/\\]+$/.test(name) ? path.resolve(RESOLVED_UPLOAD_DIR, name) : path.resolve(name)
}

// This server's own upload links, absolute or server-relative, rewritten to
// the bare-name form. A filed copy of a shared Markdown file then carries no
// host name and no server path; /api/file resolves the name when it is served.
export function bareUploadLinks(text) {
  return String(text).replace(/(?:https?:\/\/[^\s()<>"'\]]+)?\/api\/file\?path=([^\s()<>"'&#\]]+)/g, (link, encoded) => {
    let resolved
    try { resolved = resolveUploadPath(decodeURIComponent(encoded)) } catch { return link }
    if (!resolved.startsWith(`${RESOLVED_UPLOAD_DIR}${path.sep}`)) return link
    return `/api/file?path=${encodeURIComponent(path.basename(resolved))}`
  })
}
const MY_TASK_TASK_LIMIT = 20
const MY_TASK_DELIVERY_LIMIT = 50
const pendingShareTargetUploads = new Map()
const SHARE_TARGET_TTL_MS = 5 * 60 * 1000

// Minimal multipart/form-data parser for the single-file case used by browser
// drag-and-drop. Returns { filename, contentType, content } for the first
// part that has a filename, or null if none. Body is the raw request buffer.
function extractFirstFilePart(body, boundary) {
  const dashBoundary = Buffer.from(`--${boundary}`)
  const crlfCrlf = Buffer.from('\r\n\r\n')
  let pos = body.indexOf(dashBoundary)
  while (pos !== -1) {
    const headerStart = pos + dashBoundary.length + 2 // skip \r\n after boundary
    const headerEnd = body.indexOf(crlfCrlf, headerStart)
    if (headerEnd === -1) return null
    const headers = body.slice(headerStart, headerEnd).toString('utf8')
    const cd = headers.match(/Content-Disposition:.*?filename="([^"]*)"/i)
    if (cd) {
      const ct = headers.match(/Content-Type:\s*([^\r\n]+)/i)
      const contentStart = headerEnd + crlfCrlf.length
      const nextBoundary = body.indexOf(dashBoundary, contentStart)
      if (nextBoundary === -1) return null
      // The part ends with \r\n before the next boundary marker.
      const contentEnd = nextBoundary - 2
      return {
        filename: cd[1],
        contentType: ct ? ct[1].trim() : 'application/octet-stream',
        content: body.slice(contentStart, contentEnd),
      }
    }
    // Skip to next boundary if this part had no filename.
    const next = body.indexOf(dashBoundary, headerEnd + crlfCrlf.length)
    if (next === -1) return null
    pos = next
  }
  return null
}

function parseMultipartParts(body, boundary) {
  const dashBoundary = Buffer.from(`--${boundary}`)
  const crlfCrlf = Buffer.from('\r\n\r\n')
  const parts = []
  let pos = body.indexOf(dashBoundary)
  while (pos !== -1) {
    const afterBoundary = pos + dashBoundary.length
    if (body.slice(afterBoundary, afterBoundary + 2).toString('utf8') === '--') break
    const headerStart = afterBoundary + 2
    const headerEnd = body.indexOf(crlfCrlf, headerStart)
    if (headerEnd === -1) break
    const headers = body.slice(headerStart, headerEnd).toString('utf8')
    const contentStart = headerEnd + crlfCrlf.length
    const nextBoundary = body.indexOf(dashBoundary, contentStart)
    if (nextBoundary === -1) break
    const contentEnd = Math.max(contentStart, nextBoundary - 2)
    const disposition = headers.match(/Content-Disposition:([^\r\n]+)/i)?.[1] || ''
    const name = disposition.match(/name="([^"]*)"/i)?.[1] || ''
    const filename = disposition.match(/filename="([^"]*)"/i)?.[1] || ''
    const contentType = headers.match(/Content-Type:\s*([^\r\n]+)/i)?.[1]?.trim() || ''
    parts.push({ name, filename, contentType, content: body.slice(contentStart, contentEnd) })
    pos = nextBoundary
  }
  return parts
}

// Decide-and-persist for POST /api/upload. Given the fully-buffered request body
// plus its headers, either returns an { error, status } to reject, or writes the
// file and returns { value } (the JSON body the route sends). Exported so the
// zero-byte guard is unit-testable without mounting the whole fleet router.
//
// The guard exists because a client disconnect mid-upload (or an empty Blob)
// yields an empty body; the old handler wrote a 0-byte file and answered 200
// with a valid-looking URL, which the browser then draws as a permanent broken
// image (confirmed live: 200 · image/png · content-length 0).
export function persistUpload({ body, contentType = '', xFilename = null, uploadDir }) {
  let origName = xFilename
  if (String(contentType).startsWith('multipart/form-data')) {
    const m = String(contentType).match(/boundary="?([^";]+)"?/)
    if (!m) return { error: 'multipart boundary missing', status: 400 }
    const part = extractFirstFilePart(body, m[1])
    if (!part) return { error: 'no file part in multipart body', status: 400 }
    body = part.content
    if (!origName && part.filename) origName = part.filename
  }

  // Never persist an empty upload — the bytes never arrived.
  if (!body || body.length === 0) return { error: 'empty upload — no file bytes received', status: 422 }

  let name
  if (origName) {
    name = `${Date.now()}-${origName}`
  } else {
    let ext = 'png'
    if (body[0] === 0xFF && body[1] === 0xD8) ext = 'jpg'
    else if (body[0] === 0x47 && body[1] === 0x49) ext = 'gif'
    else if (body[0] === 0x52 && body[1] === 0x49) ext = 'webp'
    else if (body[0] === 0x3C) {
      const head = body.slice(0, 256).toString('utf8')
      if (head.includes('<svg') || (head.includes('<?xml') && head.includes('svg'))) ext = 'svg'
    }
    name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
  }
  fs.mkdirSync(uploadDir, { recursive: true })
  const filePath = path.join(uploadDir, name)
  fs.writeFileSync(filePath, body)
  return { value: { name, path: filePath, url: `/api/file?path=${encodeURIComponent(filePath)}` } }
}

function rememberShareTargetMarkdown(markdown) {
  const token = randomUUID()
  pendingShareTargetUploads.set(token, {
    markdown,
    createdAt: Date.now(),
  })
  setTimeout(() => pendingShareTargetUploads.delete(token), SHARE_TARGET_TTL_MS).unref?.()
  return token
}

function formatNameCollisions(collisions = []) {
  return collisions.map(c => {
    if (c.kind === 'pseudo_label') return `${c.name} is a reserved routing label`
    if (c.kind === 'server_owner') return `${c.name} is the server owner name`
    if (c.kind === 'self_id') return `${c.name} is this agent's durable id`
    return `${c.name} collides with ${c.kind}${c.agent_id ? ` on ${c.agent_id}` : ''}`
  }).join('; ')
}

function mintFleetId() {
  return `fleet:${randomUUID().slice(0, 8)}`
}

export { collectFilterNameTokens, filterMentionsDead, filteredFleetRosterPage } from '../lib/fleet-roster-page.mjs'

// brokerHealth answers with a state name or with { broker, brokerRefusals }.
function brokerHealthFields(health) {
  return health && typeof health === 'object' ? health : { broker: health }
}

export function createFleetRouter({ fleetStore, broadcastEvent, broadcastState, clearEphemeralState, suppressEchoFor, sendDaemonEphemeral, sendDaemonDurable, resolveRpc, daemonConnections, resolveSpawnTarget, hasOpenFleetSocketForAgent = () => false, reanimateAgent, requireOperationRead, markAgentDeadAndRetire, diskHealth = () => null, brokerHealth = () => null, channelHealth = async () => null, appLane = async () => null, projectAgentForClient = agent => agent, daemonless = () => false }) {
  const router = Router()

  router.get('/api/fleet/operations/:operationId', requireOperationRead, async (req, res) => {
    const operation = await fleetStore.getTransportOperationStatus(req.params.operationId)
    if (!operation) {
      res.status(404).json({ ok: false, error: 'operation not found' })
      return
    }
    res.json({ ok: true, operation })
  })

  router.get('/api/fleet/native-subagent-notifications/:parentAgentId', async (req, res) => {
    const parentAgentId = req.params.parentAgentId
    const parent = await fleetStore.getAgent(parentAgentId)
    if (!parent || parent.dead) {
      res.status(404).json({ ok: false, error: 'parent agent not found' })
      return
    }
    try {
      const notifications = await pendingNativeSubagentNotifications(
        { fleetStore, sendDaemonEphemeral, seatFor: () => agentRouteOrHttpError(res, parent) },
        parentAgentId,
      )
      if (notifications) res.json({ ok: true, notifications })
    } catch (e) {
      res.status(e.code === 'NO_DAEMON' ? 503 : 502).json({ ok: false, error: e.message })
    }
  })

  router.get('/api/fleet/native-subagent-binding/:parentAgentId/:nativeAgentId', async (req, res) => {
    const parentAgentId = req.params.parentAgentId
    const parent = await fleetStore.getAgent(parentAgentId)
    if (!parent || parent.dead) {
      res.status(404).json({ ok: false, error: 'parent agent not found' })
      return
    }
    if (req.params.nativeAgentId === parent.session_id || req.params.nativeAgentId === parent.resume_id) {
      res.json({ ok: true, parent_agent_id: parentAgentId, native_agent_id: req.params.nativeAgentId })
      return
    }
    const seat = await agentRouteOrHttpError(res, parent)
    if (!seat) return
    // Only a daemon registers native children (its transcript ingestor binds
    // them). A parent routed to a key no daemon greets -- a cloud session --
    // has none, and that is an answer: asking its absent daemon returned 503,
    // which the MCP retries as "no answer" until its window closes, so every
    // tool call of every cloud agent, login included, was refused
    // (cloud-qual-4, 2026-11-11 03:29 UTC).
    if (daemonless(seat.daemon_key)) {
      res.status(404).json({ ok: false, error: `native child binding not found: ${seat.daemon_key} runs no daemon, so its agents have no registered native children` })
      return
    }
    try {
      const routes = await sendDaemonEphemeral(seat.daemon_key, 'native-subagent-routes', {
        parent_agent_id: parentAgentId,
        child_agent_ids: [],
      })
      let route = (routes || []).find(item => item.native_agent_id === req.params.nativeAgentId)
      if (!route && req.query.selector === 'tool-use') {
        route = await sendDaemonEphemeral(seat.daemon_key, 'native-subagent-route-for-tool-use', {
          parent_agent_id: parentAgentId,
          tool_use_id: req.params.nativeAgentId,
        })
      }
      if (!route) {
        res.status(404).json({ ok: false, error: 'native child binding not found' })
        return
      }
      const child = await fleetStore.getAgent(route.child_agent_id)
      res.json({
        ok: true,
        child_agent_id: route.child_agent_id,
        child_name: child?.friendly_name || route.child_agent_id,
        native_agent_id: route.native_agent_id,
        harness: route.harness,
      })
    } catch (e) {
      res.status(e.code === 'NO_DAEMON' ? 503 : 502).json({ ok: false, error: e.message })
    }
  })

  // Helper: route an agent op through the daemon, or 503 cleanly. The
  // op-name is whatever the daemon's rpc dispatcher expects (kebab-case
  // matches the spec: 'send-key', 'capture-pane', etc.).
  async function rpcAgent(res, agent, op, params) {
    const route = resolveRpc(op, agent)
    if (route.via === 'none') {
      res.status(route.code).json({ ok: false, error: route.error })
      return null
    }
    try {
      const result = await sendDaemonEphemeral(route.machine_id, op, params)
      return result
    } catch (e) {
      const code = e.code === 'NO_DAEMON' ? 503 : 502
      res.status(code).json({ ok: false, error: e.message })
      return null
    }
  }

  async function agentRouteOrHttpError(res, agent) {
    const seat = agent?.id ? await fleetStore.getAgentDaemonRoute(agent.id) : null
    if (!seat) {
      res.status(409).json({ error: 'agent has no daemon route' })
      return null
    }
    return seat
  }

  // --- CORS ---
  // Preserve origin-specific CORS / credentials / PNA headers already set by
  // classroomReaderCors; only fill in a wildcard fallback when absent.
  router.use((req, res, next) => {
    if (!res.getHeader('Access-Control-Allow-Origin')) {
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-filename')
    }
    if (req.method === 'OPTIONS') { res.sendStatus(204); return }
    next()
  })

  // --- GET /api/state ---
  router.get('/api/state', async (req, res) => {
    if (fleetStore) await fleetStore.updateHeartbeat(SERVER_OWNER_ID)
    const agentsPage = await fleetStore?.getAliveAgentsPage?.({ limit: 100 }) || { agents: [], nextCursor: null }
    const tasksPage = await fleetStore?.getActiveTasksPage?.({ limit: 100 }) || { tasks: [], nextCursor: null }
    res.json({
      agents: agentsPage.agents || [],
      tasks: tasksPage.tasks || [],
      counts: {
        agents: await fleetStore?.getAgentSummary?.() || null,
        tasks: await fleetStore?.getActiveTaskCount?.() ?? (tasksPage.tasks || []).length,
      },
      cursors: {
        agents: agentsPage.nextCursor || null,
        tasks: tasksPage.nextCursor || null,
      },
    })
  })

  router.get('/api/events/by-id/:id', requireRead, async (req, res) => {
    const id = Number(req.params.id)
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'event id must be a positive integer' })
    const event = await fleetStore.getEventById(id)
    if (!event) return res.status(404).json({ error: 'event not found' })
    const amendments = req.query.versions === '1' && event.type === 'chat'
      ? await fleetStore.getAmendsForEvent(event.id) : undefined
    res.json({ event, ...(amendments ? { amendments } : {}) })
  })

  router.get('/api/events/range', requireRead, async (req, res) => {
    const start = Number(req.query.start)
    const end = Number(req.query.end)
    if (!Number.isSafeInteger(start) || start <= 0 || !Number.isSafeInteger(end) || end <= 0) {
      return res.status(400).json({ error: 'start and end must be positive integers' })
    }
    const lo = Math.min(start, end)
    const hi = Math.max(start, end)
    const wantType = typeof req.query.type === 'string' && req.query.type.trim() ? req.query.type.trim() : null
    const maxScan = Math.min(hi, lo + 24)
    const events = []
    for (let currId = lo; currId <= maxScan && events.length < 10; currId += 1) {
      const ev = await fleetStore.getEventById(currId)
      if (!ev) continue
      if (wantType && ev.type !== wantType) continue
      events.push(ev)
    }
    res.json({
      events,
      start: lo,
      end: hi,
      truncated: events.length >= 10 || hi > maxScan,
    })
  })

  router.get('/api/events/:type/:id', requireRead, async (req, res) => {
    const id = Number(req.params.id)
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'event id must be a positive integer' })
    const event = await fleetStore.getEventById(id)
    if (!event || event.type !== req.params.type) return res.status(404).json({ error: 'event not found' })
    const amendments = req.query.versions === '1' && event.type === 'chat'
      ? await fleetStore.getAmendsForEvent(event.id) : undefined
    res.json({ event, ...(amendments ? { amendments } : {}) })
  })

  router.get('/api/fleet/task-preview/:taskId', requireRead, async (req, res) => {
    const taskId = String(req.params.taskId || '').trim()
    if (!taskId) return res.status(400).json({ error: 'taskId is required' })
    const task = await fleetStore.getTask(taskId)
    if (!task) return res.status(404).json({ error: 'task not found' })
    const events = await fleetStore.getEventsForTask(taskId, 50)
    const delegateEvent = (events || []).find(ev => ev.type === 'delegate')
    const latestReport = [...(events || [])].reverse().find(
      ev => ev.type === 'report' || ev.type === 'task_done' || ev.type === 'task_append'
    )
    res.json({
      task,
      brief: delegateEvent?.text || task.description || '',
      latestReport: latestReport
        ? {
            id: latestReport.id,
            type: latestReport.type,
            from: latestReport.from,
            timestamp: latestReport.timestamp,
            text: latestReport.text,
          }
        : null,
    })
  })

  // A file named in a message means what it meant to its sender: it is read
  // through the sender's own daemon, relative to the sender's working
  // directory, by the same operation shared documents are read with. A person
  // has no daemon, so a person's path is read on the machine they sent it from.
  router.get('/api/file-preview', requireRead, async (req, res) => {
    const eventId = Number(req.query.event)
    const filePath = String(req.query.path || '').trim()
    if (!Number.isSafeInteger(eventId) || eventId <= 0 || !filePath) {
      return res.status(400).json({ error: 'event (a message id) and path are required' })
    }
    if (req.query.render === 'markdown' && !/\.(md|markdown)$/i.test(filePath)) return res.status(400).json({ error: 'Markdown preview requires a Markdown file' })
    const event = await fleetStore.getEventById(eventId)
    if (!event) return res.status(404).json({ error: `message #${eventId} not found` })
    const sender = await fleetStore.getAgent(event.from)
    if (sender?.human === true && !messageNamesPath(event, filePath)) {
      return res.status(400).json({ error: `${filePath} as sent by ${event.from} in #${eventId}: message #${eventId} does not name this path, so it is not read` })
    }
    const readFromOwner = () => sender?.human === true
      ? readHumanMessagePath({ fleetStore, sendDaemonEphemeral, daemonConnections, resolveSpawnMachine, sender, machine: event.metadata?.context?.machine, path: filePath })
      : readSharedDocumentThroughOwner({ fleetStore, sendDaemonEphemeral, document: { authorId: event.from, path: filePath } })
    let read
    try {
      if (req.query.render === 'lean') {
        // This opens the full source. Keep it tied to the file named in
        // this event, including a terminal text event's original attachment.
        const cited = event.metadata?.tool === '_text' ? { ...event, text: event.metadata.arg } : event
        const attachments = event.metadata?.inline_attachments
        if (!messageNamesPath(cited, filePath) &&
            !(Array.isArray(attachments) && attachments.some(att => missingLiteralLeanReference(att)?.path === filePath))) {
          return res.status(400).type('text').send(`Message #${eventId} does not name this source file.`)
        }
        return await sendLeanSourcePage(res, filePath, req.query, async () => (await readFromOwner()).text)
      }
      read = await readFromOwner()
    } catch (error) {
      const status = error.code === 'NO_ROUTE' ? 404 : 502
      return res.status(status).json({ error: `${filePath} as sent by ${event.from} in #${eventId}: ${error.message}` })
    }
    const line = Number(req.query.line) || null
    const endLine = Number(req.query.endLine) || null
    if (req.query.render === 'markdown') {
      if (req.aborted || res.destroyed) return
      try { return res.set('Cache-Control', 'no-store').json({ html: renderMarkdownHover(read.text, filePath) }) }
      catch (error) { return res.status(error.status || 500).json({ error: error.message }) }
    }
    res.json({ path: filePath, ...fileWindow(read.text, line, endLine) })
  })

  // A version named in a message: the app's own history, or a document's
  // shadow history. Only repositories this server holds are read.
  router.get('/api/ref-commit/:ref', requireRead, async (req, res) => {
    const parsed = parseCommitReference(req.params.ref)
    if (!parsed) return res.status(400).json({ error: `${req.params.ref} is not a commit reference` })
    const projects = parsed.project ? [parsed.project] : (await listProjects()).map(project => project.name)
    const candidates = [
      ...(parsed.project ? [] : [{ dir: REPO_ROOT, repo: 'tlda' }]),
      ...projects.map(project => ({ dir: shadowRepoDir(project), repo: `${project} history`, project })),
    ]
    try {
      const found = await resolveCommitReference(parsed, candidates)
      if (!found) {
        return res.status(404).json({ error: `${req.params.ref} is in neither the app's history nor ${parsed.project ? `${parsed.project}'s` : `any of ${projects.length} documents'`} shadow history` })
      }
      res.json({ ref: req.params.ref, ...found })
    } catch (error) {
      res.status(500).json({ error: error.message })
    }
  })

  router.get('/api/search-results/:source/:id', requireRead, async (req, res) => {
    const id = Number(req.params.id)
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'search result id must be a positive integer' })
    let result = null
    if (req.params.source === 'msg') result = await fleetStore.getEventById(id)
    if (req.params.source === 'session') result = await fleetStore.getSessionEntryById(id)
    if (!result) return res.status(404).json({ error: 'search result not found' })
    const amendments = req.query.versions === '1' && req.params.source === 'msg' && result.type === 'chat'
      ? await fleetStore.getAmendsForEvent(result.id) : undefined
    res.json({ result: { ...result, source: req.params.source }, ...(amendments ? { amendments } : {}) })
  })

  // --- GET /api/human ---
  // Returns the server owner's identity. Used by MCP agents and CLI tools
  // to know who the "local human" is. Browser users log in via WS 'login'.
  router.get('/api/human', (req, res) => {
    res.json({ id: SERVER_OWNER_ID, host: SERVER_OWNER_HOST, name: SERVER_OWNER_NAME })
  })

  // --- GET /api/fleet-config ---
  // The global fleet/event-store URL this server points at (env → server.yaml
  // fleetServer → this server). The SPA fetches this from whatever server served
  // it, then connects its chat/fleet to the returned URL — so any UI (the Pages
  // site, the main app, or an agent's dev server) resolves chat to the same
  // global store while doc/shapes stay per-server. Unauthenticated: it's just a
  // public URL the client needs before it can authenticate.
  router.get('/api/fleet-config', (req, res) => {
    // The active named config decides what this instance talks to:
    //   database — fleet/chat/registry (what the SPA connects chat to)
    //   store    — shapes + doc-asset sync (per-room state)
    // `fleetServer` is kept as an alias for `database` so existing clients work.
    const serverConfig = loadServerConfig()
    res.json({
      ...resolveConfig(),
      telemetryUrl: serverConfig.telemetryUrl || null,
    })
  })

  // --- POST /api/agents/:id/mark-dead ---
  // An explicit request to retire an agent. `tlda agent dismiss` is the human
  // caller; the other two are launch paths retiring a shell whose process they
  // just terminated.
  //
  // It previously said "Called by the daemon when it detects an agent's process
  // is gone." Nothing in the daemon calls this route, and death is never
  // inferred from an absent process — an agent is marked dead only on an
  // explicit request. The old comment described the one behaviour this endpoint
  // must not have, so an audit that read comments would report a defect that is
  // not there.
  router.post('/api/agents/:id/mark-dead', async (req, res) => {
    if (!fleetStore) { res.status(503).json({ error: 'Fleet store not available' }); return }
    try {
      // Same owner as every other death: marking the row and stopping the
      // identity's processes are one operation, and this endpoint used to do
      // only the first half.
      await markAgentDeadAndRetire(req.params.id, req.body?.reason || 'http-mark-dead')
      // F4: the death emits (actor from the caller when supplied).
      await emitAgentDiedEvent({
        share: event => fleetStore.share(event),
        agentId: req.params.id,
        path: 'http-mark-dead',
        actor: req.body?.actor,
        serverOwnerId: SERVER_OWNER_ID,
      })
      clearEphemeralState?.(req.params.id)
      broadcastState(req.params.id)
      res.json({ ok: true })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  router.post('/api/agents/:id/reanimate', async (req, res) => {
    if (!fleetStore) { res.status(503).json({ error: 'Fleet store not available' }); return }
    if (!reanimateAgent) { res.status(503).json({ error: 'Reanimate is not available' }); return }
    try {
      const result = await reanimateAgent(req.params.id)
      res.json(result)
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message })
    }
  })

  router.get('/api/agents/summary', async (req, res) => {
    if (!fleetStore) { res.status(503).json({ error: 'Fleet store not available' }); return }
    try { res.json(await fleetStore.getAgentSummary?.() || { total: 0, live: 0, dead: 0, byMachine: {} }) }
    catch (e) { res.status(500).json({ error: e.message }) }
  })

  router.get('/api/agents/lookup', async (req, res) => {
    if (!fleetStore) { res.status(503).json({ error: 'Fleet store not available' }); return }
    const rawIds = Array.isArray(req.query.ids) ? req.query.ids.join(',') : (req.query.ids || '')
    const ids = [...new Set(String(rawIds).split(',').map(s => s.trim()).filter(Boolean))].slice(0, 200)
    const name = typeof req.query.name === 'string' ? req.query.name.trim() : ''
    if (name && ids.length) { res.status(400).json({ error: 'provide ids or name, not both' }); return }
    try {
      const agents = name
        ? [await fleetStore.findAgent(name)].filter(Boolean)
        : (await fleetStore.getAgentsByIds?.(ids) || [])
      res.json({ agents: agents.map(projectAgentForClient) })
    }
    catch (e) { res.status(500).json({ error: e.message }) }
  })

  // --- GET /api/agents?limit=100&cursor=<opaque> ---
  // The browser agents panel is deliberately live-only.  Historical/dead
  // agents remain available through the existing targeted lookup/search
  // operations; they must never turn connection setup into a roster dump.
  router.get('/api/agents', async (req, res) => {
    if (!fleetStore) { res.status(503).json({ error: 'Fleet store not available' }); return }
    const requested = Number.parseInt(req.query.limit, 10)
    const limit = Number.isFinite(requested) ? Math.max(1, Math.min(requested, 200)) : 100
    try {
      const stored = await fleetStore.getAliveAgentsPage({ limit, cursor: req.query.cursor || null })
      const page = {
        ...stored,
        agents: (stored.agents || []).map(projectAgentForClient),
        totals: await fleetStore.getAliveAgentCounts(),
      }
      // Cursor-paginated and, until now, silent about it. `totals.total` is the
      // whole live fleet, so the page can state its own fraction rather than
      // leaving a reader to infer one from an array length.
      page.pagination = announcePageJson({
        shown: page.agents?.length ?? 0,
        total: Number.isFinite(page.totals?.total) ? page.totals.total : null,
        noun: 'agent',
        nextCursor: page.nextCursor,
        nextCall: page.nextCursor
          ? `GET /api/agents?limit=${limit}&cursor=${encodeURIComponent(page.nextCursor)}`
          : null,
      })
      res.json(req.query.view === 'activity-dashboard' ? projectAgentActivityPage(page) : page)
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  // --- GET /api/check-name?name=foo[&exclude=fleet:abc]
  // Pre-flight collision check for fleet-spawn fresh(). Returns
  // { ok: true } or { ok: false, collisions: [...] }. The same check
  // also runs in the register and label WS handlers — this endpoint
  // lets fleet-spawn fail before launching claude.
  router.get('/api/check-name', async (req, res) => {
    if (!fleetStore) { res.status(503).json({ error: 'Fleet store not available' }); return }
    const name = req.query.name
    if (!name || typeof name !== 'string') { res.status(400).json({ error: 'missing name param' }); return }
    try {
      const collisions = await fleetStore.checkNameAvailable([name], { excludeId: req.query.exclude || null, asFriendlyName: true })
      if (name === SERVER_OWNER_NAME) collisions.push({ name, kind: 'server_owner' })
      res.json({
        ok: collisions.length === 0,
        collisions,
        ...(collisions.length ? { error: formatNameCollisions(collisions) } : {}),
      })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  // --- GET /api/tasks?limit=100&cursor=<opaque> ---
  // Automatic browser surfaces use this bounded first page plus task_delta.
  router.get('/api/tasks', async (req, res) => {
    if (!fleetStore) { res.status(503).json({ error: 'Fleet store not available' }); return }
    const requested = Number.parseInt(req.query.limit, 10)
    const limit = Number.isFinite(requested) ? Math.max(1, Math.min(requested, 200)) : 100
    try {
      const page = await fleetStore.getActiveTasksPage({ limit, cursor: req.query.cursor || null })
      const total = await fleetStore.getActiveTaskCount?.() ?? page.tasks.length
      res.json({
        ...page,
        total,
        // This endpoint already carried the whole-fleet `total` next to a partial
        // `tasks` array, which is the shape that reads as completeness. The
        // sentence names the gap the two numbers imply.
        pagination: announcePageJson({
          shown: page.tasks?.length ?? 0,
          total,
          noun: 'active task',
          nextCursor: page.nextCursor,
          nextCall: page.nextCursor
            ? `GET /api/tasks?limit=${limit}&cursor=${encodeURIComponent(page.nextCursor)}`
            : null,
        }),
      })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  // --- GET /api/my-task ---
  router.get('/api/my-task', async (req, res) => {
    const agentId = req.query.agent
    if (!agentId) { res.status(400).send('missing "agent" param'); return }
    if (fleetStore) await fleetStore.updateHeartbeat(agentId)
    const tasks = await fleetStore?.getActiveTasksByAgentLimited?.(agentId, MY_TASK_TASK_LIMIT) || []
    const taskCount = await fleetStore?.getActiveTaskCountByAgent?.(agentId) ?? tasks.length
    const task = tasks[0] || await fleetStore?.getTaskByAgent(agentId) || null
    const view = req.query.view === 'recent' ? 'recent' : 'default'
    const messages = await fleetStore?.getInboxDeliveriesLimited?.(agentId, MY_TASK_DELIVERY_LIMIT, undefined, { view }) || []
    const messageCount = await fleetStore?.getInboxDeliveryCount?.(agentId) ?? messages.length
    res.json({
      inbox_view: view,
      task,
      tasks: tasks.length ? tasks : (task ? [task] : []),
      messages,
      counts: {
        tasks: taskCount,
        messages: messageCount,
        task_limit: MY_TASK_TASK_LIMIT,
        message_limit: MY_TASK_DELIVERY_LIMIT,
        tasks_truncated: taskCount > tasks.length,
        messages_truncated: messageCount > messages.length,
      },
    })
  })

  // --- GET /api/fleet-table ---
  // Passive fleet roster for agents (replaces the old roll-call blob). Reads the
  // hydrated agent registry — the SAME source as the agents panel and the `awake`
  // pseudo-label (runtime projection from server evidence) — so it wakes no one and
  // costs a cached registry read. Returns whole-fleet totals plus a
  // DNF-filterable, capped slice of rows.
  //   ?filter=<json DNF>  scope rows (e.g. [[["awake"]]], a label, a name)
  //   ?limit=<n>          cap rows (default 50); totals are always whole-fleet
  router.get('/api/fleet-table', async (req, res) => {
    const controller = new AbortController()
    const cancelled = () => controller.abort()
    req.once('aborted', cancelled)
    res.once('close', cancelled)
    try {
      let knownProjects = []
      let projectParents = {}
      if (req.query.project || String(req.query.options) === '1') {
        knownProjects = (await listProjects()).map(project => project.name)
        projectParents = req.app.locals.projectPickerParents?.() || {}
        // Use precisely the visible picker's hierarchy, including the primary
        // book's linked items. Neither path prefixes nor agent lineage is a
        // project relationship.
        if (req.query.project) {
          const { collections } = await deriveBookCollections()
          projectParents = bookPickerParents(knownProjects, projectParents, collections)
        }
      }
      // Only real projects reach the filesystem; the query's name is the client's.
      const projectWorkers = async projects => (await Promise.all(projects
        .filter(name => knownProjects.includes(name)).map(projectRevisionActors))).flat()
      const page = await readFleetRoster(fleetStore, req.query, { projectAgent: projectAgentForClient, knownProjects, projectParents, projectWorkers, signal: controller.signal })
      await observeRosterChannelHealth(page.agents, channelHealth, { signal: controller.signal })
      if (!controller.signal.aborted) res.json(page)
    } catch (e) {
      if (!controller.signal.aborted) res.status(e.status || 500).json({ error: e.message, ...(e.code ? { code: e.code } : {}) })
    } finally {
      req.off('aborted', cancelled)
      res.off('close', cancelled)
    }
  })

  router.get('/api/fleet-roster-truth', async (req, res) => {
    try {
      if (!fleetStore) {
        res.json({ totals: { awake: 0, hibernating: 0, dead: 0, total: 0 }, panes: { fleet: 0, stale: 0, registry_without_pane: 0 }, machines: [], agents: [], shown: 0, matched: 0 })
        return
      }
      const now = Date.now()
      const limit = Math.max(1, Math.min(parseInt(req.query.limit) || 50, 500))
      const roster = (await fleetStore.getAliveAgents?.() || []).map(projectAgentForClient)
      let filterAst = null
      if (req.query.filter) {
        try { filterAst = parseFilter(req.query.filter) } catch (e) { res.status(400).json({ error: `bad filter: ${e.message}` }); return }
      }
      // Dead discovery (tail-11): same union as /api/fleet-table — the dead
      // table joins the candidate set only when the filter can match one.
      const deadRoster = (filterMentionsDead(filterAst) ? await fleetStore.getDeadAgents?.() || [] : []).map(projectAgentForClient)
      const servedRoster = [...roster, ...deadRoster]
      const page = filteredFleetRosterPage(servedRoster, {
        filterAst,
        labelsForRow: rosterTruthLabelsForAgent,
        limit,
        cursor: req.query.cursor || null,
      })
      const machineSessions = {}
      const machineIds = [...(daemonConnections?.keys?.() || [])]
      await Promise.all(machineIds.map(async machineId => {
        try {
          const result = await sendDaemonEphemeral(machineId, 'list-sessions', {})
          machineSessions[machineId] = Array.isArray(result?.sessions) ? result.sessions : []
        } catch {
          machineSessions[machineId] = []
        }
      }))
      // Read once and used twice: this response already carried the whole-fleet
      // summary beside totals that disagreed with it.
      const wholeFleet = await fleetStore.getAgentSummary?.() || null
      const summary = summarizeFleetRosterTruth({ roster: servedRoster, matched: page.rows, limit, machineSessions, now, wholeFleet })
      await observeRosterChannelHealth(summary.agents, channelHealth)
      res.json({
        ...summary,
        matched: page.matched,
        wholeFleet,
        nextCursor: page.nextCursor,
        page_limited: true,
        pagination: announcePageJson({
          shown: summary.shown,
          total: page.matched,
          noun: 'agent row',
          nextCursor: page.nextCursor,
          nextCall: page.nextCursor
            ? `GET /api/fleet-roster-truth?limit=${limit}${req.query.filter ? `&filter=${encodeURIComponent(req.query.filter)}` : ''}&cursor=${encodeURIComponent(page.nextCursor)}`
            : null,
        }),
      })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  // --- GET /api/file ---
  router.get('/api/file', (req, res, next) => {
    // Images load through the browser's existing HttpOnly classroom cookie;
    // classroom credentials do not admit callers to raw fleet records above.
    const store = req.app.locals.classroomStore
    if (store && classroomPrincipal(req, store)) return next()
    return requireRead(req, res, next)
  }, async (req, res) => {
    const filePath = req.query.path
    if (!filePath) { res.status(400).send('Missing path'); return }
    try {
      const resolved = resolveUploadPath(filePath)
      const inUploadDir = resolved === RESOLVED_UPLOAD_DIR ||
        resolved.startsWith(`${RESOLVED_UPLOAD_DIR}${path.sep}`)
      if (!inUploadDir) {
        res.status(404).send('Artifact not found')
        return
      }
      if (req.query.download === '1') {
        res.download(resolved, path.basename(resolved), { dotfiles: 'allow' })
        return
      }
      if (req.query.render === 'lean') {
        return await sendLeanSourcePage(res, resolved, req.query, () => fs.promises.readFile(resolved, 'utf8'))
      }
      if (req.query.render === 'markdown') {
        const html = await readMarkdownHover(resolved)
        if (!req.aborted && !res.destroyed) res.set('Cache-Control', 'no-store').json({ html })
        return
      }
      res.sendFile(resolved, { dotfiles: 'allow' })
    }
    catch (e) { res.status(e.status || 404).type('text').send(e.message) }
  })

  // --- POST /api/tasks/delegate ---
  router.post('/api/tasks/delegate', async (req, res) => {
    const { from: rawFrom, agent: agentQuery, description, message, success_criteria, blocked_by, task_id } = req.body || {}
    if (!agentQuery || (!description && !task_id)) { res.status(400).send('missing "agent" or "description"'); return }
    if (task_id && !message) { res.status(400).send('missing "message" for existing task delegation'); return }
    const resolvedAgent = await fleetStore?.findAgent(agentQuery)
    if (!resolvedAgent) { res.status(404).send(`Agent not found: "${agentQuery}"`); return }
    const agentId = resolvedAgent.id
    const from = rawFrom ? ((await fleetStore.findAgent(rawFrom))?.id || rawFrom) : null
    const now = new Date().toISOString()
    const existingTask = task_id ? await fleetStore?.getTask?.(task_id) : null
    if (task_id && !existingTask) { res.status(404).send(`Task not found: "${task_id}"`); return }
    if (existingTask && (existingTask.status === 'done' || existingTask.status === 'retracted')) { res.status(409).send(`Cannot delegate closed task: "${task_id}"`); return }
    // No authorization gate here. The fence against agents casually disturbing each
    // other lives in the MCP layer, which is where agents act — see the
    // authorization gate section in AGENTS.md. This route duplicated that gate, and
    // a duplicate is not defence in depth, because this is not a security boundary.
    const taskId = task_id || `${agentId.slice(0, 10)}-${Date.now().toString(36)}`
    const task = {
      id: taskId, agent: agentId, description,
      message: message || description,
      delegated_by: from || null, delegated_at: now,
      status: blocked_by?.length ? 'blocked' : 'pending',
      acknowledged: false,
      blockedBy: blocked_by || undefined,
      success_criteria: success_criteria || undefined,
    }
    if (fleetStore) {
      const metadata = {
        fromLabel: (await fleetStore.getAgent(from))?.friendly_name || from,
        toLabel: resolvedAgent.friendly_name || agentId,
        criteria: success_criteria || [],
        message: message || '',
        ...(existingTask ? { transfer: true, previous_agent: existingTask.agent } : {}),
      }
      if (existingTask) {
        await transferTaskLifecycle({
          fleetStore,
          task: existingTask,
          fromAgentId: from,
          toAgentId: agentId,
          message,
          description,
          delegatedAt: now,
          eventMetadata: metadata,
        })
      } else {
        await fleetStore.upsertTask(task)
        await fleetStore.delegate(from, agentId, taskId, description, metadata)
      }
    }
    broadcastState()
    res.json({ ok: true, task_id: taskId })
  })

  // --- POST /api/tasks/retire ---
  // Administratively close tasks nobody is going to do, recording the reason on
  // each row. The caller passes the exact ids and the reason — the server holds
  // no staleness rule of its own, so it can never decide to wipe on its own.
  // `dry_run: true` reports what would happen and changes nothing.
  router.post('/api/tasks/retire', async (req, res) => {
    if (!fleetStore) { res.status(503).json({ error: 'Fleet store not available' }); return }
    const { task_ids, reason, by, dry_run } = req.body || {}
    if (!Array.isArray(task_ids) || task_ids.length === 0) { res.status(400).json({ error: 'missing task_ids' }); return }
    // Capped low on purpose. Each retire is a synchronous SQLite write, so a
    // batch blocks the event loop for its whole duration — 500 measured at
    // ~350ms even as one transaction, which is a visible freeze on a loaded box.
    // 100 keeps a batch under ~100ms; callers page through instead.
    if (task_ids.length > 100) { res.status(400).json({ error: 'at most 100 task_ids per call — each retire is a synchronous write and a large batch blocks the event loop' }); return }
    if (!reason || typeof reason !== 'string') { res.status(400).json({ error: 'missing reason' }); return }
    const dryRun = dry_run === true
    try {
      let retired = []
      let skipped = []
      if (dryRun) {
        for (const id of task_ids) {
          const task = await fleetStore.getTask?.(id)
          if (!task) { skipped.push({ task_id: id, why: 'not found' }); continue }
          if (task.status === 'done' || task.status === 'retracted') { skipped.push({ task_id: id, why: `already ${task.status}` }); continue }
          retired.push({ task_id: id, agent: task.agent, description: task.description })
        }
      } else {
        ({ retired, skipped } = await fleetStore.retireTasks(task_ids, { reason, retiredBy: by || null }))
      }
      if (!dryRun && retired.length) broadcastState()
      res.json({ ok: true, dry_run: dryRun, reason, retired_count: retired.length, skipped_count: skipped.length, retired, skipped })
    } catch (e) { res.status(500).json({ error: e.message }) }
  })

  // Administrative inverse of a specifically identified mistaken closure.
  // Uses the existing authenticated fleet-write surface and store worker;
  // restoration never delegates or wakes the unchanged owner.
  router.post('/api/tasks/restore-closures', requireOperatorWrite, async (req, res) => {
    if (!fleetStore) { res.status(503).json({ error: 'Fleet store not available' }); return }
    const { entries, closed_by, close_reason, by, reason, dry_run } = req.body || {}
    try {
      const result = await fleetStore.restoreTaskClosures(entries, {
        closedBy: closed_by, closeReason: close_reason, actorId: by, reason, dryRun: dry_run === true,
      })
      if (!result.dry_run && result.restored.length) broadcastState()
      res.json({ ok: true, ...result, restored_count: result.restored.length, skipped_count: result.skipped.length })
    } catch (e) { res.status(400).json({ error: e.message }) }
  })

  // --- POST /api/spawn ---
  // Spawn or respawn an agent via the fleet daemon RPC.
  // Body: { model?, project?, name?, agent?, respawn? }
  // project: project name — daemon resolves to its local source directory
  // For respawn: { agent: "fleet:xxx" or "name", respawn: true }
  router.post('/api/spawn', async (req, res) => {
    const { name, model, project, cwd, agent, respawn, fresh, permissionRequest, mode, effort, iLikeToLiveDangerously } = req.body || {}
    const spawnReservedKeys = new Set([
      'name', 'model', 'project', 'cwd', 'agent', 'respawn', 'fresh', 'permissionRequest', 'mode', 'effort',
      'iLikeToLiveDangerously', 'modelOptions',
    ])
    const modelOptions = {
      ...(req.body?.modelOptions && typeof req.body.modelOptions === 'object' && !Array.isArray(req.body.modelOptions) ? req.body.modelOptions : {}),
      ...(effort ? { effort } : {}),
    }
    for (const [key, value] of Object.entries(req.body || {})) {
      if (!spawnReservedKeys.has(key) && value != null && value !== '') modelOptions[key] = value
    }
    // HTTP auth currently proves only bearer-token level, not which fleet agent or
    // human browser session made the request. Spawning is authority-sensitive, so
    // fail closed here instead of treating all HTTP callers as the server owner.
    // MCP/agent spawns use the /ws/fleet `spawn` operation, where the caller is
    // bound to the registered WebSocket identity.
    const caller = req.fleetCallerId ? await fleetStore?.getAgent?.(req.fleetCallerId) : null
    if (!caller) {
      res.status(403).json({ error: 'spawn requires authenticated caller identity; HTTP /api/spawn has no per-caller identity. Use the fleet WS spawn path.' })
      return
    }
    // For respawn, resolve agent to a target identity. Routing is by the
    // target's machine, not by the caller's current device.
    let spawnName = name
    let routeTarget = null
    if (respawn && agent) {
      const a = await fleetStore?.findAgent(agent)
      routeTarget = a || null
      spawnName = a?.id || agent
    } else if (respawn && spawnName) {
      routeTarget = await fleetStore?.findAgent(spawnName) || null
      spawnName = routeTarget?.id || spawnName
    }
    if (respawn && !routeTarget) {
      res.status(404).json({ error: `spawn target not found: ${agent || name}` })
      return
    }
    if (fresh && name) {
      const cols = await fleetStore?.checkNameAvailable?.([name], { asFriendlyName: true }) || []
      if (cols.length) {
        res.status(409).json({
          ok: false,
          code: 'spawn_name_collision',
          error: `Spawn name "${name}" is unavailable: ${formatNameCollisions(cols)}. Choose a different name, or respawn the existing agent.`,
          collisions: cols,
        })
        return
      }
    }
    try {
      const route = await resolveSpawnMachine({
        caller,
        targetAgent: routeTarget,
        fresh: !!fresh,
        respawn: !!respawn,
        refresh: false,
        fleetStore,
        daemonConnections,
      })
      const resolved = resolveSpawnTarget
        ? await resolveSpawnTarget(spawnName, !!respawn, {
            fresh: !!fresh,
            requested: { model, project },
          })
        : { name: spawnName, respawn: !!respawn }
      const result = await sendDaemonDurable(route.machine_id, 'spawn', {
        name: resolved.name || undefined,
        model: model || undefined,
        modelOptions,
        project: project || undefined,
        cwd: cwd || undefined,
        effort: effort || undefined,
        mode: mode || undefined,
        permissionRequest: permissionRequest || undefined,
        acknowledgeNoSecurity: !!iLikeToLiveDangerously,
        requester: {
          id: caller.id,
          name: caller.friendly_name || caller.name || undefined,
          human: !!caller.human,
          permissionGrant: caller.metadata?.permissionGrant || undefined,
          daemonId: caller.route_daemon_key || undefined,
        },
        spawnRoute: route.source,
        daemon_env_name: route.env_name,
        respawn: resolved.respawn,
      })
      broadcastState()
      res.json(result)
    } catch (e) {
      if (e?.reason === 'name-bounced' || e?.name === 'SpawnBounceError') {
        res.status(409).json({
          ok: false,
          code: 'spawn_name_collision',
          error: e.message,
          ...(e.payload ? { payload: e.payload } : {}),
        })
        return
      }
      res.status(502).json({ error: e.message })
    }
  })

  // --- POST /api/rename ---
  router.post('/api/rename', async (req, res) => {
    const { agent: agentQuery, name: newName } = req.body || {}
    if (!agentQuery || newName == null) { res.status(400).json({ error: 'agent and name required' }); return }
    const agent = await fleetStore?.findAgent(agentQuery)
    if (!agent) { res.status(404).json({ error: 'agent not found' }); return }
    if (newName) {
      const collisions = await fleetStore?.checkNameAvailable([newName], { excludeId: agent.id, asFriendlyName: true }) || []
      if (newName === SERVER_OWNER_NAME) collisions.push({ name: newName, kind: 'server_owner' })
      if (collisions.length) {
        res.status(400).json({ error: `Name "${newName}" unavailable: ${formatNameCollisions(collisions)}` })
        return
      }
    }
    await fleetStore?.renameAgentFriendlyName(agent.id, newName, { actorId: SERVER_OWNER_ID, reason: 'api-rename' })
    broadcastState(agent.id)
    res.json({ ok: true, agent: agent.id, name: newName || null })
  })

  // --- POST /api/label ---
  router.post('/api/label', async (req, res) => {
    const { agent: agentQuery, operation, labels, singleton } = req.body || {}
    const validValue = operation === 'replace'
      ? Array.isArray(labels)
      : (operation === 'add' || operation === 'remove')
        && (typeof labels === 'string' || Array.isArray(labels))
    if (!agentQuery || !validValue) {
      res.status(400).json({ error: 'agent, operation, and labels are required; replace requires a list' })
      return
    }
    const agent = await fleetStore?.findAgent(agentQuery)
    if (!agent) { res.status(404).json({ error: 'agent not found' }); return }
    const result = await fleetStore.mutateAgentLabels(agent.id, operation, labels, {
      actorId: SERVER_OWNER_ID,
      singleton: singleton == null ? null : !!singleton,
    })
    broadcastState(agent.id)
    res.json({ ok: true, ...result })
  })

  // A seat command is one store transaction: singleton ownership and the two
  // persisted notification slots change together. Todd invokes this route; it
  // does not reimplement either label or subscription semantics.
  router.post('/api/singleton-seat', async (req, res) => {
    const { label, agent: agentQuery, transfer = false, actor = SERVER_OWNER_ID } = req.body || {}
    if (!label || !agentQuery || typeof transfer !== 'boolean') {
      res.status(400).json({ error: 'label, agent, and boolean transfer are required' })
      return
    }
    const agent = await fleetStore?.findAgent(agentQuery)
    if (!agent) { res.status(404).json({ error: 'agent not found' }); return }
    try {
      const result = await fleetStore.assignSingletonSeat({
        label,
        agentId: agent.id,
        actorId: actor,
        transfer,
        batchPolicy: 'batch(default)',
      })
      // The seat's previous holders lose the label, so their rows change too.
      broadcastState([agent.id, ...(result.previous_holders || []).map(holder => holder.id)])
      res.json({ ok: true, ...result })
    } catch (error) {
      const conflict = /held by|already defined/.test(error?.message || '')
      res.status(conflict ? 409 : 400).json({ error: error?.message || String(error) })
    }
  })

  // --- POST /api/set-metadata ---
  // Merge key/value pairs into an agent's metadata JSON.
  router.post('/api/set-metadata', async (req, res) => {
    const { agent: agentQuery, ...fields } = req.body || {}
    if (!agentQuery) { res.status(400).json({ error: 'agent required' }); return }
    const agent = await fleetStore?.findAgent(agentQuery)
    if (!agent) { res.status(404).json({ error: 'agent not found' }); return }
    const meta = { ...(agent.metadata || {}), ...fields }
    agent.metadata = meta
    if (fleetStore) await fleetStore.upsertAgent(agent)
    broadcastState(agent.id)
    res.json({ ok: true, agent: agent.id, metadata: meta })
  })

  // --- POST /api/capture-pane ---
  // One-shot capture for terminal cards. Live-watching is the separate
  // start/stop-terminal-watch RPC pair.
  // Under the 10s an MCP tool call allows (mcp-server/fleet-tools.mjs
  // fleetFetch): a reply that has not come by then fails here, saying what the
  // server knows, instead of as the caller's bare abort.
  router.post('/api/capture-pane', async (req, res) => {
    const { agent: agentQuery, lines } = req.body || {}
    const agent = await fleetStore?.findAgent(agentQuery)
    if (!agent) { res.status(404).json({ error: 'agent not found' }); return }
    const seat = await agentRouteOrHttpError(res, agent)
    if (!seat) return
    try {
      const result = await sendDaemonEphemeral(seat.daemon_key, 'capture-pane', {
        agent_id: agent.id, lines: lines || 50,
      }, { timeoutMs: CAPTURE_PANE_RPC_TIMEOUT_MS })
      res.json(result)
    } catch (e) {
      const code = e.code === 'NO_DAEMON' ? 503 : 502
      res.status(code).json({ ok: false, error: e.message })
    }
  })

  // --- POST /api/plan-mode-toggle ---
  // Enters plan mode by reading the current mode then sending the right number
  // of Shift+Tab (BTab) presses to land on plan mode.
  // Cycle: default → accept-edits → plan → default
  // body: { agent: <id|name> }
  router.post('/api/plan-mode-toggle', async (req, res) => {
    const { agent: agentQuery } = req.body || {}
    const agent = await fleetStore?.findAgent(agentQuery)
    if (!agent) { res.status(404).json({ error: 'agent not found' }); return }
    const seat = await agentRouteOrHttpError(res, agent)
    if (!seat) return

    try {
      // Capture current mode
      const cap1 = await sendDaemonEphemeral(seat.daemon_key, 'capture-pane', { agent_id: agent.id, lines: 5 })
      const currentMode = parsePermissionMode(cap1?.pane)

      // Toggle: if in plan mode exit to default (1 BTab); otherwise enter plan mode.
      // Cycle: default → acceptEdits → plan → default
      const btabs = permissionModeKeypresses(currentMode)

      for (let i = 0; i < btabs; i++) {
        await sendDaemonEphemeral(seat.daemon_key, 'send-key', { agent_id: agent.id, key: 'BTab' })
        if (i < btabs - 1) await new Promise(r => setTimeout(r, 150))
      }

      // Confirm final mode
      if (btabs > 0) await new Promise(r => setTimeout(r, 300))
      const cap2 = await sendDaemonEphemeral(seat.daemon_key, 'capture-pane', { agent_id: agent.id, lines: 5 })
      const finalMode = parsePermissionMode(cap2?.pane)

      // Store permission mode in agent metadata so UI can show persistent badge
      await fleetStore?.updateAgentMeta(agent.id, { permission_mode: finalMode === 'default' ? null : finalMode })
      broadcastState(agent.id)

      res.json({ ok: true, mode: finalMode, was: currentMode })
    } catch (e) {
      res.status(502).json({ ok: false, error: e.message })
    }
  })

  // --- POST /api/upload ---
  // Accepts two payload shapes:
  //   1. Raw binary body with x-filename header (used by MCP screenshot
  //      uploads that go through node-fetch directly).
  //   2. multipart/form-data with a single `file` field (used by browser
  //      drag-and-drop into chat). Parsed inline — we don't pull in multer
  //      just to extract one part.
  router.post('/api/upload', (req, res) => {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true })
    const chunks = []
    // A client disconnect mid-upload (Skip's frequent frontend disconnects) must
    // never persist a truncated/empty file. Without these handlers `end` could
    // still fire with a partial buffer, and the write-below would store a 0-byte
    // file and answer 200 with a valid-looking URL — the browser then draws a
    // broken image forever. Guard the aborted/error paths so we neither write nor
    // double-respond.
    let settled = false
    const fail = (code, error) => {
      if (settled) return
      settled = true
      res.status(code).json({ error })
    }
    req.on('aborted', () => fail(400, 'upload aborted before completion'))
    req.on('error', (e) => fail(400, `upload stream error: ${e.message}`))
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      if (settled) return
      try {
        const result = persistUpload({
          body: Buffer.concat(chunks),
          contentType: req.headers['content-type'] || '',
          xFilename: req.headers['x-filename'] ? decodeURIComponent(req.headers['x-filename']) : null,
          uploadDir: UPLOAD_DIR,
        })
        if (result.error) { fail(result.status, result.error); return }
        settled = true
        res.json(result.value)
      } catch (e) { fail(500, e.message) }
    })
  })

  router.post('/api/share-target', (req, res) => {
    const chunks = []
    let settled = false
    const fail = (code, error) => {
      if (settled) return
      settled = true
      res.status(code).json({ error })
    }
    req.on('aborted', () => fail(400, 'share target upload aborted before completion'))
    req.on('error', (e) => fail(400, `share target upload stream error: ${e.message}`))
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      if (settled) return
      try {
        const body = Buffer.concat(chunks)
        const contentType = req.headers['content-type'] || ''
        if (!String(contentType).startsWith('multipart/form-data')) {
          fail(415, 'share target requires multipart/form-data')
          return
        }
        const boundary = String(contentType).match(/boundary="?([^";]+)"?/)?.[1]
        if (!boundary) {
          fail(400, 'multipart boundary missing')
          return
        }
        const parts = parseMultipartParts(body, boundary)
        const lines = []
        for (const part of parts) {
          if (!part.filename) continue
          if (!String(part.contentType).startsWith('image/')) continue
          const result = persistUpload({
            body: part.content,
            contentType: part.contentType,
            xFilename: part.filename,
            uploadDir: UPLOAD_DIR,
          })
          if (result.error) {
            fail(result.status, result.error)
            return
          }
          const { name, url } = result.value
          lines.push(`![${name}](${url})`)
        }

        const textFields = new Map()
        for (const part of parts) {
          if (part.filename || !part.name) continue
          const value = part.content.toString('utf8').trim()
          if (value) textFields.set(part.name, value)
        }
        const title = textFields.get('title')
        const text = textFields.get('text')
        const url = textFields.get('url')
        if (title) lines.push(title)
        if (text) lines.push(text)
        if (url) lines.push(url)

        if (lines.length === 0) {
          fail(422, 'share target contained no usable image or text')
          return
        }

        const shareKey = rememberShareTargetMarkdown(lines.join('\n'))
        settled = true
        res.redirect(303, `/?shareTarget=${encodeURIComponent(shareKey)}`)
      } catch (e) { fail(500, e.message) }
    })
  })

  router.get('/api/share-target/:token', (req, res) => {
    const token = String(req.params.token || '')
    const entry = pendingShareTargetUploads.get(token)
    if (!entry) {
      res.status(404).json({ error: 'shared upload not found or expired' })
      return
    }
    pendingShareTargetUploads.delete(token)
    res.json({ markdown: entry.markdown })
  })

  // --- POST /api/unquote-file ---
  // Unquote = amend the message by removing the backticks around a quoted block,
  // then re-render it as if it had never been quoted. The full interior is run
  // through the same path-detection + upload pipeline as chat() (rechat RPC →
  // processMessageText on the sender's machine), so any file paths inside it get
  // resolved + uploaded. We patch the stored event and re-broadcast so all clients
  // re-render the whole message in place.
  // Body: { eventId, quoted, agentId } — `quoted` is the interior of the block.
  router.post('/api/unquote-file', async (req, res) => {
    const { eventId, quoted: rawText, agentId } = req.body || {}
    if (!eventId || !rawText || !agentId) {
      return res.status(400).json({ error: 'eventId, quoted, and agentId required' })
    }
    const agent = await fleetStore.findAgent?.(agentId) || await fleetStore.getAgent?.(agentId)
    if (!agent) return res.status(404).json({ error: `agent not found: ${agentId}` })

    const seat = await agentRouteOrHttpError(res, agent)
    if (!seat) return

    let result
    try {
      result = await sendDaemonDurable(seat.daemon_key, 'rechat', {
        agent_id: agent.id,
        text: rawText,
      }, rechatRpcOptions())
    } catch (e) {
      const code = e.code === 'NO_DAEMON' ? 503 : 502
      return res.status(code).json({ ok: false, error: e.message })
    }

    let { resolvedMessage, inlineAttachments } = result

    // Warn the path's agent if the unquote resolved to a missing file on its machine.
    // The broken ref was masked at send time (backticked) and only surfaced when Skip
    // unquoted it — without this the agent never learns its path is dead; it just
    // renders a silent ⚠ chip in chat.
    const brokenAtts = (inlineAttachments || []).filter(a => a && a.broken)
    if (brokenAtts.length && typeof fleetStore?.chat === 'function') {
      const paths = brokenAtts.map(a => a.path).join(', ')
      await fleetStore.chat(
        SERVER_OWNER_ID,
        agentId,
        `⚠ ${SERVER_OWNER_NAME} unquoted a file path that isn't on your machine: ${paths}. Fix the reference (the file may be at a different path) and re-send — that link is rendering dead in chat.`
      )
    }
    const markdownRenderIssues = Array.isArray(result.markdownRenderIssues) ? result.markdownRenderIssues : []
    if (markdownRenderIssues.length && typeof fleetStore?.chat === 'function') {
      for (const fileIssue of markdownRenderIssues) {
        const fileLabel = fileIssue.name || path.basename(fileIssue.path || 'markdown file')
        const issues = Array.isArray(fileIssue.issues) ? fileIssue.issues : []
        await fleetStore.chat(
          SERVER_OWNER_ID,
          agentId,
          `⚠ ${SERVER_OWNER_NAME} unquoted a shared markdown file that won't render properly: ${fileLabel}. The problem is in the file, not the chat wrapper. Edit the markdown file; the shared surface should update from the file:\n${issues.map(l => `- ${l}`).join('\n')}`
        )
      }
    }

    // Patch the stored event: replace `rawText` (with or without backticks) in the text,
    // and merge new inline_attachments into the event's metadata.
    const evId = parseInt(eventId, 10)
    const event = await fleetStore.getEventById?.(evId)
    if (event && event.text) {
      // Offset new attachment indices so they don't collide with existing ones
      const existingMeta = event.metadata || {}
      const existingAtts = existingMeta.inline_attachments || []
      const offset = existingAtts.length
      if (offset > 0 && inlineAttachments?.length) {
        for (const att of inlineAttachments) att.id += offset
        resolvedMessage = resolvedMessage
          .replace(/image#(\d+)/g, (_, idx) => `image#${+idx + offset}`)
          .replace(/\{\{att:(\d+)\}\}/g, (_, idx) => `{{att:${+idx + offset}}}`)
      }

      // Splice out the backticks around the clicked block and substitute the
      // resolved (path-uploaded) text. Every substitution uses a function replacer
      // so a resolvedMessage containing `$` (Skip's LaTeX) or `{{att:N}}` is
      // inserted literally — String.replace's string form would interpret `$&`,
      // `$1`, etc. and corrupt the message.
      const sub = () => resolvedMessage
      let newText = event.text
      const inlineForm = '`' + rawText + '`'
      if (newText.includes(inlineForm)) {
        // Inline single-backtick span: `interior`
        newText = newText.replace(inlineForm, sub)
      } else {
        // Fenced block: ```[lang]\n interior \n``` — strip the whole fence.
        let fencedDone = false
        newText = newText.replace(/```[^\n]*\n([\s\S]*?)```/g, (whole, body) => {
          if (fencedDone) return whole
          if (body.replace(/\n$/, '') === rawText || body.trim() === rawText.trim()) {
            fencedDone = true
            return resolvedMessage
          }
          return whole
        })
        // Fallback: bare interior occurrence (e.g. the block markers didn't match).
        if (!fencedDone && newText.includes(rawText)) {
          newText = newText.replace(rawText, sub)
        }
      }
      if (newText !== event.text || inlineAttachments?.length) {
        const mergedAtts = [...existingAtts, ...(inlineAttachments || [])]
        const newMeta = { ...existingMeta, inline_attachments: mergedAtts,
          ...(existingMeta.tool === '_text' ? { arg: newText } : {}) }
        await fleetStore.replaceEventTextAndMetadata(evId, newText, newMeta)
        broadcastEvent('event-update', { id: evId, text: newText, inline_attachments: mergedAtts,
          ...(existingMeta.tool === '_text' ? { metadata_patch: { tool: '_text', arg: newText } } : {}) })
      }
    }

    res.json({ ok: true, resolvedMessage, inlineAttachments: inlineAttachments || [] })
  })

  router.post('/api/agents/:agent/wake', async (req, res) => {
    const agent = await fleetStore?.findAgent?.(req.params.agent)
    if (!agent || agent.human) {
      res.status(404).json({ ok: false, error: `agent not found: ${req.params.agent}` })
      return
    }
    // Wake refuses the dead, and says so. Skip, 2026-08-19 03:27 EDT: "wake
    // should fail for dead agents. W a k e. That's why there's a different
    // fucking verb."
    //
    // It already refused them — as `agent not found`, which is true of nothing
    // and names no next action. Three conditions shared one message, so a caller
    // waking a dead agent was told it did not exist and had no way to learn that
    // `reanimate` is the verb it wanted. Same rule as `checkNameAvailable`: one
    // gate, one error shape, and the message says which of the cases it is,
    // because the next action differs.
    if (agent.dead) {
      res.status(409).json({
        ok: false,
        code: 'agent_dead',
        error: `${agent.friendly_name || agent.id} is dead; wake is for living agents. Use reanimate.`,
      })
      return
    }
    const seat = await agentRouteOrHttpError(res, agent)
    if (!seat) return
    try {
      const result = await sendDaemonDurable(seat.daemon_key, 'wake', { fleet_id: agent.id })
      broadcastState(agent.id)
      res.json({ ok: true, agent_id: agent.id, result })
    } catch (e) {
      res.status(e.code === 'NO_DAEMON' ? 503 : 502).json({ ok: false, error: e.message })
    }
  })

  router.post('/api/agents/mint', async (req, res) => {
    const { name, model, project, cwd, permissionRequest, mode, effort, iLikeToLiveDangerously, modelOptions: bodyModelOptions } = req.body || {}
    if (!name) {
      res.status(400).json({ ok: false, error: 'mint requires name' })
      return
    }
    const collisions = await fleetStore?.checkNameAvailable?.([name], { asFriendlyName: true }) || []
    if (collisions.length) {
      res.status(409).json({
        ok: false,
        code: 'spawn_name_collision',
        error: `Spawn name "${name}" is unavailable: ${formatNameCollisions(collisions)}. Choose a different name, or wake the existing agent.`,
        collisions,
      })
      return
    }
    const caller = { id: 'localhost', human: true }
    const fleetId = mintFleetId()
    const modelOptions = {
      ...(bodyModelOptions && typeof bodyModelOptions === 'object' && !Array.isArray(bodyModelOptions) ? bodyModelOptions : {}),
      ...(effort ? { effort } : {}),
    }
    try {
      const route = await resolveSpawnMachine({
        caller,
        targetAgent: null,
        fresh: true,
        respawn: false,
        refresh: false,
        fleetStore,
        daemonConnections,
      })
      const result = await sendDaemonDurable(route.machine_id, 'spawn', {
        agent_id: fleetId,
        friendly_name: name,
        name,
        model: model || undefined,
        modelOptions,
        project: project || undefined,
        cwd: cwd || undefined,
        effort: effort || undefined,
        mode: mode || undefined,
        permissionRequest: permissionRequest || undefined,
        acknowledgeNoSecurity: !!iLikeToLiveDangerously,
        requester: {
          id: caller.id,
          human: true,
        },
        spawnRoute: route.source,
        daemon_env_name: route.env_name,
        fresh: true,
        respawn: false,
      })
      broadcastState()
      res.json({ ...result, agent_id: result?.agent_id || result?.fleetId || fleetId, fleet_id: result?.fleetId || result?.agent_id || fleetId })
    } catch (e) {
      res.status(e.code === 'NO_DAEMON' ? 503 : 502).json({ ok: false, fleet_id: fleetId, error: e.message })
    }
  })

  // --- POST /api/mark-event-read ---
  // Mark a single event read for a recipient. Used by terminal-card
  // dismissal so the dismissed card doesn't auto-pop again on reload.
  // Body: { event_id, agent }
  router.post('/api/mark-event-read', async (req, res) => {
    const { event_id, agent: rawAgent } = req.body || {}
    if (!event_id || !rawAgent) { res.status(400).json({ error: 'event_id and agent required' }); return }
    const agent = await fleetStore?.findAgent(rawAgent)
    const agentId = agent?.id || rawAgent
    const changed = await fleetStore?.markEventRead?.(parseInt(event_id, 10), agentId)
    if (changed) {
      broadcastEvent('read-receipt', { event_ids: [parseInt(event_id, 10)], agent: agentId })
    }
    res.json({ ok: true, changed: !!changed })
  })

  // --- POST /api/terminal-card ---
  // Voluntary terminal-card request: an agent asks Skip to look at their
  // terminal — e.g., "I'm stuck on a permission prompt" or "please paste
  // this command into my session". The browser-side fleet chat listens for
  // `terminal_card` events and pops a TerminalCard for `from`.
  //
  // The involuntary equivalent is `terminal_attention`, fired by the
  // attention scanner when the watcher detects a stuck agent without the
  // agent's involvement. They render the same UI; only the trigger differs.
  router.post('/api/terminal-card', async (req, res) => {
    const { from: rawFrom, reason } = req.body || {}
    if (!rawFrom) { res.status(400).json({ error: 'missing "from"' }); return }
    const agent = await fleetStore?.findAgent(rawFrom)
    if (!agent) { res.status(404).json({ error: `Agent not found: "${rawFrom}"` }); return }
    const route = await rpcAgent(res, agent, 'resolve-agent-route', { agent_id: agent.id })
    if (!route) return
    const label = agent.friendly_name || agent.id.slice(0, 12)
    const text = reason ? `${label}: ${reason}` : `${label}: terminal requested`
    const event = await fleetStore?.share({
      type: 'terminal_card',
      from: agent.id,
      to: SERVER_OWNER_ID,
      text,
      metadata: JSON.stringify({
        reason: reason || null,
        agentId: agent.id,
        agentLabel: label,
      }),
    })
    res.json({ ok: true, event_id: event?.id })
  })

  // --- GET /api/shared-docs ---
  router.get('/api/shared-docs', async (req, res) => {
    res.json(await fleetStore.getSharedDocs())
  })

  // --- POST /api/shared-docs ---
  router.post('/api/shared-docs', async (req, res) => {
    const { doc, path: docPath, title, agent, ephemeral } = req.body || {}
    if (!doc) { res.status(400).send('missing doc'); return }
    await fleetStore.upsertSharedDoc({ doc, path: docPath, title, agent, ephemeral })
    res.json({ ok: true })
  })

  // --- POST /api/retract ---
  router.post('/api/retract', async (req, res) => {
    const { agent: rawAgent, task_id } = req.body || {}
    if (!rawAgent) { res.status(400).send('missing agent'); return }
    const agent = (await fleetStore.findAgent(rawAgent))?.id || rawAgent
    const task = task_id ? await fleetStore?.getTask?.(task_id) : await fleetStore?.getTaskByAgent(agent)
    if (!task) { res.status(404).send('no active task'); return }
    const result = await fleetStore?.retractTask?.(task, {
      recipientExposed: hasOpenFleetSocketForAgent(task.agent),
      retractedBy: req.body?.from || null,
    }) || { task_id: task.id, mode: 'removed_task_only' }
    broadcastState()
    res.json({ ok: true, ...result })
  })

  // --- GET /api/health ---
  router.get('/api/health', async (req, res) => {
    res.json({
      ok: true,
      fleet: 'embedded',
      disk: diskHealth(),
      // Who a defect of the system itself reaches, resolved now: an empty
      // holders list means such notices are reaching nobody.
      appLane: await appLane().catch(() => null),
      store: fleetStore ? 'up' : 'down',
      // The message broker: off (not configured), connecting, up, or refusing
      // (connected, but not storing a daemon's records: brokerRefusals says
      // whose, since when and why).
      ...brokerHealthFields(brokerHealth()),
      // Live spawn targets for `delegate help` and failure messages: the
      // connected daemon keys, e.g. ["air:testing", "mini:testing"].
      machines: [...(daemonConnections?.keys?.() || [])].sort(),
      // The quiet window the time is inside now (server.yaml quietWindows), or
      // null. Clients read it before their first write.
      quietWindow: quietWindowState(),
    })
  })

  return router
}

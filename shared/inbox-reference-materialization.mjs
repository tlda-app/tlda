import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'

export const MATERIALIZATION_MAX_BYTES = 25 * 1024 * 1024
export const MATERIALIZATION_STATES = new Set(['pending', 'available', 'failed', 'skipped'])
export const PENDING_ATTACHMENT_FOOTNOTE = '* reference has not materialized on this machine yet.'

// Deterministic retention for the materialization tree (chat file attachments
// AND image attachments land here via materializeAttachmentBytes, so one
// predicate covers both). Files older than this are pruned opportunistically
// by maybePruneInboxRefs — no second cleanup system.
export const INBOX_REFS_RETENTION_MS = 30 * 24 * 3600 * 1000
export const INBOX_REFS_PRUNE_INTERVAL_MS = 24 * 3600 * 1000
const INBOX_REFS_PRUNE_MARKER = '.last-prune'

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

export function sanitizeAttachmentName(name) {
  const base = path.basename(String(name || 'attachment')).replace(/[^\w.\-]+/g, '_')
  return base && base !== '.' && base !== '..' ? base : 'attachment'
}

export function sanitizePathSegment(value) {
  const cleaned = String(value || 'unknown')
    .replace(/[^\w.\-:]+/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/^\.+$/, '_')
    .replace(/^\./, '_')
    .slice(0, 120)
  return cleaned || 'unknown'
}

// Not exported: the refs root is the running user's home directory, so it is
// only meaningful in the process that writes the file — the recipient's own
// daemon. Computing it anywhere else names a directory on the wrong machine.
function inboxRefsRoot(env = process.env) {
  return env.TLDA_INBOX_REFS_DIR || path.join(os.homedir(), '.config', 'tlda', 'inbox-refs')
}

function buildInboxRefPath({ root = inboxRefsRoot(), sourceAgent, date, eventId, name }) {
  // Older senders omit the event date during rollout. They can still deliver,
  // but machine-rpc must not replay those requests after a process restart.
  if (date && !Number.isFinite(Date.parse(date))) throw new Error('invalid attachment event timestamp')
  const day = (date ? new Date(date) : new Date()).toISOString().slice(0, 10)
  return path.join(
    root,
    sanitizePathSegment(sourceAgent),
    sanitizePathSegment(day),
    `event-${sanitizePathSegment(eventId)}`,
    sanitizeAttachmentName(name)
  )
}

export function pendingAttachmentPlaceholder(ref = {}, attachment = null) {
  const label = ref.localPath || ref.path || ref.projectPath || ref.name || ref.title || attachment?.name || attachment?.path || 'attachment'
  return `${label}*`
}

export function hasPendingAttachmentPlaceholders(metadata = {}, recipientId) {
  const attachments = metadata?.recipient_refs?.[recipientId]?.attachments
  if (!attachments || typeof attachments !== 'object') return false
  return Object.values(attachments).some(ref => ref?.state === 'pending')
}

export function pendingAttachmentPlaceholderIds(metadata = {}, recipientId) {
  const attachments = metadata?.recipient_refs?.[recipientId]?.attachments
  if (!attachments || typeof attachments !== 'object') return []
  return Object.entries(attachments)
    .filter(([, ref]) => ref?.state === 'pending')
    .map(([id]) => String(id))
}

export function markPendingAttachmentPlaceholdersRead(metadata = {}, recipientId, { now = new Date().toISOString() } = {}) {
  const ids = pendingAttachmentPlaceholderIds(metadata, recipientId)
  if (!ids.length) return metadata
  const next = ensureRecipientRefs(metadata)
  const currentRecipient = next.recipient_refs[recipientId] || {}
  const seen = new Set((currentRecipient.placeholder_seen_attachment_ids || []).map(String))
  for (const id of ids) seen.add(String(id))
  next.recipient_refs[recipientId] = {
    ...currentRecipient,
    placeholder_seen_at: currentRecipient.placeholder_seen_at || now,
    placeholder_seen_attachment_ids: Array.from(seen),
  }
  return next
}

export function ensureRecipientRefs(metadata = {}) {
  const next = { ...(metadata || {}) }
  const refs = next.recipient_refs && typeof next.recipient_refs === 'object' ? next.recipient_refs : {}
  next.recipient_refs = { ...refs }
  return next
}

export function setRecipientAttachmentState(metadata = {}, recipientId, attachmentId, record) {
  if (!recipientId) throw new Error('recipientId required')
  if (attachmentId == null) throw new Error('attachmentId required')
  const state = record?.state
  if (!MATERIALIZATION_STATES.has(state)) throw new Error(`invalid materialization state: ${state}`)
  const next = ensureRecipientRefs(metadata)
  const currentRecipient = next.recipient_refs[recipientId] || {}
  const currentAttachments = currentRecipient.attachments || {}
  next.recipient_refs[recipientId] = {
    ...currentRecipient,
    attachments: {
      ...currentAttachments,
      [String(attachmentId)]: {
        ...(currentAttachments[String(attachmentId)] || {}),
        ...record,
      },
    },
  }
  return next
}

export function initializeRecipientRefs(metadata = {}, recipientId, attachments = [], { sourceAgent = null } = {}) {
  let next = metadata
  for (const att of attachments || []) {
    if (!isMaterializableAttachment(att)) continue
    next = setRecipientAttachmentState(next, recipientId, att.id, {
      kind: 'attachment',
      state: 'pending',
      status: 'pending',
      title: att.name || null,
      name: att.name || null,
      url: att.url || null,
      localPath: null,
      projectPath: null,
      projectArtifactId: null,
      contentType: att.mimeType || null,
      hash: att.sha256 || null,
      sourceAgent,
      provenance: {
        eventId: metadata?.event_id || null,
        attachmentId: String(att.id),
        url: att.url || null,
      },
      queued_at: new Date().toISOString(),
    })
  }
  return next
}

export function isMaterializableAttachment(att) {
  return !!att && att.type === 'file' && att.id != null && !att.broken && !!att.url
}

export function recipientAttachmentRef(metadata, recipientId, attachmentId) {
  return metadata?.recipient_refs?.[recipientId]?.attachments?.[String(attachmentId)] || null
}

export function formatRecipientAttachmentRef(ref) {
  if (!ref) return ''
  if (ref.state === 'available' && (ref.localPath || ref.path || ref.projectPath || ref.projectArtifactId)) {
    return ref.localPath || ref.path || ref.projectPath || ref.projectArtifactId
  }
  if (ref.state === 'pending') return pendingAttachmentPlaceholder(ref)
  if (ref.state === 'failed') return `materialization failed${ref.error ? `: ${ref.error}` : ''}`
  if (ref.state === 'skipped') return `materialization skipped${ref.reason ? `: ${ref.reason}` : ''}`
  return ''
}

// A recipient with no daemon (a cloud machine's route) is recorded `skipped`
// with `reader_fetch: true` by the server: nothing on its machine can receive a
// materialization RPC, so its own MCP process fetches the bytes when it reads
// its inbox. Only a ref the server wrote for this reader starts the fetch: the
// server writes one for each agent it materializes for and strips any ref a
// sender supplies, so a sender cannot make another machine fetch and write. The
// fetch goes only to the fleet server's upload route, follows no redirect,
// and the bytes are verified against the sender's sha256 and size and land
// where a daemon would put them.
//
// Trust model: access follows message visibility -- whoever is shown a
// message may have its files, as with images -- and the fetch carries no
// per-reader credential. On the deployment this was built and tested on,
// /api/file is protected by tailnet trust (token gating off), the same read
// the daemon's materialization makes. The ref decides whether this reader's
// process fetches; it is not an authorization. This has been
// tested only on that ungated tailnet deployment and does not establish
// support for a gated or public one.
//
// Returns null when this ref is not a reader fetch; otherwise the written
// result or `{ error }`.
export async function readerFetchAttachment(att, ref, { serverUrl, fetcher = globalThis.fetch, eventId, eventTimestamp, sourceAgent, root } = {}) {
  if (ref?.state !== 'skipped' || ref.reader_fetch !== true) return null
  if (!/^[a-f0-9]{64}$/.test(att?.sha256 || '')) return { error: 'the attachment carries no sha256 to verify its bytes against; not fetched' }
  let target, origin
  try {
    origin = new URL(serverUrl).origin
    target = new URL(att.url, serverUrl)
  } catch {
    return { error: 'the attachment has no fetchable fleet-server URL; not fetched' }
  }
  // A differing origin is named, both sides, origin only: a sender configured
  // with another fleet-server URL is a plausible misconfiguration, and the
  // refusal should say what it saw. The rest of the URL is never echoed.
  if (target.origin !== origin) return { error: `the attachment is on ${target.origin}, not this reader's fleet server ${origin}; not fetched` }
  if (target.pathname !== '/api/file' || target.username || target.password) return { error: 'the attachment is not a fleet-server upload; not fetched' }
  // The size the sender recorded, when it is a byte count: a whole number of
  // bytes, at least 0. Anything else (text that is not a number, a negative or
  // fractional number, true) is no size at all: read
  // as NaN it passed every size comparison, so the streamed cap below never
  // tripped and an unannounced body was buffered whole.
  const recorded = att.size == null || att.size === '' || typeof att.size === 'boolean' ? NaN : Number(att.size)
  const recordedSize = Number.isSafeInteger(recorded) && recorded >= 0 ? recorded : null
  if (recordedSize != null && recordedSize > MATERIALIZATION_MAX_BYTES) return { error: `attachment exceeds max size (${recordedSize} > ${MATERIALIZATION_MAX_BYTES})` }
  // Already verified on this machine (an earlier read): no second download.
  let dest = null
  try { dest = buildInboxRefPath({ root, sourceAgent, date: eventTimestamp, eventId, name: att.name }) } catch {}
  if (dest) {
    try {
      const existing = fs.readFileSync(dest)
      if (sha256Buffer(existing) === att.sha256 && (recordedSize == null || existing.length === recordedSize)) {
        return { localPath: dest, path: dest, size: existing.length, hash: att.sha256, sha256: att.sha256, attachment_id: att.id }
      }
    } catch {}
  }
  // One deadline for the request and the body, scaled to the file: the
  // caller's ordinary 10 s request timeout would cut off a large body.
  const limit = recordedSize ?? MATERIALIZATION_MAX_BYTES
  const signal = AbortSignal.timeout(readerFetchTimeoutMs(limit))
  let res
  try {
    res = await fetcher(target.toString(), { redirect: 'error', signal })
  } catch (error) {
    // The cause code only: undici's message can carry the URL.
    return { error: `fetch from the fleet server failed: ${error.cause?.code || error.name}` }
  }
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {})
    return { error: `fetch from the fleet server failed: HTTP ${res.status}${res.status === 404 ? ' (the upload is no longer on the server)' : ''}` }
  }
  const announced = Number(res.headers?.get?.('content-length') || 0)
  if (announced > MATERIALIZATION_MAX_BYTES || (recordedSize != null && announced && announced !== recordedSize)) {
    await res.body?.cancel?.().catch(() => {})
    return { error: `attachment size mismatch before download (sender said ${recordedSize ?? 'nothing'} bytes, server announced ${announced})` }
  }
  // Streamed, and abandoned as soon as it passes the size the sender recorded
  // (or the cap), whether or not the server announced a length.
  const chunks = []
  let received = 0
  try {
    for await (const chunk of res.body || []) {
      received += chunk.length
      if (received > limit) {
        await res.body.cancel?.().catch(() => {})
        return { error: `attachment exceeds its recorded size during download (more than ${limit} bytes received)` }
      }
      chunks.push(Buffer.from(chunk))
    }
  } catch (error) {
    return { error: `download from the fleet server failed: ${error.cause?.code || error.name}` }
  }
  try {
    const bytes = Buffer.concat(chunks)
    return await materializeAttachmentBytes({ bytes, eventId, eventTimestamp, attachmentId: att.id, sourceAgent, name: att.name, expectedSha256: att.sha256, expectedSize: recordedSize, root })
  } catch (error) {
    return { error: error.message }
  }
}

// A deadline for one reader fetch: 30 s, plus a second for every 256 KiB, at
// most 5 minutes (the daemon's own materialization deadline).
export function readerFetchTimeoutMs(bytes) {
  return Math.min(300_000, 30_000 + Math.ceil(Math.max(0, Number(bytes) || 0) / (256 * 1024)) * 1000)
}

export async function materializeAttachmentBytes({ bytes, eventId, eventTimestamp, attachmentId, sourceAgent, name, expectedSha256, expectedSize, maxBytes = MATERIALIZATION_MAX_BYTES, root }) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (buf.length > maxBytes) throw new Error(`attachment exceeds max size (${buf.length} > ${maxBytes})`)
  const sha256 = sha256Buffer(buf)
  if (expectedSha256 && expectedSha256 !== sha256) throw new Error('attachment sha256 mismatch')
  const size = expectedSize == null ? buf.length : Number(expectedSize)
  if (buf.length !== size) throw new Error(`attachment size mismatch (expected ${size} bytes, received ${buf.length})`)
  const dest = buildInboxRefPath({ root, sourceAgent, date: eventTimestamp, eventId, name })
  const result = { localPath: dest, path: dest, size, hash: sha256, sha256, attachment_id: attachmentId }
  // A replay may find the rename completed before the old process died.
  // Preserve that verified file instead of rewriting it on every replay.
  try {
    const existing = fs.readFileSync(dest)
    if (existing.length === size && sha256Buffer(existing) === sha256) return result
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, buf, { mode: 0o600 })
  fs.renameSync(tmp, dest)
  const written = fs.readFileSync(dest)
  const writtenHash = sha256Buffer(written)
  if (written.length !== size || writtenHash !== sha256) {
    fs.unlinkSync(dest)
    throw new Error(`attachment readback mismatch after rename (expected ${size} bytes sha256 ${sha256}; observed ${written.length} bytes sha256 ${writtenHash})`)
  }
  return result
}

// Delete materialized files older than `olderThanMs` under the refs root.
// Returns `{ pruned, bytes }`. Best-effort per file: one unreadable file must
// not abort the rest. Empty dirs are removed on a second pass, also
// best-effort. The prune marker itself is never deleted.
export function pruneInboxRefs({
  root = inboxRefsRoot(),
  olderThanMs = INBOX_REFS_RETENTION_MS,
  now = Date.now(),
  fsImpl = fs,
  pathImpl = path,
} = {}) {
  let pruned = 0
  let bytes = 0
  const dirs = []
  const walk = (dir) => {
    let entries = []
    try {
      entries = fsImpl.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    dirs.push(dir)
    for (const entry of entries) {
      const full = pathImpl.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        if (entry.name === INBOX_REFS_PRUNE_MARKER) continue
        let stat = null
        try {
          stat = fsImpl.statSync(full)
        } catch {
          continue
        }
        if (now - stat.mtimeMs > olderThanMs) {
          try {
            fsImpl.unlinkSync(full)
            pruned += 1
            bytes += stat.size
          } catch {}
        }
      }
    }
  }
  try {
    if (!fsImpl.existsSync(root)) return { pruned: 0, bytes: 0 }
  } catch {
    return { pruned: 0, bytes: 0 }
  }
  walk(root)
  for (const dir of dirs.reverse()) {
    if (dir === root) continue
    try {
      fsImpl.rmdirSync(dir)
    } catch {}
  }
  return { pruned, bytes }
}

// Opportunistic retention: prune at most once per PRUNE_INTERVAL, gated by a
// marker file in the root. Never throws — a prune failure must never fail
// delivery, so errors resolve to `null` and callers ignore them.
// Returns the prune result, or `null` when the interval has not elapsed.
export function maybePruneInboxRefs({
  root = inboxRefsRoot(),
  olderThanMs = INBOX_REFS_RETENTION_MS,
  intervalMs = INBOX_REFS_PRUNE_INTERVAL_MS,
  now = Date.now(),
  fsImpl = fs,
  pathImpl = path,
} = {}) {
  try {
    const marker = pathImpl.join(root, INBOX_REFS_PRUNE_MARKER)
    let last = 0
    try {
      last = Number(fsImpl.readFileSync(marker, 'utf8')) || 0
    } catch {}
    if (now - last < intervalMs) return null
    const result = pruneInboxRefs({ root, olderThanMs, now, fsImpl, pathImpl })
    try {
      fsImpl.mkdirSync(root, { recursive: true })
      fsImpl.writeFileSync(marker, String(now), 'utf8')
    } catch {}
    return result
  } catch {
    return null
  }
}

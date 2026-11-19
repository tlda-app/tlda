// image-attachments.mjs — the photo slot.
//
// One typed shape plus three operations. Every tool that touches images calls
// these instead of implementing its own rail:
//
//   describe     an image attachment -> one greppable text line
//                (caption, durable identity, sha). Used by inbox, thread,
//                and search alike, so history reads the same line the
//                current read delivered pixels for.
//   materialize  an image attachment -> local bytes or an honest state
//                (pending / failed / skipped). Routes through the existing
//                per-recipient materialization tree, so this never invents a
//                store: the durable identity stays the fleet-server URL and
//                the local copy lands where file attachments already land.
//   deliver      local bytes -> the MCP `{type: image}` content block the
//                model actually sees.
//
// The attachment shape is the EXISTING `inline_attachments` entry the chat
// send path already produces (`shared/message-processing.mjs`), not a new
// schema. What makes one an *image* attachment is an image mime type, which
// `uploadAttachments` already stamps via `guessMimeType`. Producers that have
// no local file (screenshot mailbox completions) construct the same shape
// with `path: null` and a `url`.
//
// An image attachment is therefore:
//   { type: 'file', id, name, path?, url?, mimeType: 'image/...',
//     size?, sha256?, caption? }

import fs from 'fs'
import path from 'path'
import {
  MATERIALIZATION_MAX_BYTES,
  materializeAttachmentBytes,
  maybePruneInboxRefs,
  recipientAttachmentRef,
} from './inbox-reference-materialization.mjs'

// Inline delivery is bounded separately from storage: a 25MB store cap is
// fine for retention, but a 25MB base64 block inside a tool result blows the
// reader's context without asking. Above this the reader gets the describe
// line plus the local path to open deliberately.
export const IMAGE_DELIVERY_MAX_BYTES = 10 * 1024 * 1024

// Cap on hydrated images per thread() call. History defaults to describe
// lines; each delivered image is ~100KB+ of base64, so an unbounded hydrate
// re-floods exactly what lazy history exists to avoid.
export const THREAD_HYDRATE_MAX_IMAGES = 10

export function isImageAttachment(att) {
  if (!att || att.broken) return false
  return typeof att.mimeType === 'string' && att.mimeType.toLowerCase().startsWith('image/')
}

// Human label priority: authored caption first (screenshot completions set
// one), then the markdown alt text the sender wrote (`![alt](image#N)`),
// then the file name. Never empty — an unlabeled image still needs a noun.
export function imageAttachmentLabel(att, fallbackAlt) {
  const caption = typeof att?.caption === 'string' ? att.caption.trim() : ''
  if (caption) return caption
  const alt = typeof fallbackAlt === 'string' ? fallbackAlt.trim() : ''
  if (alt) return alt
  if (att?.name) return att.name
  return `attachment ${att?.id ?? '?'}`
}

function shortSha(att) {
  return att?.sha256 ? `sha256:${String(att.sha256).slice(0, 12)}` : 'sha256:unrecorded'
}

function formatBytes(n) {
  if (!Number.isFinite(n)) return null
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`
  return `${(n / (1024 * 1024)).toFixed(1)}MB`
}

// The one text line. Stable shape so historians and greps can rely on it:
//
//   [image: "Viewport after TOC click" | plot.png | 48KB | sha256:abc123def456 | https://fleet.example/api/file?path=...]
//
// Parts that are unknown are omitted, but the identity (url, else path, else
// attachment id) is always present — a describe line without an identity is
// a claim without evidence. Single line: newlines in captions are folded.
export function describeImageAttachment(att, { alt } = {}) {
  const label = String(imageAttachmentLabel(att, alt)).replace(/\s+/g, ' ')
  const parts = [label ? `"${label}"` : null, att?.name || null]
  const size = formatBytes(att?.size)
  if (size) parts.push(size)
  parts.push(shortSha(att))
  parts.push(att?.url || att?.path || `attachment ${att?.id ?? '?'}`)
  return `[image: ${parts.filter(Boolean).join(' | ')}]`
}

// Scan prose for the send path's image refs (`![alt](image#N)`) and return a
// Map of attachment id -> alt text. The alt is the sender's caption for that
// image; readers use it as the describe label fallback.
export function extractImageRefAlts(text) {
  const alts = new Map()
  if (!text) return alts
  for (const match of String(text).matchAll(/!\[([^\]\n]*)\]\(image#(\d+)\)/g)) {
    if (!alts.has(match[2]) && match[1].trim()) alts.set(match[2], match[1].trim())
  }
  return alts
}

function apiFileUrlLocalPath(url) {
  const match = String(url || '').match(/[?&]path=([^&]+)/)
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return null
  }
}

// Resolve an image attachment to bytes on THIS machine, or say why not.
// Never throws for a missing image — a missing image is a state
// (`pending` / `failed`), not an exception, because the caller is rendering
// a message whose other half (the text) must still be delivered.
//
// Returns `{ path, mimeType }` or `{ state, reason }` where state is one of
// 'pending' | 'failed' | 'skipped'.
export async function materializeImageAttachment(att, {
  readerId = null,
  metadata = null,
  eventId = null,
  eventTimestamp = null,
  sourceAgent = null,
  fetcher = globalThis.fetch,
  fsImpl = fs,
  // Test seam: override the materialization-tree root. Production callers
  // omit it and land in the shared inbox-refs dir.
  root = undefined,
} = {}) {
  const mimeType = att?.mimeType || 'image/png'
  // 1. Sender-local path carried on the attachment (same-machine reads).
  if (att?.local && att.path) {
    try {
      if (fsImpl.existsSync(att.path)) return { path: att.path, mimeType }
    } catch {}
  }
  // 2. Per-recipient materialization the daemon performed for this reader.
  // Reading another reader's ref would report their delivery decision as
  // ours (see resolveInboxMessage) — always the caller's own id.
  if (readerId != null && att?.id != null) {
    const ref = recipientAttachmentRef(metadata, readerId, att.id)
    if (ref?.state === 'available') {
      const p = ref.localPath || ref.path
      if (p) {
        try {
          if (fsImpl.existsSync(p)) return { path: p, mimeType }
        } catch {}
      }
    } else if (ref?.state === 'pending') {
      return { state: 'pending', reason: 'reference has not materialized on this machine yet' }
    } else if (ref?.state === 'failed') {
      return { state: 'failed', reason: ref.error ? `materialization failed: ${ref.error}` : 'materialization failed' }
    } else if (ref?.state === 'skipped') {
      return { state: 'skipped', reason: ref.reason ? `materialization skipped: ${ref.reason}` : 'materialization skipped' }
    }
  }
  // 3. A fleet-server file URL naming a path on this machine (local sender).
  const localPath = apiFileUrlLocalPath(att?.url)
  if (localPath) {
    try {
      if (fsImpl.existsSync(localPath)) return { path: localPath, mimeType }
    } catch {}
  }
  // 4. Fetch the durable URL and retain it in the shared materialization
  // tree — the same dir file attachments land in, with the same sha check,
  // so a later daemon materialization converges on the same path instead of
  // a second copy. Read path stays read-only w.r.t. delivery *state*: this
  // writes bytes, never recipient decisions.
  if (typeof att?.url === 'string' && /^https?:\/\//.test(att.url)) {
    try {
      const resp = await fetcher(att.url)
      if (!resp?.ok) return { state: 'failed', reason: `fetch failed: HTTP ${resp?.status}` }
      const buf = Buffer.from(await resp.arrayBuffer())
      if (buf.length > MATERIALIZATION_MAX_BYTES) {
        return { state: 'failed', reason: `image exceeds max size (${buf.length} > ${MATERIALIZATION_MAX_BYTES})` }
      }
      const written = await materializeAttachmentBytes({
        bytes: buf,
        eventId,
        eventTimestamp,
        attachmentId: att.id,
        sourceAgent,
        name: att.name || 'image',
        expectedSha256: att.sha256 || undefined,
        expectedSize: att.size,
        root,
      })
      // Retention is deterministic and shared: one predicate over the one
      // dir, opportunistically enforced here (daily marker) rather than by a
      // second system. Best-effort — a prune failure must never fail delivery.
      try {
        maybePruneInboxRefs(root === undefined ? {} : { root })
      } catch {}
      return { path: written.path, mimeType }
    } catch (e) {
      return { state: 'failed', reason: e?.message || String(e) }
    }
  }
  return { state: 'failed', reason: 'no local path or fetchable url' }
}

// Local bytes -> the MCP content block the model sees. Returns
// `{ block }` or `{ failure }`; the caller prints the failure as text next
// to the describe line so a missing image is visible, never silent.
export function imageContentBlock(absPath, mimeType = 'image/png', fsImpl = fs) {
  try {
    const stat = fsImpl.statSync(absPath)
    if (stat.size > IMAGE_DELIVERY_MAX_BYTES) {
      return { failure: `image too large for inline delivery (${formatBytes(stat.size)} > ${formatBytes(IMAGE_DELIVERY_MAX_BYTES)}) — open ${absPath}` }
    }
    return {
      block: {
        type: 'image',
        data: fsImpl.readFileSync(absPath).toString('base64'),
        mimeType: mimeType || mimeTypeForImageName(absPath),
      },
    }
  } catch (e) {
    return { failure: `${absPath}: ${e?.message || String(e)}` }
  }
}

function mimeTypeForImageName(filePath) {
  const ext = String(filePath || '').split('.').pop()?.toLowerCase() || 'png'
  const mimeMap = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
  return mimeMap[ext] || 'image/png'
}

// Substitute the send path's `![alt](image#N)` refs with describe lines.
// `describeById` maps String(attachment id) -> describe line (from
// resolveEventImages results). Refs naming no image attachment stay verbatim
// for whichever legacy pass owns them. Returns `{ text, referencedIds }`.
export function substituteImageRefs(text, attachments, describeById) {
  const referencedIds = new Set()
  if (!text) return { text, referencedIds }
  const list = Array.isArray(attachments) ? attachments : []
  const byId = describeById instanceof Map ? describeById
    : new Map((describeById || []).map(r => [String(r.att.id), r.describe]))
  const replaced = String(text).replace(/!\[([^\]\n]*)\]\(image#(\d+)\)/g, (m, alt, id) => {
    const att = list[+id] && String(list[+id]?.id ?? +id) === String(id)
      ? list[+id]
      : list.find(a => String(a?.id) === String(id))
    if (!att || !isImageAttachment(att)) return m
    const d = byId.get(String(att.id ?? +id))
    if (!d) return m
    referencedIds.add(String(att.id ?? +id))
    return d
  })
  return { text: replaced, referencedIds }
}

// One event's image attachments -> `{ results, describes, blocks, failures,
// materializedUrls }`.
//
//   results    per-attachment `{ att, describe, block?, failure? }` — the
//              linkage text surgery needs to substitute `{{att:N}}` and
//              `![alt](image#N)` tokens with the right line
//   describes  text lines, one per image (ALWAYS returned — history reads
//              these without paying for pixels)
//   blocks     MCP image blocks (only when `deliver` is true AND the bytes
//              resolved — inbox and explicit hydrate)
//   failures   text notes for images that neither resolved nor are pending
//              (pending is already footnoted by the caller; repeating it per
//              image is noise)
//   materializedUrls
//              durable URLs covered by `blocks`, so a legacy markdown-image
//              pass can skip them instead of delivering the same pixels twice
//
// `alts` is the extractImageRefAlts map for caption fallback.
export async function resolveEventImages(attachments, {
  deliver = false,
  alts = new Map(),
  readerId = null,
  metadata = null,
  eventId = null,
  eventTimestamp = null,
  sourceAgent = null,
  fetcher = globalThis.fetch,
  fsImpl = fs,
  root = undefined,
} = {}) {
  const describes = []
  const blocks = []
  const failures = []
  const results = []
  const materializedUrls = []
  const list = Array.isArray(attachments) ? attachments : []
  for (const att of list) {
    if (!isImageAttachment(att)) continue
    const describe = describeImageAttachment(att, { alt: alts.get(String(att.id)) })
    if (!deliver) {
      describes.push(describe)
      results.push({ att, describe })
      continue
    }
    const m = await materializeImageAttachment(att, { readerId, metadata, eventId, eventTimestamp, sourceAgent, fetcher, fsImpl, root })
    if (m.path) {
      if (att.url) materializedUrls.push(att.url)
      const { block, failure } = imageContentBlock(m.path, att.mimeType, fsImpl)
      if (block) {
        describes.push(describe)
        blocks.push(block)
        results.push({ att, describe, block, localPath: m.path })
      } else {
        describes.push(describe)
        failures.push(failure)
        results.push({ att, describe, failure })
      }
    } else if (m.state === 'pending') {
      describes.push(describe)
      results.push({ att, describe })
    } else {
      const noted = `${describe} (${m.reason})`
      describes.push(noted)
      failures.push(`${imageAttachmentLabel(att, alts.get(String(att.id)))}: ${m.reason}`)
      results.push({ att, describe: noted, failure: m.reason })
    }
  }
  return { results, describes, blocks, failures, materializedUrls }
}

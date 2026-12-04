import { leanSourceLocation, missingLiteralLeanReference } from '../../shared/lean-line-reference.mjs'
import { renderReviewedAction } from './reviewed-action-card.mjs'
// chat-render.mjs — Standalone chat line renderer.
//
// Extracted from chat.mjs for use in tldraw FleetChatShape
// without module-global dependencies.
//
// Usage:
//   import { renderChatLine } from './chat-render.mjs'
//   const html = renderChatLine(message, ctx)
//
// ctx = {
//   agentLabel:     (id) => string,
//   getNickClass:   (id) => string,
//   isHumanId:      (id) => boolean,
//   getAgents:      () => agents[],
//   getTasks:       () => tasks[],
//   tldaToken:      string | null,
//   renderMarkdown: (escapedHtml) => html,
//   sendTargets:    string[]   // the panel's default target labels
//   previousMessageTimestamp?: string | null
// }

import { pretty_name_parts, pretty_name_plain_text } from '../../shared/pretty_name.mjs'
import { uniqueLiveAgentForLabel } from './send-target-binding.mjs'
import { isFullyMarked } from '../../shared/terminal-system-markers.mjs'
import { terminalGlyphHtml } from './terminal-glyph.mjs'
import { DEFAULT_MINT_MODE, MODE_GLYPHS, MODE_LABELS, isEnforcedHarness } from '../../shared/agent-mode.mjs'
import { timeShort } from '../../shared/time-short.mjs'
import { isChatEventVisible } from './fleet-chat-visibility.mjs'

export { timeShort }

const BIG_CHAT_GAP_SECONDS = 1800

// The agents a message was addressed to. Group send made this a SET carried by
// ONE event: a one-recipient message is an array of length 1, and there is no
// primary recipient.
function recipientIds(m) {
  // Who it was addressed to. `recipients` also carries everyone who merely
  // heard it, so prefer the addressed list when the event has one.
  if (Array.isArray(m?.addressed_to)) return m.addressed_to.filter(Boolean)
  if (Array.isArray(m?.metadata?.addressed_to)) return m.metadata.addressed_to.filter(Boolean)
  return Array.isArray(m?.recipients) ? m.recipients.filter(Boolean) : []
}

// --- Pure helpers (copied from utils.mjs) ---

export function esc(s) {
  if (s == null) return ''
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
}

function decodeHtmlAttr(s = '') {
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function stripTags(html = '') {
  return String(html).replace(/<[^>]*>/g, '').trim()
}

function markdownApiFileLink(href) {
  const raw = decodeHtmlAttr(href)
  const baseOrigin = globalThis.location?.origin || 'https://tlda.local'
  let url
  try {
    url = new URL(raw, baseOrigin)
  } catch {
    return null
  }
  if (!/^https?:$/.test(url.protocol)) return null
  if (/^(?:https?:)?\/\//i.test(raw) && globalThis.location && url.origin !== baseOrigin) return null
  if (url.pathname !== '/api/file') return null
  const filePath = url.searchParams.get('path') || ''
  if (!/\.md$/i.test(filePath)) return null
  return { url: raw, path: filePath }
}

// A reference with a URL is a real link: right-click gives the browser's link
// menu (open in a new tab, copy the address, download) and the address is
// real. Skip, 2026-11-11 (chat#10332347): "i want them as links with fking
// working right click behavior"; 2026-10-23 (chat#9749564): references
// "chipified and then ... not usable". Left-click is unchanged: the chat's
// click handler keeps the open it always did and cancels the navigation.
// Not draggable: the chat's own pointer drag carries a reference.
function referenceTag(url) {
  return url
    ? { open: `<a href="${esc(url)}" draggable="false"`, close: '</a>' }
    : { open: '<span', close: '</span>' }
}

function chipifyMarkdownApiFileLinks(html) {
  return String(html).replace(/<a\b([^>]*)\bhref="([^"]+)"([^>]*)>([\s\S]*?)<\/a>/gi, (match, before, href, after, labelHtml) => {
    const file = markdownApiFileLink(href)
    if (!file) return match
    const label = stripTags(labelHtml) || file.path.split('/').pop() || file.path
    const tag = referenceTag(file.url)
    return `${tag.open} class="ref-chip ref-chip-doc" data-path="${esc(file.path)}" data-url="${esc(file.url)}"><span class="ref-chip-doc-icon">📄</span>${esc(label)}${tag.close}`
  })
}

// Backtick-wrapped URLs stay as <code> — they're literal text, not chips.
// (Previously this function converted them to <a> links, but that caused
// chipification of quoted URLs. Plain <code> is selectable and copyable.)
function linkifyCodeUrls(html) { return html }

function bigGapClass(m, ctx) {
  const prev = ctx?.previousMessageTimestamp
  if (!prev || !m?.timestamp) return ''
  const prevMs = new Date(prev).getTime()
  const currMs = new Date(m.timestamp).getTime()
  if (!Number.isFinite(prevMs) || !Number.isFinite(currMs)) return ''
  return (currMs - prevMs) / 1000 >= BIG_CHAT_GAP_SECONDS ? ' chat-line-gap-before' : ''
}

function recipientAttachmentProjectRef(message, idx) {
  const ref = recipientAttachmentRef(message, idx)
  if (!ref || ref.state !== 'available' || !ref.projectArtifactId || !ref.projectArtifactVersion) return null
  const project = ref.project || ref.render?.project
  if (!project) return null
  const version = String(ref.projectArtifactVersion)
  return {
    project,
    id: String(ref.projectArtifactId),
    path: ref.projectPath || null,
    version,
    shortVersion: version.slice(0, 7),
    hash: ref.projectArtifactHash || ref.hash || null,
    url: `/api/projects/${encodeURIComponent(project)}/parts/${encodeURIComponent(String(ref.projectArtifactId))}/markdown?version=${encodeURIComponent(version)}`,
  }
}

const PENDING_ATTACHMENT_FOOTNOTE = '* reference has not materialized on this machine yet.'

// `recipient_refs` is keyed by recipient. With several recipients the ref state
// is per recipient; the line shows the first recipient that has an entry for
// this attachment, which is the same entry as before for a one-recipient
// message.
function recipientAttachmentRef(message, idx) {
  for (const recipientId of recipientIds(message)) {
    const ref = message?.metadata?.recipient_refs?.[recipientId]?.attachments?.[String(idx)]
    if (ref) return ref
  }
  return null
}

function pendingAttachmentPlaceholder(ref = {}, att = null) {
  const label = ref.localPath || ref.path || ref.projectPath || ref.name || ref.title || att?.name || att?.path || 'attachment'
  return `${label}*`
}

function pendingAttachmentFootnoteHtml(renderedPending) {
  return renderedPending ? `<div class="chat-attachment-footnote">${esc(PENDING_ATTACHMENT_FOOTNOTE)}</div>` : ''
}

// Plain citations and old records open through the message owner's existing
// read route. An explicit share with uploaded bytes stays on that snapshot.
function leanSourceLink(ref, eventId, label, uploadUrl) {
  const origin = globalThis.window?.location?.origin || 'https://tlda.local'
  let url
  if (uploadUrl) {
    try { url = new URL(uploadUrl, origin) } catch { return null }
    if (url.origin !== origin || url.pathname !== '/api/file' || !url.searchParams.get('path')) return null
  } else {
    if (!Number.isSafeInteger(eventId) || eventId <= 0) return null
    url = new URL('/api/file-preview', origin)
    url.searchParams.set('path', ref.path)
    url.searchParams.set('event', String(eventId))
  }
  url.searchParams.set('render', 'lean')
  url.searchParams.set('line', String(ref.line))
  if (ref.endLine) url.searchParams.set('endLine', String(ref.endLine))
  const location = `${ref.path}:${ref.line}${ref.endLine ? '-' + ref.endLine : ''}`
  const hover = uploadUrl ? '' : ` data-file-event="${eventId}" data-file="${esc(ref.path)}" data-line="${ref.line}"${ref.endLine ? ` data-end-line="${ref.endLine}"` : ''}`
  return `<a class="chat-link${uploadUrl ? '' : ' file-line-ref'}" href="${esc(url.pathname + url.search)}#L${ref.line}" target="_blank" rel="noopener" title="${esc(location)}"${hover}>${esc(label || location)}</a>`
}

// The Markdown renderer has already excluded existing anchors and fenced code.
// Bind its generated Lean spans to this individual recorded event.
function bindLeanLineReferences(html, eventId) {
  if (!eventId || !/\.lean"/i.test(html)) return html
  return html.replace(/<span class="file-line-ref" data-file="([^"]+\.lean)" data-line="(\d+)"(?: data-end-line="(\d+)")? title="[^"]*">[^<]*<\/span>/gi,
    (span, path, line, end) => {
      const ref = leanSourceLocation(decodeHtmlAttr(path), line, end)
      return (ref && leanSourceLink(ref, eventId)) || span
    })
}

export function attachmentTokenHtml(message, inlineAttachments, idx) {
  const ref = recipientAttachmentRef(message, idx)
  const att = inlineAttachments?.[+idx]
  if (ref?.state === 'pending') {
    const label = pendingAttachmentPlaceholder(ref, att)
    return {
      html: `<span class="ref-chip ref-chip-doc ref-chip-pending" title="Reference has not materialized on this machine yet"><span class="ref-chip-doc-icon">📎</span>${esc(label)}</span>`,
      pending: true,
    }
  }
  if (att?.type === 'file') {
    const name = esc(att.label || att.name || att.path?.split('/').pop() || 'file')
    const filePath = esc(att.path || '')
    const reason = att.error || att.reason || (att.broken ? 'upload failed or file not found' : '')
    const legacy = missingLiteralLeanReference(att)
    if (legacy) {
      const html = leanSourceLink(legacy, message?._dbId)
      if (html) return { html, pending: false }
    } else if (att.line && att.url && !att.broken) {
      const location = leanSourceLocation(att.path, att.line, att.endLine)
      const html = location && leanSourceLink(location, message?._dbId, att.label, att.url)
      if (html) return { html, pending: false }
    }
    // An attachment that did not upload still renders as the path. It used to
    // render as "⚠ <path> unavailable: upload failed or file not found",
    // replacing the message.
    //
    // Skip, 2026-08-23: "THIS SHIT NEVER HAPPENS AGAIN". He was handed that
    // warning where an outline should have been, and the file was there the
    // whole time. Whatever went wrong upstream, the app must not substitute its
    // own error for what was sent -- the reader can act on a path and cannot act
    // on our failure notice. The reason stays in the title.
    if (att.broken) {
      return {
        html: `<span class="att-upload-failed" title="Not uploaded: ${esc(reason)}">${filePath || name}</span>`,
        pending: false,
      }
    }
    const fileUrl = att.url || ''
    const isImage = /\.(png|jpg|jpeg|gif|webp|svg)$/i.test(att.name || att.path || '')
    if (isImage && fileUrl) return { html: `<img class="chat-image" src="${esc(fileUrl)}" alt="${name}">`, pending: false }
    // A same-machine preserved bare path never gets uploaded — that's the
    // point, no round-trip — so it has no fileUrl to render an <img> from
    // here. It isn't broken; say so plainly instead of "unavailable".
    if (att.local) {
      return {
        html: `<span class="ref-chip ref-chip-doc" title="local file on the sender's machine: ${filePath}"><span class="ref-chip-doc-icon">${isImage ? '🖼️' : '📎'}</span>${name}</span>`,
        pending: false,
      }
    }
    const ext = (att.path || att.name || '').split('.').pop()?.toLowerCase() || ''
    const icon = ext === 'pdf' ? '📕' : ext === 'md' ? '📄' : '📎'
    const projectRef = recipientAttachmentProjectRef(message, idx)
    const url = projectRef?.url || fileUrl
    if (!url) {
      return {
        html: `<span class="att-upload-failed" title="Not uploaded: no uploaded URL">${filePath || name}</span>`,
        pending: false,
      }
    }
    const urlAttr = url ? ` data-url="${esc(url)}"` : ''
    const projectAttrs = projectRef
      ? ` data-project="${esc(projectRef.project)}" data-project-artifact-id="${esc(projectRef.id)}" data-project-version="${esc(projectRef.version)}"${projectRef.hash ? ` data-project-hash="${esc(projectRef.hash)}"` : ''}`
      : ''
    const pathAttr = ` data-path="${esc(projectRef?.path || att.path || '')}"`
    const titleAttr = projectRef ? ` title="Project version ${esc(projectRef.version)} for this message"` : ''
    return {
      html: `${referenceTag(url).open} class="ref-chip ref-chip-doc"${pathAttr}${urlAttr}${projectAttrs}${titleAttr}><span class="ref-chip-doc-icon">${icon}</span>${name}${projectVersionChipHtml(projectRef)}${referenceTag(url).close}`,
      pending: false,
    }
  }
  return { html: `<span class="ref-chip"><span class="ref-chip-doc-icon">📎</span>att:${idx}</span>`, pending: false }
}

function projectVersionChipHtml(projectRef) {
  if (!projectRef) return ''
  return `<span class="ref-chip-version" title="project version ${esc(projectRef.version)}">@${esc(projectRef.shortVersion)}</span>`
}

export function chatLineAttachmentRenderSignature(message) {
  return JSON.stringify({
    inlineAttachments: message?._inlineAttachments || null,
    attachments: message?.attachments || null,
    recipientRefs: message?.metadata?.recipient_refs || null,
  })
}

// A pending countdown's message carries a "— say "<bot> cancel" to stop" hint.
// Once the timer has fired that hint is moot, so strip it for the terminal line.
export function timerDoneLabel(s) {
  return String(s || '').replace(/\s*—\s*say\b[^]*$/i, '')
}

function durationLabel(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value <= 0) return ''
  if (value % 86400 === 0) return `${value / 86400}d`
  if (value % 3600 === 0) return `${value / 3600}h`
  if (value % 60 === 0) return `${value / 60}m`
  return `${value}s`
}

function absoluteTime(ts) {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleString([], {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  })
}

function countdownLabel(ts, now = Date.now()) {
  const remaining = Math.max(0, Math.ceil((new Date(ts).getTime() - now) / 1000))
  const mins = Math.floor(remaining / 60)
  const secs = remaining % 60
  return mins > 0 ? `${mins}:${String(secs).padStart(2, '0')}` : `${secs}s`
}

// --- Standalone att-token resolver ---
// Used by the unquote handler to render a rechat result (resolvedMessage +
// inlineAttachments) into HTML without the full chat-line wrapper — the immediate
// local feedback before the authoritative event-update broadcast re-renders the
// whole message. renderMarkdown is the same function passed via ctx to renderChatLine.
function resolveMarkdownImages(text, inlineAttachments) {
  let processed = String(text || '')
  if (inlineAttachments?.length) {
    processed = processed.replace(/!\[([^\]]*)\]\((?:image#(\d+)|\{\{att:(\d+)\}\})\)/g, (match, alt, imageIdx, legacyIdx) => {
      const idx = imageIdx ?? legacyIdx
      const att = inlineAttachments[+idx]
      if (att?.url && /\.(png|jpg|jpeg|gif|webp|svg)$/i.test(att.name || att.path || '')) {
        return `![${alt}](${att.url})`
      }
      return match
    })
  }
  return processed
}

export function resolveInlineAttachments(text, inlineAttachments, renderMarkdown, message = null) {
  const processed = resolveMarkdownImages(text, inlineAttachments)
  let html = bindLeanLineReferences(chipifyMarkdownApiFileLinks(renderMarkdown(esc(processed))), message?._dbId)
  let renderedPendingPlaceholder = false
  // Replace remaining {{att:N}} markers
  html = html.replace(/\{\{att:(\d+)\}\}/g, (_, idx) => {
    const rendered = attachmentTokenHtml(message, inlineAttachments, idx)
    renderedPendingPlaceholder ||= rendered.pending
    return rendered.html
  })
  return html + pendingAttachmentFootnoteHtml(renderedPendingPlaceholder)
}

// --- Main renderer ---

const PRETTY_GLYPH_DAY = '<svg width="10" height="10" viewBox="0 0 16 16" style="opacity:0.6;vertical-align:-1px;margin-right:2px"><circle cx="8" cy="8" r="3" stroke="currentColor" fill="none" stroke-width="1.5"/><line x1="8" y1="1" x2="8" y2="2.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><line x1="8" y1="13.5" x2="8" y2="15" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><line x1="1" y1="8" x2="2.5" y2="8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><line x1="13.5" y1="8" x2="15" y2="8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'
const PRETTY_GLYPH_DUSK = '<svg width="10" height="10" viewBox="0 0 16 16" style="opacity:0.6;vertical-align:-1px;margin-right:2px"><line x1="0.5" y1="11" x2="15.5" y2="11" stroke="currentColor" fill="none" stroke-width="1.5" stroke-linecap="round"/><path d="M1 11 a3 3 0 0 1 6 0" stroke="currentColor" fill="none" stroke-width="1.5" stroke-linecap="round"/><line x1="4" y1="6" x2="4" y2="4" stroke="currentColor" fill="none" stroke-width="1.5" stroke-linecap="round"/><line x1="1" y1="9" x2="-0.5" y2="8" stroke="currentColor" fill="none" stroke-width="1.5" stroke-linecap="round"/></svg>'
const PRETTY_GLYPH_NIGHT = '<svg width="10" height="10" viewBox="0 0 16 16" style="opacity:0.6;vertical-align:-1px;margin-right:2px"><path d="M12 3 a5.5 5.5 0 1 0 0 11 a4.3 4.3 0 0 1 0 -11 Z" stroke="currentColor" fill="none" stroke-width="1.5" stroke-linejoin="round"/></svg>'
const PRETTY_GLYPH_ZOMBIE = '<svg width="10" height="10" viewBox="0 0 16 16" style="opacity:0.6;vertical-align:-1px;margin-right:2px"><path d="M3.5 7.6 a4.5 4.5 0 0 1 9 0 v1.6 a1.5 1.5 0 0 1 -1.5 1.5 v1.3 h-1 v-1.3 h-1 v1.3 h-1 v-1.3 h-1 v1.3 h-1 v-1.3 a1.5 1.5 0 0 1 -1.5 -1.5 Z" stroke="currentColor" fill="none" stroke-width="1.2" stroke-linejoin="round"/><circle cx="6" cy="7.4" r="1.05" fill="currentColor"/><circle cx="10" cy="7.4" r="1.05" fill="currentColor"/></svg>'

function glyphHtml(part) {
  const id = typeof part === 'string' ? part : part?.id
  if (id === 'day') return PRETTY_GLYPH_DAY
  if (id === 'dusk') return PRETTY_GLYPH_DUSK
  if (id === 'night') return PRETTY_GLYPH_NIGHT
  if (id === 'zombie') return PRETTY_GLYPH_ZOMBIE
  const plainGlyph = typeof part === 'string' ? '' : (part?.glyph || '')
  return plainGlyph ? `<span class="pretty-glyph">${esc(plainGlyph)}</span>` : ''
}

function leadingPrettyGlyphHtml(agentId, getAgents) {
  if (!getAgents) return ''
  const agents = getAgents()
  const a = agents?.find(x => x.id === agentId)
  const part = pretty_name_parts(a?.pretty_name ?? a?.friendly_name).find(p => typeof p !== 'string')
  return part ? glyphHtml(part) : ''
}

// Interaction-mode glyph on an agent's name in chat. Placed beside
// leadingPrettyGlyphHtml above,
// which is the existing precedent for a leading glyph on a chat nick, so this
// adds no new layout.
//
// The mode comes from the SERVER row (metadata.interactionMode), which is the
// only mode the frontend can see.
//
// NO PENDING MARKER, and this is a correction to my own design note rather than
// an omission. The note said the control would show the file's mode with a
// pending marker when the row and the file disagree. The frontend cannot see
// the file, and nothing reports the daemon's applied revision back to the
// server, so a pending marker would be computed from data that does not exist.
// Showing one anyway would be a fallback presented as a fact. The hole is where
// the applied-revision comparison goes once the daemon reports it.
function interactionModeGlyphHtml(agentId, getAgents) {
  if (!getAgents) return ''
  const agents = getAgents()
  const agent = agents?.find(x => x.id === agentId)
  if (!agent || agent.human || !isEnforcedHarness(agent.metadata?.kind)) return ''
  // An agent nobody has switched has no server row; its launch wrote the mint
  // default into the mode file the hook enforces, so that is its mode.
  const mode = agent.metadata?.interactionMode?.mode || DEFAULT_MINT_MODE
  const glyph = MODE_GLYPHS[mode]
  if (!glyph) return ''
  return `<span class="agent-mode-glyph" data-mode="${esc(mode)}" title="${esc(MODE_LABELS[mode])}">${glyph}</span>`
}

function prettyNameTextOnly(pretty_name, friendlyName = '') {
  const text = pretty_name_parts(pretty_name ?? friendlyName)
    .filter(part => typeof part === 'string')
    .join(' ')
    .trim()
  return text || friendlyName
}

function agentNameTextOnly(agentId, getAgents, plainName = '') {
  const agents = getAgents?.()
  const a = agents?.find(x => x.id === agentId)
  return a ? prettyNameTextOnly(a.pretty_name, a.friendly_name) : plainName
}

function agentNowAttr(nowName) {
  return nowName != null && String(nowName).trim() ? ` data-agent-now="${esc(String(nowName).trim())}"` : ''
}

export function agentNameTitle(_id, _ctx, _existingTitle = '') {
  return ''
}

export function agentLaunchWarningIcon(id, ctx) {
  const warnings = ctx.agentLaunchWarnings?.(id) || []
  const options = [...new Set(warnings.map(warning => warning?.option).filter(option => typeof option === 'string' && option.trim()))]
  if (!options.length) return ''
  const title = `Launch warning: ${options.map(option => `${option} was accepted anyway on the last launch`).join('; ')}`
  return ` <span class="agent-launch-warning" role="img" title="${esc(title)}" aria-label="${esc(title)}">⚠</span>`
}

// HTML pretty_name primitive. Rendered output is display-only and must never be
// fed back into behavior.
export function agentNameHtml(pretty_name, friendlyName = '') {
  const parts = pretty_name_parts(pretty_name ?? friendlyName)
  return parts
    .map(part => typeof part === 'string' ? esc(part) : glyphHtml(part))
    .join('')
}

// Each recipient's name AT SEND TIME, keyed by id. The server stamps `toNames`
// / `toNamesNow` in `stampNames`, resolved through `resolveNameAt` against
// name_history at the row's own timestamp — the same provenance `fromName`
// carries for the sender. Keyed by id rather than read positionally because
// `recipientIds` drops falsy entries, which would shift the index.
function recipientNamesAtSend(m) {
  const byId = new Map()
  const ids = Array.isArray(m?.recipients) ? m.recipients : []
  const at = Array.isArray(m?.toNames) ? m.toNames : null
  if (!at) return byId
  const now = Array.isArray(m?.toNamesNow) ? m.toNamesNow : []
  ids.forEach((id, i) => {
    if (id) byId.set(id, { at: at[i] ?? null, now: now[i] ?? null })
  })
  return byId
}

// The recipient set, comma-separated, in the same agent-nick markup a single
// recipient has always used.
//
// Name provenance is the recipient's, not the reader's clock. This asked the
// LIVE roster (`agentNameTextOnly` → `agentLabel` → the raw id), which made a
// recipient's name dynamic: the same historical line renders differently
// depending on when it is opened, and a recipient no longer in the roster falls
// through to printing its bare `fleet:` address. Group send (fb13a87fb) added
// the per-recipient stamps on the server and left this reading the roster; the
// sender half of the same line kept using `periodNick`, which is why one line
// could show a name for its sender and an address for its recipient.
function recipientNicksHtml(recipients, ctx, m) {
  const { getNickClass, getAgents, agentLabel } = ctx
  const stamped = recipientNamesAtSend(m)
  return recipients
    .map(id => {
      const period = stamped.get(id)
      // A stamped `at` of null is not "no answer" — it means the recipient was
      // NAMELESS at that timestamp, which is a fact about the message. Rendering
      // its current name there invents a name it did not have; rendering nothing
      // is a blank. Both are what Skip ruled out, and the form that says so is
      // still an open notation decision, so this keeps the existing fallback and
      // does not invent one. Absent stamp (a live row the server has not
      // stamped) legitimately falls back — "now" is the right answer there.
      const nick = period && period.at != null
        ? period.at
        : agentNameTextOnly(id, getAgents, agentLabel(id))
      const now = period?.now ?? null
      return `<span class="agent-nick ${getNickClass(id)}" data-agent-id="${esc(id)}"${agentNowAttr(now)}>${leadingPrettyGlyphHtml(id, getAgents)}${esc(nick)}</span>${agentLaunchWarningIcon(id, ctx)}`
    })
    .join('<span class="recipient-separator">,</span>')
}

export function renderChatLine(m, ctx) {
  if (!isChatEventVisible(m, ctx.viewerIsHuman)) return ''
  const { agentLabel, getNickClass, isHumanId, getAgents, getTasks, tldaToken, renderMarkdown } = ctx

  const recipients = recipientIds(m)

  // A deferred task is represented by its task card. Its linked timer remains
  // durable for scheduling and notification, but is not a second chat row.
  if (m._timerTaskId) return ''

  // Name provenance: the nick a HISTORICAL message shows is the name its sender
  // held AT send time. The server stamps `fromName`/`toName` (the period name,
  // possibly null = nameless then) onto history events; live messages aren't
  // stamped, so they fall back to the current name (which is correct for "now").
  // `*NameNow` is set when the agent has since rotated → drives a hover tooltip
  // so the reader can see the current name + reach the agent by its stable id.
  const periodNick = (id, stamped) => stamped != null
    ? stamped
    : agentNameTextOnly(id, getAgents, agentLabel(id))
  const nowTitle = (_id, nowName) => agentNowAttr(nowName)

  // Timer countdown: live countdown for active timers. Remaining is computed
  // from data-timer-until at render time and re-ticked each second by the
  // chat-shape DOM ticker, so the number actually counts down.
  if (m._timerCountdown) {
    const nick = agentLabel(m.from)
    const cls = getNickClass(m.from)
    const r = Math.max(0, Math.ceil((new Date(m._timerUntil) - Date.now()) / 1000))
    const mins = Math.floor(r / 60)
    const secs = r % 60
    const timeStr = mins > 0 ? `${mins}:${String(secs).padStart(2, '0')}` : `${secs}s`
    const msg = esc(m._timerMessage)
    return `<div class="chat-line chat-timer-countdown" data-msg-from="${esc(m.from || '')}" data-timer-until="${esc(m._timerUntil || '')}"><span class="chat-ts">${timeShort(m.timestamp)}</span> <span class="agent-nick ${cls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)} <span class="timer-msg">\u23F1 <span class="ticker-countdown">${timeStr}</span> \u2192 ${msg}</span></div>`
  }
  // Timer cancelled in its grace window \u2014 struck, terminal.
  if (m._timerCancelled) {
    const nick = agentLabel(m.from)
    const cls = getNickClass(m.from)
    const msg = esc(timerDoneLabel(m._timerMessage))
    return `<div class="chat-line chat-timer-cancelled" data-msg-from="${esc(m.from || '')}"><span class="chat-ts">${timeShort(m.timestamp)}</span> <span class="agent-nick ${cls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)} <span class="timer-msg">\uD83D\uDEAB ${msg} \u2014 cancelled</span></div>`
  }
  // Timer fired \u2014 terminal, but stays in the log so the countdown's outcome
  // remains visible. A timer is a chat event: it counts to zero and then sits
  // there showing it fired, rather than vanishing. The "say <bot> cancel" hint
  // is stripped since it's moot once the action has run.
  if (m._timerFired) {
    const nick = agentLabel(m.from)
    const cls = getNickClass(m.from)
    const msg = esc(timerDoneLabel(m._timerMessage))
    return `<div class="chat-line chat-timer-fired" data-msg-from="${esc(m.from || '')}"><span class="chat-ts">${timeShort(m.timestamp)}</span> <span class="agent-nick ${cls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)} <span class="timer-msg">\u2705 ${msg}</span></div>`
  }
  // Compacting indicator
  if (m._compacting) {
    const nick = agentLabel(m.from)
    const cls = getNickClass(m.from)
    const ts = timeShort(m.timestamp)
    return `<div class="chat-line compacting"><span class="chat-ts">${ts}</span> <span class="agent-nick ${cls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)} compacting...</div>`
  }
  // Unreachable indicator
  if (m._unreachable) {
    const nick = agentLabel(m.from)
    const cls = getNickClass(m.from)
    const ts = timeShort(m.timestamp)
    return `<div class="chat-line unreachable"><span class="chat-ts">${ts}</span> <span class="agent-nick ${cls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)} unreachable</div>`
  }
  // Chat break markers: skip
  if (m._chatBreak) return ''
  // Timer-fired messages
  if (m._timer) {
    const nick = agentLabel(m.from)
    const cls = getNickClass(m.from)
    const ts = timeShort(m.timestamp)
    const msg = esc((m.text || '').replace(/^⏰\s*/, ''))
    return `<div class="chat-line chat-timer-msg"><span class="chat-ts">${ts}</span> <span class="agent-nick ${cls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)} <span class="timer-msg">\u23F1 ${msg}</span></div>`
  }

  // System notices — brief activity events, no routing
  if (m._evType === 'system_notice') {
    const ts = timeShort(m.timestamp)
    return `<div class="chat-line system-notice" data-msg-ts="${esc(m.timestamp || '')}"><span class="chat-ts">${ts}</span> ${esc(m.text || '')}</div>`
  }

  // Terminal transcript noise — the app's own writes into an agent's terminal.
  //
  // 💻 and 📬 are terminal system markers (see the import: everything tlda types
  // INTO a terminal marks its lines). The mailbox says "this line is not
  // something the agent entered, it is a notification the app injected" — so it
  // is a fact about a terminal transcript row, and only about one.
  //
  // These tests used to run here, ahead of the terminal branch below, so they
  // applied to EVERY row. That dropped ordinary chat: a bot's task check-in is a
  // real chat event with a real address, stored in the DB and delivered to the
  // panel, and it was rendered as nothing purely because its text opens with the
  // marker. Measured 2026-09-03: 100% of such messages suppressed every day back
  // to at least 08-09 — 515 of 515 on 09-02 — while the agent's reply rendered
  // normally, so the chat showed answers to messages that were never drawn.
  //
  // A chat shape is "messages to this address". A row addressed to the agent
  // belongs in it. Scoped to terminal rows, the marker still does its real job.
  const terminalRow = m._evType === 'terminal_user' || m._evType === 'terminal_assistant'
  if (terminalRow && isFullyMarked(m.text || '')) return ''
  if (terminalRow && /^(You were away as [^\n]*\n+)?📬/.test(m.text || '')) return ''
  if ((m.text || '').startsWith('<channel')) return ''
  if ((m.text || '').includes('[Request interrupted by user')) return ''

  // --- Terminal messages (from JSONL session logs) ---
  if (m._evType === 'terminal_user' || m._evType === 'terminal_assistant') {
    if ((m.text || '').includes('[Request interrupted by user')) return ''
    if (/^[\s📬]*$/.test(m.text || '')) return ''
    if (m.from && recipients.length === 1 && recipients[0] === m.from) return ''
    const nick = periodNick(m.from, m.fromName)
    const fromCls = getNickClass(m.from)
    const ts = timeShort(m.timestamp)
    let rawText = (m.text || '').trim()
    if (rawText.length > 500) rawText = rawText.substring(0, 500) + '...'
    const text = linkifyCodeUrls(renderMarkdown(esc(rawText)))
    const msgAgo = m.timestamp ? (Date.now() - new Date(m.timestamp).getTime()) / 1000 : null
    const dimClass = msgAgo === null ? '' : msgAgo > 1800 ? 'chat-line-old' : msgAgo > 600 ? 'chat-line-mid' : 'chat-line-recent'
    const isFromUser = isHumanId(m.from)
    const fromPrettyGlyph = leadingPrettyGlyphHtml(m.from, getAgents)
    const fromModeGlyph = interactionModeGlyphHtml(m.from, getAgents)
    const nickHtml = isFromUser
      ? `<span class="chat-nick"><span class="agent-nick ${fromCls}" data-agent-id="${esc(m.from)}"${nowTitle(m.from, m.fromNameNow)}>${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)}:</span>`
      : `<span class="chat-nick"><span class="agent-nick ${fromCls}" data-agent-id="${esc(m.from)}"${nowTitle(m.from, m.fromNameNow)}>${fromModeGlyph}${fromPrettyGlyph}${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)}<span class="chat-arrow">&rarr;</span>${recipientNicksHtml(recipients, ctx, m)}:</span>`
    const gapClass = bigGapClass(m, ctx)
    return `<div class="chat-line terminal-msg ${dimClass}${isFromUser ? ' from-user' : ''}${gapClass}" data-msg-ts="${esc(m.timestamp || '')}" data-msg-from="${esc(m.from || '')}" data-msg-id="${esc(String(m._dbId || ''))}"><span class="chat-ts" draggable="true">${ts}</span> <span class="terminal-source-mark" title="from a terminal">${terminalGlyphHtml()}</span> ${nickHtml} ${text}</div>`
  }

  // --- Plan mode approval card ---
  if (m._evType === 'plan_approval') {
    const ts = timeShort(m.timestamp)
    const label = esc(m._agentLabel || agentLabel(m.from))
    const agentCls = getNickClass(m.from)
    const agentId = esc(m._agentId || m.from || '')
    const planText = (m._planText || '').trim()
    const planSnippet = planText.length > 800 ? '\u2026' + planText.slice(-800) : planText
    const planHtml = planSnippet
      ? `<pre class="plan-approval-plan">${esc(planSnippet)}</pre>`
      : ''
    return `<div class="chat-line plan-approval-card" data-agent-id="${agentId}" data-msg-ts="${esc(m.timestamp || '')}" data-msg-from="${esc(m.from || '')}">
      <span class="chat-ts">${ts}</span>
      <div class="lifecycle-card lc-plan-approval">
        <div class="lc-header"><span class="lc-icon">\uD83D\uDCCB</span> <span class="lc-title">Ready to proceed</span> <span class="lc-routing"><span class="agent-nick ${agentCls}" data-agent-id="${agentId}">${label}</span>${agentLaunchWarningIcon(m._agentId || m.from || '', ctx)} wants to start implementation</span></div>
        ${planHtml}
        <div class="plan-approval-hint">Reply <strong>yes</strong> / <strong>no</strong> in chat, or use buttons above</div>
      </div></div>`
  }

  // --- Terminal attention card (permission prompt auto-pop) ---
  if (m._evType === 'terminal_attention') {
    if (m._reviewedAction) return renderReviewedAction(m, esc, timeShort(m.timestamp), ctx.viewerIsHuman)
    const ts = timeShort(m.timestamp)
    const label = esc(m._agentLabel || agentLabel(m.from))
    const reason = esc(m._reason || 'needs attention')
    const agentCls = getNickClass(m.from)
    const isPermission = (m._reason || '').includes('permission')
    const promptResponse = m._promptResponse || ''
    const responseCls = promptResponse === 'approved' ? ' lc-responded lc-approved' : promptResponse === 'rejected' ? ' lc-responded lc-rejected' : ''
    const evId = esc(String(m._dbId || ''))
    const actionBtns = isPermission
      ? `<span class="lc-actions"><button class="lc-approve-btn" data-agent-id="${esc(m.from)}" data-event-id="${evId}" title="Approve (y)">\u2713</button><button class="lc-deny-btn" data-agent-id="${esc(m.from)}" data-event-id="${evId}" title="Deny (n)">\u2717</button></span>`
      : ''
    const cardCls = isPermission ? 'lc-permission-card' : 'lc-terminal-card'
    const snippet = m._snippet ? `<div class="lc-prompt-body"><pre>${esc(m._snippet)}</pre></div>` : ''
    return `<div class="chat-line" data-msg-id="${esc(String(m._dbId || ''))}"><span class="chat-ts">${ts}</span>
      <div class="lifecycle-card lc-attention ${cardCls}${responseCls}" data-lc-type="attention" data-agent-id="${esc(m.from)}">
        <div class="lc-header"><span class="lc-icon">\u26A0</span> <span class="lc-title">${reason}</span> <span class="lc-chain"></span> <span class="lc-routing"><span class="agent-nick ${agentCls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${label}</span>${agentLaunchWarningIcon(m.from, ctx)}</span>${actionBtns}</div>${snippet}
      </div></div>`
  }

  // --- Terminal card (voluntary pop from agent) ---
  // Same UI shape as terminal_attention; only the trigger differs.
  if (m._evType === 'terminal_card') {
    const ts = timeShort(m.timestamp)
    const label = esc(m._agentLabel || agentLabel(m.from))
    const reason = esc(m._reason || 'requested attention')
    const agentCls = getNickClass(m.from)
    return `<div class="chat-line"><span class="chat-ts">${ts}</span>
      <div class="lifecycle-card lc-attention lc-terminal-card" data-lc-type="attention" data-agent-id="${esc(m.from)}">
        <div class="lc-header"><span class="lc-icon">\u26A0</span> <span class="lc-title">${reason}</span> <span class="lc-chain"></span> <span class="lc-routing"><span class="agent-nick ${agentCls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${label}</span>${agentLaunchWarningIcon(m.from, ctx)}</span></div>
      </div></div>`
  }

  // --- Task lifecycle cards ---
  if (m._evType === 'delegate') {
    const ts = timeShort(m.timestamp)
    const fromLabel = m._fromLabel || agentLabel(m.from)
    // A delegation addresses exactly one agent, so its recipient set has one
    // member — this is not a primary recipient of a group.
    const toId = recipients[0] || m._agentId || m.metadata?.agentId || ''
    const toLabel = m._toLabel || m._agentName || m.metadata?.agentName || agentLabel(toId)
    const fromCls = getNickClass(m.from)
    const toCls = getNickClass(toId)
    const taskId = m._taskId || m.metadata?.taskId || ''
    const taskObj = taskId && typeof ctx.getTasks === 'function'
      ? (ctx.getTasks() || []).find(t => t && t.id === taskId)
      : null
    const rawDesc = String(m.metadata?.description || m._description || m.text || '')
    const inlineMsg = String(m._message || m.metadata?.message || '')
    // transferTaskLifecycle sets event.text to `${taskDesc}\n\n${taskMsg}`.
    // Keep the card header to the one-line task description and put the body in .lc-more.
    let cleanDesc = rawDesc
    let splitBody = ''
    if (inlineMsg && rawDesc.endsWith(`\n\n${inlineMsg}`)) {
      cleanDesc = rawDesc.slice(0, rawDesc.length - inlineMsg.length - 2)
    } else if (!inlineMsg && rawDesc.includes('\n\n')) {
      const nlIdx = rawDesc.indexOf('\n\n')
      cleanDesc = rawDesc.slice(0, nlIdx)
      splitBody = rawDesc.slice(nlIdx + 2)
    }
    const desc = esc(cleanDesc || taskObj?.description || '')
    const taskMessage = typeof taskObj?.message === 'string' ? taskObj.message : ''
    const candidateBody = inlineMsg || splitBody
    const message = taskMessage.length > candidateBody.length ? taskMessage : candidateBody
    const criteria = Array.isArray(m._criteria) && m._criteria.length > 0
      ? m._criteria
      : (Array.isArray(taskObj?.acceptance_criteria) && taskObj.acceptance_criteria.length > 0 ? taskObj.acceptance_criteria : [])
    const criteriaHtml = criteria.length > 0
      ? `<div class="lc-criteria">${criteria.map(c => `<div class="lc-criterion">\u2610 ${esc(c)}</div>`).join('')}</div>`
      : ''
    // The full delegation message lives behind the expand toggle: the header
    // (description + routing + schedule) is the readable summary, and the
    // toggle reveals what was actually asked. Skip, 2026-09-26: the always-
    // open card wrapped its title a letter per line on his phone, and the
    // old tap-the-message toggle did nothing (its class had no CSS at all).
    const messageHtml = message
      ? `<div class="lc-message">${linkifyCodeUrls(renderMarkdown(message))}</div>`
      : taskId
      ? `<div class="lc-message"><div class="semantic-operation-body task-brief-body" data-semantic-operation="${esc(JSON.stringify({ kind: 'task', task_id: taskId }))}"></div></div>`
      : ''
    const hasBody = Boolean(messageHtml || criteria.length)
    const toggleHtml = hasBody
      ? `<button type="button" class="lc-expand-btn" data-lc-collapsed-label="show full task">show full task</button>`
      : ''
    // Mount shell for the borrowed thread collapse control: while the card is
    // open, a React root here renders the same floating edge control threads
    // use (same hook, same CSS), so collapse stays reachable without
    // scrolling. Skip, 2026-09-27: a collapse at the top of a giant expanded
    // card "sucks", which is why the thread control rides the left edge.
    const collapseShellHtml = hasBody
      ? `<div class="semantic-operation-expanded-shell lc-collapse-shell"></div>`
      : ''
    const moreHtml = hasBody
      ? `<div class="lc-more" style="display:none">${messageHtml}${criteriaHtml}</div>`
      : ''
    const scheduleHtml = m._taskNextFireAt
      ? `<div class="lc-task-schedule" data-timer-until="${esc(m._taskNextFireAt)}"><span class="timer-msg">${esc(absoluteTime(m._taskNextFireAt))} · in <span class="ticker-countdown">${esc(countdownLabel(m._taskNextFireAt))}</span>${m._taskRepeatSeconds ? ` · every ${esc(durationLabel(m._taskRepeatSeconds))}` : ''}</span></div>`
      : ''
    return `<div class="chat-line" data-msg-ts="${esc(m.timestamp || '')}" data-msg-from="${esc(m.from || '')}" data-msg-id="${esc(String(m._dbId || ''))}"><span class="chat-ts" draggable="true">${ts}</span>
      <div class="lifecycle-card lc-delegate${hasBody ? ' lc-collapsible' : ''}" data-task-id="${esc(taskId)}" data-lc-type="delegate">
        <div class="drag-handle" title="Drag"></div>
        ${collapseShellHtml}
        <div class="lc-header"><span class="lc-icon">\u25B6</span> <span class="lc-title">${desc}</span> <span class="lc-chain"></span> <span class="lc-routing"><span class="agent-nick ${fromCls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${esc(fromLabel)}</span>${agentLaunchWarningIcon(m.from, ctx)} <span class="lc-arrow">\u2192</span> <span class="agent-nick ${toCls}" data-agent-id="${esc(toId)}"${agentNameTitle(toId, ctx)}>${esc(toLabel)}</span>${agentLaunchWarningIcon(toId, ctx)}</span></div>
        ${scheduleHtml}
        ${toggleHtml}
        ${moreHtml}
      </div></div>`
  }
  if (m._evType === 'task_done') {
    const ts = timeShort(m.timestamp)
    const agentId = m._agent || m.from
    const agentName = agentLabel(agentId)
    const agentCls = getNickClass(agentId)
    const desc = esc(m._description || '')
    const taskId = m._taskId || ''
    const summary = m._summary || ''
    const summaryHtml = summary
      ? `<div class="lc-message">${linkifyCodeUrls(renderMarkdown(esc(summary)))}</div>`
      : ''
    return `<div class="chat-line" data-msg-ts="${esc(m.timestamp || '')}" data-msg-from="${esc(m.from || '')}" data-msg-id="${esc(String(m._dbId || ''))}"><span class="chat-ts" draggable="true">${ts}</span>
      <div class="lifecycle-card lc-done" data-task-id="${esc(taskId)}" data-lc-type="done">
        <div class="drag-handle" title="Drag"></div>
        <div class="lc-header"><span class="lc-icon">\u2713</span> <span class="lc-title">${desc}</span> <span class="lc-chain"></span> <span class="lc-routing"><span class="agent-nick ${agentCls}" data-agent-id="${esc(agentId)}"${agentNameTitle(agentId, ctx)}>${esc(agentName)}</span>${agentLaunchWarningIcon(agentId, ctx)}</span></div>
        ${summaryHtml}
      </div></div>`
  }
  if (m._evType === 'report' || m.type === 'report') {
    const ts = timeShort(m.timestamp)
    const agentId = m._agent || m.from
    const agentName = agentLabel(agentId)
    const agentCls = getNickClass(agentId)
    const taskId = m._taskId || m.task_id || m.metadata?.taskId || ''
    const taskObj = taskId && typeof ctx.getTasks === 'function'
      ? (ctx.getTasks() || []).find(t => t && t.id === taskId)
      : null
    const desc = esc(m._description || taskObj?.description || (taskId ? `Task ${taskId}` : 'Report'))
    const summary = m._summary || m.text || ''
    const summaryHtml = summary
      ? `<div class="lc-message">${linkifyCodeUrls(renderMarkdown(esc(summary)))}</div>`
      : ''
    return `<div class="chat-line" data-msg-ts="${esc(m.timestamp || '')}" data-msg-from="${esc(m.from || '')}" data-msg-id="${esc(String(m._dbId || ''))}"><span class="chat-ts" draggable="true">${ts}</span>
      <div class="lifecycle-card lc-done lc-report" data-task-id="${esc(taskId)}" data-lc-type="report">
        <div class="drag-handle" title="Drag"></div>
        <div class="lc-header"><span class="lc-icon">\u2713</span> <span class="lc-title">${desc}</span> <span class="lc-chain"></span> <span class="lc-routing"><span class="agent-nick ${agentCls}" data-agent-id="${esc(agentId)}"${agentNameTitle(agentId, ctx)}>${esc(agentName)}</span>${agentLaunchWarningIcon(agentId, ctx)}</span></div>
        ${summaryHtml}
      </div></div>`
  }
  if (/^\*\*Task bounced back:\*\*/.test(m.text || '')) {
    const ts = timeShort(m.timestamp)
    const fromLabel = agentLabel(m.from)
    // A bounce goes back to the one delegator.
    const toId = recipients[0] || ''
    const toLabel = agentLabel(toId)
    const fromCls = getNickClass(m.from)
    const toCls = getNickClass(toId)
    const feedback = (m.text || '').replace(/^\*\*Task bounced back:\*\*\s*/, '')
    return `<div class="chat-line" data-msg-ts="${esc(m.timestamp || '')}" data-msg-from="${esc(m.from || '')}" data-msg-id="${esc(String(m._dbId || ''))}"><span class="chat-ts" draggable="true">${ts}</span>
      <div class="lifecycle-card lc-bounced" data-lc-type="bounced">
        <div class="lc-header"><span class="lc-icon">\u21A9</span> <span class="lc-title">${esc(feedback)}</span> <span class="lc-chain"></span> <span class="lc-routing"><span class="agent-nick ${fromCls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${esc(fromLabel)}</span>${agentLaunchWarningIcon(m.from, ctx)} <span class="lc-arrow">\u2192</span> <span class="agent-nick ${toCls}" data-agent-id="${esc(toId)}"${agentNameTitle(toId, ctx)}>${esc(toLabel)}</span>${agentLaunchWarningIcon(toId, ctx)}</span></div>
      </div></div>`
  }

  // --- Regular chat messages ---
  const nick = periodNick(m.from, m.fromName)
  const fromCls = getNickClass(m.from)
  const ts = timeShort(m.timestamp)
  // Strip system metadata before rendering
  let rawText = (m.text || '')
  let taskNotification = null
  const taskMatch = rawText.match(/<task-notification[^>]*>([\s\S]*?)<\/task-notification>/)
  if (taskMatch) {
    const taskXml = taskMatch[1]
    // DOMParser may not exist outside browser — use regex fallback
    let description, from, to
    if (typeof DOMParser !== 'undefined') {
      const parser = new DOMParser()
      const xmlDoc = parser.parseFromString(taskXml, 'text/xml')
      description = xmlDoc.getElementsByTagName('description')[0]?.textContent
      from = xmlDoc.getElementsByTagName('from')[0]?.textContent
      to = xmlDoc.getElementsByTagName('to')[0]?.textContent
    } else {
      description = taskXml.match(/<description>([\s\S]*?)<\/description>/)?.[1]
      from = taskXml.match(/<from>([\s\S]*?)<\/from>/)?.[1]
      to = taskXml.match(/<to>([\s\S]*?)<\/to>/)?.[1]
    }
    if (description) {
      taskNotification = { description: esc(description), from: esc(from), to: esc(to) }
    }
    rawText = rawText.replace(/<task-notification[^>]*>[\s\S]*?<\/task-notification>/g, '').trim()
  }
  // Resolve short message-local image refs, and legacy attachment tokens, before
  // renderMarkdown sees them. The stored message never needs the absolute URL.
  const processedText = resolveMarkdownImages(rawText, m._inlineAttachments)
  let text = m._raw ? esc(processedText) : linkifyCodeUrls(chipifyMarkdownApiFileLinks(renderMarkdown(esc(processedText))))
  // Replace «bullet:ID» tokens with card HTML using metadata
  if (m._bullets?.length) {
    text = text.replace(/«bullet:([\w-]+)»/g, (_match, id) => {
      const b = m._bullets.find(x => x.id === id)
      if (!b) return _match
      const btext = (b.text || '').replace(/^\s*[-*]\s+/, '').trim()
      const bodyHtml = renderMarkdown(esc(btext))
      const tupleStr = JSON.stringify(b.tuplePath || [])
      const shapeId = esc(b.noteShapeId || '')
      const tupleE = esc(tupleStr)
      return `<span class="bullet-card" data-shape-id="${shapeId}" data-bullet-tuple="${tupleE}"><span class="bullet-card-header"><span class="bullet-card-source">•<span class="bullet-card-depth">${tupleE}</span></span><span class="bullet-card-go" data-shape-id="${shapeId}" data-bullet-tuple="${tupleE}">→</span></span><span class="bullet-card-body">${bodyHtml}</span></span>`
    })
  }
  if (taskNotification) {
    text = `<div class="task-notification">
      <div class="task-notification-header">Task Notification</div>
      <div class="task-notification-body">
        <div class="task-notification-description">${taskNotification.description}</div>
        <div class="task-notification-from">From: ${taskNotification.from}</div>
        <div class="task-notification-to">To: ${taskNotification.to}</div>
      </div>
    </div>` + text
  }

  // Replace remaining {{att:N}} markers (standalone, not in markdown image syntax)
  let renderedPendingPlaceholder = false
  text = text.replace(/\{\{att:(\d+)\}\}/g, (_, idx) => {
    const rendered = attachmentTokenHtml(m, m._inlineAttachments, idx)
    renderedPendingPlaceholder ||= rendered.pending
    return rendered.html
  })
  text += pendingAttachmentFootnoteHtml(renderedPendingPlaceholder)
  const sender = (getAgents()).find(a => a.id === m.from)
  const msgAgo = m.timestamp ? (Date.now() - new Date(m.timestamp).getTime()) / 1000 : null
  const dimClass = msgAgo === null ? '' : msgAgo > 1800 ? 'chat-line-old' : msgAgo > 600 ? 'chat-line-mid' : 'chat-line-recent'
  const isFromUser = isHumanId(m.from)
  const isAmbient = !isFromUser && !recipients.some(isHumanId)
  // Read receipt. One recipient keeps the single glyph it always had. Several
  // recipients get the same glyph filled to the fraction that have read it —
  // a ☑ clipped to readBy/recipientCount over a ☐ ghost, continuous, not
  // segmented.
  const recipientCount = m.recipientCount != null ? m.recipientCount : recipients.length
  let receipt = ''
  if (isFromUser && recipientCount > 1) {
    const readBy = Math.max(0, Math.min(recipientCount, m.readBy || 0))
    const pct = Math.round((readBy / recipientCount) * 100)
    // Name who has read it and who has not, not just how many — a partly-filled
    // check mark is only useful if hovering says which part.
    const nameOf = (id) => agentNameTextOnly(id, getAgents, agentLabel(id))
    const readers = new Set(Array.isArray(m.readers) ? m.readers : [])
    const haveRead = recipients.filter(id => readers.has(id)).map(nameOf)
    const notYet = recipients.filter(id => !readers.has(id)).map(nameOf)
    const title = [
      `read by ${readBy} of ${recipientCount}`,
      haveRead.length ? `read: ${haveRead.join(', ')}` : null,
      notYet.length ? `unread: ${notYet.join(', ')}` : null,
    ].filter(Boolean).join(' — ')
    receipt = `<span class="chat-receipt chat-receipt-fraction" title="${esc(title)}"><span class="chat-receipt-ghost">☐</span><span class="chat-receipt-fill" style="width:${pct}%">☑</span></span>`
  } else if (isFromUser) {
    receipt = m.read
      ? '<span class="chat-receipt chat-read" title="read">☑</span>'
      : '<span class="chat-receipt chat-delivered" title="delivered">☐</span>'
  }
  // Recipient display. Skip's rule: the recipient is printed only when it is NOT
  // the set this panel would send to anyway — "if the target is just whoever I
  // would speak to if I spoke, that's omitted". `sendTargets` are the panel's
  // default target LABELS (the same ones the composer shows as its send hint);
  // resolve each to its agent id before comparing, since recipients are ids. A
  // label that does not uniquely resolve (a broadcast selector) stays as itself
  // and simply won't match, so the recipients are printed.
  // Both sides go through the SAME resolver, so a recipient recorded as an id
  // and a target written as a name compare equal — and an optimistic row, which
  // carries the composer's labels until the server reply replaces them with ids,
  // compares equal to itself either way.
  const resolveTarget = (value) => uniqueLiveAgentForLabel(value, getAgents())?.id || value
  const defaultTargetIds = new Set((ctx.sendTargets || []).map(resolveTarget))
  const recipientKeys = new Set(recipients.map(resolveTarget))
  const isDefaultTarget = recipientKeys.size > 0 &&
    recipientKeys.size === defaultTargetIds.size &&
    [...recipientKeys].every(id => defaultTargetIds.has(id))
  // The other half of the same rule, for messages addressed TO the reader: a
  // reply to the person reading is the expected target in their own panel, so it
  // reads like a play with no arrows — the two-party behaviour Skip keeps.
  const isAddressedToHumanOnly = recipients.length === 1 && isHumanId(recipients[0])
  const showRecipients = recipients.length > 0 && !isDefaultTarget && !isAddressedToHumanOnly
  const toHtml = recipientNicksHtml(recipients, ctx, m)

  // Render attachments as interactive refs
  function renderAttachChip(a) {
    if (a.type === 'shared-doc') {
      const rawTarget = String(a.url || a.path || '').trim()
      if (!rawTarget) return ''
      const fileUrl = /^(?:https?:\/\/|\/api\/)/i.test(rawTarget)
        ? rawTarget
        : `/api/file?path=${encodeURIComponent(rawTarget)}`
      const label = a.title || a.name || rawTarget.split('/').pop() || rawTarget
      const ext = (rawTarget || label).split('.').pop()?.toLowerCase() || ''
      const icon = ext === 'pdf' ? '📕' : ext === 'md' ? '📄' : '📎'
      const pathAttr = a.path ? ` data-path="${esc(a.path)}"` : ''
      const titleAttr = label ? ` data-title="${esc(label)}"` : ''
      const tag = referenceTag(fileUrl)
      return `${tag.open} class="ref-chip ref-chip-doc"${pathAttr} data-url="${esc(fileUrl)}"${titleAttr}><span class="ref-chip-doc-icon">${icon}</span>${esc(label)}${tag.close}`
    }
    const agentId = (a.source || '').split(':')[1] || ''
    const agentName = agentId ? agentLabel(agentId) : ''
    const cardId = (a.source || '').split(':')[2] || ''
    const toolCount = (a.snippet || '').split('\n').filter(Boolean).length
    const chipTs = a.timestamp ? timeShort(a.timestamp) : ''
    const chipLabel = [agentName, `${toolCount} tool${toolCount !== 1 ? 's' : ''}`, chipTs].filter(Boolean).join(' \u00b7 ')
    const chipText = a.text || a.snippet || ''
    const previewHtml = chipText.split('\n').filter(Boolean).map(line => {
      const lm = line.match(/^(\d+)\s*(?:(×\d+)\s+)?(\S+?)(?::\s*(.*))?$/)
      if (lm) {
        return `<div class="tool-line"><span class="tool-linenum">${esc(lm[1])}</span>${lm[2] ? `<span class="tool-count">${esc(lm[2])}</span>` : ''}<span class="tool-name">${esc(lm[3])}</span>${lm[4] ? `<span class="tool-sep">:</span> <span class="tool-arg">${esc(lm[4])}</span>` : ''}</div>`
      }
      return `<div class="tool-call-line">${esc(line)}</div>`
    }).join('')
    return `<span class="tool-ref" data-card-id="${esc(cardId)}" data-source="${esc(a.source || '')}"><span class="tool-ref-type">${esc(a.type || 'ref')}</span> ${esc(chipLabel)}<span class="tool-ref-preview">${previewHtml}</span></span>`
  }

  // Pull attachments from metadata if not at top level
  if (!m.attachments && m.metadata?.attachments) m.attachments = m.metadata.attachments
  let attachHtml = ''
  if (m.attachments && m.attachments.length) {
    attachHtml = m.attachments.map(renderAttachChip).join(' ')
    attachHtml = ' ' + attachHtml
  }
  // Strip flattened attachment text and auto-generate chips from legacy messages
  const msgRawText = m.text || ''
  const hasAttachBlock = /\[[\w-]+\] [\s\S]+?\(from .+?\)/.test(msgRawText)
  let displayText = text
  if (hasAttachBlock) {
    const cleaned = msgRawText.replace(/\n?\n?\[[\w-]+\] [\s\S]+?\(from .+?\)/g, '').trim()
    displayText = linkifyCodeUrls(renderMarkdown(esc(cleaned)))
    if (!m.attachments || !m.attachments.length) {
      m.attachments = [...msgRawText.matchAll(/\[([\w-]+)\] ([\s\S]+?)\(from (.+?)\)/g)]
        .map(mx => ({ type: mx[1], snippet: mx[2].trim(), source: mx[3].trim() }))
      attachHtml = m.attachments.map(renderAttachChip).join(' ')
      attachHtml = ' ' + attachHtml
    }
  }
  displayText = bindLeanLineReferences(displayText, m._dbId)
  // Queued local messages reached the durable outbox and will deliver on
  // reconnect. They are not resendable failures.
  if (m._queued) {
    return `<div class="chat-line from-user chat-queued" data-msg-ts="${esc(m.timestamp || '')}" data-msg-from="${esc(m.from || '')}" data-msg-id="${esc(String(m._dbId || ''))}" data-queued-tempid="${esc(m._tempId || '')}"><span class="chat-ts">${ts}</span> <span class="chat-nick"><span class="agent-nick ${fromCls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)}:</span> ${displayText} <span class="chat-queued-text">waiting for connection</span></div>`
  }
  // Failed local messages
  if (m._failed) {
    const tempId = esc(m._tempId || '')
    return `<div class="chat-line from-user" data-msg-ts="${esc(m.timestamp || '')}" data-msg-from="${esc(m.from || '')}" data-msg-id="${esc(String(m._dbId || ''))}" data-failed-tempid="${tempId}"><span class="chat-ts">${ts}</span> <span class="chat-nick"><span class="agent-nick ${fromCls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)}:</span> ${displayText} <span class="chat-warning">\u26A0 not sent</span> <button class="chat-resend-btn" data-resend-to="${esc(recipients.join('|'))}" data-resend-text="${esc(m.text || '')}" data-resend-tempid="${tempId}" title="Resend">\u21BB</button><button class="chat-dismiss-failed-btn" data-dismiss-tempid="${tempId}" title="Dismiss failed message" aria-label="Dismiss failed message">&times;</button></div>`
  }
  // Voicemail
  if (m._voicemail) {
    const vmColor = m._voicemailReason === 'unreachable' ? 'var(--red, #e55)' : 'var(--orange)'
    const vmLabel = m._voicemailReason || 'queued'
    return `<div class="chat-line from-user chat-queued chat-voicemail" data-vm-color="${vmColor}" data-msg-ts="${esc(m.timestamp || '')}" data-msg-from="${esc(m.from || '')}" data-msg-id="${esc(String(m._dbId || ''))}"><span class="chat-ts">${ts}</span> <span class="chat-nick"><span class="agent-nick ${fromCls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)}:</span> ${displayText} <span class="chat-voicemail-label">${vmLabel}</span></div>`
  }
  // Retracted messages
  if (m._retracted) {
    return `<div class="chat-line from-user chat-retracted"><span class="chat-ts">${ts}</span> <span class="chat-nick"><span class="agent-nick ${fromCls}" data-agent-id="${esc(m.from)}"${agentNameTitle(m.from, ctx)}>${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)}:</span> ${displayText}</div>`
  }
  // Retract button for recent user messages
  const msgAge = Date.now() - new Date(m.timestamp).getTime()
  const retractBtn = isFromUser && msgAge < 300000
    ? `<span class="chat-retract" data-ts="${esc(m.timestamp)}" title="Retract">\u232B</span>`
    : ''
  // Queued: message from human to a currently-thinking agent, sent after thinking started
  const thinkingAgents = ctx.thinkingAgents
  const msgTs = m.timestamp ? new Date(m.timestamp).getTime() : 0
  const isQueued = isFromUser && recipients.some(id => {
    const since = thinkingAgents?.get?.(id)
    return since && msgTs >= since
  })
  const lineClass = `chat-line${isFromUser ? ' from-user' : ''}${isAmbient ? ' ambient' : ''}${isQueued ? ' chat-queued' : ''}${bigGapClass(m, ctx)}`
  // Delegation arrows
  const activeTasks = getTasks().filter(t => t.status !== 'done')
  const isDelegator = activeTasks.some(t => t.delegated_by === m.from && recipients.includes(t.agent))
  const isDelegatee = activeTasks.some(t => recipients.includes(t.delegated_by) && t.agent === m.from)
  const arrowHtml = isDelegator ? '&#8600;' : isDelegatee ? '&#8599;' : '&rarr;'
  const planMode = sender?.metadata?.inPlanMode || sender?.metadata?.permission_mode === 'plan'
  const planModeType = sender?.metadata?.planModeType
  const planEmoji = planModeType === 'outline' ? '📝' : '📅'
  const planTitle = planModeType === 'outline' ? 'outline mode' : 'plan mode'
  const planBadge = planMode ? `<span class="plan-mode-badge plan-badge-click" data-agent-id="${esc(m.from)}" title="Click to exit ${planTitle}">${planEmoji}</span>` : ''
  const fromPrettyGlyph = leadingPrettyGlyphHtml(m.from, getAgents)
  const fromModeGlyph = interactionModeGlyphHtml(m.from, getAgents)
  const fromTitle = nowTitle(m.from, m.fromNameNow)
  // The arrow + recipient list appear on ANY line whose target is not the
  // panel's default, sender human or not — that is the whole rule. `isAmbient`
  // keeps its separate job below (line class, and which trailing controls the
  // line carries).
  const nickHtml = showRecipients
    ? `<span class="chat-nick"><span class="agent-nick ${fromCls}" data-agent-id="${esc(m.from)}"${fromTitle}>${fromModeGlyph}${fromPrettyGlyph}${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)}${planBadge}<span class="chat-arrow">${arrowHtml}</span>${toHtml}:</span>`
    : `<span class="chat-nick"><span class="agent-nick ${fromCls}" data-agent-id="${esc(m.from)}"${fromTitle}>${fromModeGlyph}${fromPrettyGlyph}${esc(nick)}</span>${agentLaunchWarningIcon(m.from, ctx)}${planBadge}:</span>`
  // Long message: block display
  const rawLineCount = (m.text || '').split('\n').length
  const isLongMsg = rawLineCount > 20
  // Highlighter marks (shared/chat-marks.mjs) ride on the body; the chat
  // draws them after render (src/fleet/chat-marks-dom.ts).
  const marksAttr = Array.isArray(m.metadata?.chat_marks) && m.metadata.chat_marks.length > 0
    ? ` data-chat-marks="${esc(JSON.stringify(m.metadata.chat_marks))}"`
    : ''
  // The message's markdown rides on the body, so a selection in the rendering
  // can be traced back to the text it came from (src/fleet/chat-source-map.mjs).
  // A <template> holds it as inert content: not shown, not in textContent.
  const sourceTemplate = m.text ? `<template class="message-md-source">${esc(m.text)}</template>` : ''
  let bodyText = `<span class="message-body${isLongMsg ? ' message-long' : ''}"${marksAttr}>${sourceTemplate}${displayText}</span>`
  // Provenance chip: a message body baked from a file section (chat/amend with
  // file+section) carries metadata.source = { file, section }. Show a subtle
  // "from <file> §<section>" chip so the reader can see/open the source. Reuses
  // the existing ref-chip styling — no new visual language.
  const _src = m.metadata?.source

  // A message typed into an agent's terminal carries metadata.via = 'terminal'
  // and wears the terminal mark, the same one the composer's terminal button and
  // the voice HUD draw. `via` is how the message was typed; `source` above is
  // where its body came from. Two questions, two fields.
  const terminalMarkHtml = m.metadata?.via === 'terminal'
    ? `<span class="terminal-source-mark" title="from a terminal">${terminalGlyphHtml()}</span> `
    : ''

  let sourceChipHtml = ''
  if (_src?.file) {
    const _fileName = esc(String(_src.file).split('/').pop() || _src.file)
    const _section = _src.section ? esc(String(_src.section)) : ''
    const _sectionHtml = _section ? `<span class="src-chip-section">§${_section}</span>` : ''
    // No uploaded copy means no address: say so rather than offer a dead link.
    const _title = `from ${esc(String(_src.file))}${_section ? ' §' + _section : ''}${_src.url ? '' : ' (no copy of this file reached the server, so it has no link)'}`
    const _sectionAttr = _section ? ` data-section="${_section}"` : ''
    // `source.file` is an absolute path on the SENDING agent's machine, which the
    // reader's browser cannot fetch. `source.url` is the copy the sender uploaded
    // at send time; it is what actually opens. Path stays as the provenance label
    // and as the fallback for a message sent before uploads existed.
    const _urlAttr = _src.url ? ` data-url="${esc(String(_src.url))}"` : ''
    const _tag = referenceTag(_src.url ? String(_src.url) : '')
    sourceChipHtml = ` ${_tag.open} class="ref-chip ref-chip-doc src-chip" data-path="${esc(String(_src.file))}"${_urlAttr}${_sectionAttr} title="${_title}"><span class="ref-chip-doc-icon">📄</span>${_fileName}${_sectionHtml}${_tag.close}`
  }
  // Amend version stepper (V{n} ◀▶) — present only on a message that's been
  // amended (folded by FleetChatShape, which sets m._amendStepper).
  const amendStepper = m._amendStepper || ''
  let line
  if (isAmbient) {
    line = `<div class="${lineClass} ${dimClass}" data-msg-ts="${esc(m.timestamp || '')}" data-msg-from="${esc(m.from || '')}" data-msg-id="${esc(String(m._dbId || ''))}"><span class="chat-ts" draggable="true">${ts}</span> ${terminalMarkHtml}${nickHtml} ${bodyText}${sourceChipHtml}${amendStepper}${attachHtml}</div>`
  } else {
    line = `<div class="${lineClass} ${dimClass}" data-msg-ts="${esc(m.timestamp || '')}" data-msg-from="${esc(m.from || '')}" data-msg-id="${esc(String(m._dbId || ''))}"><span class="chat-ts" draggable="true">${ts}</span> ${terminalMarkHtml}${nickHtml} ${bodyText}${sourceChipHtml}${amendStepper}${receipt}${attachHtml}${retractBtn}</div>`
  }
  if (m._interrupt) {
    const age = Date.now() - new Date(m.timestamp).getTime()
    const cls = age < 10000 ? 'chat-interrupt-line fresh' : 'chat-interrupt-line'
    line += `<hr class="${cls}" data-ts="${m.timestamp}">`
  }
  return line
}

function normalizeTaskToolCall(toolName, rawInput) {
  let raw = String(toolName || '')
  let input = rawInput
  if (
    (raw === 'call_mcp_tool' || raw.endsWith(':call_mcp_tool')) &&
    input &&
    typeof input === 'object' &&
    input.ServerName === 'tlda' &&
    typeof input.ToolName === 'string'
  ) {
    raw = `tlda/${input.ToolName}`
    input = input.Arguments && typeof input.Arguments === 'object' ? input.Arguments : {}
  }
  let n = raw.replace(/^mcp[/_]+/, '').replace(/__/g, '/').replace(/^tlda\./, 'tlda/')
  if (n === 'report') n = 'tlda/report'
  if (n === 'tlda/delegate') n = 'delegate'
  return { tool: n, input: input && typeof input === 'object' ? input : null }
}

function extractTaskIdFromCall(input, prettyResult = '', resultTaskId = '') {
  if (input?.task_id) return String(input.task_id)
  if (resultTaskId) return String(resultTaskId)
  const match = String(prettyResult || '').match(/\bfleet:[0-9a-f]{4}-[0-9a-z]{6,}\b/)
  return match ? match[0] : ''
}

/**
 * @param {any[]} messages
 * @param {{ tasks?: any[], agents?: any[] }} [options]
 */
export function reconcileTaskAndReportCards(messages, options = {}) {
  const { tasks = [], agents = [] } = options
  if (!Array.isArray(messages) || messages.length === 0) return messages
  const tsMs = (m) => {
    const t = m?.timestamp ? Date.parse(m.timestamp) : NaN
    return Number.isFinite(t) ? t : null
  }
  const nearInTime = (a, b, windowMs = 20000) => {
    const ta = tsMs(a)
    const tb = tsMs(b)
    return ta !== null && tb !== null ? Math.abs(ta - tb) <= windowMs : true
  }
  const taskById = new Map((tasks || []).filter(t => t && t.id).map(t => [t.id, t]))
  const findAgent = (ref) => {
    if (!ref) return null
    return (agents || []).find(a => a && (a.id === ref || a.friendly_name === ref)) || null
  }

  const existingDelegates = messages.filter(m => m && (m.type === 'delegate' || m._evType === 'delegate'))
  const existingReports = messages.filter(m => m && (m.type === 'report' || m._evType === 'report'))
  const chatReports = messages.filter(m => m && m.type === 'chat' && (
    m.metadata?.type === 'report' ||
    /^\*\*[^*\n]+ report(?:\s*\(closed\))?:\*\*/.test(String(m.text || ''))
  ))

  const expanded = []
  for (const m of messages) {
    expanded.push(m)
    if (!m || !(m.type === 'activity' || m._activity)) continue
    if (m._toolStatus !== 'completed' || m._toolResult?.error) continue
    const { tool, input } = normalizeTaskToolCall(m._toolName, m._toolInput)
    if (!input || input.help) continue
    if (tool === 'delegate') {
      const taskId = extractTaskIdFromCall(
        input,
        m._prettyResult || m._toolResult?.pretty || m._toolResult?.line || '',
        m._resultTaskId || m._toolResult?.task_id || '',
      )
      const hasCard = existingDelegates.some(d =>
        d.from === m.from && (
          (taskId && (d._taskId || d.metadata?.taskId) === taskId && nearInTime(d, m, 60000)) ||
          nearInTime(d, m, 20000)
        )
      )
      if (!hasCard) {
        const taskObj = taskId ? taskById.get(taskId) : null
        const rawTarget = taskObj?.agent || input.agent || input.mint?.name || ''
        const targetAgent = findAgent(rawTarget)
        const toId = targetAgent?.id || (String(rawTarget).startsWith('fleet:') ? String(rawTarget) : String(rawTarget))
        const toLabel = targetAgent?.friendly_name || String(rawTarget).replace(/^fleet:/, '')
        const inlineMsg = typeof input.message === 'string' ? input.message : ''
        const taskMsg = typeof taskObj?.message === 'string' ? taskObj.message : ''
        const message = taskMsg.length > inlineMsg.length ? taskMsg : inlineMsg
        const criteria = Array.isArray(input.acceptance_criteria) && input.acceptance_criteria.length
          ? input.acceptance_criteria
          : (Array.isArray(taskObj?.acceptance_criteria) ? taskObj.acceptance_criteria : [])
        const card = {
          type: 'delegate',
          _evType: 'delegate',
          from: m.from,
          recipients: toId ? [toId] : [],
          timestamp: m.timestamp,
          _dbId: m._dbId ? `${m._dbId}:delegate` : undefined,
          _taskId: taskId,
          _toLabel: toLabel,
          _description: input.description || taskObj?.description || (taskId ? `Task ${taskId}` : 'Task delegated'),
          _message: message,
          _criteria: criteria,
        }
        expanded.push(card)
        existingDelegates.push(card)
      }
    } else if (tool === 'tlda/report' && typeof input.summary === 'string' && input.summary) {
      const taskId = String(input.task_id || '')
      const matchingExisting = existingReports.find(r =>
        r.from === m.from && ((taskId && (r._taskId || r.task_id || r.metadata?.taskId) === taskId) || nearInTime(r, m, 20000))
      )
      if (matchingExisting && taskId && !matchingExisting._taskId && !matchingExisting.task_id) {
        matchingExisting._taskId = taskId
      }
      const hasReport = Boolean(matchingExisting) || chatReports.some(c =>
        c.from === m.from && ((taskId && c.metadata?.taskId === taskId) || String(c.text || '').includes(input.summary) || nearInTime(c, m, 20000))
      )
      if (!hasReport) {
        const card = {
          type: 'report',
          _evType: 'report',
          from: m.from,
          recipients: [],
          text: input.summary,
          _summary: input.summary,
          _taskId: taskId,
          timestamp: m.timestamp,
          _dbId: m._dbId ? `${m._dbId}:report` : undefined,
        }
        expanded.push(card)
        existingReports.push(card)
      }
    }
  }

  const summaryByDoneIndex = new Map()
  const dropIndices = new Set()

  for (let i = 0; i < expanded.length; i++) {
    const r = expanded[i]
    if (!r || !(r.type === 'report' || r._evType === 'report')) continue
    const summary = String(r._summary || r.text || '').trim()
    const taskId = String(r._taskId || r.task_id || r.metadata?.taskId || '')
    const coveredByChat = chatReports.some(c =>
      c.from === r.from && (
        (taskId && c.metadata?.taskId === taskId && nearInTime(c, r, 60000)) ||
        (summary && String(c.text || '').includes(summary)) ||
        nearInTime(c, r, 20000)
      )
    )
    if (coveredByChat) {
      dropIndices.add(i)
      continue
    }
    let matchedDoneIdx = -1
    for (let j = 0; j < expanded.length; j++) {
      const d = expanded[j]
      if (!d || !(d.type === 'task_done' || d._evType === 'task_done')) continue
      const dAgent = d._agent || d.from
      if (dAgent !== r.from) continue
      const dTaskId = String(d._taskId || d.task_id || d.metadata?.taskId || '')
      if ((taskId && dTaskId && taskId === dTaskId && nearInTime(d, r, 60000)) || (!taskId && nearInTime(d, r, 20000)) || (taskId && !dTaskId && nearInTime(d, r, 20000))) {
        if (!summaryByDoneIndex.has(j) && !d._summary) {
          matchedDoneIdx = j
          break
        }
      }
    }
    if (matchedDoneIdx !== -1 && summary) {
      summaryByDoneIndex.set(matchedDoneIdx, summary)
      dropIndices.add(i)
    }
  }

  const result = []
  for (let i = 0; i < expanded.length; i++) {
    if (dropIndices.has(i)) continue
    const m = expanded[i]
    if (summaryByDoneIndex.has(i)) {
      result.push({ ...m, _summary: summaryByDoneIndex.get(i) })
    } else if (m && (m.type === 'report' || m._evType === 'report')) {
      let resolvedTaskId = m._taskId || m.task_id || m.metadata?.taskId || ''
      if (!resolvedTaskId) {
        const agentTasks = (tasks || []).filter(t => t && t.agent === m.from)
        if (agentTasks.length === 1) resolvedTaskId = agentTasks[0].id
      }
      result.push({
        ...m,
        _evType: 'report',
        _summary: m._summary || m.text || '',
        _taskId: resolvedTaskId,
      })
    } else {
      result.push(m)
    }
  }
  return result
}

/** Keep the original message envelope while selecting a version's content. */
export function chatMessageVersion(original, amendments, viewIndex = amendments.length, controls = true) {
  if (!amendments.length) return original
  const versions = [original, ...amendments]
  const index = Math.max(0, Math.min(viewIndex, versions.length - 1))
  const selected = versions[index]
  const metadata = { ...(original.metadata || {}), ...(selected.metadata || {}) }
  const oid = esc(String(original._dbId))
  const label = `<span class="amend-vlabel">V${index + 1}</span>`
  const arrow = (dir, disabled, title, glyph) => `<button class="amend-arrow"${disabled ? ' disabled' : ''} data-orig="${oid}" data-total="${versions.length}" data-dir="${dir}" title="${title}">${glyph}</button>`
  const stepper = `<span class="amend-versions" data-orig="${oid}">${controls ? arrow('back', index === 0, 'older version', '◀') : ''}${label}${controls ? arrow('fwd', index === versions.length - 1, 'newer version', '▶') : ''}</span>`
  return { ...original, text: selected.text, metadata,
    _inlineAttachments: selected._inlineAttachments || metadata.inline_attachments || original._inlineAttachments,
    _amendStepper: stepper }
}

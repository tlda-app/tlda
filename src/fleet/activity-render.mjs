// activity-render.mjs — Standalone activity card renderer.
//
// Extracted from activity.mjs for use in tldraw FleetChatShape
// without module-global dependencies.
//
// Usage:
//   import { renderActivityGroup } from './activity-render.mjs'
//   const html = renderActivityGroup(group, ctx)
//
// ctx = {
//   agentLabel:      (id) => string,
//   getNickClass:    (id) => string,
//   getAgents:       () => agents[],
//   renderMarkdown:  (escapedHtml) => html,
//   highlightSyntax: (code, lang) => html,
//   langFromFilePath: (path) => string,
//   preambleMacros:  Record<string, string> — KaTeX macros from current doc
// }

import katex from 'katex'
import { agentNameHtml, attachmentTokenHtml, resolveInlineAttachments } from './chat-render.mjs'
import { normalizePrettyResult } from '../../shared/activity-pretty-result.mjs'
import { isDelegationHelpCall } from '../../shared/activity-tool-classification.mjs'
import { delegateHelpMarkdown } from '../../shared/spawn-model-validation.mjs'
import { normalizeChatDisplayMathDelimiters } from '../../shared/chat-math-normalize.mjs'
import { formatShellCommand } from './format-shell-command.mjs'
import { foldsPast, foldsPastText } from '../../shared/chat-fold.mjs'
import { isFullyMarked } from '../../shared/terminal-system-markers.mjs'
import { log } from '../logger.ts'

// --- Pure helpers (copied from utils.mjs) ---

// Element ids for rendered cards, derived from what the card contains rather
// than drawn at random.
//
// These strings are written into the chat panel with `dangerouslySetInnerHTML`,
// and React only touches the DOM when the string it is handed differs from the
// last one. A random id made every re-render differ, so any render that missed
// the group cache destroyed and rebuilt the row's subtree — discarding the
// activity card, its expand state and its mount stamp — while the content it
// displayed was identical.
//
// Nothing looks these ids up: no `getElementById`, no `for=`, and the fold
// toggle finds its own card with `closest()`. They only have to be stable and
// distinct between different cards.
function stableId(prefix, ...parts) {
  let hash = 0x811c9dc5
  const source = parts.join('\u0000')
  for (let i = 0; i < source.length; i++) {
    hash ^= source.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${prefix}-${hash.toString(36).padStart(6, '0').slice(-6)}`
}

export function esc(s) {
  if (s == null) return ''
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
}

function copySourceTemplate(text) {
  return `<template class="code-block-copy-source">${esc(text)}</template>`
}

// --- Constants ---

// The activity noise list lives in shared/activity-tool-classification.mjs and
// is applied at extraction, in the daemon. Two copies of it stood here for the
// renderer to consult and NOTHING consulted them -- so the one a reader found
// first was the one that could never be right. Deleted rather than corrected.


// --- Pretty-print tool results ---

const MARKDOWN_PRETTY_TOOLS = new Set([
  'inbox',
  'tlda/inbox',
  'mcp/tlda/inbox',
  'mcp__tlda__inbox',
])

function normalizedToolName(toolName) {
  return String(toolName || '').toLowerCase().replace(/^mcp__/, 'mcp/').replace(/__/g, '/')
}

const SEMANTIC_RANGE_KEYS = new Set([
  'since', 'after', 'before', 'until', 'page', 'page_size', 'pageSize', 'limit',
  'cursor', 'nextCursor', 'context', 'context_before', 'context_after',
])

function stableSemanticJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableSemanticJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stableSemanticJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

// The fleet's own thread and search reads, by exact name: Muse's `web_search`
// and the hosted `document_search` are not fleet chat searches.
function semanticOperationKind(toolName) {
  const tool = normalizedToolName(toolName)
  if (/(^|\/)thread$/.test(tool)) return 'thread'
  if (/(^|\/)search$/.test(tool) && !/web/.test(tool)) return 'search'
  return ''
}

export function semanticOperationDescriptor(toolName, input, arg, ts, caller = '') {
  const kind = semanticOperationKind(toolName)
  if (!kind) return null
  const rawInput = input && typeof input === 'object' ? input : {}
  const view = {}
  const inspected = {}
  for (const [key, value] of Object.entries(rawInput)) {
    if (key.startsWith('_semantic')) continue
    if (SEMANTIC_RANGE_KEYS.has(key)) inspected[key] = value
    else view[key] = value
  }
  const argText = String(arg || rawInput.query || rawInput.filter || '')
  const query = String(rawInput.query || rawInput.q || (kind === 'search' ? argText : '') || '')
  const filterExpression = String(rawInput.filter || rawInput.filterExpression || (kind === 'thread' ? argText : '') || '')
  const semanticIdentity = {
    kind,
    caller,
    query,
    filterExpression,
    agent: rawInput.agent || rawInput.from || rawInput.to || '',
    role: rawInput.role || '',
    type: rawInput.type || rawInput.eventType || '',
    types: rawInput.types || '',
    task_id: rawInput.task_id || rawInput.task || '',
    project: rawInput.project || rawInput.currentProject || '',
    view,
  }
  return {
    descriptorShape: 'SemanticChatOperationDescriptor',
    kind,
    // The query text remains the recorded call. `caller` is the lexical
    // environment in which the card must evaluate `me` when it is reopened.
    caller,
    tool: toolName || '',
    arg: argText,
    query,
    filterExpression,
    view: Array.isArray(rawInput._semanticInspectedPages)
      ? { ...view, _semanticInspectedPages: rawInput._semanticInspectedPages }
      : view,
    inspected,
    semanticKey: stableSemanticJson(semanticIdentity),
    generatedAt: ts || null,
  }
}

function toolFailed(item) {
  return Boolean(item._toolResult?.error) || item._toolStatus === 'error'
}

function mergeSemanticInspected(host, item) {
  const pages = host._semanticInspectedPages || []
  const desc = semanticOperationDescriptor(item._toolName, item._toolInput, item._toolArg, item.timestamp, item.from)
  if (desc) pages.push({ ...desc.inspected, generatedAt: desc.generatedAt })
  host._semanticInspectedPages = pages
  host._toolInput = { ...(host._toolInput || {}), _semanticInspectedPages: pages }
  host._semanticMergedCount = (host._semanticMergedCount || 1) + 1
}

function mergePrettyResultOntoHost(host, item) {
  if (!item._prettyResult) return
  if (!host._prettyResult) host._prettyResult = item._prettyResult
}

function renderSemanticOperationResult(toolName, text, ctx, input, ts, arg = '', caller = '') {
  const kind = semanticOperationKind(toolName)
  const descriptor = semanticOperationDescriptor(toolName, input, arg, ts, caller)
  if (!descriptor) return null
  const json = esc(JSON.stringify(descriptor))
  const key = esc(descriptor.semanticKey)
  // A thread is drawn as the thread visualization and nothing else. Skip: "they
  // were supposed to render literally the same thing out of the database... so
  // they're not supposed to fucking have changed the UI." The search card's
  // shell -- its open/collapse button and its "inspected" line -- was never part
  // of that picture, so the mount point is bare and renderThreadRows draws the
  // card. The one control the picture lacked is the floating collapse the view
  // puts in the left gutter.
  if (kind === 'thread') {
    return `<div class="semantic-operation-body" data-semantic-key="${key}" data-semantic-operation="${json}"></div>`
  }
  // No expand control. A search card shows every result it has: the clipped
  // preview it used to expand FROM was deleted in 9496c3322, on Skip's
  // instruction that we were "over-truncating search results which are already
  // truncated for us" -- and the button outlived its mechanism by two days,
  // doing nothing but relabelling itself. Skip, 2026-08-19 05:37 EDT: "there are
  // four results. It shows the four results. If there's nothing to expand, don't
  // put a fucking expand button."
  //
  // The controls for there being MORE are inside the view and are each already
  // conditional on having something to reveal: the per-group "Show N more" when
  // a group exceeds its initial limit, and "More" when the server has another
  // page.
  return `<div class="semantic-chat-operation semantic-search-operation" data-semantic-key="${key}">
    <div class="semantic-operation-body" data-semantic-operation="${json}"></div>
  </div>`
}

function renderPrettyResult(toolName, text, ctx, input, ts, arg = '', attachments, failed = false) {
  text = normalizePrettyResult(text)
  const tool = normalizedToolName(toolName)
  if (tool.includes('screenshot')) {
    return renderScreenshotResult(text)
  }
  if (tool === 'schedulewakeup') {
    return renderScheduleResult(text, input, ts)
  }
  if (tool === 'view' || tool.endsWith('/view')) {
    return renderViewResult(toolName, text, ctx, attachments)
  }
  if (MARKDOWN_PRETTY_TOOLS.has(tool)) {
    return renderMarkdownPrettyResult(toolName, text, ctx)
  }
  // The choices are the whole answer and stay visible in full.
  if (isDelegationHelpCall(toolName, input)) {
    const choices = failed ? null : delegateHelpMarkdown(text)
    return renderMarkdownBlock(choices ? '' : 'delegation choices', choices ?? text, ctx, { fold: false })
  }
  if (input?._unknownCodexToolKind) {
    recordUnknownCodexToolKind(input._unknownCodexToolKind)
    return renderMarkdownPrettyResult(toolName, text, ctx)
  }
  // esc() first, like every other renderMarkdown call site: the renderer takes
  // escaped input (see this file's header), and this path alone handed it raw
  // tool output -- so a result containing markup was the one surface that could
  // put it into the page.
  const md = ctx.renderMarkdown ? ctx.renderMarkdown(esc(text)) : esc(text)
  return `<div class="tool-pretty-result">${md}</div>`
}

const UNKNOWN_KIND_TELEMETRY_LIMIT = 32
const reportedUnknownCodexToolKinds = new Set()
let reportedUnknownCodexToolOverflow = false

function recordUnknownCodexToolKind(kind) {
  const name = String(kind || '').trim() || 'unknown'
  if (reportedUnknownCodexToolKinds.has(name)) return
  if (reportedUnknownCodexToolKinds.size >= UNKNOWN_KIND_TELEMETRY_LIMIT) {
    if (!reportedUnknownCodexToolOverflow) {
      reportedUnknownCodexToolOverflow = true
      log.metric('activity-render', 'unknown Codex tool kind limit reached', {
        unknownKindCount: reportedUnknownCodexToolKinds.size,
        limit: UNKNOWN_KIND_TELEMETRY_LIMIT,
      })
    }
    return
  }
  reportedUnknownCodexToolKinds.add(name)
  log.metric('activity-render', 'unknown Codex tool kind rendered', {
    kind: name,
    unknownKindCount: reportedUnknownCodexToolKinds.size,
    limit: UNKNOWN_KIND_TELEMETRY_LIMIT,
  })
}

function renderMarkdownPrettyResult(toolName, text, ctx) {
  return renderMarkdownBlock(humanizeToolName(toolName), text, ctx)
}

// The mount point for the chat's one collapse control -- the floating
// `.semantic-operation-collapse` the thread card and the delegate card use
// (FleetChatShape.tsx useFloatingCollapse). It rides the fold's left edge at
// the viewport's middle, so a fold opened onto something long can still be
// closed from wherever the reader has scrolled to. The shell is empty here;
// FleetChatShape mounts the button into it and shows it only while the fold
// is open. `kind` names how that fold closes.
export function foldCollapseShell(kind) {
  return `<div class="semantic-operation-expanded-shell fold-collapse-shell" data-fold-kind="${kind}"></div>`
}

// A block of markdown under a tool line, folded to a few lines with the
// existing "N lines — show all" control when it is long.
function renderMarkdownBlock(label, text, ctx, { fold = true } = {}) {
  const lines = String(text || '').split('\n')
  const h = ctx?.foldHeights?.toolMarkdown ?? 12
  const shouldFold = fold && foldsPast(lines.length, h)
  const maxH = shouldFold ? `max-height:${(h * 1.4).toFixed(1)}em;` : ''
  const foldStyle = shouldFold ? ` style="${maxH}"` : ''
  const foldCls = shouldFold ? ' code-collapsed' : ''
  const toggleHtml = shouldFold
    ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('.fold-body');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse'}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lines.length} lines — show all'}})(this)">${lines.length} lines — show all</span>`
    : ''
  const md = ctx.renderMarkdown ? ctx.renderMarkdown(esc(text)) : esc(text)
  const header = label || toggleHtml ? `<div class="code-block-header"><span class="code-block-lang">${esc(label)}</span>${toggleHtml}</div>` : ''
  return `<div class="tool-pretty-result tool-pretty-markdown code-block-wrap${shouldFold ? ' fold-collapsible' : ''}">${shouldFold ? foldCollapseShell('code') : ''}
    ${header}
    <div class="pretty-msg-body fold-body${foldCls}"${foldStyle}>${md}</div>
  </div>`
}

// Format remaining ms-until-fire as "in Xm Ys" / "in Ys" / "fired". Shared shape
// with the chat-shape ticker that re-ticks the card each second.
/**
 * How long a wait has been going, as the only number worth showing for it.
 *
 * Not a count of polls: how often the harness checks is its business. Skip is
 * looking at this to know whether a thing is still going and for how long.
 */
export function waitingElapsedLabel(sinceMs, nowMs = Date.now()) {
  const seconds = Math.max(0, Math.floor((nowMs - sinceMs) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m`
}

export function scheduleTimeLabel(fireAt) {
  const r = Math.ceil((fireAt - Date.now()) / 1000)
  if (r <= 0) return 'fired'
  const min = Math.floor(r / 60)
  const sec = r % 60
  return min > 0 ? `in ${min}m ${sec}s` : `in ${sec}s`
}

function renderScheduleResult(text, input, ts) {
  const timeMatch = text.match(/scheduled for ([\d:]+)\s*\(in (\d+)s\)/)
  const fireTime = timeMatch ? timeMatch[1] : ''
  const delaySec = timeMatch ? parseInt(timeMatch[2], 10) : 0
  // Absolute fire epoch = when the tool ran (the event timestamp) + the delay.
  // Anchoring on the event timestamp keeps it correct and date-aware across
  // re-renders; the clock-time string alone can't tell today from tomorrow.
  let fireAt = 0
  if (delaySec > 0) {
    // timestamps come through as epoch ms (number/numeric-string) or ISO.
    let base = Date.now()
    if (ts != null) {
      const n = typeof ts === 'number' ? ts
        : /^\d+$/.test(String(ts)) ? Number(ts)
        : Date.parse(ts)
      if (Number.isFinite(n)) base = n
    }
    fireAt = base + delaySec * 1000
  }
  const timeLabel = fireAt ? scheduleTimeLabel(fireAt) : 'scheduled'
  const reason = input?.reason || ''
  return `<div class="tool-pretty-result tool-pretty-schedule"${fireAt ? ` data-fire-at="${fireAt}"` : ''}>
    <span class="schedule-icon">⏱</span>
    <span class="schedule-time">${esc(timeLabel)}</span>
    ${fireTime ? `<span class="schedule-at">@ ${esc(fireTime)}</span>` : ''}
    ${reason ? `<span class="schedule-reason">— ${esc(reason)}</span>` : ''}
  </div>`
}

// A view result is reader content: measured text plus captures referenced by
// uploaded fleet URLs in its own markdown, so it draws as the markdown card.
// One line is transport, not content: the daemon extracts a tool result's
// first image block to a box-local /tmp file and appends "image:<path>" to
// the text (the transport the screenshot card consumes). For a view result
// that path is dead -- its images arrive as the uploaded URLs -- so exactly
// that line is dropped, never other content.
function renderViewResult(toolName, text, ctx, attachments) {
  const cleaned = String(text || '')
    .split('\n')
    .filter(line => !/^image:\/tmp\/[^\s]+\.png\s*$/.test(line))
    .join('\n')
  const images = []
  const body = cleaned.split('\n').filter(line => {
    if (/^!\[[^\]]*\]\(image#\d+\)$/.test(line.trim())) { images.push(line); return false }
    return true
  }).join('\n')
  const pixels = images.length ? resolveInlineAttachments(images.join('\n\n'), attachments,
    ctx.renderMarkdown || (text => text)) : ''
  return (pixels ? `<div class="view-captures">${pixels}</div>` : '') + renderMarkdownPrettyResult(toolName, body, ctx)
}

function renderScreenshotResult(text) {
  // Extract saved image path (injected by daemon as "image:/tmp/tlda-ss-*.png")
  const pathMatch = text.match(/image:(\/tmp\/[^\s\n]+\.png)/i)
  if (pathMatch) {
    const imgPath = pathMatch[1]
    const src = `/api/file?path=${encodeURIComponent(imgPath)}`
    const label = text.split('\n')[0].trim() || 'Screenshot'
    return `<div class="tool-pretty-result tool-pretty-screenshot">
      <div class="pretty-result-header">${esc(label)}</div>
      <img class="chat-image" src="${esc(src)}" alt="${esc(label)}" onerror="this.style.display='none'">
    </div>`
  }
  // Screenshot failed or no image data
  const label = text.trim() || 'screenshot failed'
  return `<div class="tool-pretty-result tool-pretty-screenshot"><div class="pretty-result-header" style="opacity:0.5">${esc(label)}</div></div>`
}

// The range view, in rows. Skip settled the unit after seeing five and three on
// screen: "it can't be five messages, it's gotta be like three, two", and "not
// the message scale, like, the thing scale" -- one row is one thing, message or
// activity entry. Overridable per user; these are the defaults.
const THREAD_FRONT = 3
const THREAD_TAIL = 2

function threadCounts(ctx) {
  const front = Number(ctx?.threadRange?.front)
  const tail = Number(ctx?.threadRange?.tail)
  return {
    front: Number.isFinite(front) && front >= 0 ? front : THREAD_FRONT,
    tail: Number.isFinite(tail) && tail >= 0 ? tail : THREAD_TAIL,
  }
}

// One thread row. `msg` is an ordinary message ({ timestamp, from, to, body },
// plus `message`, the converted event whose attachments its {{att:N}} name),
// a tool-activity event ({ timestamp, activity }) whose `activity` is a
// renderActivityGroup item, or an unparsed blob ({ raw }).
function renderThreadMsg(msg, ctx) {
  if (msg.activity) {
    return `<div class="pretty-thread-activity">${renderActivityGroup([msg.activity], ctx)}</div>`
  }
  if (msg.raw != null) {
    const rawText = String(msg.raw)
    return `<div class="chat-line"><div class="pretty-msg-body">${ctx.renderMarkdown ? ctx.renderMarkdown(esc(rawText)) : esc(rawText)}</div></div>`
  }
  const from = String(msg.from ?? '')
  const to = String(msg.to ?? '')
  const fromCls = ctx.getNickClass ? ctx.getNickClass(from) : 'chat-nick'
  const toCls = ctx.getNickClass ? ctx.getNickClass(to) : 'chat-nick'
  let shortTs = String(msg.timestamp ?? '').replace(/^\d+\/\d+\/\d+,?\s*/, '')
  // Extract shadow version hash if present (format: "time @hash")
  let verHtml = ''
  const verMatch = shortTs.match(/\s*@([a-f0-9]{7})$/)
  if (verMatch) {
    shortTs = shortTs.replace(/\s*@[a-f0-9]{7}$/, '')
    verHtml = ` <span class="pretty-ver">@${verMatch[1]}</span>`
  }
  const body = String(msg.body ?? '').trim()
  const bodyHtml = (ctx.renderMarkdown ? ctx.renderMarkdown(esc(body)) : esc(body))
    .replace(/\{\{att:(\d+)\}\}/g, (_, idx) => attachmentTokenHtml(msg.message, msg.message?._inlineAttachments, idx).html)
  const isFromUser = from === 'skip' || from === 'Skip'
  const userClass = isFromUser ? ' from-user' : ''
  return `<div class="chat-line${userClass}" data-msg-from="${esc(from)}">
      <span class="chat-ts">${esc(shortTs)}${verHtml}</span>
      <span class="chat-nick ${fromCls}">${agentNameHtml(from)}</span>
      <span class="chat-arrow">→</span>
      <span class="chat-nick ${toCls}">${agentNameHtml(to)}</span>
      <div class="pretty-msg-body">${bodyHtml}</div>
    </div>`
}

// The thread visualization: first FRONT + gap marker + last TAIL, so both ends
// are visible and Skip can see the time range of what was actually read. The
// gap marker doubles as the expand button, and every hidden row is already
// here — the caller holds the messages the thread call returned, so expanding
// reveals the middle instead of another ellipsis.
export function renderThreadRows(msgs, ctx, headerText = '') {
  const list = Array.isArray(msgs) ? msgs : []
  const header = headerText ? `<div class="pretty-result-header">${esc(headerText)}</div>` : ''
  const { front, tail } = threadCounts(ctx)
  let rows
  if (list.length > front + tail) {
    const hiddenCount = list.length - front - tail
    const hiddenRows = list.slice(front, list.length - tail).map(m => renderThreadMsg(m, ctx)).join('')
    rows = list.slice(0, front).map(m => renderThreadMsg(m, ctx)).join('')
      + `<div class="pretty-expand-btn" data-fold-id="thread-middle">… ${hiddenCount} messages …</div>`
      + `<div class="pretty-more-rows" data-fold-id="thread-middle" style="display:none">${hiddenRows}</div>`
      + (tail ? list.slice(-tail).map(m => renderThreadMsg(m, ctx)).join('') : '')
  } else {
    rows = list.map(m => renderThreadMsg(m, ctx)).join('')
  }
  // The card has no height bound of its own. Skip, after seeing one: "there's no
  // fucking expand button, and you click it and just, like, I don't know what
  // the fuck. It's literally click to expand to something you can expand. And
  // the fucking first expand is invisible... just let me see the fucking
  // [thread]." So the card is the picture and nothing else: front rows, the gap
  // marker, tail rows. The marker is the one expand and it is visible where the
  // picture puts it, in the middle.
  return `<div class="tool-pretty-result tool-pretty-thread">${header}${rows}</div>`
}

// --- Tool helpers ---

export function unwrapToolCall(toolName, input) {
  const raw = String(toolName || '')
  if (
    (raw === 'call_mcp_tool' || raw.endsWith(':call_mcp_tool')) &&
    input &&
    typeof input === 'object' &&
    input.ServerName === 'tlda' &&
    typeof input.ToolName === 'string'
  ) {
    return {
      toolName: `tlda/${input.ToolName}`,
      input: input.Arguments && typeof input.Arguments === 'object' ? input.Arguments : {},
    }
  }
  return { toolName: raw, input }
}

export function humanizeToolName(name) {
  let n = (name || '').replace(/^mcp[/_]+/, '').replace(/__/g, '/').replace(/^tlda\./, 'tlda/')
  if (n === 'report') n = 'tlda/report'
  if (n === 'task-append' || n === 'task_append') n = 'tlda/task-append'
  const shorts = { 'tlda/chat': 'chat', 'tlda/delegate': 'delegate', 'tlda/task_done': 'done',
    'tlda/interrupt': 'interrupt', 'tlda/label_agent': 'label', 'tlda/respawn': 'respawn',
    'tlda/spawn': 'spawn', 'tlda/name_agent': 'name', 'tlda/search': 'search' }
  return shorts[n] || n
}

// The call, written the way a call is written: the function, then its arguments
// in the order the call made them. Values are clipped so one long string
// argument (a Write's content, a Bash heredoc) can't push the arguments after it
// off the row — every argument stays named even when its value elides. The caps
// are set above what the row carried before this (one unclipped value), so no
// call reads shorter than it used to.
const CALL_ARG_VALUE_MAX = 80
const CALL_ARGS_MAX = 240

function callArgValue(value) {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > CALL_ARG_VALUE_MAX ? `${oneLine.slice(0, CALL_ARG_VALUE_MAX - 1)}…` : oneLine
}

function callArgEntries(input) {
  return input && typeof input === 'object'
    ? Object.entries(input).filter(([key]) => !key.startsWith('_semantic') && key !== '_unknownCodexToolKind' && key !== 'edit_operation')
    : []
}

// The task a report or delegate call is about: named in its arguments, or, for
// a delegate (a mint names none), in the result the call returned.
export function callTaskId(input, prettyResult = '', resultTaskId = '') {
  if (input?.task_id) return String(input.task_id)
  if (resultTaskId) return String(resultTaskId)
  const match = String(prettyResult || '').match(/\bfleet:[0-9a-f]{4}-[0-9a-z]{6,}\b/)
  return match ? match[0] : ''
}

// The four task operations share one activity card. Chat lifecycle cards and
// unrelated tool rows keep their own renderers.
export function taskCallDescriptor(t) {
  const { toolName, input = {} } = unwrapToolCall(t._toolName, t._toolInput || {})
  const tool = humanizeToolName(toolName)
  const kind = tool === 'delegate' && !input.help ? 'delegate'
    : tool === 'tlda/report' ? (input.close || (input.pass && input.close !== false) ? 'close' : 'report')
    : ['tlda/task-append', 'tlda/task_append'].includes(tool) ? 'append' : ''
  if (!kind) return null
  const result = String(t._prettyResult || t._toolResult?.line || '')
  return {
    kind, input, toolName: t._toolName, from: t.from,
    taskId: callTaskId(input, result, t._resultTaskId),
    title: input.description || result.match(/(?:Closed task:|for task:) (.+?)\.?$/)?.[1] || '',
    body: String(kind === 'report' || kind === 'close' ? input.summary || '' : input.message || ''),
    result, status: t._toolStatus, error: t._toolResult?.error || '',
    timestamp: t._activityLatency?.jsonlTs || t.timestamp,
    duration: t._toolDuration, attachments: t._inlineAttachments || [],
    callId: t._toolCallId || '', eventId: t._dbId || null,
  }
}

function taskCallWindow(call) {
  const end = Date.parse(call.timestamp)
  const duration = typeof call.duration === 'object'
    ? Number(call.duration?.secs || 0) * 1000 + Number(call.duration?.nanos || 0) / 1e6
    : Number(call.duration || 0)
  return { start: end - Math.max(duration, 60_000), end: end + 1000 }
}

// Reads only existing task/event routes. A file argument records its path, not
// its contents; recover the actual operation from its stored lifecycle event,
// never from the file as it happens to exist today or the latest whole brief.
export async function resolveTaskCall(call, request, search) {
  let taskId = call.taskId
  let body = call.body
  const recoverBody = call.status === 'completed' && !call.error
    && !/queued durably|not confirmed|held locally|delivery unknown|task remains open/i.test(call.result)
  if (!recoverBody && !taskId) return call
  const window = taskCallWindow(call)
  const inWindow = event => {
    const at = Date.parse(event.timestamp)
    return at >= window.start && at <= window.end && (event.from || event.from_id) === call.from
  }
  if (recoverBody && ['report', 'close'].includes(call.kind) && (!taskId || !body)) {
    const rows = await search(`type:report from:${call.from}`, 100, {
      since: new Date(window.start).toISOString(), before: new Date(window.end).toISOString(),
    })
    const matches = rows.filter(row => inWindow(row)
      && (!taskId || row.task_id === taskId)
      && (!body || row.text === body))
    if (matches.length !== 1) throw new Error('The stored report could not be uniquely matched to this call.')
    const event = (await request('event-by-id', { event_id: matches[0].id }))?.event
    if (!event) throw new Error('The stored report is unavailable.')
    taskId = event.task_id
    body = event.text
  }
  if (!taskId) return { ...call, body }
  const task = (await request('task-by-id', { task_id: taskId }))?.task
  if (!task) throw new Error(`Task ${taskId} is unavailable.`)
  if (recoverBody && !body && call.kind === 'delegate') {
    const events = (await request('task-events', { task_id: taskId }))?.events || []
    const matches = events.filter(event => event.type === 'delegate' && inWindow(event))
    if (matches.length !== 1) throw new Error('The stored delegation could not be uniquely matched to this call.')
    body = matches[0].metadata?.message || ''
  }
  if (recoverBody && !body && call.kind === 'append') {
    const text = String(task.message || '')
    const additions = [...text.matchAll(/^### Appended by ([^\n]+)\n(?:<!--[^\n]*-->\n)?\nAt: ([^\n]+)\n\n/gm)]
    const matches = additions.map((match, i) => ({
      from: match[1], timestamp: match[2],
      text: text.slice(match.index + match[0].length, additions[i + 1]?.index ?? text.length)
        .split(/\n\n---\n\n### (?:Handed off to|Delegated to)/)[0].replace(/\n\n---\s*$/, ''),
    })).filter(inWindow)
    if (matches.length !== 1) throw new Error('The stored follow-up could not be uniquely matched to this call.')
    body = matches[0].text
  }
  return { ...call, taskId, body, task, title: task.description || call.title }
}

export function renderTaskCallCard(call, ctx, { expanded = false, details = false, loading = false, error = '' } = {}) {
  const task = call.task || ctx.getTasks?.().find(task => task.id === call.taskId)
  const title = task?.description || call.title || (loading ? 'Loading task…' : 'Task name unavailable')
  const failed = Boolean(call.error) || call.status === 'error'
  const uncertain = /queued durably|not confirmed|held locally|delivery unknown|task remains open/i.test(call.result)
  const completed = call.status === 'completed' && !failed && !uncertain
  const actions = { append: ['Added to', 'Adding to'], delegate: ['Delegated', 'Delegating'], report: ['Reported on', 'Reporting on'], close: ['Closed', 'Closing'] }
  const action = failed ? `${actions[call.kind][1]} failed` : uncertain ? `${actions[call.kind][1]} · not confirmed` : actions[call.kind][completed ? 0 : 1]
  const label = id => esc(ctx.agentLabel?.(id) || id || 'unavailable')
  const owner = call.kind === 'delegate'
    ? `To ${label(call.input.agent || call.input.mint?.name || task?.agent)} · by ${label(call.from)}`
    : `Current owner: ${task?.agent ? label(task.agent) : loading ? 'loading…' : 'unavailable'}`
  const text = call.body || (loading ? 'Loading the message…' : call.input.file ? 'Message unavailable.' : 'No message supplied.')
  const body = resolveInlineAttachments(text, call.attachments, ctx.renderMarkdown || (value => value))
  const long = foldsPastText(text, { lines: 12, chars: 800 })
  const folded = long && !expanded
  const detail = `${call.toolName}\n${JSON.stringify(call.input, null, 2)}${call.result ? `\n\n${call.result}` : ''}${call.taskId ? `\n\nTask: ${call.taskId}` : ''}`
  return `<div class="tool-line tool-pretty-result task-call-card" data-tool-name="${esc(call.toolName)}"${call.callId ? ` data-tool-id="${esc(call.callId)}"` : ''}>`
    + `<div class="task-call-action"><strong>${esc(action)}</strong></div>`
    + `<div class="task-call-title"><em>${esc(title)}</em></div>`
    + `<div class="tool-detail task-call-owner">${owner}</div>`
    + `<div class="pretty-msg-body fold-body${folded ? ' code-collapsed' : ''}"${folded ? ' style="max-height:16.8em"' : ''}>${body}</div>`
    + (folded || !details
      ? '<div class="task-call-controls">'
        + (folded ? '<button type="button" class="code-block-toggle" data-task-call-open="message">show all</button>' : '')
        + (folded && !details ? '<span class="task-call-controls-sep" aria-hidden="true">|</span>' : '')
        + (details ? '' : '<button type="button" class="code-block-toggle" data-task-call-open="details">details</button>')
        + '</div>'
      : '')
    + (failed || uncertain ? `<div class="tool-detail">${esc(call.error || call.result)}</div>` : '')
    + (error ? `<div class="tool-detail">${esc(error)}</div>` : '')
    + (details ? `<pre class="tool-detail">${esc(detail)}</pre>` : '')
    + '</div>'
}

// The act a report or delegation performed, in one line.
export function taskCallActLine(toolName, rawInput, resultTaskId = '') {
  const { toolName: unwrappedName, input } = unwrapToolCall(toolName, rawInput)
  const tool = humanizeToolName(unwrappedName)
  if (!input || typeof input !== 'object') return ''
  if ((tool === 'tlda/task-append' || tool === 'tlda/task_append') && input.task_id) {
    return `appended to task ${input.task_id}`
  }
  if (tool === 'tlda/report' && input.task_id) {
    return `${input.close ? 'closed task' : 'reported on task'} ${input.task_id}${input.verified ? ' (verified)' : ''}`
  }
  if (tool === 'delegate') {
    if (input.help) return 'listed delegation choices'
    const desc = input.description ? ` → ${input.description}` : ''
    const task = resultTaskId || input.task_id ? ` [${resultTaskId || input.task_id}]` : ''
    if (input.mint && typeof input.mint === 'object') {
      return `minted ${input.mint.name || 'an agent'}${input.mint.model ? ` (${input.mint.model}${input.mint.effort ? `, ${input.mint.effort}` : ''})` : ''}${desc}${task}`
    }
    if (input.agent) return `${input.task_id ? 'handed task to' : 'delegated to'} ${input.agent}${desc}${task}`
  }
  return ''
}

// A file tool's act from its own arguments, so the row leads with the file's
// name rather than a path clipped before it.
export function fileToolActLine(toolName, input) {
  if (!input || typeof input !== 'object') return ''
  const tool = String(toolName || '').toLowerCase()
  if (tool === 'filechange' && Array.isArray(input.files) && input.files.length) {
    const names = input.files.map(f => String(f).split('/').pop()).filter(Boolean)
    if (names.length) return `edited ${names.join(', ')}`
  }
  const file = input.file_path || input.path || ''
  if (!file || typeof file !== 'string') return ''
  const name = file.split('/').pop()
  if (tool === 'read') {
    const start = Number(input.offset)
    const count = Number(input.limit)
    if (Number.isFinite(start) && start > 0 && Number.isFinite(count) && count > 0) return `read ${name} lines ${start}–${start + count - 1}`
    if (Number.isFinite(start) && start > 0) return `read ${name} from line ${start}`
    return `read ${name}`
  }
  if (tool === 'edit' || tool === 'multiedit') return `edited ${name}`
  return ''
}

export function formatActivityDuration(duration) {
  if (duration == null || duration === '' || typeof duration === 'boolean') return ''
  let ms = NaN
  if (typeof duration === 'number') {
    ms = duration
  } else if (typeof duration === 'object') {
    if (duration.secs != null || duration.nanos != null) {
      const secs = Number(duration.secs ?? 0)
      const nanos = Number(duration.nanos ?? 0)
      if (Number.isFinite(secs) && Number.isFinite(nanos) && secs >= 0 && nanos >= 0) {
        ms = secs * 1000 + nanos / 1e6
      }
    } else if (duration.ms != null || duration.durationMs != null) {
      ms = Number(duration.ms ?? duration.durationMs)
    }
  } else if (typeof duration === 'string') {
    const s = duration.trim()
    if (!s) return ''
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      ms = Number(s)
    } else {
      const msMatch = /^(\d+(?:\.\d+)?)\s*ms$/i.exec(s)
      if (msMatch) {
        ms = Number(msMatch[1])
      } else {
        const sMatch = /^(\d+(?:\.\d+)?)\s*s$/i.exec(s)
        if (sMatch) {
          ms = Number(sMatch[1]) * 1000
        } else {
          const hmMatch = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+(?:\.\d+)?)\s*s)?$/i.exec(s)
          if (hmMatch && (hmMatch[1] || hmMatch[2] || hmMatch[3])) {
            ms = ((Number(hmMatch[1] || 0) * 3600) + (Number(hmMatch[2] || 0) * 60) + Number(hmMatch[3] || 0)) * 1000
          }
        }
      }
    }
  }
  if (!Number.isFinite(ms) || ms < 0) return ''
  const roundedMs = Math.round(ms)
  if (roundedMs < 1000) return `${roundedMs}ms`
  if (ms < 10000) {
    const tenths = Math.round(ms / 100) / 10
    if (tenths < 10) return `${tenths.toFixed(1)}s`
  }
  const totalSecs = Math.round(ms / 1000)
  if (totalSecs < 60) return `${totalSecs}s`
  if (totalSecs < 3600) {
    const mins = Math.floor(totalSecs / 60)
    const secs = totalSecs % 60
    return secs > 0 ? `${mins}m${secs}s` : `${mins}m`
  }
  const totalMins = Math.floor(totalSecs / 60)
  const hours = Math.floor(totalMins / 60)
  const mins = totalMins % 60
  return mins > 0 ? `${hours}h${mins}m` : `${hours}h`
}

// What a call did, from its result digest (shared/activity-result.mjs), as the
// row's one line: the lines a read returned.
export function resultActLine(result) {
  if (!result || typeof result !== 'object') return ''
  if (result.read?.file) {
    const r = result.read
    const name = String(r.file).split('/').pop()
    const range = r.start != null && r.end != null ? ` lines ${r.start}–${r.end}` : ''
    return `read ${name}${range}${r.total != null ? ` of ${r.total}` : ''}`
  }
  return ''
}

// The digest drawn under the row: why it failed and what it produced.
// `shownResult` is the result text when the card draws it in full; its first
// line is then already on the card, and the digest of it is not repeated.
function renderResultDigest(result, ctx, failed, shownResult = '') {
  if (!result || typeof result !== 'object') return failed ? '<div class="tool-detail tool-error">✗ failed</div>' : ''
  let html = ''
  if (failed) html += `<div class="tool-detail tool-error">✗ ${esc(result.error || 'failed')}</div>`
  else if (result.line && !(shownResult && firstNonEmptyLine(shownResult) === result.line)) html += `<div class="tool-detail">${esc(result.line)}</div>`
  return html
}

function firstNonEmptyLine(text) {
  return String(text ?? '').split('\n').map(s => s.trim()).find(Boolean) || ''
}

export function toolCallArgs(input, fallbackArg = '') {
  // `_semantic*` keys are stamped onto _toolInput by the dedup merge, not by the
  // agent — they were never part of the call.
  const entries = callArgEntries(input)
  if (!entries.length) return fallbackArg ? callArgValue(fallbackArg) : ''
  let out = ''
  for (const [key, value] of entries) {
    const part = `${key}: ${callArgValue(value)}`
    if (out && out.length + 2 + part.length > CALL_ARGS_MAX) { out += ', …'; break }
    out = out ? `${out}, ${part}` : part
  }
  return out
}

export function toolCallFullArgs(input, fallbackArg = '') {
  const entries = callArgEntries(input)
  if (!entries.length) return String(fallbackArg || '').trim()
  return entries.map(([key, value]) => {
    const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))
    return `${key}: ${text.trim()}`
  }).join(', ')
}

export function toolToCommand(name, input) {
  if (!name || !input) return ''
  const n = name.toLowerCase().replace(/^mcp__\w+__/, '')
  switch (n) {
    case 'bash': return input.command || ''
    case 'grep': {
      const parts = ['grep']
      if (input['-i']) parts.push('-i')
      if (input.multiline) parts.push('-P')
      if (input['-A']) parts.push(`-A ${input['-A']}`)
      if (input['-B']) parts.push(`-B ${input['-B']}`)
      if (input['-C'] || input.context) parts.push(`-C ${input['-C'] || input.context}`)
      if (input.output_mode === 'files_with_matches') parts.push('-l')
      else if (input.output_mode === 'count') parts.push('-c')
      else parts.push('-n')
      if (input.glob) parts.push(`--include='${input.glob}'`)
      if (input.type) parts.push(`--include='*.${input.type}'`)
      parts.push(`'${(input.pattern || '').replace(/'/g, "'\\''")}'`)
      parts.push(input.path || '.')
      if (input.head_limit) parts.push(`| head -${input.head_limit}`)
      return parts.join(' ')
    }
    case 'read': {
      if (input.offset && input.limit) {
        const end = input.offset + input.limit
        return `sed -n '${input.offset},${end}p' '${input.file_path}'`
      }
      return `cat -n '${input.file_path || ''}'`
    }
    case 'glob': return `find ${input.path || '.'} -name '${input.pattern || ''}'`
    default: return ''
  }
}

export function toolArgSummary(input, toolName) {
  if (!input) return ''
  const n = (toolName || '').toLowerCase()
  if (n === 'name') return `${input.agent} → ${input.friendly_name}`
  if (n === 'label') return `${input.agent}: ${(input.labels || []).join(', ')}`
  if (n === 'delegate') return `${input.agent}: ${input.description || ''}`
  if (n === 'interrupt') return `${input.agent}${input.message ? ' — ' + input.message : ''}`
  if (n === 'chat') return `→${input.to || 'manager'}: ${input.message || ''}`
  if (input.to) return input.to
  if (input.agent) return input.agent
  if (input.file_path) return input.file_path
  if (input.path) return input.path
  if (input.command) return input.command
  if (input.pattern) return input.pattern
  if (input.message) return input.message
  if (input.query) return input.query
  return ''
}

/**
 * Which files hold text a person reads, and which hold code.
 *
 * Skip, 2026-08-25: "gotta make sure we're using the same rendering code
 * throughout so everything works everywhere", after finding `\(` and `\[`
 * showing as literal delimiters "in, at least, like edit tool calls".
 *
 * This is the whole decision, and it was written twice: the Write card asked
 * `/\.md$/` and `/\.tex$/`, and the Edit diff asked only `/\.tex$/` -- so a
 * Write of a Markdown file rendered its prose and math, and an Edit of the same
 * file showed the raw source. One encoding, both cards.
 *
 * Everything not named here stays literal, which is the point: a diff of a .ts
 * file is code, and running code through a prose renderer is the opposite
 * failure.
 */
export function isReaderTexPath(filePath) {
  return /\.tex$/i.test(String(filePath || ''))
}

export function isReaderMarkdownPath(filePath) {
  return /\.(md|markdown|qmd|mdx)$/i.test(String(filePath || ''))
}

export function toolContentDetail(name, input) {
  if (!input) return ''
  const n = (name || '').toLowerCase()
  if (n === 'edit') {
    const ns = input.new_string || ''
    const os = input.old_string || ''
    if (ns && os) {
      const newLines = ns.split('\n').filter(l => l.trim())
      const snippet = newLines[0]?.trim() || ''
      const addCount = ns.split('\n').length
      const delCount = os.split('\n').length
      return snippet ? `+${addCount}/-${delCount}: ${snippet}` : `+${addCount}/-${delCount}`
    }
    return ''
  }
  if (n === 'write') {
    const content = input.content || ''
    const lines = content.split('\n')
    const firstLine = lines.find(l => l.trim())?.trim() || ''
    return firstLine ? `${lines.length} lines: ${firstLine}` : `${lines.length} lines`
  }
  if (n === 'read') {
    const fp = input.file_path || ''
    const offset = input.offset ? ` @${input.offset}` : ''
    const limit = input.limit ? ` (${input.limit} lines)` : ''
    return fp ? `${fp}${offset}${limit}` : ''
  }
  if (n === 'bash') return '' // command is in the arg line
  if (n === 'grep') {
    const pat = input.pattern || ''
    const path = input.path || ''
    return path ? `/${pat}/ in ${path}` : `/${pat}/`
  }
  if (n === 'glob') {
    const pat = input.pattern || ''
    const path = input.path || ''
    return path ? `${pat} in ${path}` : ''
  }
  if (n === 'agent') {
    return input.description || input.prompt || ''
  }
  return ''
}

// --- Rendering helpers (need ctx for highlightSyntax, langFromFilePath, preambleMacros) ---

// Render a block of .tex content with inline KaTeX. Handles:
//   - Blank lines → <br>
//   - Comment lines → shown as-is (dimmed)
//   - Structural commands (\begin, \end, \section, etc.) → <code>
//   - Display math $$...$$ or \[...\], including multiline blocks → KaTeX display mode
//   - Other lines → inline $...$ segments rendered, rest as escaped text
export function renderTexLines(content, macros) {
  const rendered = []
  // Tool-call TeX must accept the same delimiters as ordinary chat. Without
  // this shared normalization, chat rendered \(...\) while Edit/Write cards
  // exposed the literal delimiters, even though both appeared in one thread.
  const lines = normalizeChatDisplayMathDelimiters(content).split('\n')
  let display = null

  const renderDisplay = (tex, fallbackLines) => {
    try { return katex.renderToString(tex.trim(), { displayMode: true, throwOnError: false, macros }) }
    catch { return fallbackLines.map(line => esc(line)).join('<br>') }
  }

  const renderLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed) return '<br>'
    if (trimmed.startsWith('%')) return `<span class="tex-comment">${esc(line)}</span>`
    if (/^\\(begin|end|documentclass|usepackage|chapter|section|subsection|paragraph|label|item|caption)\b/.test(trimmed)) {
      return `<code class="tex-struct">${esc(line)}</code>`
    }
    // Display math: $$...$$ or \[...\]
    const dispMatch = trimmed.match(/^\$\$([\s\S]*)\$\$$/) || trimmed.match(/^\\\[([\s\S]*)\\\]$/)
    if (dispMatch) {
      try { return katex.renderToString(dispMatch[1], { displayMode: true, throwOnError: false, macros }) }
      catch { return `<code>${esc(line)}</code>` }
    }
    // Inline math: split on $...$ segments, render each
    const parts = line.split(/(\$[^$\n]+\$)/)
    if (parts.length === 1) return esc(line) // no math
    return parts.map(p => {
      if (p.length > 2 && p.startsWith('$') && p.endsWith('$')) {
        try { return katex.renderToString(p.slice(1, -1), { displayMode: false, throwOnError: false, macros }) }
        catch { return esc(p) }
      }
      return esc(p)
    }).join('')
  }

  for (const line of lines) {
    if (display) {
      const closeIndex = line.indexOf(display.close)
      display.raw.push(line)
      if (closeIndex >= 0) {
        display.tex.push(line.slice(0, closeIndex))
        rendered.push(renderDisplay(display.tex.join('\n'), display.raw))
        const rest = line.slice(closeIndex + display.close.length)
        display = null
        if (rest.trim()) rendered.push(renderLine(rest))
      } else {
        display.tex.push(line)
      }
      continue
    }

    const trimmed = line.trim()
    const bracketOpen = line.indexOf('\\[')
    const dollarOpen = line.indexOf('$$')
    const hasBracketOpen = bracketOpen >= 0 && (dollarOpen < 0 || bracketOpen < dollarOpen)
    const open = hasBracketOpen
      ? { start: '\\[', close: '\\]', index: bracketOpen }
      : dollarOpen >= 0 ? { start: '$$', close: '$$', index: dollarOpen } : null

    if (!open || (trimmed.startsWith('%')) || (/^\\(begin|end|documentclass|usepackage|chapter|section|subsection|paragraph|label|item|caption)\b/.test(trimmed))) {
      rendered.push(renderLine(line))
      continue
    }

    const before = line.slice(0, open.index)
    if (before.trim()) rendered.push(renderLine(before))
    const texStart = open.index + open.start.length
    const closeIndex = line.indexOf(open.close, texStart)
    if (closeIndex >= 0) {
      rendered.push(renderDisplay(line.slice(texStart, closeIndex), [line]))
      const rest = line.slice(closeIndex + open.close.length)
      if (rest.trim()) rendered.push(renderLine(rest))
      continue
    }

    display = {
      close: open.close,
      tex: [line.slice(texStart)],
      raw: [line],
    }
  }

  if (display) rendered.push(...display.raw.map(line => esc(line)))
  return rendered.join('<br>')
}

export function renderEditDiff(input, ctx, opts = {}) {
  if (typeof input?.old_string !== 'string' || typeof input?.new_string !== 'string') return ''
  const { langFromFilePath, highlightSyntax } = ctx
  // propose_edit names its target `file`; the Edit tool uses `file_path`.
  const filePath = input.file_path || input.file || ''
  const uid = stableId('diff', filePath, input.old_string || '', input.new_string || '', input.diff || '')
  const isTeX = isReaderTexPath(filePath)
  // A diff of a Markdown file is prose, and reads as prose in the Write card
  // already. It rendered as raw source here -- the same file, the same thread,
  // two answers.
  const isMarkdown = !isTeX && isReaderMarkdownPath(filePath) && Boolean(ctx.renderMarkdown)
  const lang = !isTeX && !isMarkdown ? langFromFilePath(filePath) : ''
  const renderSide = (str) => {
    if (isMarkdown) {
      return `<div class="pretty-msg-body diff-md">${ctx.renderMarkdown(esc(str))}</div>`
    }
    if (!isTeX) {
      const escaped = esc(str)
      return `<pre><code>${lang ? highlightSyntax(escaped, lang) : escaped}</code></pre>`
    }
    if (input.canonical_source?.scope) {
      const tex = str.replace(/^\s*\\begin\{[^}]+\}\s*/, '').replace(/\s*\\end\{[^}]+\}\s*$/, '')
      return `<div class="diff-tex">${katex.renderToString(tex, { displayMode: true, throwOnError: false, macros: ctx.preambleMacros || {} })}</div>`
    }
    return `<div class="diff-tex">${renderTexLines(str, ctx.preambleMacros || {})}</div>`
  }
  const lineCount = Math.max(
    (input.old_string.match(/\n/g) || []).length + 1,
    (input.new_string.match(/\n/g) || []).length + 1,
  )
  const h = ctx?.foldHeights?.diff ?? 0
  const shouldFold = foldsPast(lineCount, h)
  const foldCls = shouldFold ? ' code-collapsed' : ''
  const foldStyle = shouldFold ? ` style="max-height:${(h * 1.4).toFixed(1)}em"` : ''
  const toggleHtml = shouldFold
    ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('.fold-body');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse'}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lineCount} lines — show all'}})(this)">${lineCount} lines — show all</span>`
    : ''
  const header = shouldFold
    ? `<div class="code-block-header"><span class="code-block-lang">diff</span>${toggleHtml}</div>`
    : ''
  // Location + scope header: which file (and line, when known), how many lines
  // change. For a propose, a "tentative" badge marks the edit as not-yet-applied.
  const addCount = opts.addCount ?? ((input.new_string.match(/\n/g) || []).length + 1)
  const delCount = opts.delCount ?? ((input.old_string.match(/\n/g) || []).length + 1)
  const base = filePath ? filePath.split('/').pop() : ''
  const locText = base ? `${base}${opts.line ? ':' + opts.line : ''}` : ''
  const tentativeBadge = opts.isPropose ? `<span class="edit-diff-badge edit-diff-tentative">tentative</span>` : ''
  const extraBadge = opts.badge ? `<span class="edit-diff-badge">${esc(opts.badge)}</span>` : ''
  const extraLocHtml = opts.extraLocHtml || ''
  const revisions = input.canonical_source?.before_revision && input.canonical_source?.after_revision
    ? `<span class="edit-diff-revisions" data-before-revision="${esc(input.canonical_source.before_revision)}" data-after-revision="${esc(input.canonical_source.after_revision)}"></span>` : ''
  const locHeader = (locText || tentativeBadge || extraBadge || extraLocHtml)
    ? `<div class="edit-diff-loc">${tentativeBadge}${extraBadge}${locText ? `<span class="edit-diff-path">${esc(locText)}</span>` : ''}<span class="edit-diff-stat">+${addCount} −${delCount}</span></div>${revisions}${extraLocHtml}`
    : ''
  const propIdAttr = opts.proposalId ? ` data-proposal-id="${esc(opts.proposalId)}"` : ''
  const wrapCls = `code-block-wrap code-card edit-diff-wrap${opts.isPropose ? ' edit-diff-propose' : ''}${opts.fromUnified ? ' edit-unified-side-by-side-wrap' : ''}${shouldFold ? ' fold-collapsible' : ''}`
  return `<div class="${wrapCls}"${propIdAttr}>${shouldFold ? foldCollapseShell('code') : ''}${locHeader}${header}
    <div class="edit-diff fold-body${isTeX ? ' tex-diff' : ''}${foldCls}" id="${uid}"${foldStyle}>
      <div class="diff-side diff-old"><div class="diff-label">−</div>${renderSide(input.old_string)}</div>
      <div class="diff-side diff-new"><div class="diff-label">+</div>${renderSide(input.new_string)}</div>
    </div>
  </div>`
}

function unifiedDiffToEditStrings(diff, { includeHunks = true } = {}) {
  const oldLines = []
  const newLines = []
  let sawChange = false
  for (const rawLine of diff.split('\n')) {
    if (
      rawLine.startsWith('diff --git ') ||
      rawLine.startsWith('index ') ||
      rawLine.startsWith('--- ') ||
      rawLine.startsWith('+++ ') ||
      rawLine.startsWith('new file mode ') ||
      rawLine.startsWith('deleted file mode ') ||
      rawLine.startsWith('similarity index ') ||
      rawLine.startsWith('rename from ') ||
      rawLine.startsWith('rename to ') ||
      rawLine.startsWith('\\ No newline at end of file')
    ) continue
    if (rawLine.startsWith('@@')) {
      if (includeHunks) {
        if (oldLines.length || newLines.length) {
          oldLines.push('')
          newLines.push('')
        }
        oldLines.push(rawLine)
        newLines.push(rawLine)
      }
      continue
    }
    if (rawLine.startsWith('-')) {
      oldLines.push(rawLine.slice(1))
      sawChange = true
      continue
    }
    if (rawLine.startsWith('+')) {
      newLines.push(rawLine.slice(1))
      sawChange = true
      continue
    }
    const line = rawLine.startsWith(' ') ? rawLine.slice(1) : rawLine
    oldLines.push(line)
    newLines.push(line)
  }
  if (!sawChange) return null
  return {
    old_string: oldLines.join('\n'),
    new_string: newLines.join('\n'),
  }
}

function regionTransferEditInput(toolName, input, prettyResult) {
  if (!String(toolName || '').toLowerCase().endsWith('region_transfer')) return null
  const diff = String(prettyResult || '').match(/```diff\n([\s\S]*?)\n```/)?.[1]
  const sides = diff ? unifiedDiffToEditStrings(diff, { includeHunks: false }) : null
  return sides ? { ...input, file_path: input?.target_file, ...sides } : null
}

export function renderUnifiedEditDiff(input, ctx, opts = {}) {
  const diff = typeof input?.diff === 'string' ? input.diff : ''
  if (!diff.trim()) return ''
  const filePath = input.file_path || input.file || input.path || ''
  const base = filePath ? filePath.split('/').pop() : ''
  const op = input.op ? String(input.op) : ''
  const lines = diff.split('\n')
  const addCount = lines.filter(l => l.startsWith('+') && !l.startsWith('+++')).length
  const delCount = lines.filter(l => l.startsWith('-') && !l.startsWith('---')).length
  const sideBySide = unifiedDiffToEditStrings(diff)
  if (sideBySide) {
    const moved = input.movedTo ? `<div class="edit-diff-loc"><span class="edit-diff-path">→ ${esc(input.movedTo)}</span></div>` : ''
    return renderEditDiff(
      { ...input, old_string: sideBySide.old_string, new_string: sideBySide.new_string },
      ctx,
      { ...opts, addCount, delCount, badge: op, fromUnified: true, extraLocHtml: moved },
    )
  }
  const lineCount = Math.max(lines.length, 1)
  const h = ctx?.foldHeights?.diff ?? 0
  const shouldFold = foldsPast(lineCount, h)
  const foldCls = shouldFold ? ' code-collapsed' : ''
  const foldStyle = shouldFold ? ` style="max-height:${(h * 1.4).toFixed(1)}em"` : ''
  const toggleHtml = shouldFold
    ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('.fold-body');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse'}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lineCount} lines — show all'}})(this)">${lineCount} lines — show all</span>`
    : ''
  const body = lines.map(line => {
    let cls = 'diff-line'
    if (line.startsWith('@@')) cls += ' diff-hunk'
    else if (line.startsWith('+') && !line.startsWith('+++')) cls += ' diff-add'
    else if (line.startsWith('-') && !line.startsWith('---')) cls += ' diff-del'
    return `<span class="${cls}">${esc(line) || ' '}</span>`
  }).join('\n')
  const locHeader = (base || op)
    ? `<div class="edit-diff-loc">${op ? `<span class="edit-diff-badge">${esc(op)}</span>` : ''}${base ? `<span class="edit-diff-path">${esc(base)}</span>` : ''}<span class="edit-diff-stat">+${addCount} −${delCount}</span></div>`
    : ''
  const moved = input.movedTo ? `<div class="edit-diff-loc"><span class="edit-diff-path">→ ${esc(input.movedTo)}</span></div>` : ''
  return `<div class="code-block-wrap code-card edit-diff-wrap edit-unified-diff-wrap${shouldFold ? ' fold-collapsible' : ''}">${shouldFold ? foldCollapseShell('code') : ''}${locHeader}${moved}
    <div class="code-block-header"><span class="code-block-lang">diff</span>${toggleHtml}<span class="code-block-copy" title="Copy">⎘</span></div>
    ${copySourceTemplate(diff)}<pre class="edit-unified-diff fold-body${foldCls}"${foldStyle}><code>${body}</code></pre>
  </div>`
}

export function renderCodeCard(toolName, input, ctx) {
  if (!input) return ''
  const { langFromFilePath, highlightSyntax } = ctx
  const n = (toolName || '').toLowerCase()

  if (n === 'code' && input.code) {
    const code = String(input.code).trim()
    const highlighted = highlightSyntax(esc(code), 'javascript')
    return `<div class="code-block-wrap code-card">
      <div class="code-block-header"><span class="code-block-lang">javascript</span><span class="code-block-copy" title="Copy">⎘</span></div>
      ${copySourceTemplate(code)}<pre><code data-lang="javascript" data-highlighted="1">${highlighted}</code></pre>
    </div>`
  }

  if (n === 'bash' && input.command) {
    // Laid out one step to a line. The copy button still hands over exactly what
    // the agent ran -- what you paste should be what happened, not our rendering
    // of it. See format-shell-command.mjs.
    const source = input.command
    const cmd = formatShellCommand(source)
    const lines = cmd.split('\n')
    const escaped = esc(cmd)
    const highlighted = highlightSyntax(escaped, 'bash')
    const h = ctx?.foldHeights?.bash ?? 10
    const shouldFold = foldsPast(lines.length, h)
    const foldClass = shouldFold ? ' code-collapsed' : ''
    const foldStyle = shouldFold ? ` style="max-height:${(h * 1.4).toFixed(1)}em"` : ''
    const toggleHtml = shouldFold
      ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('pre');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse'}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lines.length} lines — show all'}})(this)">${lines.length} lines — show all</span>`
      : ''
    return `<div class="code-block-wrap code-card${shouldFold ? ' fold-collapsible' : ''}">${shouldFold ? foldCollapseShell('code') : ''}
      <div class="code-block-header"><span class="code-block-lang">bash</span>${toggleHtml}<span class="code-block-copy" title="Copy">⎘</span></div>
      ${copySourceTemplate(source)}<pre class="code-bash${foldClass}"${foldStyle}><code data-lang="bash" data-highlighted="1">${highlighted}</code></pre>
    </div>`
  }

  if (n === 'write' && input.content) {
    const content = input.content
    const lines = content.split('\n')
    if (lines.length < 2) return ''
    const filePath = input.file_path || ''
    const isMd = isReaderMarkdownPath(filePath)
    const isTex = isReaderTexPath(filePath)
    const lang = langFromFilePath(filePath)
    const escaped = esc(content)
    if (isTex) {
      const h = ctx?.foldHeights?.write ?? 10
      const shouldFold = foldsPast(lines.length, h)
      const foldStyle = shouldFold ? ` style="max-height:${(h * 1.4).toFixed(1)}em"` : ''
      const name = filePath.split('/').pop() || 'file.tex'
      const uid = stableId('tex-write', filePath, content)
      const toggleHtml = shouldFold
        ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('.diff-tex');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse'}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lines.length} lines — show all'}})(this)">${lines.length} lines — show all</span>`
        : ''
      const rendered = renderTexLines(content, ctx.preambleMacros || {})
      return `<div class="code-block-wrap code-card${shouldFold ? ' fold-collapsible' : ''}" id="${uid}">${shouldFold ? foldCollapseShell('code') : ''}
        <div class="code-block-header"><span class="code-block-lang">tex</span><span class="tex-filename">${esc(name)}</span>${toggleHtml}<span class="code-block-copy" title="Copy">⎘</span></div>
        ${copySourceTemplate(content)}<div class="diff-tex fold-body${shouldFold ? ' code-collapsed' : ''}"${foldStyle}>${rendered}</div>
      </div>`
    }
    if (isMd) {
      // Markdown writes are monitoring content (a written file), so they're foldable
      // per the md fold-height pref. Default pref is 0 (never fold). Render with
      // markdown+KaTeX so LaTeX in scratch files is readable.
      const isScratch = /\/scratch\//.test(filePath)
      const name = filePath.split('/').pop() || 'file.md'
      const chipClass = isScratch ? 'md-file-card scratch-card' : 'md-file-card'
      const h = ctx?.foldHeights?.md ?? 0
      const shouldFold = foldsPast(lines.length, h)
      const maxH = shouldFold ? `max-height:${(h * 1.4).toFixed(1)}em;` : ''
      const foldStyle = shouldFold ? ` style="${maxH}"` : ''
      const toggleHtml = shouldFold
        ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('.fold-body');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse'}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lines.length} lines — show all'}})(this)">${lines.length} lines — show all</span>`
        : ''
      const foldCls = shouldFold ? ' code-collapsed' : ''
      const body = ctx.renderMarkdown
        ? `<div class="pretty-msg-body md-write-body fold-body${foldCls}"${foldStyle}>${ctx.renderMarkdown(esc(content))}</div>`
        : `<pre class="fold-body${foldCls}" style="${maxH}white-space:pre-wrap;word-break:break-word"><code>${escaped}</code></pre>`
      return `<div class="code-block-wrap code-card${shouldFold ? ' fold-collapsible' : ''}">${shouldFold ? foldCollapseShell('code') : ''}
      <div class="code-block-header"><span class="${chipClass}" data-path="${esc(filePath)}" draggable="true"><span class="md-file-chip">${esc(name)}</span></span>${toggleHtml}<span class="code-block-copy" title="Copy">⎘</span></div>
      ${copySourceTemplate(content)}${body}
    </div>`
    }
    const h = ctx?.foldHeights?.write ?? 10
    const shouldFold = foldsPast(lines.length, h)
    const highlighted = (!shouldFold && lang) ? highlightSyntax(escaped, lang) : escaped
    const foldClass = shouldFold ? ' code-collapsed' : ''
    const foldStyle = shouldFold ? ` style="max-height:${(h * 1.4).toFixed(1)}em"` : ''
    const langLabel = lang || filePath.split('.').pop() || ''
    const toggleHtml = shouldFold
      ? `<span class="code-block-toggle" onclick="(function(e){var w=e.closest('.code-block-wrap'),p=w.querySelector('pre'),c=p.querySelector('code');if(p.classList.contains('code-collapsed')){p.classList.remove('code-collapsed');p.style.maxHeight='';e.textContent='collapse';if(c.dataset.lang&&!c.dataset.highlighted){c.innerHTML=window._highlightSyntax(c.textContent,c.dataset.lang);c.dataset.highlighted='1'}}else{p.classList.add('code-collapsed');p.style.maxHeight='${(h * 1.4).toFixed(1)}em';e.textContent='${lines.length} lines — show all'}})(this)">${lines.length} lines — show all</span>`
      : ''
    return `<div class="code-block-wrap code-card${shouldFold ? ' fold-collapsible' : ''}">${shouldFold ? foldCollapseShell('code') : ''}
      <div class="code-block-header">${langLabel ? `<span class="code-block-lang">${esc(langLabel)}</span>` : ''}${toggleHtml}<span class="code-block-copy" title="Copy">⎘</span></div>
      ${copySourceTemplate(content)}<pre class="${foldClass}"${foldStyle}><code${lang ? ` data-lang="${esc(lang)}"` : ''}${!shouldFold && lang ? ' data-highlighted="1"' : ''}>${highlighted}</code></pre>
    </div>`
  }

  return ''
}

// --- Deduplication ---

export function dedupTools(toolItems) {
  const editedFiles = new Set()
  const failedThreadCalls = new Set()
  for (const t of toolItems) {
    // Keep a failed read's start with its result, even if an identical
    // successful read arrived between those two records.
    if (t._toolCallId && toolFailed(t) && semanticOperationKind(t._toolName) === 'thread') {
      failedThreadCalls.add(t._toolCallId)
    }
    if ((t._toolName || '').toLowerCase() === 'edit' && t._toolArg) editedFiles.add(t._toolArg)
  }

  const result = []
  for (let i = 0; i < toolItems.length; i++) {
    const t = toolItems[i]
    const key = t._viewMailboxId ? `view:${t._viewMailboxId}` : (t._toolName || '') + ':' + (t._toolArg || '')
    const operation = semanticOperationDescriptor(t._toolName, t._toolInput, t._toolArg, t.timestamp, t.from)
    const isThread = operation?.kind === 'thread'
    const failedThread = isThread && (toolFailed(t) || failedThreadCalls.has(t._toolCallId))
    const semanticKey = failedThread ? '' : operation?.semanticKey || ''
    const prev = result.length ? result[result.length - 1] : null
    const name = (t._toolName || '').toLowerCase()
    if (name === 'read' && editedFiles.has(t._toolArg)) continue
    if (name === 'read' && prev && (prev._toolName || '').toLowerCase() === 'read' && prev._toolArg !== t._toolArg) {
      if (!prev._mergedArgs) prev._mergedArgs = [prev._toolArg]
      prev._mergedArgs.push(t._toolArg)
      prev._toolArg = prev._mergedArgs.map(a => (a || '').split('/').pop()).join(', ')
      prev._count++
      continue
    }
    // A pretty-print result can arrive as a SEPARATE follow-up event after its
    // tool_use (e.g. propose_edit's result lands a batch later, with an unrelated
    // tool call in between). It carries the same tool+arg as the original, so
    // without folding it in here we'd render a duplicate card and only the
    // follow-up would carry the result. Merge onto the first matching tool item
    // regardless of adjacency, then drop the follow-up.
    // A poll of something running elsewhere. The harness checks every 30s for
    // as long as the command runs, so left alone this is one row per check --
    // thirty of them saying nothing, interleaved so adjacency never collapses
    // them. It is one thing happening, so it is one row, and what a reader wants
    // from it is not how many times we asked but how long it has been.
    const waitHandle = t._toolInput?._semanticOutputHandle
    if (waitHandle) {
      const waitKey = t._toolInput?.waitingOn || waitHandle
      const host = result.find(r => r._waitKey === waitKey)
      if (host) {
        host._waitLastTs = t.timestamp || host._waitLastTs
        if (!host._toolInput?.waitingOn && t._toolInput?.waitingOn) {
          host._toolInput = { ...host._toolInput, ...t._toolInput }
        }
        mergePrettyResultOntoHost(host, t)
        if (t._toolStatus === 'completed') host._toolStatus = 'completed'
        continue
      }
      result.push({
        ...t,
        _key: key,
        _semanticKey: semanticKey,
        _count: 1,
        _waitKey: waitKey,
        _waitFirstTs: t.timestamp,
        _waitLastTs: t.timestamp,
      })
      continue
    }
    if (t._prettyResult && !failedThread) {
      const host = result.find(r => (semanticKey ? r._semanticKey === semanticKey : r._key === key) && !r._prettyResult)
      if (host) { mergePrettyResultOntoHost(host, t); host._count++; if (semanticKey) mergeSemanticInspected(host, t); continue }
    }
    if (semanticKey) {
      const host = result.find(r => r._semanticKey === semanticKey)
      if (host) {
        host._count++
        mergeSemanticInspected(host, t)
        mergePrettyResultOntoHost(host, t)
        continue
      }
    }
    // The same call's later record, not adjacent because calls interleave: fold
    // it into the row for that call rather than drawing the call twice.
    const sameCall = t._toolCallId ? result.find(r => r._toolCallId === t._toolCallId) : null
    if (sameCall) {
      if (failedThread && toolFailed(t)) {
        sameCall._toolStatus = 'error'
        if (t._toolDuration != null) sameCall._toolDuration = t._toolDuration
      } else if (t._toolStatus === 'completed' && sameCall._toolStatus !== 'completed' && !failedThread) {
        sameCall._toolStatus = 'completed'
        if (t._toolDuration != null) sameCall._toolDuration = t._toolDuration
      }
      mergePrettyResultOntoHost(sameCall, t)
      const keepRecordedError = failedThread && sameCall._toolResult?.error && !t._toolResult?.error
      if (t._toolResult && !keepRecordedError) sameCall._toolResult = t._toolResult
      continue
    }
    // Different thread inputs often have the same empty argument summary.
    // Only the descriptor or the actual call ID above can join these reads.
    if (!isThread && prev && prev._key === key) {
      // One call, not two. Every tool call is recorded when it starts and again
      // when its result lands, with the same name and the same arguments, so
      // counting both is how `x2` came to mean one Bash command. The completion
      // updates the row it belongs to.
      if (t._toolStatus === 'completed' && prev._toolStatus !== 'completed') {
        prev._toolStatus = 'completed'
        if (t._toolDuration != null) prev._toolDuration = t._toolDuration
        // The id arrives with whichever half of the pair carries it.
        if (!prev._toolCallId && t._toolCallId) prev._toolCallId = t._toolCallId
      } else {
        // A fresh start of the same command: a real second call, and the row is
        // in flight again until its own completion arrives.
        prev._count++
        prev._toolStatus = t._toolStatus ?? null
      }
      // Merge prettyResult from follow-up event (e.g. _prettyResult events arriving after the tool_use)
      mergePrettyResultOntoHost(prev, t)
    } else {
      result.push({ ...t, _key: key, _semanticKey: semanticKey, _count: 1 })
    }
  }
  return result
}

// --- Main renderer ---

// A delegation and a report each have their card, drawn from the delegate or
// report event: the card Skip likes. The agent's own call that made it is the
// same act a second time, and 23fe72ffd drew it with the whole brief, so every
// Codex delegation showed twice (Skip, 2026-11-11, chat#10344028: "did they
// ruin the thing I liked too or did they just build a second shitty version of
// something that already existed and looked good?"). A call that succeeded
// is left to its card; one that failed made no card and stays.
function drawnByItsCard(t) {
  const { toolName, input } = unwrapToolCall(t._toolName, t._toolInput)
  const tool = humanizeToolName(toolName)
  if (tool !== 'delegate' && tool !== 'tlda/report') return false
  if (input?.help) return false
  // Only a call that completed made its card. A started call, or one with no
  // status yet, stays as its row until it completes, and so does a failure
  // (trust review of aaf4bdeb6: a pending or failed call vanished).
  return t._toolStatus === 'completed' && !t._toolResult?.error
}

function isReasoningItem(t) {
  return Boolean(t?._isReasoning || t?._toolName === '_reasoning' || t?.tool === '_reasoning')
}

function reasoningTextOf(t) {
  return String(t?._reasoning ?? t?._toolArg ?? t?.arg ?? t?.text ?? '').trim()
}

export function renderActivityGroup(group, ctx) {
  const { agentLabel, getNickClass, getAgents } = ctx
  const m = group[group.length - 1]
  const nick = agentLabel(m.from)
  const fromCls = getNickClass(m.from)
  const agent = getAgents().find(a => a.id === m.from)
  const ctxPct = m._ctxPct ?? agent?.context_pct
  const ctxHtml = ctxPct != null ? `<span class="activity-ctx">${ctxPct}%</span>` : ''

  const tools = group.filter(t => t._toolName && !isReasoningItem(t) && !drawnByItsCard(t))
  const lastTool = tools.length ? tools[tools.length - 1] : null
  const texts = group.filter(t => t._isText)
  const lastText = texts.length ? texts[texts.length - 1] : null
  const reasonings = group.filter(t => isReasoningItem(t) && reasoningTextOf(t))
  const lastReasoning = reasonings.length ? reasonings[reasonings.length - 1] : null
  if (!tools.length && !texts.length && !reasonings.length) return ''

  // The collapsed card's row, same call the tool lines carry. Note this row does
  // not currently draw: its CSS is `:not(.collapsed)`, and nothing in this client
  // puts `collapsed` on an activity card — the class has been CSS-only since
  // activity cards landed. The visible top row is the tool line below.
  let headerSummary = ''
  if (lastTool) {
    const extra = tools.length > 1 ? ` <span class="activity-more">(+${tools.length - 1} more)</span>` : ''
    // A poll says what it is waiting on, not `CodeOutput: waitingOn: …, action:
    // wait for output` -- which is the internals read aloud, and is the header
    // Skip was looking at when he asked what these even were.
    headerSummary = lastTool._toolInput?.waitingOn
      ? `Waiting for output: ${esc(lastTool._toolInput.waitingOn)}${extra}`
      : `${esc(lastTool._toolName)}: ${esc(taskCallActLine(lastTool._toolName, lastTool._toolInput, lastTool._resultTaskId) || toolCallArgs(lastTool._toolInput, lastTool._toolArg))}${extra}`
  } else if (lastText && lastText._text) {
    headerSummary = esc(lastText._text.split('\n')[0])
  } else if (lastReasoning) {
    headerSummary = esc(reasoningTextOf(lastReasoning).split('\n')[0])
  }

  const segments = []
  let currentTools = []
  for (const t of group) {
    if (isReasoningItem(t)) {
      if (!reasoningTextOf(t)) continue
      if (currentTools.length) { segments.push({ type: 'tools', items: currentTools }); currentTools = [] }
      const prevSeg = segments[segments.length - 1]
      if (prevSeg && prevSeg.type === 'reasoning') {
        prevSeg.items.push(t)
      } else {
        segments.push({ type: 'reasoning', items: [t] })
      }
    } else if (t._isText) {
      if (currentTools.length) { segments.push({ type: 'tools', items: currentTools }); currentTools = [] }
      segments.push({ type: 'text', item: t })
    } else if (t._toolName && !drawnByItsCard(t)) {
      currentTools.push(t)
    }
  }
  if (currentTools.length) segments.push({ type: 'tools', items: currentTools })

  let lineNum = 1
  let drawnTexts = 0
  const detailHtml = segments.map((seg, segIndex) => {
    if (seg.type === 'reasoning') {
      const fullText = seg.items.map(reasoningTextOf).filter(Boolean).join('\n').trim()
      if (!fullText || isFullyMarked(fullText)) return ''
      drawnTexts++
      const allLines = fullText.split('\n')
      const body = ctx.renderMarkdown ? ctx.renderMarkdown(esc(fullText)) : esc(fullText)
      // Folded like every other kind, at the reader's limit (Preferences, Tool
      // output & cards; 0 = never). The character limit keeps the 80 characters
      // a line the default of 3 lines / 240 characters always meant.
      const reasoningLines = ctx?.foldHeights?.reasoning ?? 3
      if (!foldsPastText(fullText, { lines: reasoningLines, chars: reasoningLines * 80 })) {
        return `<div class="activity-reasoning-block"><div class="reasoning-body">${body}</div></div>`
      }
      const previewText = allLines.length > reasoningLines ? allLines.slice(0, reasoningLines).join('\n') : `${fullText.slice(0, reasoningLines * 80)}…`
      const previewBody = ctx.renderMarkdown ? ctx.renderMarkdown(esc(previewText)) : esc(previewText)
      const first = seg.items[0]
      const foldId = first._dbId ?? first._tempId ?? (first.timestamp && `${first.from}:${first.timestamp}`)
      return `<div class="activity-reasoning-block activity-reasoning-folded fold-collapsible" data-fold-id="${esc(String(foldId ?? ''))}" style="--fold-lines:${reasoningLines}">`
        + foldCollapseShell('reasoning')
        + `<div class="reasoning-body reasoning-short">${previewBody}</div>`
        + `<div class="reasoning-body reasoning-full" style="display:none">${body}</div>`
        + `<button type="button" class="pretty-msg-expand reasoning-expand" onclick="var p=this.parentElement;p.classList.remove('activity-reasoning-folded');p.querySelector('.reasoning-short').style.display='none';p.querySelector('.reasoning-full').style.display='';this.style.display='none'">▸ show all (${allLines.length} lines)</button>`
        + `</div>`
    }
    if (seg.type === 'text') {
      const t = seg.item
      const fullText = (t._text || '')
        .replace(/<(?:task-notification|system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout)[^>]*>[\s\S]*?<\/(?:task-notification|system-reminder|local-command-caveat|command-name|command-message|command-args|local-command-stdout)>/g, '')
        .trim()
      if (fullText.includes('[Request interrupted by user]')) {
        drawnTexts++
        return `<div class="activity-status-badge interrupt-badge">⏸ interrupted</div>`
      }
      if (isFullyMarked(fullText)) return ''
      // Render what the agent actually SAID/thought as markdown (code fences,
      // lists, math) — same renderer as every other rich block in this file —
      // instead of raw escaped text. This is the agent-terminal rendering Skip
      // relies on when an agent dumps code/thinking instead of chatting.
      // KEEP the fixed-height `scrollable` cap on long blocks: removing it let a
      // single block balloon to ~26000px, whose massive reflow destabilized the
      // chat scroll. Long blocks scroll within their own box; markdown still
      // renders. renderMarkdown expects esc()'d input.
      const long = foldsPastText(fullText, { lines: 12, chars: 800 })
      const body = resolveInlineAttachments(fullText, t._inlineAttachments || [], ctx.renderMarkdown || (text => text), t)
      if (!fullText) return ''
      drawnTexts++
      return `<div class="activity-text-block${long ? ' scrollable' : ''}"><div class="pretty-msg-body">${body}</div></div>`
    }
    const deduped = dedupTools(seg.items)
    const toolLines = deduped.map(t => {
      const num = lineNum++
      const taskCall = taskCallDescriptor(t)
      if (taskCall) {
        const descriptor = esc(JSON.stringify({ kind: 'task-call', call: taskCall }))
        return `<div class="semantic-operation-body task-call-operation" data-semantic-operation="${descriptor}">${renderTaskCallCard(taskCall, ctx, { loading: true })}</div>`
      }
      // apply_proposal: don't redraw the whole diff (the propose card already
      // showed it). A compact "✓ edit applied" line + a reference to the
      // proposal keeps chat light; hover the reference to see what landed.
      if ((t._toolName || '').toLowerCase().endsWith('apply_proposal')) {
        const pid = t._toolInput?.id || ''
        return `<div class="tool-line tool-apply-line" data-line="${num}" data-tool-name="${esc(t._toolName || '')}">`
          + `<span class="tool-linenum">${num}</span>`
          + `<span class="apply-check">✓</span>`
          + `<span class="apply-text">edit applied</span>`
          + (pid ? `<span class="apply-ref" data-token="«${esc(pid)}#proposal:${esc(pid)}»">${esc(pid)}</span>` : '')
          + `</div>`
      }
      // A run of polls draws as one live card: what is being waited on, and how
      // long. It carries the id of the call that started the command so the
      // reference can find that card; the text is there either way, so it still
      // says what you are waiting on when the card is scrolled out of the
      // mounted window. Skip, 2026-08-25: "can we have a hover to the actual
      // cmd? like the bash card?"
      if (t._waitKey && t._toolStatus !== 'completed' && !t._prettyResult) {
        const since = Date.parse(t._waitFirstTs || '') || Date.now()
        const subject = t._toolInput?.waitingOn || ''
        const parentId = t._toolInput?._semanticWaitingOnId || ''
        return `<div class="tool-line tool-waiting-line" data-line="${num}" data-tool-name="${esc(t._toolName || '')}" data-waiting-since="${since}">`
          + `<span class="tool-linenum">${num}</span>`
          + `<span class="waiting-label">Waiting for output</span>`
          + (subject
            ? `<span class="tool-sep">·</span> <span class="waiting-subject"${parentId ? ` data-waiting-on-id="${esc(parentId)}"` : ''} title="${esc(subject)}">${esc(subject)}</span>`
            : '')
          + `<span class="tool-sep">·</span> <span class="waiting-elapsed">${esc(waitingElapsedLabel(since))}</span>`
          + `</div>`
      }
      const countHtml = t._count > 1 ? `<span class="tool-count">×${t._count}</span>` : ''
      const toolNameRaw = t._toolName || ''
      const isSkill = toolNameRaw === 'Skill'
      // The top row of a tool call card is the call. It used to be the daemon's
      // `arg` — one value off a first-hit chain (`file_path || command || pattern
      // || …`) with its parameter name dropped, so a Read lost its offset and
      // limit and a thread(), whose parameters that chain names none of, drew as
      // the bare word `mcp__tlda__thread`. Skip: "them fucking saying in their
      // fucking top row, like, what the fucking call was. Function, arguments,
      // etcetera."
      // `_mergedArgs` means dedupTools folded several reads into this row and
      // rewrote `_toolArg` to their basenames; `_toolInput` is only the first
      // one's, so the merged list is the truthful call there.
      let arg = t._mergedArgs ? esc(t._toolArg || '') : esc(toolCallArgs(t._toolInput, t._toolArg))
      let displayName = toolNameRaw
      let detail = t._toolDetail ? `<div class="tool-detail">${esc(t._toolDetail)}</div>` : ''
      // Skill tool: render as an ordinary tool card — surface *which* skill is
      // running as the argument (no special icon or color).
      if (isSkill) {
        const skillName = t._toolInput?.skill || ''
        const skillArgs = t._toolInput?.args || ''
        arg = skillName ? esc(skillName) : arg
        detail = skillArgs ? `<div class="tool-detail">${esc(skillArgs)}</div>` : ''
      }
      const tnLower = (t._toolName || '').toLowerCase()
      // A propose_edit carries the same {old_string,new_string} triple as Edit,
      // so it renders as the same diff card — flagged tentative (not yet applied).
      const isPropose = tnLower.endsWith('propose_edit') && t._toolInput?.old_string && t._toolInput?.new_string
      const canonicalDisplay=t._toolInput?.canonical_source?.scope||t._toolInput?.canonical_source?.display
      const canonicalEdit=['edit','write','multiedit'].includes(tnLower)&&canonicalDisplay
      const regionTransferInput = regionTransferEditInput(tnLower, t._toolInput, t._prettyResult)
      const renderInput=regionTransferInput||(canonicalEdit?{...t._toolInput,file_path:t._toolInput.canonical_source.file,old_string:canonicalDisplay.old_source||'',new_string:canonicalDisplay.new_source||''}:t._toolInput)
      const isEdit = Boolean(regionTransferInput)||((tnLower === 'edit' || isPropose) && t._toolInput?.old_string && t._toolInput?.new_string)||canonicalEdit
      const isUnifiedEdit = tnLower === 'edit' && typeof t._toolInput?.diff === 'string' && t._toolInput.diff.trim()
      const codeCardHtml = renderCodeCard(t._toolName, t._toolInput, ctx)
      const resultEdits = !codeCardHtml && Array.isArray(t._toolResult?.edits)
        ? t._toolResult.edits.filter(e => e?.diff)
        : []
      const hasDiff = (isEdit || isUnifiedEdit || resultEdits.length > 0) ? ' has-diff' : ''
      // The propose result text ("**Proposal proposal-1** …") carries the id the
      // matching apply_proposal references; stamp it on the card so the apply
      // line's hover can find this card in the DOM by `data-proposal-id`.
      const proposalId = isPropose
        ? (String(t._prettyResult || '').match(/proposal-[\w-]+/)?.[0] || '')
        : ''
      const diffHtml = isEdit
        ? renderEditDiff(renderInput, ctx, { isPropose, proposalId, badge:renderInput?.canonical_source?.ambiguous?'ambiguous':'' })
        : resultEdits.length > 0
          ? resultEdits.map(edit => renderUnifiedEditDiff({ file_path: edit.file, diff: edit.diff }, ctx)).join('')
          : (isUnifiedEdit ? renderUnifiedEditDiff(t._toolInput, ctx) : '')
      const cmd = toolToCommand(t._toolName, t._toolInput)
      const cmdAttr = cmd ? ` data-cmd="${esc(cmd)}"` : ''
      const copyBtn = cmd ? `<span class="tool-copy" title="Copy command">⎘</span>` : ''
      const showArg = arg && !codeCardHtml
      const taskAct = taskCallActLine(t._toolName, t._toolInput, t._resultTaskId)
      if (taskAct) arg = esc(taskAct)
      const resultAct = taskAct ? '' : (resultActLine(t._toolResult) || fileToolActLine(t._toolName, t._toolInput))
      if (resultAct) arg = esc(resultAct)
      const attachmentArgs = html => html.replace(/\{\{att:(\d+)\}\}/g, (_, idx) => attachmentTokenHtml(t, t._inlineAttachments, idx).html)
      arg = attachmentArgs(arg)
      const shortArgRaw = (!t._mergedArgs && !isSkill && !taskAct && !resultAct) ? toolCallArgs(t._toolInput, t._toolArg) : ''
      const fullArgRaw = shortArgRaw ? toolCallFullArgs(t._toolInput, t._toolArg) : ''
      const isArgShortened = Boolean(showArg && shortArgRaw && fullArgRaw && fullArgRaw !== shortArgRaw && shortArgRaw.includes('…'))
      const expandLineAttrs = isArgShortened
        ? ` data-short-arg="${esc(shortArgRaw)}" data-full-arg="${esc(fullArgRaw)}" data-short-arg-html="${esc(attachmentArgs(esc(shortArgRaw)))}" data-full-arg-html="${esc(attachmentArgs(esc(fullArgRaw)))}" onclick="if(event.target.closest('.fold-collapse-shell'))return;if(event.target.closest('.ref-chip'))return;var a=this.querySelector('.tool-arg');if(a&&this.hasAttribute('data-full-arg')){var exp=this.classList.toggle('tool-line-expanded');a.innerHTML=exp?this.getAttribute('data-full-arg-html'):this.getAttribute('data-short-arg-html')}"`
        : ''
      const durationStr = formatActivityDuration(t._toolDuration ?? t.duration)
      const durationHtml = durationStr ? `<span class="tool-duration">${esc(durationStr)}</span>` : ''
      const failed = toolFailed(t)
      // For a propose_edit the diff card already shows the change; its result text
      // ("**Proposal proposal-N**…") is only consumed to extract the id above, so
      // don't also render it as a raw result block under the card.
      // A semantic operation renders from the call, not from the transcript the
      // agent was handed: the descriptor carries the arguments, so the view
      // re-reads the messages out of the database and nothing is truncated in
      // transit.
      const semanticKind = semanticOperationKind(t._toolName)
      const prettyHtml = semanticKind
        ? renderSemanticOperationResult(t._toolName, '', ctx, t._toolInput, t.timestamp, t._toolArg, t.from)
        : (t._prettyResult && !isPropose && !regionTransferInput)
          ? renderPrettyResult(t._toolName, t._prettyResult, ctx, t._toolInput, t.timestamp, t._toolArg, t._inlineAttachments, failed)
          : ''
      const resultHtml = renderResultDigest(t._toolResult, ctx, failed, prettyHtml && isDelegationHelpCall(t._toolName, t._toolInput) ? t._prettyResult : '')
      const foldId = t._toolCallId || t._dbId || t._tempId || (t.timestamp && `${t.from}:${t.timestamp}`)
      return `<div class="tool-line${hasDiff}${failed ? ' tool-failed' : ''}${isArgShortened ? ' tool-line-expandable fold-collapsible' : ''}"${cmdAttr}${t._toolCallId ? ` data-tool-id="${esc(String(t._toolCallId))}"` : ''} data-fold-id="${esc(String(foldId ?? ''))}" data-line="${num}" data-tool-name="${esc(t._toolName || '')}" data-tool-arg="${esc(t._toolArg || '')}"${expandLineAttrs}>`
        + (isArgShortened ? foldCollapseShell('tool-line') : '')
        + `<span class="drag-handle" title="Drag tool call"></span>`
        + `<span class="tool-linenum">${num}</span>`
        + `${countHtml}`
        + `<span class="tool-name">${esc(displayName)}</span>`
        + (showArg ? `<span class="tool-sep">:</span> <span class="tool-arg">${arg}</span>` : '')
        + durationHtml
        + detail
        + copyBtn
        + `</div>`
        + resultHtml
        + diffHtml
        + codeCardHtml
        + prettyHtml
    }).join('')
    const cardId = stableId('tr', group[0]?._dbId ?? group[0]?._tempId ?? group[0]?.timestamp ?? '', segIndex)
    return `<div class="tool-run-card" data-card-id="${cardId}">
      <div class="tool-run-body">${toolLines}</div>
    </div>`
  }).join('')

  // The rows the card draws, counted once they are drawn: tool rows after
  // dedupTools merges repeats, text blocks that are not empty or fully marked,
  // and no delegate or report call left to its card.
  const drawnCount = drawnTexts + (lineNum - 1)
  // Nothing drawn (only stripped harness tags, say) is no card at all.
  if (drawnCount === 0) return ''
  const badge = `<span class="activity-badge">`
    + `<span class="activity-agent ${fromCls}">${esc(nick)}</span> `
    + (drawnCount > 1 ? `<span class="activity-count">${drawnCount}</span> ` : '')
    + `<span class="activity-signal"></span>`
    + ctxHtml
    + `</span>`

  const latency = m._activityLatency || {}
  const latencyAttrs = [
    ['data-jsonl-ts', latency.jsonlTs || group[0].timestamp || ''],
    ['data-daemon-received-at-ms', latency.daemonReceivedAtMs],
    ['data-daemon-sent-at-ms', latency.daemonSentAtMs],
    ['data-server-received-at-ms', latency.serverReceivedAtMs],
    ['data-server-broadcast-queued-at-ms', latency.serverBroadcastQueuedAtMs],
    ['data-browser-received-at-ms', latency.browserReceivedAtMs],
    ['data-browser-render-queued-at-ms', latency.browserRenderQueuedAtMs],
  ]
    .filter(([, value]) => value != null && value !== '')
    .map(([name, value]) => ` ${name}="${esc(String(value))}"`)
    .join('')
  return `<div class="chat-activity-card will-fold" data-agent="${esc(m.from)}" data-ts="${esc(group[0].timestamp || '')}" data-msg-id="${esc(String(m._dbId || ''))}"${latencyAttrs}>
    <div class="drag-handle" title="Drag"></div>
    <div class="activity-header">
      <span class="activity-agent ${fromCls}">${esc(nick)}</span>
      <span class="activity-last-tool">${headerSummary}</span>
      ${drawnCount > 1 ? `<span class="activity-count">${drawnCount}</span>` : ''}
      <span class="activity-signal"></span>
      ${ctxHtml}
    </div>
    <div class="activity-detail">${badge}<div class="activity-detail-inner">${detailHtml}</div></div>
  </div>`
}

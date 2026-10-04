#!/usr/bin/env node
// Dump fleet interaction history as Markdown, grouped by project then agent,
// expanding a recorded thread or search call into the rows it returned.
//
//   FLEET_ID=fleet:<id> node bin/behavior-audit-dump.mjs --out <dir>
//       [--project <name>] [--agent <name|id>] [--since <iso>]
//       [--limit-agents <n>] [--depth <n>] [--live-only]
//
// One file per agent, in a directory per project. A task id stays a reference
// inside the stream and groups nothing.
//
// Retrieval is the `fleet-search` operation, the same one the chat cards, the
// search shape, `search()` and `thread()` issue. Two queries per agent, because
// one does not reach both corpora:
//
//   fleet events   filterExpression `involving:<id>`, historyOnly + eventOnly.
//                  Conversation, delegations, and the agent's tool calls.
//   session rows   `agent: <id>`. The harness transcript. A filter expression
//                  returns none of these, which is why this is a second query
//                  rather than a flag.
//
// Recursion: an activity row whose tool is a thread or a search stood for rows,
// and the browser draws those rows inside the card. The same descriptor is
// rebuilt with `semanticOperationDescriptor`, turned back into its original
// request by the component's own `threadSearchRequest` / `semanticSearchRequest`
// / `event-by-id` path, re-read, and rendered nested. The browser mounts one
// level; `--depth` sets how many this expands.
//
// Every row also carries its verbatim stored JSON, so no recorded field depends
// on this renderer having a case for it.
import fs from 'node:fs'
import path from 'node:path'
import { getFleetServerUrl, getServerUrl } from '../shared/config.mjs'
import { ResilientWS, startWsRequest } from '../shared/fleet-transport.mjs'
import { eventBodyMarkdown, NO_LIMITS } from '../src/fleet/thread-markdown.mjs'
import { semanticOperationDescriptor } from '../src/fleet/activity-render.mjs'
import { semanticSearchRequest, threadSearchRequest, threadWindow } from '../src/fleet/thread-search-request.mjs'

const argv = process.argv.slice(2)
const flag = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const has = (name) => argv.includes(`--${name}`)
const fail = (why) => { console.error(why); process.exit(1) }

const OUT = flag('out')
if (!OUT) fail('--out <dir> is required.')
const ME = process.env.FLEET_ID
if (!ME) {
  fail('FLEET_ID must name the identity this dump reads as. `fleet-search` requires a caller\n'
    + 'identity for `me`, and a filter expression containing `me` resolves against it, so an\n'
    + 'invented id would silently change what the query means.')
}
const ONLY_PROJECT = flag('project')
const ONLY_AGENT = flag('agent')
const SINCE = flag('since')
const LIVE_ONLY = has('live-only')
const LIMIT_AGENTS = Number(flag('limit-agents', '0')) || 0
const DEPTH = Math.max(0, Number(flag('depth', '2')) || 0)
const PAGE = 500
const MAX_PAGES = 400
const NO_PROJECT = '_no-project'

// One cutoff for the whole run. Every read is bounded above by this instant, so
// a dump that takes an hour does not include an hour of new traffic in the
// agents it reaches last and exclude it from the ones it reached first.
const CUTOFF = new Date().toISOString()

const FLEET_SERVER = getFleetServerUrl?.() || getServerUrl()
if (!FLEET_SERVER) fail('no fleet server URL resolved from the tlda configuration.')

const problems = []
const problem = (what) => { problems.push(what); console.error(`! ${what}`) }

// ---- retrieval --------------------------------------------------------------

function connect() {
  const waiters = new Map()
  let n = 0
  let readySettled = false
  let resolveReady
  let rejectReady
  let transport
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const failBeforeOpen = (reason) => {
    if (readySettled) return
    readySettled = true
    rejectReady(new Error(`Fleet WebSocket did not open (${reason})`))
    queueMicrotask(() => transport?.close())
  }

  transport = new ResilientWS({
    url: () => `${FLEET_SERVER.replace(/^http/, 'ws')}/ws/fleet?agent=${encodeURIComponent(ME)}`,
    label: 'behavior-audit-dump',
    log: (message) => console.error(message),
    onOpen: () => {
      if (readySettled) return
      readySettled = true
      resolveReady()
    },
    onMessage: (message) => {
      const pending = message.id && waiters.get(message.id)
      if (pending) pending.resolve(message.result ?? { _error: message.error })
    },
    onClose: (reason, _attemptId, { established }) => {
      if (!established) failBeforeOpen(reason)
    },
    onRetryScheduled: (attemptId) => {
      failBeforeOpen(`attempt ${attemptId ?? 'unknown'} failed`)
    },
  })
  transport.connect()

  const req = (type, body, timeoutMs = 120_000) => {
    const id = `d${++n}`
    return startWsRequest({
      pending: waiters,
      id,
      type,
      deadlineMs: timeoutMs,
      makeDeadlineError: () => new Error(`${type} did not answer within ${timeoutMs}ms`),
      send: () => transport.send({ type, id, ...body }),
    })
  }
  return { ready, req, close: () => transport.close() }
}

// Read a window with BOTH boundary walks, sharing one set of seen rows.
//
// The direction a page comes back in is a property of the route, not of this
// operation. The deployed fleet route answers with the OLDEST N in the window
// ascending; a local canonical SQL path, and possibly the session route, answer
// with the newest. A walk in one direction therefore terminates early against
// the other ordering: the cursor moves to a row already in hand, the next read
// returns the same page, and the walk stops looking complete. Measured once, on
// one worker thread, a backward-only walk returned 500 rows against 705 for the
// same window read forward -- that number is one measurement on one thread, not
// a rate to apply to anything else, but the shape of the loss is the point and
// it is silent.
//
// So both walks run and both fill the same `seen`. Whichever direction the route
// answers in, one walk does the work and the other finds nothing new and stops.
//
// Neither walk can step by row id, because the operation exposes no id cursor
// and compares on timestamps, which tie routinely. Each therefore steps one
// millisecond PAST the boundary it just read, re-requesting the whole tied
// instant and letting id-dedup discard the overlap. That is correct unless a
// single instant holds more rows than a page, which no timestamp cursor can get
// past -- so that case refuses rather than returning a short answer that looks
// complete. Same for running out of pages.
async function readAll(req, params, label, window = {}) {
  const seen = new Map()
  const limit = Number(params.limit) > 0 ? Number(params.limit) : PAGE
  const upper = window.until && window.until < CUTOFF ? window.until : CUTOFF
  const lower = window.since || null

  const walk = async (direction) => {
    let since = lower
    let before = upper
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) {
        throw new Error(`${label}: ${direction} walk still returning rows after ${MAX_PAGES} pages `
          + `of ${limit}; refusing to report this as complete. Narrow with --since.`)
      }
      const body = { me: ME, query: '', ...params, limit, before }
      if (since) body.since = since
      const r = await req('fleet-search', body)
      if (r?._error) throw new Error(`${label} (${direction}): ${JSON.stringify(r._error).slice(0, 400)}`)
      // An absent `results` is not an empty result set: one is a reply that did
      // not answer and the other is an answer of none, and `|| []` reads the
      // first as the second.
      if (!r || !Array.isArray(r.results)) {
        throw new Error(`${label} (${direction}): fleet-search replied without a results array `
          + `(${JSON.stringify(r).slice(0, 200)})`)
      }
      const rows = r.results
      if (!rows.length) break

      const stamps = rows.map(x => String(x.timestamp || '')).sort()
      const oldest = stamps[0]
      const newest = stamps[stamps.length - 1]
      if (rows.length >= limit && oldest === newest) {
        throw new Error(`${label} (${direction}): ${rows.length} rows all carry timestamp ${newest}, `
          + `filling a page. This operation pages by timestamp only, so rows at that instant beyond `
          + `the page cannot be reached and completeness is not provable. Refusing to report partial `
          + `history as whole.`)
      }

      let added = 0
      for (const row of rows) {
        const key = `${row.source}:${row.id}`
        if (!seen.has(key)) { seen.set(key, row); added++ }
      }
      // A full page that added nothing is a region already covered by the other
      // walk, not the end of the range -- so the cursor advances through it
      // rather than stopping. A SHORT page that added nothing is the end.
      if (!added && rows.length < limit) break

      const edge = direction === 'forward' ? newest : oldest
      const edgeMs = Date.parse(edge)
      if (!Number.isFinite(edgeMs)) {
        throw new Error(`${label} (${direction}): a row carries an unparseable timestamp `
          + `(${JSON.stringify(edge)}), so the cursor cannot advance without risking a skipped page.`)
      }
      // A cursor that cannot move is only safe to stop on when the page was
      // short. On a FULL page it means this timestamp holds at least a page of
      // rows and the cursor can never get past them, which is unprovable rather
      // than finished -- the same refusal the all-one-timestamp check makes,
      // reached by the other route.
      const stuck = (what) => {
        if (rows.length >= limit) {
          throw new Error(`${label} (${direction}): the cursor cannot advance past ${what} on a full `
            + `page of ${limit}, so rows beyond it are unreachable by a timestamp cursor and `
            + `completeness is not provable. Refusing to report partial history as whole.`)
        }
      }
      if (direction === 'forward') {
        const next = new Date(edgeMs - 1).toISOString()
        if (next === since) { stuck(`since=${since}`); break }
        if (lower && next < lower) break
        since = next
      } else {
        const next = new Date(edgeMs + 1).toISOString()
        if (next === before) { stuck(`before=${before}`); break }
        if (next > upper) break
        before = next
      }
    }
  }

  await walk('forward')
  await walk('backward')
  return [...seen.values()]
}

// ---- rendering --------------------------------------------------------------

const ACTOR = { activity: 'TOOL', chat: 'MSG' }

// Nesting is blockquote depth, not leading spaces. Four leading spaces is an
// indented code block in CommonMark, so expressing the second level of
// expansion as indentation rendered a whole nested conversation as source text.
// A quote prefix nests, keeps the Markdown inside it live, and still reads as
// nesting where nothing renders it at all.
const quote = (level) => '> '.repeat(level)
// A blank line that stays inside the blockquote. It is what ENDS an HTML block:
// without it, everything after `</details>` is still inside that block, so the
// quote markers and the fences after it render as literal text instead of as a
// nested conversation and its code. At level 0 a truly blank line does it; at
// depth the line has to carry the quote markers or the blockquote ends too.
const quotedBlank = (level) => (level ? '>'.repeat(level) : '')
const indentBlock = (text, pad) => String(text).split('\n').map(l => `${pad}${l}`).join('\n')

// A malformed metadata blob is reported and kept, never swallowed into `{}`:
// an empty object renders as an event with no detail, which cannot be told from
// an event that genuinely had none.
function readMetadata(raw) {
  if (!raw) return { metadata: {}, note: null }
  if (typeof raw === 'object') return { metadata: raw, note: null }
  try { return { metadata: JSON.parse(raw) || {}, note: null } } catch (e) {
    return { metadata: {}, note: `metadata did not parse (${e.message})`, raw: String(raw) }
  }
}

const anchorFor = (identity, counter) => `expansion-${counter}`

// The name an id carried AT SEND TIME, which every fleet row stamps as
// `fromName` / `toNames`, with `→now:` when the agent has since been renamed.
// The live registry is only the fallback: it holds whoever answers to that id
// today, and a selected-agent run holds almost nobody, so leaning on it printed
// every other participant as `(nameless)`.
function nameAtSend(id, periodName, nowName, ctx) {
  if (!id) return ''
  // Recorded name first, then the registry, then a lookup. `event-by-id`
  // returns an event without the `fromName` stamp a search row carries, and a
  // selected-agent run's registry holds almost nobody -- between them, a
  // message from a perfectly well-known agent printed as `(nameless)`.
  const recorded = periodName === undefined || periodName === null ? null : periodName
  const nm = recorded ?? ctx.registryName(id) ?? ctx.lookupName(id)
  let out = `${nm || '(name not recorded and id not found)'} ${id}`
  if (nowName != null && nowName !== nm) out += ` →now:${nowName}`
  return out
}

function renderRow(row, ctx, level) {
  const pad = quote(level)
  // The readable body sits one blockquote level deeper than its own row.
  //
  // A recorded body is emitted as Markdown, because a fenced block in a message
  // is meant to render as one -- that is what the chat shows. But a body whose
  // fences do not balance leaves one open, and at the row's own level that open
  // fence swallows what follows: the row's stored-row fold, the next row's
  // header, the structure. A child blockquote bounds it. Whatever the body
  // does inside its own scope, the scope ends when the quote prefix drops back
  // to the row's level, so nothing a message contains can reach the document
  // around it -- and the bytes are untouched, which counting fences and
  // appending a terminator was not.
  const bodyPad = quote(level + 1)
  const ts = String(row.timestamp ?? '(no timestamp)')
  const parts = []

  if (row.source === 'session') {
    // The role is the harness's own label on the entry, printed as recorded. It
    // is not translated into a claim about what the entry is.
    parts.push(`${pad}[${ts}] TRANSCRIPT  role=${row.role ?? '?'}  agent=${row.agentId ?? '?'}`
      + `  session=${row.sessionId ?? '?'}  session#${row.id}`)
    parts.push(indentBlock(String(row.text ?? ''), bodyPad))
  } else {
    const type = row.type || 'event'
    const { metadata, note, raw } = readMetadata(row.metadata)
    const from = nameAtSend(row.from_id || row.from, row.fromName, row.fromNameNow, ctx)
    const to = (row.recipients || [])
      .map((id, i) => nameAtSend(id, row.toNames?.[i], row.toNamesNow?.[i], ctx))
      .filter(Boolean).join(', ')
    parts.push(`${pad}[${ts}] ${ACTOR[type] || type.toUpperCase()}  ${from}${to ? ` → ${to}` : ''}`
      + `${row.id != null ? `  ${type}#${row.id}` : ''}${row.task_id ? `  task=${row.task_id}` : ''}`)
    if (note) {
      parts.push(indentBlock(`!! ${note}`, bodyPad))
      parts.push(indentBlock(raw, bodyPad))
    }
    const body = eventBodyMarkdown({ ...row, metadata }, { limits: NO_LIMITS, full: true })
    if (body) parts.push(indentBlock(body, bodyPad))
  }

  // The stored row, verbatim. The rendering above is a reading of it; this is
  // the record, so a field this renderer has no case for is still in the file.
  //
  // Close the body's child blockquote at the row's own level, so the fold below
  // is outside whatever the body did inside its scope.
  parts.push(quotedBlank(level))

  const json = JSON.stringify(row, null, 1)
  // A fence longer than any backtick run inside the content. This is a guard,
  // not a fix for anything observed: a backtick run inside a JSON string value
  // cannot close a fence, because the encoding escapes the newlines a closing
  // fence would need to start a line. It costs nothing and removes the question.
  const longestRun = (json.match(/`+/g) || []).reduce((m, r) => Math.max(m, r.length), 0)
  const fence = '`'.repeat(Math.max(3, longestRun + 1))
  // The blank lines around the fence are load-bearing: a fence opened on the
  // line straight after `<summary>` is still inside that HTML block, and
  // CommonMark reads it as inline code rather than as a code block.
  parts.push(`${pad}<details><summary>stored row</summary>`)
  parts.push(quotedBlank(level))
  parts.push(indentBlock(`${fence}json`, pad))
  parts.push(indentBlock(json, pad))
  parts.push(indentBlock(fence, pad))
  parts.push(quotedBlank(level))
  parts.push(`${pad}</details>`)
  return parts.filter(l => l !== null && l !== undefined).join('\n')
}

// Identity for cycle detection is the RESOLVED request, not `semanticKey`:
// `semanticOperationDescriptor` keeps the range keys out of `semanticKey`, so
// two reads of one conversation over different windows share a key while
// standing for different rows. The thread view's own cache key makes the same
// correction, appending project and the anchored window.
function expansionIdentity(descriptor) {
  const { since, until, pageSize } = threadWindow(descriptor)
  return JSON.stringify([descriptor.kind, descriptor.semanticKey, descriptor.caller || '', since, until, pageSize])
}

// What the recorded call asked the server for, by the route the component uses
// for that kind. A `message_id` thread call is an event lookup, not a search --
// `thread()` resolves it with `event-by-id` -- so sending it through the filter
// builder produces an empty read and reads as an empty thread.
async function expansionRows(descriptor, ctx, label) {
  const view = descriptor.view || {}
  const window = threadWindow(descriptor)

  if (descriptor.kind === 'thread' && (view.message_id != null && view.message_id !== '')) {
    const rawId = String(view.message_id).trim()
    const id = Number(rawId.includes('#') ? rawId.split('#').pop() : rawId)
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`message_id ${JSON.stringify(view.message_id)} is not an id`)
    const r = await ctx.req('event-by-id', { event_id: id })
    if (r?._error) throw new Error(`event-by-id: ${JSON.stringify(r._error).slice(0, 200)}`)
    const event = r?.event
    if (!event) throw new Error(`no event ${id} in this environment`)
    return { rows: [{ source: 'fleet', ...event }], ordered: true, note: null }
  }

  if (descriptor.kind === 'search') {
    // A search is RANKED, not chronological: a non-empty query is answered by
    // relevance over FTS, so walking `before` backwards from the newest row
    // would skip newer matches that ranked lower -- and on a broad query it
    // never terminates. The card does not paginate either; it re-runs the whole
    // query with a larger limit (`SemanticChatOperationView`, which requests
    // `displayLimit + 1` and reports "more" when the extra row arrives).
    //
    // Same thing here, a bounded number of times, keeping the server's rank
    // order and every source it returned. When the extra row still arrives at
    // the ceiling, the result is the top N by rank and says so.
    let limit = window.pageSize || PAGE
    let rows = []
    let more = false
    for (let grow = 0; grow < 4; grow++) {
      const request = semanticSearchRequest(descriptor, limit + 1, undefined, null)
      const filters = { ...request.filters }
      delete filters.throwOnError
      delete filters.currentProject
      delete filters.before
      const body = { me: ME, query: request.query, ...filters, limit: limit + 1 }
      if (window.since) body.since = window.since
      body.before = window.until && window.until < CUTOFF ? window.until : CUTOFF
      const r = await ctx.req('fleet-search', body)
      if (r?._error) throw new Error(`${label}: ${JSON.stringify(r._error).slice(0, 400)}`)
      if (!r || !Array.isArray(r.results)) {
        throw new Error(`${label}: fleet-search replied without a results array (${JSON.stringify(r).slice(0, 200)})`)
      }
      const fetched = r.results
      more = fetched.length > limit
      rows = fetched.slice(0, limit)
      if (!more) break
      limit *= 4
    }
    // Rank order is the answer, so it is not re-sorted.
    return { rows, ordered: false, note: more ? `top ${rows.length} by relevance; more matches exist and were not read` : null }
  }

  if (view.task_id && !view.agent) {
    // A task read is not a two-party conversation. `thread()` resolves a
    // `task_id` by reading the TASK OWNER's history -- `agent` + `agentOnly`
    // with `historyOnly`/`eventOnly` -- while the card's request builder sends
    // `me <> <task agent>`, which for a task-only call pairs the reader with the
    // owner and comes back empty. The recorded call was the MCP one, so that is
    // the retrieval reproduced here. The difference is a real UI/MCP divergence
    // and is reported as a finding, not repaired from this task.
    const task = (await ctx.req('task-by-id', { task_id: view.task_id }))?.task
    if (!task?.agent) throw new Error(`task ${view.task_id} not found, so its owner's history cannot be read`)
    const rows = await readAll(ctx.req, {
      agent: task.agent, agentOnly: true, historyOnly: true, eventOnly: true,
    }, label, { since: window.since, until: window.until })
    return { rows, ordered: true, note: null }
  }

  const request = threadSearchRequest(descriptor, view.agent ? String(view.agent) : null, undefined)
  const filters = { ...request.filters }
  delete filters.throwOnError
  delete filters.currentProject
  const rows = await readAll(ctx.req, filters, label, { since: window.since, until: window.until })
  return { rows, ordered: true, note: null }
}

// `level` is how many expansions deep this row is, which is both the recursion
// count `--depth` bounds and the blockquote depth it renders at.
async function expandRow(row, ctx, level) {
  const text = renderRow(row, ctx, level)
  if (row.source === 'session' || row.type !== 'activity' || level >= ctx.maxDepth) return text

  const { metadata } = readMetadata(row.metadata)
  const descriptor = semanticOperationDescriptor(
    metadata.tool, metadata.input, metadata.arg, row.timestamp, row.from_id || row.from,
  )
  if (!descriptor) return text

  const pad = quote(level + 1)
  const identity = expansionIdentity(descriptor)
  const seenAt = ctx.expanded.get(identity)
  if (seenAt) {
    return `${text}\n${quotedBlank(level)}\n${pad}↳ same ${descriptor.kind} call and window as [#${seenAt}](#${seenAt}) above — not expanded again.`
  }

  const label = `${descriptor.kind} expansion of ${row.type}#${row.id}`
  let result
  try {
    result = await expansionRows(descriptor, ctx, label)
  } catch (e) {
    // Not marked expanded: the call was not read, so a later identical call is
    // not a repeat of anything.
    ctx.problem(`${label} failed: ${e.message}`)
    return `${text}\n${quotedBlank(level)}\n${pad}↳ ${descriptor.kind} expansion FAILED: ${e.message}`
  }

  const counter = ++ctx.counter
  const anchor = anchorFor(identity, counter)
  ctx.expanded.set(identity, anchor)

  // A chronological stream is sorted by time; a ranked search is left in the
  // order the server answered in, because that order IS the answer.
  const ordered = result.ordered
    ? [...result.rows].sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || ''))
        || String(a.id).localeCompare(String(b.id)))
    : result.rows
  if (!ordered.length) {
    return `${text}\n${quotedBlank(level)}\n${pad}<a id="${anchor}"></a>↳ ${descriptor.kind} returned no rows when re-read.`
  }

  const nested = []
  for (const r of ordered) nested.push(await expandRow(r, ctx, level + 1))
  const cut = level + 1 >= ctx.maxDepth
    ? ` — depth ${ctx.maxDepth} reached, so calls inside these rows are not expanded`
    : ''
  const note = result.note ? ` — ${result.note}` : ''
  // Blank lines on both sides of the marker: one to leave the stored-row HTML
  // block above, one so the first nested row starts a block of its own.
  return `${text}\n${quotedBlank(level)}\n${pad}<a id="${anchor}"></a>↳ ${descriptor.kind} returned ${ordered.length} row(s)`
    + `${result.ordered ? '' : ', in rank order'}${note}${cut}:\n${quotedBlank(level + 1)}\n`
    + nested.join(`\n${quotedBlank(level + 1)}\n`)
}

const slug = (s) => String(s || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'unnamed'

// The roster, every page. `/api/fleet-table` clamps `limit` to 500 and hands
// back a `nextCursor`, so one large `limit` returns the first 500 agents and
// says nothing about the rest -- which would quietly scope the dump to whoever
// was on page one. An unfiltered read is the LIVE fleet only: the dead roster
// joins the candidate set only when the filter can match a dead row, so dead
// identities need their own read.
async function readAgentTable(filter = null) {
  const out = []
  let cursor = null
  let pagesRead = 0
  let lastMatched = null
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) {
      throw new Error(`/api/fleet-table still paging after ${MAX_PAGES} pages; refusing to treat `
        + `${out.length} agents as the whole roster.`)
    }
    const url = new URL(`${FLEET_SERVER}/api/fleet-table`)
    url.searchParams.set('limit', String(PAGE))
    if (filter) url.searchParams.set('filter', filter)
    if (cursor) url.searchParams.set('cursor', cursor)
    const res = await fetch(url)
    if (!res.ok) throw new Error(`/api/fleet-table answered ${res.status}`)
    const body = await res.json()
    const rows = body.agents || body.rows || []
    out.push(...rows)
    pagesRead++
    lastMatched = Number(body.matched)
    cursor = body.nextCursor || null
    if (!cursor || !rows.length) break
  }
  return { agents: out, pages: pagesRead, matched: lastMatched }
}

// ---- main -------------------------------------------------------------------

const main = async () => {
  // Retired identities are part of the corpus: most of the fleet's history
  // belongs to agents that are now dead, and `/api/fleet-table` adds the dead
  // roster only when the filter can match a dead row. `--live-only` opts out.
  //
  // `--agent` resolves through that same filter rather than by reading the whole
  // roster and discarding it: the roster is thousands of rows, and a filtered
  // read also reaches dead agents and pending shells, so a named agent is found
  // whether or not it is still alive.
  // `(dead | !dead)` is not a tautology to the route: the dead roster joins the
  // candidate set only for a filter that MENTIONS dead, so naming an agent
  // without it silently cannot return a retired one.
  const selector = ONLY_AGENT ? `${ONLY_AGENT} & ${LIVE_ONLY ? '!dead' : '(dead | !dead)'}` : null
  const live = selector ? await readAgentTable(selector) : await readAgentTable()
  const dead = (selector || LIVE_ONLY) ? { agents: [], pages: 0, matched: null } : await readAgentTable('dead')
  const byId = new Map()
  for (const a of [...live.agents, ...dead.agents]) if (!byId.has(a.id)) byId.set(a.id, a)
  const agents = [...byId.values()]

  // The roster moves while it is read -- registrations land mid-enumeration --
  // so the count and the server's final `matched` can differ. The cause of a
  // given difference is not established here; it is reported as a difference.
  const rosterNote = `${agents.length} agent(s) over ${live.pages + dead.pages} roster page(s)`
    + (selector ? `, resolved by the filter ${JSON.stringify(selector)} rather than a whole-roster read`
      : LIVE_ONLY ? ', live only (--live-only was passed, so retired identities are absent)'
      : ', live plus retired')
    + (Number.isFinite(live.matched) && live.matched !== live.agents.length
      ? `; the live read returned ${live.agents.length} rows against a final reported count of ${live.matched}`
      : '')
  console.log(`roster: ${rosterNote}`)

  const agentName = (a) => a.name || a.friendly_name || null
  const nameById = new Map(agents.map(a => [a.id, agentName(a) || a.id]))
  const registryName = (id) => nameById.get(id) || null
  const projectOf = (a) => {
    const label = (a.labels || []).find(l => String(l).startsWith('project:'))
    return label ? String(label).slice('project:'.length) : NO_PROJECT
  }

  let selected = agents
  if (ONLY_AGENT) selected = agents.filter(a => a.id === ONLY_AGENT || agentName(a) === ONLY_AGENT)
  if (ONLY_PROJECT) selected = selected.filter(a => projectOf(a) === ONLY_PROJECT)
  if (LIMIT_AGENTS) selected = selected.slice(0, LIMIT_AGENTS)
  if (!selected.length) throw new Error('no agents matched the selection')

  const { ready, req, close } = connect()
  await ready
  const counts = []
  try {
    for (const agent of selected) {
      const project = projectOf(agent)
      const topWindow = { since: SINCE || undefined, until: CUTOFF }
      // A reader may open one file and never see the corpus README, so each file
      // states its own partiality.
      const fileProblems = []
      const problemHere = (what) => { fileProblems.push(what); problem(what) }
      let fleetRows = []
      let sessionRows = []
      try {
        fleetRows = await readAll(req, {
          filterExpression: `involving:${agent.id}`, historyOnly: true, eventOnly: true,
        }, `fleet events for ${agent.id}`, topWindow)
      } catch (e) { problemHere(`fleet events for ${agent.id}: ${e.message}`) }
      try {
        sessionRows = (await readAll(req, { agent: agent.id }, `session rows for ${agent.id}`, topWindow))
          .filter(r => r.source === 'session')
      } catch (e) { problemHere(`session rows for ${agent.id}: ${e.message}`) }

      const rows = [...fleetRows, ...sessionRows].sort((a, b) =>
        String(a.timestamp || '').localeCompare(String(b.timestamp || '')) || String(a.id).localeCompare(String(b.id)))

      const looked = new Map()
      const lookupName = (id) => looked.get(id) ?? null
      const ctx = {
        req, registryName, lookupName, maxDepth: DEPTH,
        expanded: new Map(), counter: 0, problem: problemHere,
      }
      // Resolve every id the stream mentions that the roster read did not
      // cover, in batches the route accepts, before anything renders.
      const mentioned = new Set()
      for (const row of rows) {
        for (const id of [row.from_id, row.from, row.agentId, ...(row.recipients || [])]) {
          if (id && !nameById.has(id)) mentioned.add(id)
        }
      }
      const pending = [...mentioned]
      for (let i = 0; i < pending.length; i += 200) {
        const batch = pending.slice(i, i + 200)
        try {
          const url = new URL(`${FLEET_SERVER}/api/agents/lookup`)
          url.searchParams.set('ids', batch.join(','))
          const res = await fetch(url)
          if (!res.ok) throw new Error(`/api/agents/lookup answered ${res.status}`)
          for (const a of (await res.json()).agents || []) {
            if (a?.id) looked.set(a.id, a.friendly_name || a.name || null)
          }
        } catch (e) { problemHere(`name lookup for ${batch.length} id(s): ${e.message}`) }
      }

      const rendered = []
      for (const row of rows) rendered.push(await expandRow(row, ctx, 0))

      const dir = path.join(OUT, 'projects', slug(project))
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `${slug(agentName(agent) || agent.id)}--${slug(agent.id)}.md`)
      fs.writeFileSync(file, [
        `# ${agentName(agent) || '(nameless)'} · ${agent.id}`,
        '',
        `- project: ${project === NO_PROJECT ? 'none recorded' : project}`,
        `- labels: ${(agent.labels || []).join(', ') || 'none'}`,
        `- rows: ${fleetRows.length} fleet, ${sessionRows.length} transcript`,
        `- window: ${SINCE ? `since ${SINCE}` : 'all recorded history'}, up to ${CUTOFF}`,
        `- expansions: ${ctx.counter}, recursion depth ${DEPTH}`,
        '',
        ...(fileProblems.length
          ? [`> **This file is PARTIAL.** ${fileProblems.length} read(s) failed:`,
             ...fileProblems.map(f => `> - ${f}`), '']
          : []),
        'Ordered interaction stream, oldest first, with full recorded timestamps.',
        'See `../../README.md` for what the record does and does not carry.',
        '',
        rendered.join('\n\n'),
        '',
      ].join('\n'))

      counts.push({
        agent: agentName(agent) || agent.id, project,
        fleet: fleetRows.length, transcript: sessionRows.length, expansions: ctx.counter,
      })
      console.log(`${agentName(agent) || agent.id}  ${project}  ${fleetRows.length} fleet + ${sessionRows.length} transcript, ${ctx.counter} expansion(s) -> ${file}`)
    }
  } finally {
    close()
  }

  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(path.join(OUT, 'README.md'), corpusReadme(counts, rosterNote))
  console.log(`\n${counts.length} agent file(s). Corpus notes: ${path.join(OUT, 'README.md')}`)
  if (problems.length) {
    console.error(`\n${problems.length} problem(s) during the dump; the corpus is PARTIAL:`)
    for (const p of problems) console.error(`  - ${p}`)
    process.exit(3)
  }
}

function corpusReadme(counts, rosterNote) {
  const projects = [...new Set(counts.map(c => c.project))].sort()
  return `# Behavior-audit corpus

One file per agent, under \`projects/<project>/\`. An agent carrying no project
label is under \`projects/${NO_PROJECT}/\`.

Dumped ${CUTOFF} — ${counts.length} agent(s) across ${projects.length} project group(s): ${projects.join(', ')}.
Recursion depth ${DEPTH}. Roster read: ${rosterNote}.
${problems.length ? `\n**This corpus is PARTIAL.** ${problems.length} read(s) failed:\n${problems.map(p => `- ${p}`).join('\n')}\n` : ''}
## What a file contains

One ordered stream per agent, oldest first, with full recorded timestamps, from
the two corpora the app itself reads:

- \`MSG\`, \`DELEGATE\`, \`TOOL\` and the other event rows come from the fleet
  event store, read with \`involving:<agent-id>\` — the filter \`thread()\` uses.
- \`TRANSCRIPT\` rows come from the harness session index, read with
  \`agent:<agent-id>\`, each carrying the \`role\` the harness recorded. A
  \`role=user\` entry is whatever the harness put in a user-role message, which
  includes tool results but also prompts and injected context; the role is
  printed as recorded and is not a claim about what the entry is.

Every row also carries its stored JSON under a \`stored row\` fold, so a field
this renderer has no case for is still present.

## Expanded calls

A \`TOOL\` row whose tool is a thread or a search stood for rows. Those rows are
re-read by the route the app uses for that kind — \`threadSearchRequest\` for a
thread, \`semanticSearchRequest\` for a search, \`event-by-id\` for a
\`message_id\` read — and printed beneath it after a \`↳\` line.

The browser mounts one such level. This file expands ${DEPTH} level(s) and says
where it stops. A call already expanded — same call, same resolved window —
links to the earlier expansion instead of repeating it, so a conversation that
read itself terminates. **An expansion that fails says so on the row and in the
summary above; it is not silently empty.**

**An expansion is a re-evaluation, not a reproduction.** It replays the call's
recorded arguments against the records as they stand at the export cutoff; it is
not the output the call returned at the time. Whatever of that original output
was recorded is preserved separately, in the \`TRANSCRIPT\` rows and in any
\`result:\` an activity row carries — the expansion does not replace it.

So an expanded block can differ from what the agent saw. A thread read whose
window was open at the top gains everything written since; a message amended
after the call reads as its current version; and a search is not re-ranked but
ranked afresh — relevance is computed now, over a candidate pool the server caps
at 2,000 rows per branch, and this dump keeps the top \`N\` by that rank, growing
\`N\` up to four times from the recorded page size and saying on the row when
matches remain unread.

## What the record does not carry

Limits of the store, applied before anything read it. This dump adds no
truncation of its own and refuses rather than silently shortening, but it is
bounded in three ways of its own, named here: the recursion depth above, the
search top-N cap described in the previous section, and the run cutoff
${CUTOFF}, which every read is bounded above by.

That cutoff bounds recorded TIMESTAMPS; it is not a database snapshot. Rows
written during the run with earlier timestamps, backfilled transcript entries,
and label or name changes are all read as they stand when each query runs. The
corpus is therefore consistent in what window it covers, not in the instant it
was taken.

- **A tool's result is usually absent from its \`activity\` row.**
  \`server/lib/daemon-activity-ingest.mjs\` nulls \`prettyResult\` on ingest
  unless the tool is in \`RESULT_BEARING_CARDS\` or carries
  \`input._unknownCodexToolKind\`. A row saying *result: not present in this
  recorded event* is a statement about that row.
- **Activity payloads are bounded at ingest** by
  \`shared/activity-payload-bounds.mjs\`: 16,000 characters per string, depth 6,
  80 array items, 120 object keys, marked \`[truncated N chars]\`.
- **Transcript entries are capped at 5,000 characters** by
  \`insertSessionEntries\`.
- **A tool call is recorded twice**, \`started\` and \`completed\`, sharing a
  \`correlationId\`. Both are kept; collapsing them would be a judgement.
  \`completed\` records that the call finished, not that it succeeded.
- **The same words can appear in both corpora** — an agent's output as a
  \`TRANSCRIPT role=assistant\` row and again as a \`TOOL ... [said]\` activity
  row. Separate records of one moment, so both are kept.
- **A project is a mutable label on the agent**, not a field on the event. The
  grouping is the label held at dump time and nothing here infers a historic
  project. An agent that changed project brings its whole history with it.
- **Retired identities are included by default.** \`/api/fleet-table\` returns
  the live fleet when unfiltered and adds the dead roster only for a filter that
  can match a dead row, so this dump reads both. \`--live-only\` omits the
  retired ones and the roster line above says which was done.
- **\`fleet-search\` pages by timestamp only, and this reads both directions.**
  It exposes no row-id cursor, and which end of the window a page comes from is
  a property of the route rather than of the operation — the deployed fleet
  route answers with the oldest rows in the window, a local canonical path with
  the newest. So each window is walked from both boundaries into one shared set
  of rows deduplicated by id: whichever direction a route answers in, one walk
  does the work and the other finds nothing new. Each walk steps one millisecond
  past the boundary it just read, so a tied instant is re-read rather than
  skipped. Where a single instant fills a whole page, no timestamp cursor can
  cross it, completeness is not provable, and the dump fails instead of writing
  a file that looks whole.
- Agent names rotate. The \`fleet:\` id in each filename and header identifies an
  agent across renames.

## Row counts

| agent | project | fleet rows | transcript rows | expansions |
| --- | --- | --- | --- | --- |
${counts.map(c => `| ${c.agent} | ${c.project} | ${c.fleet} | ${c.transcript} | ${c.expansions} |`).join('\n')}
`
}

main().catch(e => { console.error(`dump failed: ${e.message}`); process.exit(1) })

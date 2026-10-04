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
// search shape, `search()` and `thread()` issue. Two ways in, chosen by whether
// agents were named:
//
//   --agent <name|id>   The selected path. The roster filter resolves the name,
//                       including a retired one, then that agent's own history
//                       is read: `involving:<id>` with historyOnly + eventOnly
//                       for the conversation and its tool calls, and
//                       `agent: <id>` for the harness transcript. Two queries,
//                       because a filter expression reaches no session rows.
//
//   no --agent          The whole window. One pass over it with no agent term
//                       returns both corpora together, and the participants are
//                       derived from the rows: a fleet row belongs to its sender
//                       and each recipient, a session row to its `agentId`. The
//                       roster is the wrong end of this question — it holds
//                       every identity the fleet ever had, while a window holds
//                       a handful of them.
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
import { createHash, randomUUID } from 'node:crypto'
import { getFleetServerUrl, getServerUrl } from '../shared/config.mjs'
import { ResilientWS, startWsRequest } from '../shared/fleet-transport.mjs'
import { eventBodyMarkdown, NO_LIMITS } from '../src/fleet/thread-markdown.mjs'
import { semanticOperationDescriptor } from '../src/fleet/activity-render.mjs'
import { semanticSearchRequest, threadSearchRequest } from '../src/fleet/thread-search-request.mjs'
// The canonical time-bound parser, the one MCP itself uses, with the recorded
// call's instant as the anchor. It accepts seconds, which `threadWindow`'s own
// matcher does not, and it THROWS on a value it cannot read rather than
// returning no bound -- a dropped bound is a silently widened read.
import { parseTimestamp } from '../mcp-server/lib/parse-timestamp.mjs'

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
// The roster is bounded and its pages are uniform, so a ceiling here is a real
// guard rather than a limit on a legitimate read. The history walk's ceiling is
// the one that had to go.
const ROSTER_MAX_PAGES = 400
const NO_PROJECT = '_no-project'

// One cutoff for the whole run. Every read is bounded above by this instant, so
// a dump that takes an hour does not include an hour of new traffic in the
// agents it reaches last and exclude it from the ones it reached first.
const CUTOFF = new Date().toISOString()

const FLEET_SERVER = getFleetServerUrl?.() || getServerUrl()
if (!FLEET_SERVER) fail('no fleet server URL resolved from the tlda configuration.')

// A bounded read that already FAILED this run is not read again.
//
// The same recorded call appears in many participants' streams, and each file
// re-evaluated it. On a broad recorded query that cost the SHARED search child:
// the server kills and restarts it on a timeout, and the restart cancels other
// searches in flight on that same worker.
//
// Only failures are remembered. A successful expansion stays on its existing
// path and is read again for each occurrence, so no run holds every expanded
// row set for every file.
//
// This is reuse of one observation of one bounded read inside a single run. It
// is not a claim that a failing query could never succeed: nothing is
// persisted, and a later run reads it again.
//
// What it does not do: it does not change recursion depth, drop a record, omit
// a successful expansion, or share a file's anchors. Every occurrence renders
// its own full original record, and a failure keeps its explicit per-file
// marker, its cause, and its place in the problem accounting.
const failedExpansionReads = new Map()

// `THREAD_CONVERSATION_TYPES` as `applyThreadTypeFilter` applies it when a call
// names no types (`mcp-server/fleet-tools.mjs:44`). `activity` is in the list
// because terminal prose is an activity row; `excludeToolActivity` then removes
// the tool traffic, since prose and tool calls share that one type and no type
// list can separate them.
const THREAD_CONVERSATION_TYPES = ['chat', 'amend', 'delegate', 'report', 'task_update', 'task_done', 'activity']

// Every field that can change what the server returns goes in the key, or two
// different reads would collide and one would be reported as the other.
//
// The same effective fields as `expansionIdentity`, for the same reason: keyed
// on a recorded page size alone, two calls over one window with different
// explicit limits key identically, and the first one's failure is reported as
// the second's. A search passes its OWN effective object, whose `pageBound` is
// the search limit rather than a thread page size.
const expansionReadKey = (descriptor, effective, request) => JSON.stringify([
  descriptor.kind,
  descriptor.semanticKey,
  descriptor.caller || '',
  effective.since ?? null,
  effective.until ?? null,
  effective.ceilingAdded ?? false,
  effective.pageBound ?? null,
  effective.typeState ?? null,
  effective.types ?? null,
  effective.context ?? null,
  effective.me ?? null,
  CUTOFF,
  request,
])

async function readUnlessItAlreadyFailed(key, read) {
  const seen = failedExpansionReads.get(key)
  if (seen) {
    throw Object.assign(new Error(seen.cause), { alreadyFailedThisRunAt: seen.at })
  }
  try {
    return await read()
  } catch (e) {
    failedExpansionReads.set(key, { cause: e.message, at: new Date().toISOString() })
    throw e
  }
}

// Tokens are allocated once for the whole run, never per file: a per-file
// counter plus a row id can repeat across participant files, and a collision
// would overwrite one fold's pending entry and leave its placeholder unresolved.
let tokenSeq = 0
// The marker carries a nonce minted for this run. The corpus records its own
// prior output, so a literal `<!--fold-1-->` sitting in somebody's recorded
// message would otherwise be mistaken for a live marker: the replacement would
// corrupt that record and the real marker would never resolve.
const RUN_NONCE = randomUUID().replace(/-/g, '').slice(0, 12)
const EMITTED_MARKER = new RegExp(`<!--(tlda-(?:fold|loc):${RUN_NONCE}:\\d+)-->`)
const nextToken = (kind) => `tlda-${kind}:${RUN_NONCE}:${++tokenSeq}`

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
// A page cancelled by a shared-worker restart is re-read. Only that.
//
// The search client runs each worker as one child holding a synchronous SQLite
// scan, so a query that exceeds the bound can only be stopped by killing the
// child -- and every other request in flight on it dies too
// (`server/lib/fleet-search-client.mjs`, `_recycle` and `_onChildExit`). A
// whole-window read is many sequential pages, so without this one cancellation
// anywhere in the sequence discards the entire read.
//
// The waiter that actually exceeded the bound is rejected with its own message
// and removed from the pending set BEFORE the child is killed, so this template
// reaches only a waiter that did not time out. Receiving it means this page was
// collateral.
const CANCELLED_HEAD = 'the fleet search child was restarted because '
const CANCELLED_TAIL = '; searches in flight on that child were cancelled with it'

// The server offers no structured code for this: it is a plain Error whose
// message crosses the wire either as an object or as a bare value
// (`server/unified-server.mjs` sends both shapes). So the text is the
// discriminator, read from whichever shape arrived.
function errorText(err) {
  if (typeof err === 'string') return err
  if (err && typeof err === 'object') {
    if (typeof err.message === 'string') return err.message
    return JSON.stringify(err)
  }
  return String(err)
}

// Deliberately narrow. A request that exceeded the bound itself is NOT retried:
// the search client says so where it builds that error -- the same query will
// probably take the same time -- and a retry spends the shared worker to learn
// it again. An exit nobody ordered is an infrastructure fault, not a
// cancellation. Every other error, including a genuine query error, must fail.
const isSharedWorkerCancellation = (err) => {
  const text = errorText(err)
  return text.startsWith(CANCELLED_HEAD) && text.endsWith(CANCELLED_TAIL)
}

const PAGE_RETRIES = 3
const PAGE_RETRY_DELAY_MS = 2000
const RUN_RETRY_CEILING = 25

// Recovered cancellations are observations, not missing reads: a page that was
// re-read successfully covered its window, so it does not make the run partial.
// Kept separate from `problems` for exactly that reason, and bounded.
const cancellations = []
let retriesUsed = 0

const recordCancellation = (entry) => {
  if (cancellations.length < RUN_RETRY_CEILING) cancellations.push(entry)
}

async function readAll(req, params, label, window = {}) {
  const seen = new Map()
  const limit = Number(params.limit) > 0 ? Number(params.limit) : PAGE
  const upper = window.until && window.until < CUTOFF ? window.until : CUTOFF
  const lower = window.since || null

  const walk = async (direction) => {
    let since = lower
    let before = upper
    for (let page = 0; ; page++) {
      // No page-count ceiling. It protected nothing the two guards below do not
      // already cover -- a cursor that cannot advance refuses, and an instant
      // that fills a page refuses -- while its one live effect was to refuse a
      // legitimately large read. A whole-window read is exactly that, and a
      // count ceiling would stop the walk short and fail the dump rather than
      // cover the window. A long walk reports progress instead of going quiet.
      if (page > 0 && page % 50 === 0) {
        console.error(`  ${label}: ${direction} walk at page ${page}, ${seen.size} row(s) so far`)
      }
      const body = { me: ME, query: '', ...params, limit, before }
      if (since) body.since = since
      // Same page, identical body, cursor unchanged, rows already in `seen`
      // kept. A retry re-reads; it never advances or narrows anything.
      let r = null
      // References to the entries THIS page attempt added. Matching on
      // label/direction/page would relabel a different read as recovered: the
      // same expansion label recurs across files, with different windows and
      // task owners behind it.
      const thisPage = []
      for (let attempt = 1; ; attempt++) {
        r = await req('fleet-search', body)
        if (!r?._error) break
        if (!isSharedWorkerCancellation(r._error)) {
          throw new Error(`${label} (${direction}): ${JSON.stringify(r._error).slice(0, 400)}`)
        }
        const reason = errorText(r._error)
        if (attempt >= PAGE_RETRIES || retriesUsed >= RUN_RETRY_CEILING) {
          throw new Error(`${label} (${direction}): page ${page} was cancelled by a shared-worker `
            + `restart on ${attempt} attempt(s)`
            + `${retriesUsed >= RUN_RETRY_CEILING ? ` and this run has used its ${RUN_RETRY_CEILING} retries` : ''}`
            + `, so the read stops here rather than returning a short answer. Server said: ${reason}`)
        }
        retriesUsed += 1
        console.error(`  ${label}: ${direction} page ${page} cancelled by a shared-worker restart `
          + `(${seen.size} row(s) held), re-reading the same page, attempt ${attempt + 1} of ${PAGE_RETRIES} `
          + `[run retries ${retriesUsed}/${RUN_RETRY_CEILING}] -- ${reason}`)
        const entry = {
          label, direction, page, rowsHeld: seen.size, attempt: attempt + 1, reason,
          observedAt: new Date().toISOString(), recovered: false,
        }
        recordCancellation(entry)
        thisPage.push(entry)
        await new Promise(resolve => setTimeout(resolve, PAGE_RETRY_DELAY_MS))
      }
      // An absent `results` is not an empty result set: one is a reply that did
      // not answer and the other is an answer of none, and `|| []` reads the
      // first as the second.
      if (!r || !Array.isArray(r.results)) {
        throw new Error(`${label} (${direction}): fleet-search replied without a results array `
          + `(${JSON.stringify(r).slice(0, 200)})`)
      }
      // The page answered with a results array, so this page's own
      // cancellations were recovered. A reply without one is not a success and
      // has already thrown above.
      for (const entry of thisPage) entry.recovered = true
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
    parts.push(rowHeader(row, ctx, pad))
    parts.push(indentBlock(String(row.text ?? ''), bodyPad))
  } else {
    const type = row.type || 'event'
    const { metadata, note, raw } = readMetadata(row.metadata)
    parts.push(rowHeader(row, ctx, pad))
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

// What the recorded call actually asked for, computed from its own recorded
// input. Every number here comes from the call; none is invented.
//
// The range keys live in `descriptor.inspected`, not `descriptor.view`:
// `semanticOperationDescriptor` splits them by `SEMANTIC_RANGE_KEYS`, which is
// since, after, before, until, page, page_size, pageSize, limit, cursor,
// nextCursor and the context keys. Reading them from `view` finds none of them
// and defaults every bound -- which is how one call's page of 200 became a read
// of 823,281 rows.
//
// Two orderings matter:
//
//   1. The DEFAULT page size is decided from the bounds the call SUPPLIED,
//      before the ceiling below is added. MCP thread uses
//      `page_size || limit || (bothBounds ? 10_000 : 200)`, so adding a ceiling
//      first makes a since-only call look two-bounded and raises its default
//      from 200 to 10,000 -- a bound the caller never asked for.
//   2. A relative time resolves against the RECORDED CALL TIME. `2h` meant two
//      hours before that call, not before this export.
//
// A bound that cannot be read throws rather than vanishing, which is what
// `parseTimestamp` exists to guarantee: a dropped bound is a silently widened
// query, and widening is the dangerous direction.
function effectiveRequest(descriptor, row) {
  const asked = descriptor.inspected || {}
  const view = descriptor.view || {}
  const calledAt = String(row?.timestamp || descriptor.generatedAt || '')
  const anchorMs = calledAt ? Date.parse(calledAt) : NaN
  const at = (v) => parseTimestamp(v ?? null, anchorMs)
  const suppliedSince = at(asked.since ?? asked.after)
  const suppliedUntil = at(asked.until ?? asked.before)
  const bothSupplied = !!(suppliedSince && suppliedUntil)

  const askedPage = Number(asked.page_size ?? asked.pageSize)
  const askedLimit = Number(asked.limit)
  const ownLimit = Number.isFinite(askedLimit) && askedLimit > 0 ? askedLimit : null

  // The bound is per TOOL, computed here and nowhere else. Computed in one
  // place for the request and another for the keys, a search's real limit (20
  // or 500, from its own `limit`) and a thread's page default (200) disagreed,
  // so two different reads keyed identically while one of them asked the server
  // for something else entirely.
  const pageBound = descriptor.kind === 'search'
    // `min(limit||500,500)` bounded, `min(limit||20,100)` unbounded. Never a
    // thread `page_size`: that is a different parameter of a different tool.
    ? (bothSupplied ? Math.min(ownLimit || 500, 500) : Math.min(ownLimit || 20, 100))
    // `page_size || limit || (bothBounds ? 10_000 : 200)`.
    : (Number.isFinite(askedPage) && askedPage > 0 ? askedPage
      : ownLimit != null ? ownLimit
      : (bothSupplied ? 10_000 : 200))

  // An explicit selection and an explicit empty list are facts about the call.
  // An omitted key is not: the omitted-type default is TODAY's, and the default
  // the call ran under is not recorded.
  const types = Array.isArray(view.types) ? view.types : null
  const typeState = types === null ? 'omitted' : types.length ? 'explicit' : 'empty'

  return {
    // Carried so the request builder, the type default and the qualifier all
    // branch on the same recorded kind rather than on a passed-in opinion.
    kind: descriptor.kind,
    calledAt,
    anchorMs: Number.isFinite(anchorMs) ? anchorMs : null,
    since: suppliedSince || null,
    suppliedUntil: suppliedUntil || null,
    // A call that named no upper bound asked an open-ended question at the
    // moment it ran, so the re-read ceilings it there rather than at this
    // export's cutoff.
    until: suppliedUntil || calledAt || null,
    ceilingAdded: !suppliedUntil && !!calledAt,
    bothSupplied,
    pageBound,
    types,
    typeState,
    // Context is a different quantity from the hit limit and travels as one.
    context: Number.isFinite(Number(asked.context)) ? Number(asked.context) : null,
    // The call's own `project` argument, which takes precedence over one parsed
    // out of the query text. Not a range key, so it arrives in `view`.
    project: view.project || null,
    // `me` is lexically bound to the agent that ISSUED the call, so a recorded
    // `to:me` or `from:me` must evaluate in that agent's environment. Bound to
    // the exporter's own identity instead, the re-read answers a different
    // question with the same words -- the reader sees someone else's inbox
    // under the recorded caller's name. The thread builder already binds this;
    // the search path did not.
    me: descriptor.caller || null,
  }
}

// Identity for cycle detection is the EFFECTIVE request, not `semanticKey` and
// not the recorded window alone. Keyed on the original `until`/`pageSize`, two
// calls made at different moments -- and a `page_size` call beside its
// `limit`-alias twin -- key identically, so the file says "same call and window
// as above" about reads that were not the same. A false statement produced by
// the cycle detector rather than by any read.
function expansionIdentity(descriptor, row) {
  const e = effectiveRequest(descriptor, row)
  return JSON.stringify([
    descriptor.kind, descriptor.semanticKey, descriptor.caller || '',
    e.since, e.until, e.ceilingAdded, e.pageBound, e.typeState, e.types, e.context, e.me,
  ])
}

// What the recorded call asked the server for, by the route the component uses
// for that kind. A `message_id` thread call is an event lookup, not a search --
// `thread()` resolves it with `event-by-id` -- so sending it through the filter
// builder produces an empty read and reads as an empty thread.
// One request, carrying the bound the recorded call carried. Asks for one row
// beyond it so a remainder is MEASURED rather than guessed, which is what MCP
// thread does with `page_size + 1`.
//
// The bounds here are `effective`'s, not the ones `threadWindow` computed: that
// helper resolves relative spans with its own `m|h|d` matcher and returns null
// on anything else, so a recorded `since:'30s'` becomes no lower bound at all.
// `effective` resolves through the canonical `parseTimestamp`, which accepts
// seconds and THROWS on a value it cannot read, so an unreadable bound fails
// the expansion visibly instead of silently widening it.
// Thread measures overflow with one row past its bound; search does not.
const measuredKind = (effective) => effective.kind !== 'search'

async function boundedPage(ctx, baseFilters, effective, label, opts = {}) {
  const filters = { ...baseFilters }
  delete filters.throwOnError
  delete filters.currentProject
  delete filters.before
  delete filters.since
  // A search sends the fields `tlda/search` sends, named one by one, because
  // the wire contract is a list and not "whatever the filter builder returned".
  // MCP's list (`mcp-server/fleet-tools.mjs:5166`) is query, limit, me, role,
  // since, before, agent, agentQuery, filterExpression, eventType, cwd, project
  // and context_window -- and `agentResolve` is absent from it, while
  // `buildFleetSearchFilters` returns one.
  //
  // Forwarding `agentResolve` asks the server to resolve the NAME `me`, which
  // matches no agent, so the read fails closed and the lexical binding in
  // `body.me` is never consulted. Measured on the recorded `to:me & type:chat`
  // call: with that field, 0 rows and `unresolvedNames: ["me"]`; without it, 1
  // row -- and 8 under the exporter's own identity, which is how we know the
  // binding decides the answer. The server diagnosed it both times and nothing
  // here was reading it.
  //
  // Spelling the list out also keeps a future addition to the filter builder
  // from silently joining the request, which is how this one arrived.
  if (!measuredKind(effective)) {
    const allowed = ['role', 'agent', 'agentQuery', 'filterExpression', 'eventType', 'cwd', 'project']
    for (const k of Object.keys(filters)) if (!allowed.includes(k)) delete filters[k]
    // `project` on a search is the call's own argument first, the one parsed
    // out of its query second -- the precedence MCP uses.
    if (effective.project) filters.project = effective.project
  }
  // The type rule is `applyThreadTypeFilter`'s, by presence rather than length
  // (`mcp-server/fleet-tools.mjs:53`):
  //
  //   types given, one       -> eventType
  //   types given, several   -> eventTypes
  //   types given, EMPTY     -> no filter at all, which has always meant every type
  //   types ABSENT           -> the conversation default + excludeToolActivity
  //
  // Sending no filter for an absent `types` was wrong in the other direction:
  // it returned tool traffic the call itself would not have received. The
  // default applied here is TODAY's, and the row says so, because the default
  // the call ran under is not recorded.
  //
  // The list is duplicated rather than imported because its home is the MCP
  // server module, which cannot be loaded from a CLI without starting it. If
  // that list changes there, this one has to change with it.
  if (effective.typeState === 'explicit') {
    if (effective.types.length === 1) filters.eventType = effective.types[0]
    else filters.eventTypes = effective.types
  } else if (effective.typeState === 'omitted' && effective.kind !== 'search') {
    filters.eventTypes = [...THREAD_CONVERSATION_TYPES]
    filters.excludeToolActivity = true
  }
  // Thread asks for one row beyond its bound so overflow is MEASURED by the
  // extra row arriving. Search asks for exactly its limit: an extra hit would
  // be discarded here, but the server derives its context timestamps from the
  // page it actually returned, so the context map would describe a hit this
  // export then dropped.
  const measured = measuredKind(effective)
  const body = {
    // Filled in below, once it is known whether `me` is load-bearing.
    query: opts.query || '', ...filters, limit: effective.pageBound + (measured ? 1 : 0),
  }
  if (effective.since) body.since = effective.since
  body.before = effective.until && effective.until < CUTOFF ? effective.until : CUTOFF
  // The search wire field is `context_window`, clamped 0..20 server-side. The
  // reply's `context` map is carried back out below and rendered on the row.
  if (!measured && effective.context != null) {
    body.context_window = Math.min(Math.max(effective.context, 0), 20)
  }
  // Whether `me` is load-bearing is read off the PARSED FILTER EXPRESSION
  // only. The query text is matched as words, so a search for the word "me"
  // -- "remind me", "me too" -- needs no identity at all, and testing it would
  // refuse reads that were never about one. `me` binds in the expression, where
  // the parser has already turned `to:me` into a term.
  const usesMe = /(^|[^\w])me([^\w]|$)/.test(String(body.filterExpression || ''))

  // `me` is lexically bound to the agent that ISSUED the call. With no recorded
  // caller there is no environment to evaluate it in, so the read REFUSES.
  //
  // Substituting this exporter's identity would answer a different question in
  // the same words: `to:me` would return the exporter's traffic, rendered under
  // the recorded caller's name, with nothing on the page saying whose inbox the
  // reader is looking at. A disclosure is not enough either -- the rows would
  // still be the wrong agent's. An unresolvable lexical binding is a read that
  // cannot be reproduced, and that is reported, not approximated.
  if (usesMe && !effective.me) {
    throw new Error(`${label}: this call's filter binds \`me\`, and the recorded row carries no caller, `
      + `so there is no identity to evaluate it as. Refusing rather than substituting ${ME}, `
      + `which would return a different agent's rows under the recorded caller's name. `
      + `Expression: ${JSON.stringify(`${body.filterExpression || ''} ${body.query || ''}`.trim()).slice(0, 160)}`)
  }
  // Safe only because `me` is not load-bearing here: the socket still needs an
  // identity, and no part of the recorded request refers to it.
  body.me = effective.me || ME
  const r = await ctx.req('fleet-search', body)
  if (r?._error) throw new Error(`${label}: ${JSON.stringify(r._error).slice(0, 400)}`)
  if (!r || !Array.isArray(r.results)) {
    throw new Error(`${label}: fleet-search replied without a results array (${JSON.stringify(r).slice(0, 200)})`)
  }
  // A name in the expression that matched no agent can only ever return zero
  // rows, and zero reads as "nothing was said" rather than "nobody is called
  // that". The server reports which name failed; this is the reader of that
  // report. Carried onto the row rather than dropped, which is what made the
  // `me` zero above look like an empty conversation.
  const unresolved = Array.isArray(r.unresolvedNames) ? r.unresolvedNames.filter(Boolean) : []
  const fetched = r.results
  // Only a thread read can measure a remainder: it asked for one row past its
  // bound, so an extra row arriving IS the overflow. A ranked search carries no
  // cursor and was fetched once at its own limit, so a full page means only
  // that it may have been truncated.
  const more = measured ? fetched.length > effective.pageBound : fetched.length >= effective.pageBound
  const rows = fetched.slice(0, effective.pageBound)
  return {
    rows,
    more,
    usesMe,
    // The returned context is kept, not counted. It is a separate quantity from
    // the hits -- rows either side of a match, which the call asked for with
    // `context_window` -- so it is carried out whole and rendered apart from
    // them rather than being folded into the row count.
    context: r.context && typeof r.context === 'object' ? r.context : null,
    unresolved,
    note: !more ? null
      : measured
        ? `the page bound this call carried was ${effective.pageBound}, and more rows matched than that`
        : `this is the full ${effective.pageBound} the call's own limit allowed, so there may be more`,
  }
}

async function expansionRows(descriptor, ctx, label, row) {
  const view = descriptor.view || {}
  const effective = effectiveRequest(descriptor, row)

  if (descriptor.kind === 'thread' && (view.message_id != null && view.message_id !== '')) {
    const rawId = String(view.message_id).trim()
    const id = Number(rawId.includes('#') ? rawId.split('#').pop() : rawId)
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`message_id ${JSON.stringify(view.message_id)} is not an id`)
    return readUnlessItAlreadyFailed(expansionReadKey(descriptor, effective, { op: 'event-by-id', event_id: id }), async () => {
      const r = await ctx.req('event-by-id', { event_id: id })
      if (r?._error) throw new Error(`event-by-id: ${JSON.stringify(r._error).slice(0, 200)}`)
      const event = r?.event
      if (!event) throw new Error(`no event ${id} in this environment`)
      // An id lookup, so none of the window, bound or type qualifications
      // apply: `event-by-id` takes the id and nothing else.
      return {
        rows: [{ source: 'fleet', ...event }], ordered: true, note: null,
        effective: { ...effective, kind: 'event-by-id', idLookup: true },
      }
    })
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
    // The recorded call got ONE ranked page at its own limit, so that is what is
    // re-read. The loop that used to sit here grew the limit by 4x up to four
    // times, read up to 256 times as many rows as the call did, and labelled the
    // total as what the call returned.
    //
    // MCP search's limit: `isBoundedSearch ? min(limit||500,500) :
    // min(limit||20,100)`, where `isBoundedSearch` needs BOTH `sinceTs` and
    // `beforeTs`, and those come only from the `since`/`before` PARAMETERS.
    // A `since:` written inside the query is a term in the filter expression --
    // `parseSearchQuery` pushes it into `filterParts` and never lifts it out --
    // so a query-only bound leaves the search unbounded at 20.
    // `effective.pageBound` IS the search limit here -- `effectiveRequest`
    // computes it from the call's own `limit` because it knows the kind. Asked
    // for exactly, not plus one: an extra hit would be discarded, and the
    // server derives its context timestamps from the page it returned.
    //
    // Relative time terms inside the recorded query resolve against the moment
    // the query RAN, through the anchor the parser now accepts. Without it,
    // `since:30m` recorded on Tuesday would mean thirty minutes before this
    // export.
    const request = semanticSearchRequest(descriptor, effective.pageBound, undefined, null, effective.anchorMs ?? undefined)
    const searchKey = expansionReadKey(descriptor, effective, {
      op: 'fleet-search', query: request.query, filters: request.filters,
    })
    return readUnlessItAlreadyFailed(searchKey, async () => {
      const page = await boundedPage(ctx, request.filters, effective, label, {
        query: request.query,
      })
      // Rank order is the answer, so it is not re-sorted. A full page is not a
      // claim about a remainder here: ranked results carry no cursor, so the
      // most that can be said is that more matched.
      return { rows: page.rows, ordered: false, note: page.note, context: page.context, usesMe: page.usesMe, unresolved: page.unresolved }
    })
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
    const params = { agent: task.agent, agentOnly: true, historyOnly: true, eventOnly: true }
    // `task.agent` is who owns the task NOW. Ownership moves, and the activity
    // row records the call rather than the owner it resolved to, so a re-read
    // can land on a different person's history than the call did. The row says
    // so rather than presenting this as the conversation that was read.
    //
    // Bounded by the call's own page size: this is the read that went looking
    // for one ~200-row page and came back with 823,281 rows, because an
    // unbounded drain of a current owner's whole history was standing in for a
    // single page.
    return readUnlessItAlreadyFailed(expansionReadKey(descriptor, effective, { op: 'bounded', params }), async () => {
      const page = await boundedPage(ctx, params, effective, label)
      return {
        rows: page.rows, ordered: true, note: page.note,
        context: page.context, usesMe: page.usesMe, unresolved: page.unresolved,
        ownerIsCurrent: task.agent,
      }
    })
  }

  // The anchor reaches the filter parser so a `since:` term inside a recorded
  // filter expression counts back from when that filter ran.
  const request = threadSearchRequest(descriptor, view.agent ? String(view.agent) : null, undefined, effective.anchorMs ?? undefined)
  return readUnlessItAlreadyFailed(expansionReadKey(descriptor, effective, { op: 'bounded', params: request.filters }), async () => {
    const page = await boundedPage(ctx, request.filters, effective, label)
    return { rows: page.rows, ordered: true, note: page.note, context: page.context, usesMe: page.usesMe, unresolved: page.unresolved }
  })
}

// What this re-read rests on that the RECORD does not carry, named on the row.
//
// Built once and used by both the empty and the non-empty fold: an empty
// re-read is exactly when a reader needs to know that a ceiling, a substituted
// type default or a current owner shaped the result, because there are no rows
// to suggest it. An id lookup takes none of these -- `event-by-id` is given an
// id and nothing else -- so it carries only its own.
function expansionQualifier(result) {
  const e = result.effective
  if (e?.idLookup) return ' — an id lookup, so no window, bound or type filter applied'
  const supplied = []
  if (e?.ceilingAdded) {
    supplied.push('the call named no upper bound, so this re-read stops at the moment it ran')
  }
  // Thread only: `boundedPage` applies the conversation default to a thread
  // read and NOT to a search, so claiming it on a search describes a filter
  // that was never sent.
  if (e?.typeState === 'omitted' && e?.kind !== 'search') {
    supplied.push("the call named no event types, so this re-read applied the CURRENT conversation default, which does not establish the default it ran under")
  }
  if (result.unresolved?.length) {
    supplied.push(`the server could not resolve ${result.unresolved.map(nm => `\`${nm}\``).join(', ')} `
      + 'to any agent, so those terms matched nothing — this is "nobody is called that", not "nothing was said"')
  }
  if (result.ownerIsCurrent) {
    supplied.push(`read through ${result.ownerIsCurrent}, the task's CURRENT owner, who may not be who held it then`)
  }
  return supplied.length ? ` — ${supplied.join('; ')}` : ''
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
  const label = `${descriptor.kind} expansion of ${row.type}#${row.id}`

  // Resolving the recorded bounds can THROW -- `parseTimestamp` refuses a value
  // it cannot read rather than returning no bound -- so it happens inside the
  // protected path. Computed above the try, one unreadable bound in one
  // recorded call would abort the whole export instead of marking that row
  // FAILED, which is a run-ending defect rather than a rendering one.
  //
  // The exception is not converted into a default or an unbounded read: the row
  // fails, visibly, with the cause.
  let identity
  let result
  try {
    identity = expansionIdentity(descriptor, row)
    const seenAt = ctx.expanded.get(identity)
    if (seenAt) {
      return `${text}\n${quotedBlank(level)}\n${pad}↳ same ${descriptor.kind} request and effective window as [#${seenAt}](#${seenAt}) above — not re-read again.`
    }
    result = await expansionRows(descriptor, ctx, label, row)
  } catch (e) {
    // Not marked expanded: the call was not read, so a later identical call is
    // not a repeat of anything.
    //
    // When the same bounded read already failed earlier in this run, the row
    // says so and still carries the cause. The note is about THIS RUN, not
    // about a place in another file: a reader of one file cannot follow a
    // pointer into a file they may not have.
    const repeated = e.alreadyFailedThisRunAt
      ? ` — same read already failed during this run at ${e.alreadyFailedThisRunAt}`
      : ''
    ctx.problem(`${label} failed: ${e.message}`)
    return `${text}\n${quotedBlank(level)}\n${pad}↳ ${descriptor.kind} expansion FAILED${repeated}: ${e.message}`
  }

  // A branch that computed its own effective request -- search, whose bound is
  // its own `limit` -- keeps it. Only a branch that did not get one is filled
  // in here, so this can no longer overwrite a search's limit with a thread's.
  if (!result.effective) result.effective = effectiveRequest(descriptor, row)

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
    return `${text}\n${quotedBlank(level)}\n${pad}<a id="${anchor}"></a>↳ ${descriptor.kind} re-read during this export: no rows${expansionQualifier(result)}. That is this export's result, not the call's.`
  }

  // A returned row is NOT copied in here when this corpus already holds it in
  // full: the fold shows the first and last row compactly and cites where the
  // rest live, which is what makes the artifact readable. Inlining every
  // returned row rendered the same records many times over, so a participant's
  // file grew with the traffic it merely observed.
  //
  // A row no participant holds -- `source: "project"`, or outside the window --
  // keeps its complete record inline and still expands its own calls, because
  // nothing else in the corpus carries it.
  const nested = []
  let elided = []
  const flush = () => {
    if (!elided.length) return
    // The citation needs line numbers, which do not exist until the target
    // files are written. So a token goes in now, on a line of its own, and the
    // second pass replaces the text WITHIN that line -- adding and removing no
    // lines, so every recorded line number stays valid.
    const token = nextToken('fold')
    ctx.folds.set(token, {
      kind: 'fold', ids: elided.map(r => `${r.source}:${r.id}`), count: elided.length,
      pad: quote(level + 1), anchor,
    })
    nested.push(`${quote(level + 1)}<!--${token}-->`)
    elided = []
  }
  for (const [i, r] of ordered.entries()) {
    const isEdge = i === 0 || i === ordered.length - 1
    if (!isEdge && citableIn(r, ctx.ownRowIds)) { elided.push(r); continue }
    flush()
    // An edge row is shown compactly because the corpus holds it elsewhere; an
    // uncitable row is shown whole because it does not.
    if (citableIn(r, ctx.ownRowIds)) {
      // An edge row is compact, so it needs its own pointer -- otherwise a
      // result of one or two rows cites nothing and the reader has no way back
      // to the record.
      const token = nextToken('loc')
      ctx.folds.set(token, { kind: 'loc', ids: [`${r.source}:${r.id}`], count: 1, pad: '' })
      nested.push(compactRow(r, ctx, level + 1, `<!--${token}-->`))
    } else {
      nested.push(await expandRow(r, ctx, level + 1))
    }
  }
  flush()

  // The context the call asked for with `context_window`: the rows either side
  // of each hit. Rendered in its own block and counted on its own, because
  // these are NOT hits -- folding them into the row count would overstate what
  // the call matched, and dropping them would discard records the call asked
  // for. Each keeps the same citation treatment as a hit, so a record the
  // corpus already holds is pointed at rather than copied again.
  //
  // Context rows are not expanded further. They were returned to situate a
  // hit, not as calls to re-read, and recursing into them would multiply reads
  // the original call never made.
  const contextRows = []
  const seenContext = new Set()
  for (const ts of Object.keys(result.context || {}).sort()) {
    const entry = result.context[ts] || {}
    for (const side of ['before', 'after']) {
      for (const r of Array.isArray(entry[side]) ? entry[side] : []) {
        const row = r && r.source ? r : { source: 'fleet', ...r }
        const key = `${row.source}:${row.id}`
        // One row can be context for two adjacent hits; it is rendered once.
        if (seenContext.has(key)) continue
        seenContext.add(key)
        if (citableIn(row, ctx.ownRowIds)) {
          const token = nextToken('loc')
          ctx.folds.set(token, { kind: 'loc', ids: [key], count: 1, pad: '' })
          contextRows.push(compactRow(row, ctx, level + 1, `<!--${token}-->`))
        } else {
          contextRows.push(renderRow(row, ctx, level + 1))
        }
      }
    }
  }
  const contextBlock = contextRows.length
    ? `\n${quotedBlank(level + 1)}\n${quote(level + 1)}↳ plus ${contextRows.length} context row(s) the call asked for around its hits, which are not hits themselves:`
      + `\n${quotedBlank(level + 1)}\n` + contextRows.join(`\n${quotedBlank(level + 1)}\n`)
    : ''

  const cut = level + 1 >= ctx.maxDepth
    ? ` — depth ${ctx.maxDepth} reached, so calls inside the rows held inline here are not expanded`
    : ''
  const note = result.note ? ` — ${result.note}` : ''
  const qualifier = expansionQualifier(result)
  // Blank lines on both sides of the marker: one to leave the stored-row HTML
  // block above, one so the first nested row starts a block of its own.
  return `${text}\n${quotedBlank(level)}\n${pad}<a id="${anchor}"></a>↳ ${descriptor.kind} re-read during this export: ${ordered.length} row(s)`
    + `${result.ordered ? '' : ', in rank order'}${note}${qualifier}${cut}:\n${quotedBlank(level + 1)}\n`
    + nested.join(`\n${quotedBlank(level + 1)}\n`)
    + contextBlock
}

// The header line of a row, used both by the full record and by the compact
// form a fold shows for its first and last row. One construction, so the two
// cannot drift apart.
function rowHeader(row, ctx, pad) {
  const ts = String(row.timestamp ?? '(no timestamp)')
  if (row.source === 'session') {
    return `${pad}[${ts}] TRANSCRIPT  role=${row.role ?? '?'}  agent=${row.agentId ?? '?'}`
      + `  session=${row.sessionId ?? '?'}  session#${row.id}`
  }
  const type = row.type || 'event'
  const from = nameAtSend(row.from_id || row.from, row.fromName, row.fromNameNow, ctx)
  const to = (row.recipients || [])
    .map((id, i) => nameAtSend(id, row.toNames?.[i], row.toNamesNow?.[i], ctx))
    .filter(Boolean).join(', ')
  return `${pad}[${ts}] ${ACTOR[type] || type.toUpperCase()}  ${from}${to ? ` → ${to}` : ''}`
    + `${row.id != null ? `  ${type}#${row.id}` : ''}${row.task_id ? `  task=${row.task_id}` : ''}`
}

// A row is citable when THIS EXACT row is somebody's own-row in this corpus.
//
// Membership is the wrong test and loses records: an out-of-window row sent by a
// participant who IS in the corpus passes a membership check, gets elided, and
// then has no location -- so its record is in no file at all. Project-source
// rows fail both tests, but only this one is right about the first case.
const citableIn = (row, ownRowIds) => ownRowIds.has(`${row.source}:${row.id}`)

// What a fold shows for its first and last row: the real header line, and the
// first line of the body that carries text, truncated. Not a summary -- the
// row's own file holds it whole, and the fold cites where.
function compactRow(row, ctx, level, marker = '') {
  const pad = quote(level)
  const head = `${rowHeader(row, ctx, pad)}${marker ? `  ${marker}` : ''}`
  let preview = ''
  if (row.source === 'session') preview = String(row.text ?? '')
  else {
    const { metadata } = readMetadata(row.metadata)
    // An agent's terminal prose is rendered as a `[said]` label with the
    // recorded text indented beneath it, so the body's first line is the label
    // and a preview taken from it tells the reader nothing. Read the recorded
    // text by the same rule the renderer uses instead.
    //
    // Scoped to that one renderer-generated label. Skipping bracketed first
    // lines generally would drop a recorded `[note]` or `[warning]` the author
    // actually wrote, which is filtering the record.
    // `row.type === 'activity'` as well, because that is the only type whose
    // body carries this label -- the condition should say the scope the comment
    // claims rather than rely on the tool field appearing nowhere else.
    preview = (row.type === 'activity' && metadata?.tool === '_text')
      ? String(row.text ?? metadata.arg ?? '')
      : eventBodyMarkdown({ ...row, metadata }, { limits: NO_LIMITS, full: true }) || ''
  }
  const firstLine = String(preview).split('\n').map(l => l.replace(/^[>\s]+/, '').trim()).find(Boolean) || ''
  const clipped = firstLine.length > 160 ? `${firstLine.slice(0, 160)}…` : firstLine
  return clipped ? `${head}\n${quote(level)}> ${clipped}` : head
}

// A digest over every line of a file EXCEPT the given line numbers, hashing
// raw bytes including terminators, streamed a megabyte at a time -- the files
// here reach hundreds of megabytes and reading one whole is the ceiling this
// already removed once.
//
// This exists so the claim "nothing outside the marker lines changed" is a
// comparison of the two files rather than an inference from what the writing
// loop meant to do.
function digestOutsideLines(file, skipLines) {
  const fd = fs.openSync(file, 'r')
  const chunk = Buffer.alloc(1 << 20)
  const hash = createHash('sha256')
  let held = Buffer.alloc(0)
  let lines = 0, hashedLines = 0, read = 0
  const takeLine = (buf) => {
    lines++
    if (skipLines.has(lines)) return
    hashedLines++
    hash.update(buf)
  }
  try {
    while ((read = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      held = held.length ? Buffer.concat([held, chunk.subarray(0, read)]) : Buffer.from(chunk.subarray(0, read))
      let at
      while ((at = held.indexOf(0x0A)) !== -1) {
        takeLine(held.subarray(0, at + 1))
        held = held.subarray(at + 1)
      }
    }
    // A final line with no terminator is still a line.
    if (held.length) takeLine(held)
  } finally {
    fs.closeSync(fd)
  }
  return { digest: hash.digest('hex'), lines, hashedLines }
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
    if (page >= ROSTER_MAX_PAGES) {
      throw new Error(`/api/fleet-table still paging after ${ROSTER_MAX_PAGES} pages; refusing to treat `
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

// Who actually appears in the window, taken from the rows themselves.
//
// The roster is the wrong end of this. It holds every identity the fleet has
// ever had, nearly all of them with nothing in any given window, so asking each
// of them two questions spends tens of thousands of queries to find the handful
// that appear. The window is read ONCE instead, globally, with no agent term,
// and the participants fall out of the rows.
//
// Membership matches the `involving:` predicate the per-agent reads used, which
// desugars to `from:X OR to:X`: a fleet row belongs to its sender and to each of
// its recipients. A session row belongs to its `agentId`. A fleet row's own
// `agent_id` (the subject of a register or lifecycle event) is NOT a membership
// term for `involving:`, so it does not assign a stream — it stays in the
// row's preserved JSON like every other recorded field.
//
// A row can belong to several streams. That is the same row appearing in two
// agents' histories, which is what the per-agent reads did too.
function streamsFromRows(rows) {
  const streams = new Map()
  const push = (id, row) => {
    if (!id) return
    let list = streams.get(id)
    if (!list) { list = []; streams.set(id, list) }
    list.push(row)
  }
  for (const row of rows) {
    if (row.source === 'session') { push(row.agentId, row); continue }
    // One row, one entry per participant. An activity row is addressed to its
    // own agent, so sender and recipient are the same id, and pushing both put
    // the row in that stream twice -- which `involving:` never does, because a
    // row either matches the predicate or does not.
    const members = new Set()
    if (row.from) members.add(row.from)
    for (const to of (row.recipients || [])) if (to) members.add(to)
    for (const id of members) push(id, row)
  }
  return streams
}

// Identity and labels for the participants, in batches the route accepts.
//
// `/api/agents/lookup` takes at most 200 ids and has no alive predicate, so a
// retired participant resolves, with `dead: true` and its name. Labels are NOT
// guaranteed on a retired identity — some carry a project label and some carry
// none — and an absent label is a real absence, so that participant is grouped
// under the no-project directory with its durable id rather than given an
// invented project.
//
// An id that does not resolve at all is the different case and is reported.
async function lookupParticipants(ids, onProblem) {
  const resolved = new Map()
  for (let i = 0; i < ids.length; i += 200) {
    const batch = ids.slice(i, i + 200)
    try {
      const url = new URL(`${FLEET_SERVER}/api/agents/lookup`)
      url.searchParams.set('ids', batch.join(','))
      const res = await fetch(url)
      if (!res.ok) throw new Error(`/api/agents/lookup answered ${res.status}`)
      for (const a of (await res.json()).agents || []) if (a?.id) resolved.set(a.id, a)
    } catch (e) {
      onProblem(`identity lookup for ${batch.length} id(s) failed: ${e.message}`)
    }
  }
  return resolved
}

// Verification evidence written beside the corpus: where every own-row landed,
// and where every citation was emitted and what it claims. A checker reading
// the Markdown alone cannot tell an emitted citation from the corpus quoting
// one of its own -- this corpus records its own documentation -- so emitted
// status has to come from the writer rather than be inferred by the reader.
//
// It is evidence, not an authority: nothing in the corpus depends on it, and a
// reader never needs it. A checker that cannot find it, or finds it unfinished,
// must fail rather than fall back on inference.
const EVIDENCE = 'citation-evidence.jsonl'
function openEvidence(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const handle = fs.openSync(path.join(dir, EVIDENCE), 'w')
  const write = (record) => fs.writeFileSync(handle, `${JSON.stringify(record)}\n`)
  write({ kind: 'run', cutoff: CUTOFF, since: SINCE || null, depth: DEPTH, nonce: RUN_NONCE })
  // Counted from the writes themselves. A sidecar that lost a record in the
  // middle but kept its terminator would otherwise read as complete, so the
  // terminator carries what was actually written, per file.
  const rows = new Map()
  const cites = new Map()
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1)
  return {
    row: (file, sourceId, start, end, ordinal) => {
      bump(rows, file)
      write({ kind: 'row', file, id: sourceId, start, end, ordinal })
    },
    cite: (rec) => { bump(cites, rec.file); write({ kind: 'cite', ...rec }) },
    // Written only after the corpus and its index are on disk: a terminator
    // ahead of that would have evidence calling an aborted export complete.
    done: (extra) => {
      write({
        kind: 'complete',
        ...extra,
        perFile: [...new Set([...rows.keys(), ...cites.keys()])].sort()
          .map(file => ({ file, rows: rows.get(file) || 0, citations: cites.get(file) || 0 })),
      })
      fs.closeSync(handle)
    },
  }
}

const main = async () => {
  const topWindow = { since: SINCE || undefined, until: CUTOFF }
  const { ready, req, close } = connect()
  await ready
  const counts = []
  const evidence = openEvidence(OUT)
  // Read after the try block, by the README write, so it cannot be declared
  // inside it: a successful export otherwise ends in a ReferenceError.
  let enumerationNote = 'enumeration did not run'
  try {
    // Two ways in, and which one is right depends on what was asked for.
    //
    // Naming agents is a bounded question, and the existing path answers it
    // directly: resolve them through the roster filter, then read each one's own
    // history. Making a named agent walk the whole corpus to find itself is
    // strictly more work for the same answer.
    //
    // Only the whole-window case inverts, because there the roster is the wrong
    // end: it holds every identity the fleet ever had and the window holds a
    // handful of them.
    const selectedAgents = ONLY_AGENT ? [ONLY_AGENT] : []
    let streams
    let globalRows = null
    if (selectedAgents.length) {
      // `(dead | !dead)` is not a tautology to the route: the dead roster joins
      // the candidate set only for a filter that MENTIONS dead, so naming an
      // agent without it silently cannot return a retired one.
      const selector = `${ONLY_AGENT} & ${LIVE_ONLY ? '!dead' : '(dead | !dead)'}`
      const roster = await readAgentTable(selector)
      const picked = roster.agents.filter(a => a.id === ONLY_AGENT || (a.name || a.friendly_name) === ONLY_AGENT)
      if (!picked.length) throw new Error(`no agent matched ${JSON.stringify(ONLY_AGENT)}`)
      streams = new Map()
      for (const a of picked) {
        const fleetRows = await readAll(req, {
          filterExpression: `involving:${a.id}`, historyOnly: true, eventOnly: true,
        }, `fleet events for ${a.id}`, topWindow)
        const sessionRows = (await readAll(req, { agent: a.id }, `session rows for ${a.id}`, topWindow))
          .filter(r => r.source === 'session')
        streams.set(a.id, [...fleetRows, ...sessionRows])
      }
      enumerationNote = `${picked.length} agent(s) resolved by the roster filter ${JSON.stringify(selector)} `
        + `and read per agent, the selected path — no whole-window enumeration`
      console.log(`selected: ${enumerationNote}`)
    } else {
      // One walk over the whole window, both corpora, no agent term.
      globalRows = await readAll(req, { historyOnly: true }, 'global window', topWindow)
      streams = streamsFromRows(globalRows)
      const fleetTotal = globalRows.filter(r => r.source === 'fleet').length
      const sessionTotal = globalRows.length - fleetTotal
      enumerationNote = `${streams.size} participant(s) derived from ${globalRows.length} row(s) `
        + `(${fleetTotal} fleet, ${sessionTotal} transcript) read in one pass over the window — no roster `
        + `enumeration, so a participant is here because it has rows here`
      console.log(`window: ${globalRows.length} row(s) — ${fleetTotal} fleet, ${sessionTotal} transcript`)
      console.log(`participants derived from those rows: ${streams.size}`)
      // The streams hold every row this array does, and the totals above are
      // already computed, so nothing reads it again. Holding the array as well
      // keeps the whole window reachable for the entire write phase.
      globalRows = null
    }

    const resolved = await lookupParticipants([...streams.keys()], problem)
    const unresolved = [...streams.keys()].filter(id => !resolved.has(id))
    if (unresolved.length) {
      problem(`${unresolved.length} participant id(s) did not resolve through /api/agents/lookup; `
        + `they keep their durable id and no project: ${unresolved.slice(0, 8).join(', ')}`
        + (unresolved.length > 8 ? ' …' : ''))
    }
    const agentName = (id) => {
      const a = resolved.get(id)
      return a ? (a.friendly_name || a.name || null) : null
    }
    const registryName = (id) => agentName(id)
    const projectOfId = (id) => {
      const label = (resolved.get(id)?.labels || []).find(l => String(l).startsWith('project:'))
      return label ? String(label).slice('project:'.length) : NO_PROJECT
    }

    // Selection narrows the derived participants; it does not change how they
    // were found. `--agent` matches a durable id or a resolved name.
    let selected = [...streams.keys()]
    if (ONLY_PROJECT) selected = selected.filter(id => projectOfId(id) === ONLY_PROJECT)
    if (LIVE_ONLY) selected = selected.filter(id => !resolved.get(id)?.dead)
    if (LIMIT_AGENTS) selected = selected.slice(0, LIMIT_AGENTS)
    if (!selected.length) throw new Error('no participants in this window matched the selection')
    console.log(`writing ${selected.length} of ${streams.size} participant(s)`)

    // Snapshotted here because the loop releases each stream as it finishes, so
    // `streams.keys()` shrinks underneath it. A fold asks this set whether a
    // returned row is held anywhere in the corpus.
    // Every own-row id this corpus will hold, taken before the loop releases
    // any stream. This -- not the participant set -- is what makes a row
    // citable, so a row that exists nowhere here keeps its record inline.
    const ownRowIds = new Set()
    for (const agentId of selected) {
      for (const r of (streams.get(agentId) || [])) {
        if (r && r.id != null) ownRowIds.add(`${r.source}:${r.id}`)
      }
    }
    // Where every own-row landed: file, its first and last line, and its
    // ordinal in that file. The ordinal is what makes an exact contiguous run
    // computable, so a citation never spans rows the expansion did not return.
    const rowIndex = new Map()
    // token -> { file, line } for every marker this run emitted.
    const markerSites = new Map()
    // token -> { file, line, ids, count, pad }, resolved after every file
    // exists. The emitted line is recorded so resolution can require a marker
    // to appear exactly where it was written, and so the bytes outside those
    // lines can be checked.
    const pendingFolds = new Map()

    for (const agentId of selected) {
      const project = projectOfId(agentId)
      // A reader may open one file and never see the corpus README, so each file
      // states its own partiality.
      const fileProblems = []
      const problemHere = (what) => { fileProblems.push(what); problem(what) }
      const agent = { id: agentId, name: agentName(agentId), labels: resolved.get(agentId)?.labels || [] }
      const own = streams.get(agentId) || []
      const fleetRows = own.filter(r => r.source === 'fleet')
      const sessionRows = own.filter(r => r.source === 'session')

      const rows = [...own].sort((a, b) =>
        String(a.timestamp || '').localeCompare(String(b.timestamp || '')) || String(a.id).localeCompare(String(b.id)))

      // Names for ids a row MENTIONS without being a participant of it -- a
      // recipient of a nested expansion, say. The participant set is already
      // resolved; this only extends it, in batches the route accepts, before
      // anything renders.
      const mentioned = new Set()
      for (const row of own) {
        for (const id of [row.from, row.agentId, ...(row.recipients || [])]) {
          if (id && !resolved.has(id)) mentioned.add(id)
        }
      }
      if (mentioned.size) {
        const extra = await lookupParticipants([...mentioned], problemHere)
        for (const [id, a] of extra) resolved.set(id, a)
      }
      const ctx = {
        req, registryName, lookupName: registryName, maxDepth: DEPTH,
        expanded: new Map(), counter: 0, problem: problemHere,
        // Every own-row id this corpus holds, so a fold can tell a row it may
        // cite from one whose record it must keep inline. Folds are per file:
        // the second pass resolves them against the line index.
        ownRowIds, folds: new Map(),
      }

      const rendered = []
      for (const row of rows) rendered.push(await expandRow(row, ctx, 0))

      const dir = path.join(OUT, 'projects', slug(project))
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `${slug(agent.name || agent.id)}--${slug(agent.id)}.md`)
      // Written a piece at a time rather than assembled. One participant's
      // whole file as a single string reached V8's maximum string length and
      // threw `Invalid string length`, so the join was a ceiling on how much
      // recorded history a participant could have. Writing it incrementally
      // removes the ceiling instead of raising it.
      //
      // The bytes are the ones the join produced: the header lines joined by a
      // newline, then a newline, then the rows separated by a blank line, then
      // a trailing newline. Rendering is already finished here, so `ctx.counter`
      // and `fileProblems` are final and the header still states them.
      const headerLines = [
        `# ${agent.name || '(nameless)'} · ${agent.id}`,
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
      ]
      // `writeFileSync` on the descriptor rather than `writeSync`: the latter
      // returns a byte count and may write less than it was given, and ignoring
      // that return would truncate a chunk silently. `writeFileSync` writes all
      // of it, which is what the single-string write did.
      const rel = path.relative(OUT, file)
      // Line numbers are counted as they are written rather than read back:
      // the header occupies its own lines, then each row, separated by one
      // blank line. A row's span is what a citation points at.
      // The header's own line count, counted rather than assumed: a per-file
      // problem carries an error message, which can contain newlines.
      const headerText = headerLines.join('\n')
      let line = headerText.split('\n').length + 1
      const handle = fs.openSync(file, 'w')
      try {
        fs.writeFileSync(handle, `${headerText}\n`)
        for (const [i, row] of rendered.entries()) {
          if (i) { fs.writeFileSync(handle, '\n\n'); line += 2 }
          fs.writeFileSync(handle, row)
          const rowLines = String(row).split('\n')
          const span = rowLines.length
          // Where each marker actually landed. Resolution requires this exact
          // file and line, so a marker-shaped string anywhere else in the
          // corpus cannot be mistaken for one of ours.
          for (const [k, l] of rowLines.entries()) {
            const m = l.match(EMITTED_MARKER)
            if (m) markerSites.set(m[1], { file: rel, line: line + k })
          }
          const own = rows[i]
          if (own && own.id != null) {
            const at = { file: rel, start: line, end: line + span - 1, ordinal: i }
            rowIndex.set(`${own.source}:${own.id}`, at)
            evidence.row(rel, `${own.source}:${own.id}`, at.start, at.end, at.ordinal)
          }
          line += span - 1
        }
        fs.writeFileSync(handle, '\n')
      } finally {
        fs.closeSync(handle)
      }
      for (const [token, fold] of ctx.folds) {
        const site = markerSites.get(token)
        if (!site) {
          // A marker that was registered but never written is a rendering bug,
          // not a citation that can be resolved later.
          throw new Error(`citation marker ${token} was registered for `
            + `${path.relative(OUT, file)} but does not appear in the file that was written`)
        }
        pendingFolds.set(token, { ...fold, file, line: site.line })
      }

      counts.push({
        agent: agent.name || agent.id, project,
        fleet: fleetRows.length, transcript: sessionRows.length, expansions: ctx.counter,
      })
      console.log(`${agent.name || agent.id}  ${project}  ${fleetRows.length} fleet + ${sessionRows.length} transcript, ${ctx.counter} expansion(s) -> ${file}`)

      // This participant's file and counts are written, so its rows are not
      // read again. Dropping the stream lets a row go when no UNFINISHED
      // participant still holds it -- a row in two streams stays until the
      // second one is written, which is why this frees less than the row count
      // suggests. `selected` was taken before the loop, so deleting here does
      // not disturb the iteration.
      streams.delete(agentId)
    }
    // ---- second pass: resolve the citations -------------------------------
    //
    // Only now do line numbers exist for every file, so only now can a fold say
    // where its elided rows are. Each token sits alone on a line; replacing the
    // text within that line adds and removes no lines, so every number in
    // `rowIndex` stays true.
    if (pendingFolds.size) {
      const byFile = new Map()
      for (const [token, fold] of pendingFolds) {
        if (!byFile.has(fold.file)) byFile.set(fold.file, true)
      }
      // Where an elided or compact row lives, as exact runs. Grouped by target
      // file, and split wherever the rows are not adjacent in it -- a single
      // range across a gap would silently include rows the call never returned.
      const citationFor = (fold) => {
        const groups = new Map()
        let missing = 0
        for (const id of fold.ids) {
          const at = rowIndex.get(id)
          if (!at) { missing++; continue }
          if (!groups.has(at.file)) groups.set(at.file, [])
          groups.get(at.file).push(at)
        }
        const cites = []
        const runsByFile = []
        for (const [target, entries] of [...groups].sort()) {
          entries.sort((a, b) => a.ordinal - b.ordinal)
          const runs = []
          for (const e of entries) {
            const last = runs[runs.length - 1]
            if (last && e.ordinal === last.lastOrdinal + 1) { last.end = e.end; last.lastOrdinal = e.ordinal }
            else runs.push({ start: e.start, end: e.end, lastOrdinal: e.ordinal })
          }
          runsByFile.push({ target, runs })
          cites.push(`${target}:${runs.map(r => `${r.start}-${r.end}`).join(',')}`)
        }
        // Structured, because the formatted text cannot be reparsed safely: a
        // participant file name contains hyphens, so counting hyphens counted
        // file names as ranges.
        return {
          text: cites.join(' · '),
          missing,
          located: fold.ids.length - missing,
          fileCount: runsByFile.length,
          rangeCount: runsByFile.reduce((n, g) => n + g.runs.length, 0),
          runsByFile,
        }
      }

      const TOKEN = EMITTED_MARKER
      let resolvedTokens = 0, citedRows = 0, uncited = 0, bytesProven = 0, appendixEntries = 0
      // A direct citation wider than this is unreadable on a line, so its
      // complete mapping goes to an appendix in the same file and the fold line
      // points at it. The test is the rendered width, not the row count: three
      // rows in three files is short, and hundreds of rows in one run is one
      // range.
      const DIRECT_CITATION_WIDTH = 240

      // Split a line's bytes into its content and its terminator, so a
      // replacement keeps whatever ended the line -- LF, CRLF, or nothing at
      // end of file. Reading through readline instead would turn a recorded
      // CRLF into an LF and change bytes no marker touches.
      const splitTerminator = (buf) => {
        if (buf.length && buf[buf.length - 1] === 0x0A) {
          const crlf = buf.length > 1 && buf[buf.length - 2] === 0x0D
          return [buf.subarray(0, buf.length - (crlf ? 2 : 1)), buf.subarray(buf.length - (crlf ? 2 : 1))]
        }
        return [buf, Buffer.alloc(0)]
      }

      // Citations are computed before anything is written, so a file's appendix
      // can be appended and its line spans recorded before the fold lines that
      // point at it are patched.
      const citations = new Map()
      for (const [token, fold] of pendingFolds) {
        citations.set(token, { fold, ...citationFor(fold) })
      }

      // Appending moves no existing line, so every own-row span already
      // recorded stays true and the appendix's own spans are recorded as it is
      // written.
      const appendixAt = new Map()
      for (const file of byFile.keys()) {
        const long = [...citations].filter(([, c]) => c.fold.file === file && c.fold.kind === 'fold'
          && c.text.length > DIRECT_CITATION_WIDTH)
        // Keyed by TOKEN, never by anchor: an expansion anchor repeats across
        // participant files, and one expansion flushes a separate fold for each
        // run of elided rows around an uncitable one -- so several folds in the
        // same file can carry the same anchor.
        if (!long.length) continue
        let at = digestOutsideLines(file, new Set()).lines
        const handle = fs.openSync(file, 'a')
        try {
          const write = (text) => { fs.writeFileSync(handle, `${text}\n`); at += 1 }
          write('')
          write('## Citation locations')
          write('')
          write('The complete line ranges for expansions whose mapping is too wide to read on')
          write('one line. Every range is here; none was dropped or merged.')
          for (const [token, c] of long) {
            write('')
            const start = at + 1
            write(`### ${c.fold.anchor} · ${c.fold.count} row(s) · ${c.rangeCount} range(s)`)
            // (3) The target named once, then one range per line. Putting every
            // range on one line reproduced the wall this appendix exists to
            // remove. Every range is here; none is capped or merged.
            for (const g of c.runsByFile) {
              write('')
              write(`${g.target}`)
              for (const r of g.runs) write(`- ${r.start}-${r.end}`)
            }
            appendixAt.set(token, { start, end: at })
            appendixEntries++
          }
          write('')
        } finally {
          fs.closeSync(handle)
        }
      }

      for (const file of byFile.keys()) {
        const tmp = `${file}.resolving`
        const out = fs.openSync(tmp, 'w')
        const input = fs.createReadStream(file)
        let held = Buffer.alloc(0)
        let lineNo = 0
        // The lines this file's markers were written on, and the lines actually
        // rewritten. If those two sets differ, something outside a marker line
        // changed and the citations cannot be trusted.
        const expectedLines = new Set()
        for (const fold of pendingFolds.values()) if (fold.file === file) expectedLines.add(fold.line)
        const rewritten = new Set()
        const emitLine = (buf) => {
          lineNo++
          const [content, terminator] = splitTerminator(buf)
          const text = content.toString('utf8')
          const m = text.match(TOKEN)
          if (!m) { fs.writeFileSync(out, buf); return }
          const fold = pendingFolds.get(m[1])
          // A marker is resolved only where it was written: right file, right
          // line, still pending. Anything else is left exactly as it is and
          // reported -- replacing it would rewrite recorded content or resolve
          // one file's citation into another's.
          if (!fold || fold.file !== file || fold.line !== lineNo) {
            problem(`${path.relative(OUT, file)}:${lineNo} carries marker ${m[1]}`
              + `${!fold ? ' with no pending citation' : fold.file !== file
                ? ' belonging to another file' : ` emitted at line ${fold.line}`}`)
            fs.writeFileSync(out, buf)
            return
          }
          const { text: where, missing, located } = citations.get(m[1])
          citedRows += located
          uncited += missing
          const spot = fold.kind === 'fold' ? appendixAt.get(m[1]) : null
          // An appendix pointer is deliberately shaped unlike a record range:
          // it names no file and says where in THIS file to read the mapping,
          // so the two are told apart when they are verified.
          const cite = citations.get(m[1])
          const body = spot
            ? `${fold.pad}⋯ ${fold.count} row(s) ⋯  ${cite.fileCount} file(s), `
              + `${cite.rangeCount} range(s) — listed in this file at lines ${spot.start}-${spot.end}`
            : `${fold.pad}⋯ ${fold.count} row(s) ⋯${where ? `  ${where}` : ''}${missing ? `  (${missing} not located)` : ''}`
          const replacement = fold.kind === 'loc'
            ? text.replace(TOKEN, where ? `· ${where}` : '· (not located)')
            : body
          if (replacement.includes('\n')) {
            throw new Error(`resolving a citation produced a newline at ${path.relative(OUT, file)}:${lineNo}, `
              + `which would shift every line number already recorded. Refusing to corrupt the citations.`)
          }
          resolvedTokens++
          rewritten.add(lineNo)
          evidence.cite({
            file: path.relative(OUT, file), line: lineNo, token: m[1], foldKind: fold.kind,
            claimed: fold.count, ids: fold.ids, anchor: fold.anchor || null,
            appendix: spot ? { start: spot.start, end: spot.end } : null,
            ranges: cite.runsByFile.map(g => ({ target: g.target, runs: g.runs.map(r => [r.start, r.end]) })),
          })
          pendingFolds.delete(m[1])
          fs.writeFileSync(out, Buffer.concat([Buffer.from(replacement, 'utf8'), terminator]))
        }
        try {
          for await (const chunk of input) {
            held = held.length ? Buffer.concat([held, chunk]) : chunk
            let at
            while ((at = held.indexOf(0x0A)) !== -1) {
              emitLine(held.subarray(0, at + 1))
              held = held.subarray(at + 1)
            }
          }
          if (held.length) emitLine(held)
        } finally {
          fs.closeSync(out)
          input.destroy()
        }
        // Checked against the file still on disk, before the rename: the lines
        // rewritten are exactly the lines markers were written on, the line
        // count is unchanged, and every other line was written back as the same
        // bytes it was read as.
        const missed = [...expectedLines].filter(l => !rewritten.has(l))
        const extra = [...rewritten].filter(l => !expectedLines.has(l))
        if (missed.length || extra.length) {
          throw new Error(`resolving citations in ${path.relative(OUT, file)} rewrote lines `
            + `${extra.join(',') || 'none'} that held no marker and missed lines `
            + `${missed.join(',') || 'none'} that did. Refusing to rename a file whose other bytes `
            + `may have moved.`)
        }
        // Both files are still on disk, so this compares them rather than
        // trusting the loop: identical bytes on every line that held no marker,
        // and the same number of lines.
        const was = digestOutsideLines(file, expectedLines)
        const now = digestOutsideLines(tmp, expectedLines)
        if (was.lines !== now.lines) {
          throw new Error(`resolving citations changed ${path.relative(OUT, file)} from ${was.lines} `
            + `to ${now.lines} line(s), which invalidates every line number already recorded.`)
        }
        if (was.digest !== now.digest) {
          throw new Error(`resolving citations altered bytes outside the ${expectedLines.size} marker `
            + `line(s) of ${path.relative(OUT, file)}: ${was.hashedLines} line(s) hashed either side, `
            + `digest ${was.digest.slice(0, 16)} became ${now.digest.slice(0, 16)}. Refusing to rename.`)
        }
        bytesProven += was.hashedLines
        fs.renameSync(tmp, file)
      }
      console.log(`resolved ${resolvedTokens} citation(s) covering ${citedRows} row(s); `
        + `${bytesProven} line(s) verified byte-identical outside the markers`
        + `${appendixEntries ? `; ${appendixEntries} mapping(s) listed in a citation appendix` : ''}`
        + `${uncited ? `; ${uncited} could not be located and say so` : ''}`)
      // A corpus with unresolved markers or unlocatable rows is not a usable
      // citation corpus: a reader follows a token to nothing, or a record is
      // neither inline nor anywhere to be found. Neither is a note.
      if (uncited) {
        throw new Error(`${uncited} elided row(s) had no location in the corpus. An elided row is only `
          + `elided because this corpus holds it, so this means the index and the fold disagree.`)
      }
      if (pendingFolds.size) {
        throw new Error(`${pendingFolds.size} citation marker(s) were never resolved, so the corpus `
          + `contains markers a reader would follow to nothing.`)
      }
    }
  } finally {
    close()
  }

  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(path.join(OUT, 'README.md'), corpusReadme(counts, enumerationNote))
  // Only now: the corpus and its index are written, so the evidence may say so.
  evidence.done({ participants: counts.length })
  console.log(`\n${counts.length} agent file(s). Corpus notes: ${path.join(OUT, 'README.md')}`)
  // Reported apart from the problems, because a recovered entry does not mean
  // rows are missing. An unrecovered one can still appear: the cap ends THAT
  // read, and `readAll` is used inside `expandRow` too, where a terminal
  // failure is caught into that row's explicit nested FAILED and makes the file
  // partial. In the global read it aborts the dump.
  if (cancellations.length) {
    const recovered = cancellations.filter(c => c.recovered).length
    console.error(`\n${cancellations.length} page read(s) cancelled by a shared-worker restart, `
      + `with bounded re-read attempts; ${recovered} recovered:`)
    for (const c of cancellations) {
      console.error(`  - ${c.label} (${c.direction}) page ${c.page}, ${c.rowsHeld} row(s) held, `
        + `attempt ${c.attempt}, observed ${c.observedAt} — ${c.recovered ? 'RECOVERED' : 'not recovered'} — ${c.reason}`)
    }
  }
  if (problems.length) {
    console.error(`\n${problems.length} problem(s) during the dump; the corpus is PARTIAL:`)
    for (const p of problems) console.error(`  - ${p}`)
    process.exit(3)
  }
}

function corpusReadme(counts, enumerationNote) {
  const projects = [...new Set(counts.map(c => c.project))].sort()
  return `# Behavior-audit corpus

One file per agent, under \`projects/<project>/\`. An agent carrying no project
label is under \`projects/${NO_PROJECT}/\`.

Dumped ${CUTOFF} — ${counts.length} agent(s) across ${projects.length} project group(s): ${projects.join(', ')}.
Recursion depth ${DEPTH}. Enumeration: ${enumerationNote}.

- window: ${SINCE ? `since ${SINCE}, ` : ''}up to ${CUTOFF}
${cancellations.length ? `\n**${cancellations.length} page read(s) were cancelled by a shared-worker restart, with bounded re-read attempts.** `
  + `A search worker runs one child, so a query that exceeds its bound is stopped by killing that child, and other `
  + `reads in flight on it are cancelled too. ${cancellations.filter(c => c.recovered).length} were recovered by `
  + `re-reading the same page with the same bounds, and **a recovered entry does not mean rows are missing.** `
  + `A page still cancelled after ${PAGE_RETRIES} attempts ends that read: in the whole-window read that aborts the `
  + `dump, and in an expansion it becomes that row's explicit nested failure, which is marked where it happened and `
  + `makes the file partial. So an entry below marked *not recovered* is a real gap, named at its own row.\n`
  + cancellations.map(c => `- ${c.label} (${c.direction}) page ${c.page}, ${c.rowsHeld} row(s) held, attempt ${c.attempt}`
    + `, observed ${c.observedAt} — ${c.recovered ? 'recovered' : 'not recovered'} — ${c.reason}`).join('\n') + '\n' : ''}${problems.length ? `\n**This corpus is PARTIAL.** ${problems.length} read(s) failed:\n${problems.map(p => `- ${p}`).join('\n')}\n` : ''}
## What a file contains

One ordered stream per agent, oldest first, with full recorded timestamps, from
the two corpora the app itself reads:

- \`MSG\`, \`DELEGATE\`, \`TOOL\` and the other event rows come from the fleet
  event store.
- \`TRANSCRIPT\` rows come from the harness session index, each carrying the
  \`role\` the harness recorded. A \`role=user\` entry is whatever the harness put
  in a user-role message, which includes tool results but also prompts and
  injected context; the role is printed as recorded and is not a claim about
  what the entry is.

**How those rows were read**, since it decides what the file can be complete
about. A run without \`--agent\` reads the **whole window once**, with no agent
term, which returns both corpora together, and groups the rows by the same
membership the per-agent filters express: a fleet row belongs to its sender and
to each of its recipients, counted once per row, and a session row belongs to
its \`agentId\`. A fleet row's own \`agent_id\` — the subject of a register or
lifecycle event — is not a membership term for \`involving:\`, so it assigns no
stream and stays in the row's preserved JSON. A run **with** \`--agent\` instead
reads that agent's own history directly, \`involving:<agent-id>\` for the events
and \`agent:<agent-id>\` for the transcript, which is two queries because a
filter expression reaches no session rows.

The two routes were checked to return the same records: over one fixed
ten-minute window, each participant's grouped \`source:id\` set was identical to
what its own per-agent queries returned, with nothing missing and nothing
extra.

Every row also carries its stored JSON under a \`stored row\` fold, so a field
this renderer has no case for is still present.

## Expanded calls

A \`TOOL\` row whose tool is a thread or a search stood for rows. Those rows are
re-read by the route the app uses for that kind — \`threadSearchRequest\` for a
thread, \`semanticSearchRequest\` for a search, \`event-by-id\` for a
\`message_id\` read — and printed beneath it after a \`↳\` line.

The browser mounts one such level. This file expands ${DEPTH} level(s) and says
where it stops.

**An expansion cites its rows instead of copying them.** A call that returned
many rows shows its first and last row compactly and then an ellipsis giving the
file and exact line ranges where the remaining rows are held:

    ⋯ 79 row(s) ⋯  projects/tlda/some-agent--fleet-abc123.md:12840-18992,19004-19060

Each range is a run of rows that are adjacent in that file, so a range never
covers rows the call did not return. Several ranges, or several files, appear
when the returned rows are not one run.

**Where a cited row's own record and its own expansions are.** A cited row is an
own-row of the participant whose file is named, and that file holds its complete
stored record and expands the calls recorded in it. So following a citation
reaches the full treatment of that row; the fold does not reproduce it. **The
depth bound of ${DEPTH} therefore applies to the rows this corpus keeps
inline** — rows that no participant here holds — rather than to rows that are
cited, which continue through their own location.

**A returned row that no participant holds keeps its full record inline**, with
its own calls expanded, because nothing else in the corpus carries it. That is
how project-source rows and rows from outside the window are kept: what decides
it is whether this exact row is some participant's own row here, not its
timestamp and not whether its participants appear.

Nothing in a fold is a summary. The first and last rows are the real header line
and the first line of recorded text; the rest are counted and located, never
described.

**A read that already failed in this run is not retried.** A recorded call
appears in many participants' streams, and re-reading one that times out costs
the shared search worker — the server kills and restarts that worker on a
timeout, cancelling other searches in flight on it. So rather than repeat an
expensive failed read within one run, a bounded request whose read failed, keyed
on its kind, filters, caller, resolved window and this run's cutoff, is not read
again in this run; the row still carries its explicit failure, its cause, and a
note that the same read already failed during the run, with the time it was
first observed. **Successful expansions are not cached** and are read again for
each occurrence. Nothing is persisted between runs, and nothing here claims a
failing query could never succeed. A call already expanded — same call, same resolved window —
links to the earlier expansion instead of repeating it, so a conversation that
read itself terminates. **An expansion that fails says so on the row and in the
summary above; it is not silently empty.**

**An expansion is a re-evaluation, not a reproduction.** It replays the call's
recorded arguments against the records as they stand at the export cutoff; it is
not the output the call returned at the time. Whatever of that original output
was recorded is preserved separately, in the \`TRANSCRIPT\` rows and in any
\`result:\` an activity row carries — the expansion does not replace it.

**Each re-read carries the bound the recorded call carried, and no more.** The
page size the call passed, or the limit it passed, or the default that applied to
the bounds it supplied — 10,000 where the call gave both a start and an end, 200
otherwise; for a search, its own limit, or 500 bounded and 20 unbounded. A call
that named no upper bound asked an open-ended question **at the moment it ran**,
so the re-read stops there rather than sweeping everything written since.

Relative times resolve against the call's own instant: \`2h\` meant two hours
before that call. A bound that cannot be read fails the expansion and says so,
rather than quietly becoming no bound — the dangerous direction, since a dropped
bound widens the read instead of narrowing it.

So an expanded block can still differ from what the agent saw. A message amended
after the call reads as its current version; a task read goes through the task's
**current** owner, who may not be who held it then; and a search is not re-ranked
but ranked afresh — relevance is computed now, over a candidate pool the server
caps at 2,000 rows per branch, and this dump keeps the top \`N\` by that rank at
the limit the call itself used. Where a re-read rests on something this export
supplied rather than on the record — the call-time ceiling, the type default
standing in for one the record does not carry, the current owner — **the row
says which one.**

A thread call that named no event types is re-read under the **current**
conversation default, tool traffic excluded, because sending no filter at all
would return traffic outside the CURRENT default. That default is today's and
the row says so; it does not establish the one the call ran under. An explicitly
empty list still means every type, and a search is not given the thread default
at all.

Context a search asked for with its context window is kept and shown in its own
block, counted apart from the hits, since those rows are what the call asked for
around a match rather than matches themselves.

A full page is not a claim about a remainder. A thread re-read asks for one row
beyond its bound, so "more matched" is measured; a ranked search is fetched once
at its own limit and carries no cursor, so a full page says only that there
**may be more**.

A recorded filter is evaluated in the environment that issued it: \`me\` binds to
the agent that made the call, so a recorded \`to:me\` reads that agent's traffic
rather than the exporter's. Where a filter binds \`me\` and the row carries no
caller, there is no environment to evaluate it in and **the expansion refuses**,
naming the expression — substituting this exporter's identity would answer a
different question in the same words.

A name in a filter that matches no agent is reported as that, not left to read
as silence: the row says which name could not be resolved, because zero rows
otherwise reads as "nothing was said" rather than "nobody is called that".

## What the record does not carry

Limits of the store, applied before anything read it. This dump adds no
truncation of its own and refuses rather than silently shortening, but it is
bounded in three ways of its own, named here: the recursion depth above, the
per-call bounds each expansion inherits from the call it re-reads, described in
the previous section, and the run cutoff ${CUTOFF}, which every read is bounded
above by.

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
- **Retired participants are included.** A whole-window run never consults the
  roster, so a participant appears because it has rows here, retired or not; its
  identity and labels come from \`/api/agents/lookup\`, which has no alive
  predicate. A retired identity resolves but its labels are not guaranteed, and
  an absent project label is a real absence — that participant is grouped under
  the no-project directory with its durable id rather than given an invented
  project. A \`--agent\` run resolves the name through the roster filter, which
  reaches a retired agent only because the filter mentions dead. \`--live-only\`
  omits retired participants and the enumeration line above says which was done.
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

// The stack, not just the message. A string-length failure can come from the
// file writer or from expandRow's own subtree concatenation, and the message
// alone names neither.
main().catch(e => { console.error(`dump failed: ${e?.stack || e?.message || String(e)}`); process.exit(1) })

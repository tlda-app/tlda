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

// Every field that can change what the server returns goes in the key, or two
// different reads would collide and one would be reported as the other.
const expansionReadKey = (descriptor, window, request) => JSON.stringify([
  descriptor.kind,
  descriptor.semanticKey,
  descriptor.caller || '',
  window.since ?? null,
  window.until ?? null,
  window.pageSize ?? null,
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
    return readUnlessItAlreadyFailed(expansionReadKey(descriptor, window, { op: 'event-by-id', event_id: id }), async () => {
      const r = await ctx.req('event-by-id', { event_id: id })
      if (r?._error) throw new Error(`event-by-id: ${JSON.stringify(r._error).slice(0, 200)}`)
      const event = r?.event
      if (!event) throw new Error(`no event ${id} in this environment`)
      return { rows: [{ source: 'fleet', ...event }], ordered: true, note: null }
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
    const firstRequest = semanticSearchRequest(descriptor, (window.pageSize || PAGE) + 1, undefined, null)
    const searchKey = expansionReadKey(descriptor, window, {
      op: 'fleet-search', query: firstRequest.query, filters: firstRequest.filters,
    })
    return readUnlessItAlreadyFailed(searchKey, async () => {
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
    return readUnlessItAlreadyFailed(expansionReadKey(descriptor, window, { op: 'readAll', params }), async () => ({
      rows: await readAll(ctx.req, params, label, { since: window.since, until: window.until }),
      ordered: true,
      note: null,
    }))
  }

  const request = threadSearchRequest(descriptor, view.agent ? String(view.agent) : null, undefined)
  const filters = { ...request.filters }
  delete filters.throwOnError
  delete filters.currentProject
  return readUnlessItAlreadyFailed(expansionReadKey(descriptor, window, { op: 'readAll', params: filters }), async () => ({
    rows: await readAll(ctx.req, filters, label, { since: window.since, until: window.until }),
    ordered: true,
    note: null,
  }))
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

const main = async () => {
  const topWindow = { since: SINCE || undefined, until: CUTOFF }
  const { ready, req, close } = connect()
  await ready
  const counts = []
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
      const handle = fs.openSync(file, 'w')
      try {
        fs.writeFileSync(handle, `${headerLines.join('\n')}\n`)
        for (const [i, row] of rendered.entries()) {
          if (i) fs.writeFileSync(handle, '\n\n')
          fs.writeFileSync(handle, row)
        }
        fs.writeFileSync(handle, '\n')
      } finally {
        fs.closeSync(handle)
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
  } finally {
    close()
  }

  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(path.join(OUT, 'README.md'), corpusReadme(counts, enumerationNote))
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

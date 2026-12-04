import { parseFilter, evalExpr, labelsForAgent } from '../../shared/fleet-labels.mjs'
import { fleetRosterCategory } from '../../shared/fleet-runtime-status.mjs'
import { fleetRosterStatus, summarizeFleetRosterTruth } from './fleet-roster-truth.mjs'
import { announcePageJson } from '../../shared/pagination-announce.mjs'
import { fleetAgentProject, fleetProjectDescendants } from '../../shared/fleet-agent-project.mjs'

export function fleetTableLabelsForAgent(agent) {
  const labels = rosterTruthLabelsForAgent(agent)
  if (agent?.metadata?.model) labels.push(`model:${agent.metadata.model}`)
  if (agent?.dead && !labels.includes('dead')) labels.push('dead')
  return labels
}

// Dead discovery (tail-11): the roster-truth twin of the dead label above.
// The shared label set derives status from the runtime pair, which projects
// dead HUMANS as away — so without this, filter=dead misses the 860 dead
// humans on the live fleet. Said here, at the roster boundary, never in the
// shared delivery semantics.
export function rosterTruthLabelsForAgent(agent) {
  let labels = labelsForAgent(agent)
  if (fleetRosterStatus(agent) === 'unknown') {
    labels = labels.filter(label => label !== 'hibernating')
    if (!labels.includes('unknown')) labels.push('unknown')
  }
  if (agent?.dead && !labels.includes('dead')) labels.push('dead')
  return labels
}

function fleetRosterRank(agent) {
  const category = fleetRosterCategory(agent)
  if (category === 'awake') return 0
  if (category === 'hibernating') return 1
  return 2
}

export function compareFleetRosterRows(x, y) {
  return fleetRosterRank(x) - fleetRosterRank(y)
    || (new Date(y.last_seen || 0) - new Date(x.last_seen || 0))
    || String(y.id || '').localeCompare(String(x.id || ''))
}

// Bare name/id tokens in a filter AST, ignoring negated branches and the
// pseudo-labels and prefixed selectors that are never agent names. Used only on
// the zero-match path below.
const ROSTER_PSEUDO_TOKENS = new Set(['awake', 'hibernating', 'unknown', 'dead', 'human', 'here', 'away', 'me'])
export function collectFilterNameTokens(node, out = [], negated = false) {
  if (!node) return out
  switch (node.t) {
    case 'lit': {
      const v = String(node.v || '')
      if (negated || !v || v.includes(':') && !v.startsWith('fleet:')) break
      if (ROSTER_PSEUDO_TOKENS.has(v.toLowerCase())) break
      if (!out.includes(v)) out.push(v)
      break
    }
    case 'not': collectFilterNameTokens(node.x, out, !negated); break
    case 'and': case 'or':
      collectFilterNameTokens(node.l, out, negated)
      collectFilterNameTokens(node.r, out, negated)
      break
  }
  return out
}

// Dead discovery (tail-11): can this filter match a dead row? True for a
// `dead` literal under an even number of negations — `dead`, `awake | dead`,
// `!!dead` — and false for `!dead`, where the alive-only candidate set
// already answers correctly and must not pay for the dead-table read.
export function filterMentionsDead(node, negated = false) {
  if (!node) return false
  switch (node.t) {
    case 'lit': return !negated && String(node.v || '').toLowerCase() === 'dead'
    case 'not': return filterMentionsDead(node.x, !negated)
    case 'and': case 'or': return filterMentionsDead(node.l, negated) || filterMentionsDead(node.r, negated)
    default: return false
  }
}

// The roster filter folds case because the name resolver it would otherwise
// disagree with does: `resolveAgentSpans` documents "Names match EXACTLY,
// case-insensitively", but this path membership-tested the raw token against
// the raw row labels, so `Skip` missed a live `skip` row and the zero-match
// path dredged stale name_history instead of the row sitting right there.
// Folded here, at the roster boundary — delivery/subscription matching in
// shared/fleet-labels.mjs keeps its exact semantics.
function lowerFilterAst(node) {
  if (!node) return node
  switch (node.t) {
    case 'lit': return { ...node, v: String(node.v).toLowerCase() }
    // `model:` folds with the rest of the roster filter: the row labels are
    // lowered below, so an unfolded value would miss its own row.
    case 'model': return { ...node, v: String(node.v).toLowerCase() }
    case 'not': return { ...node, x: lowerFilterAst(node.x) }
    case 'and': case 'or': return { ...node, l: lowerFilterAst(node.l), r: lowerFilterAst(node.r) }
    default: return node
  }
}

export function filteredFleetRosterPage(roster, {
  filterAst = null,
  labelsForRow = labelsForAgent,
  limit = 50,
  cursor = null,
  order = null,
} = {}) {
  const matchAst = lowerFilterAst(filterAst)
  const matchRow = (agent) => {
    const labels = labelsForRow(agent)
    const list = Array.isArray(labels) ? labels : [...(labels || [])]
    return evalExpr(matchAst, list.map(label => String(label).toLowerCase()))
  }
  // Compute the sort keys once per row. The live roster is large enough that
  // recomputing runtime category and parsing last_seen inside O(n log n)
  // comparator calls is visible server-loop work on every roster request.
  const orderedEntries = roster
    .filter(matchRow)
    .map(row => ({
      row,
      rank: fleetRosterRank(row),
      lastSeenMs: Date.parse(row.last_seen || 0) || 0,
      id: String(row.id || ''),
    }))
    .sort((x, y) => order === 'id' ? (x.id < y.id ? -1 : x.id > y.id ? 1 : 0) : x.rank - y.rank || y.lastSeenMs - x.lastSeenMs || y.id.localeCompare(x.id))
  const ordered = orderedEntries.map(entry => entry.row)
  let start = 0
  if (cursor) {
    let decoded
    try {
      decoded = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'))
    } catch {
      const error = new Error('invalid fleet roster cursor')
      error.code = 'INVALID_CURSOR'
      throw error
    }
    if (order === 'id') {
      if (decoded.order !== 'id' || typeof decoded.id !== 'string') {
        const error = new Error('invalid fleet roster cursor')
        error.code = 'INVALID_CURSOR'
        throw error
      }
      // The panel sorts the complete result locally. Its traversal must not
      // depend on a heartbeat or on the previous tail still being present.
      start = orderedEntries.findIndex(entry => entry.id > decoded.id)
      if (start < 0) start = orderedEntries.length
    } else {
      start = orderedEntries.findIndex(entry =>
        entry.rank === decoded.rank
          && entry.row.last_seen === decoded.lastSeen
          && entry.row.id === decoded.id
      )
      if (start < 0) {
        const error = new Error('invalid fleet roster cursor')
        error.code = 'INVALID_CURSOR'
        throw error
      }
      start += 1
    }
  }
  const page = ordered.slice(start, start + limit)
  const tailEntry = orderedEntries[start + page.length - 1]
  const tail = page[page.length - 1]
  const nextCursor = start + limit < ordered.length && tail
    ? Buffer.from(JSON.stringify({
        ...(order === 'id' ? { order: 'id' } : {}),
        rank: tailEntry.rank,
        lastSeen: tail.last_seen,
        id: tail.id,
      })).toString('base64url')
    : null
  return { matched: ordered.length, rows: page, nextCursor }
}


function historyCandidateKey(row) {
  const ms = Date.parse(row?.last_active || '')
  return { activeMs: Number.isFinite(ms) ? ms : -1, id: String(row?.id || '') }
}

function compareHistoryCandidateKeys(x, y) {
  return y.activeMs - x.activeMs || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)
}

function isValidHistoryAfterKey(value) {
  return value === null || (
    typeof value === 'object'
    && typeof value.activeMs === 'number'
    && Number.isFinite(value.activeMs)
    && typeof value.id === 'string'
  )
}

// History predicates are evaluated only for this candidate page. Candidates are
// ordered most-recently-active first (`last_active DESC, id ASC`) so rolling
// activity and talked-to filters surface recent agents on page 1 without
// shifting on heartbeats (`last_seen`). A cursor can pause inside one agent's
// raw activity history without treating it as inactive.
export async function historyFilteredFleetRosterPage(store, candidates, {
  filterAst, limit, cursor, human, since, until, signal,
}) {
  const check = () => { if (signal?.aborted) throw Object.assign(new Error('Roster request cancelled'), { name: 'AbortError', status: 499 }) }
  const yieldWorker = async () => { await new Promise(resolve => setImmediate(resolve)); check() }
  check()
  let afterKey = null, pending = null
  if (cursor) {
    let value
    try { value = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8')) } catch {}
    if (value?.order !== 'history-active' || !isValidHistoryAfterKey(value.after)
      || (value.pending && (typeof value.pending.id !== 'string' || !value.pending.cursor))) {
      throw Object.assign(new Error('invalid fleet roster cursor'), { code: 'INVALID_CURSOR', status: 400 })
    }
    afterKey = value.after
    pending = value.pending || null
  }
  const matchedEntries = filteredFleetRosterPage(candidates, {
    filterAst, labelsForRow: fleetTableLabelsForAgent, order: 'id', limit: candidates.length,
  }).rows.map(row => ({ row, key: historyCandidateKey(row) }))
    .sort((x, y) => compareHistoryCandidateKeys(x.key, y.key))
  const pendingEntry = pending ? matchedEntries.find(entry => entry.row.id === pending.id) || null : null
  const ordered = [
    ...(pendingEntry ? [pendingEntry] : []),
    ...matchedEntries.filter(entry =>
      entry !== pendingEntry
      && (!afterKey || compareHistoryCandidateKeys(afterKey, entry.key) < 0)),
  ]
  const budget = Math.min(limit, 10)
  const rows = []
  let evaluated = 0, activityPages = 0, activityRawRows = 0, nextPending = null
  for (const entry of ordered) {
    if (evaluated >= budget || activityPages >= 4) break
    check()
    const agent = entry.row
    evaluated++
    const completes = () => {
      if (!afterKey || compareHistoryCandidateKeys(afterKey, entry.key) < 0) afterKey = entry.key
    }
    let matchingAgent = agent
    if (since !== null || until !== null) {
      let activityCursor = pending?.id === agent.id ? pending.cursor : null
      // A relative cutoff advances between user-requested pages. Everything
      // remaining after this cursor is older still, so this candidate is done.
      if (activityCursor && since && activityCursor.timestamp < since) { completes(); continue }
      let matched = false, matchedAt = null
      do {
        check()
        const result = await store.getAgentActivityPage(agent.id, { since, until, cursor: activityCursor, limit: 250 })
        activityPages++
        activityRawRows += result.rawRows
        await yieldWorker()
        matched = result.matched
        matchedAt = result.matchedAt
        activityCursor = result.nextCursor
        if (matched || !activityCursor) break
      } while (activityPages < 4)
      if (matched) matchingAgent = { ...agent, activityMatchedAt: matchedAt }
      else if (activityCursor) { nextPending = { id: agent.id, cursor: activityCursor }; break }
      else { completes(); continue }
    }
    // Talked-to is last: names/models/projects and exact activity have already
    // removed noncandidates before any participant-history probe.
    if (human) {
      const contacts = await store.getChatCounterpartIdsForCandidates(human, [agent.id])
      await yieldWorker()
      if (!contacts.includes(agent.id)) { completes(); continue }
    }
    rows.push(matchingAgent)
    completes()
  }
  check()
  const hasMore = Boolean(nextPending) || matchedEntries.some(entry => !afterKey || compareHistoryCandidateKeys(afterKey, entry.key) < 0)
  const nextCursor = hasMore ? Buffer.from(JSON.stringify({ order: 'history-active', after: afterKey, ...(nextPending ? { pending: nextPending } : {}) })).toString('base64url') : null
  return { rows, matched: null, nextCursor, evaluatedCandidates: evaluated, activityPages, activityRawRows }
}

// Shared by the ordinary roster route and scoped hosted discovery.
export async function readFleetRoster(fleetStore, query = {}, { allowIds = null, projectAgent = agent => agent, knownProjects = [], projectParents = {}, projectWorkers = null, signal = null } = {}) {
  // No store means nothing was counted, including the dead. `null` says so;
  // `0` would be the same unmeasured zero this route just stopped reporting.
  if (!fleetStore) return { totals: { awake: 0, hibernating: 0, dead: null, total: null }, agents: [], shown: 0, matched: 0 }
  const now = Date.now()
  const activityBoundary = key => {
    if (!query[key]) return null
    const value = Date.parse(query[key])
    if (!Number.isFinite(value)) throw Object.assign(new Error(`invalid ${key}: expected a date`), { status: 400 })
    return value
  }
  const activeSince = activityBoundary('activeSince')
  const activeUntil = activityBoundary('activeUntil')
  if (activeSince !== null && activeUntil !== null && activeSince > activeUntil) {
    throw Object.assign(new Error('activeSince must not be after activeUntil'), { status: 400 })
  }
  const checkCancelled = () => { if (signal?.aborted) throw Object.assign(new Error('Roster request cancelled'), { name: 'AbortError', status: 499 }) }
  checkCancelled()
  let human = null
  if (query.talkedWith) {
    const actor = await fleetStore.getAgent(query.talkedWith)
    checkCancelled()
    if (!actor?.human) throw Object.assign(new Error('talkedWith must identify a human'), { status: 400 })
    human = actor.id
  }
  const historyFilter = Boolean(human || activeSince !== null || activeUntil !== null)
  const limit = Math.max(1, Math.min(parseInt(query.limit) || 50, 500))
  // One store call, not three. The worker handles one message at a time, so
  // each separate await was a turn in the queue rather than a query — and
  // one of the three (getAliveAgents) reads an in-memory view and does no
  // query at all. See getFleetTableSnapshot for the measurement.
  const snapshot = await fleetStore.getFleetTableSnapshot?.() || {}
  checkCancelled()
  // projectAgent puts each daemon's current transport into its agents' health.
  const withinScope = rows => (allowIds ? rows.filter(row => allowIds.has(row.id)) : rows).map(projectAgent)
  const roster = withinScope(snapshot.roster || [])
  // An agent whose login never completed keeps metadata.shell=1, and no roster read
  // returns it — so the one surface people use to ask "where is X" answers "no agents
  // match" for a row that is sitting right there. Skip hit this reaching for an agent
  // whose exact friendly name he already knew, and it read as the agent being deleted.
  //
  // Rows are merged in only when the caller filtered: an unfiltered roster stays the
  // live fleet, so a backlog of never-booted shells cannot flood it, while a name or
  // id lookup finds them. The count is reported either way — the totals previously
  // summed to a number these rows were absent from, which is what made "0 dead,
  // N total" look like proof that nothing had gone missing.
  const pendingShells = withinScope(snapshot.pendingShells || [])

  // Whole-fleet totals (independent of the filter) — the at-a-glance load.
  // Optional filter expression from the query (e.g. "awake & reviewers").
  // Same matcher chat uses, so `awake` / a label / a name all work and
  // compose with & | ! and parens.
  let filterAst = null
  if (query.filter) {
    try { filterAst = parseFilter(query.filter) } catch (e) { throw Object.assign(new Error(`bad filter: ${e.message}`), { status: 400 }) }
  }
  // Dead discovery (tail-11): the candidate set gains the dead table when
  // — and only when — the filter can match a dead row. Unfiltered reads
  // stay the live fleet; `filter=dead` lists the dead.
  const deadRoster = filterMentionsDead(filterAst) ? withinScope(await fleetStore.getDeadAgents?.() || []) : []
  const servedRoster = [...roster, ...deadRoster]
  const hasPanelFilter = Boolean(query.project || historyFilter)
  const candidates = filterAst || hasPanelFilter ? [...servedRoster, ...pendingShells] : roster
  const selectedProjects = query.project ? fleetProjectDescendants(String(query.project), projectParents) : null
  // A project's agents are those attributed to it and those who have worked on
  // it: an agent attached to a book that edits one of the book's items is
  // working on that item, and the item's own scope has to find it.
  const workers = selectedProjects && projectWorkers ? new Set(await projectWorkers([...selectedProjects])) : null
  checkCancelled()
  const projectCandidates = candidates.filter(agent => !selectedProjects
    || selectedProjects.has(fleetAgentProject(agent, knownProjects))
    || (workers && [agent.id, agent.name, agent.friendly_name].some(key => key && workers.has(key))))
  const page = historyFilter
    ? await historyFilteredFleetRosterPage(fleetStore, projectCandidates, {
      filterAst, limit, cursor: query.cursor, human, signal,
      since: activeSince === null ? null : new Date(activeSince).toISOString(),
      until: activeUntil === null ? null : new Date(activeUntil).toISOString(),
    })
    : filteredFleetRosterPage(projectCandidates, {
      filterAst, labelsForRow: fleetTableLabelsForAgent, limit,
      cursor: query.cursor || null, order: query.order === 'id' ? 'id' : null,
    })
  checkCancelled()

  // A zero-match filter is the one place the roster's view and the store's
  // name resolver can disagree. The roster array holds live rows only;
  // `resolveAgentQuery` also reads `name_history`, so a name whose agents
  // row is gone still resolves there. An agent asked to find another agent
  // by name reaches for roster first, and "(no agents match)" is then a
  // false negative it has no way to detect. Resolve only on the empty path
  // — doing it per token on every read would put a LIKE on the hot query.
  let resolvedElsewhere = []
  if (filterAst && page.matched === 0 && typeof fleetStore.resolveAgentQuery === 'function') {
    for (const token of collectFilterNameTokens(filterAst)) {
      let ids = []
      try { ids = await fleetStore.resolveAgentQuery(token) || [] } catch {
        // This optional name-history diagnostic must not suppress a valid roster.
        ids = []
      }
      if (allowIds) ids = ids.filter(id => allowIds.has(id))
      if (ids.length) {
        let deadIds = []
        try {
          const rows = await fleetStore.getAgentsByIds?.(ids) || []
          deadIds = rows.filter(r => r && r.dead).map(r => r.id)
        } catch {
          // Diagnostic only, like the lookup above: without the rows the hint
          // simply omits dead_ids rather than failing a valid roster read.
        }
        resolvedElsewhere.push({ token, ids, ...(deadIds.length ? { dead_ids: deadIds } : {}) })
      }
    }
  }

  // `wholeFleet` is what makes `totals.dead` true rather than "dead rows I
  // happened to load" -- the dead table is read only when the filter asks
  // for it, so counting the roster reported 0 on every unfiltered call.
  const scopedAgents = allowIds ? await fleetStore.getAgentsByIds([...allowIds]) : null
  const wholeFleet = scopedAgents ? { dead: scopedAgents.filter(row => row.dead).length, total: scopedAgents.length } : snapshot.wholeFleet
  const summary = summarizeFleetRosterTruth({ roster: servedRoster, matched: page.rows, limit, now, wholeFleet })
  return {
    ...(String(query.options) === '1' ? { filterOptions: {
      names: [...new Set([...servedRoster, ...pendingShells].map(a => a.friendly_name || a.id).filter(Boolean))].sort(),
      models: [...new Set([...servedRoster, ...pendingShells].map(a => a.metadata?.model).filter(Boolean))].sort(),
      projects: [...new Set([...knownProjects, ...servedRoster.map(a => fleetAgentProject(a, knownProjects))].filter(Boolean))].sort(),
    } } : {}),
    resolved_elsewhere: resolvedElsewhere,
    totals: { ...summary.totals, pending: pendingShells.length },
    wholeFleet: wholeFleet || null,
    ...(allowIds ? { scope: 'approved messaging destinations', totals_scope: 'approved messaging destinations' } : {}),
    summary: summary.summary,
    agents: summary.agents.map((row, index) => ({
      ...row,
      last_active: page.rows[index].last_active || null,
      ...(page.rows[index].activityMatchedAt ? { activityMatchedAt: page.rows[index].activityMatchedAt } : {}),
      project: fleetAgentProject(page.rows[index], knownProjects),
      metadata: { hidden: page.rows[index].metadata?.hidden || false },
    })),
    shown: summary.shown,
    matched: page.matched,
    ...(historyFilter ? { evaluatedCandidates: page.evaluatedCandidates, activityPages: page.activityPages, activityRawRows: page.activityRawRows } : {}),
    nextCursor: page.nextCursor,
    page_limited: true,
    // `page_limited: true` and a `nextCursor` were already here, and an agent
    // still called this with limit=500, got 500 of 2154, and told Skip the
    // fleet had zero dead agents. Machine fields only work on a reader that
    // knows to look for them. This is the same two claims in a sentence, so
    // the response says what it is to anyone who reads it at all.
    pagination: historyFilter
      ? `Showing ${summary.shown} matching agent rows from ${page.evaluatedCandidates} evaluated candidates; the total matches are not counted.${page.nextCursor ? ` More candidates remain, which may or may not match. Next page: GET /api/fleet-table?${new URLSearchParams({ ...Object.fromEntries(['filter', 'project', 'activeSince', 'activeUntil', 'talkedWith', 'order'].filter(key => query[key]).map(key => [key, query[key]])), limit: String(limit), cursor: page.nextCursor })}` : ' Candidate traversal is complete.'}`
      : announcePageJson({
      shown: summary.shown,
      total: page.matched,
      noun: 'agent row',
      nextCursor: page.nextCursor,
      nextCall: page.nextCursor
        ? `GET /api/fleet-table?${new URLSearchParams({ ...Object.fromEntries(['filter', 'project', 'activeSince', 'activeUntil', 'talkedWith', 'order'].filter(key => query[key]).map(key => [key, query[key]])), limit: String(limit), cursor: page.nextCursor })}`
        : null,
    }),
  }
}

import { parseFilter, evalExpr, labelsForAgent } from '../../shared/fleet-labels.mjs'
import { fleetRosterCategory } from '../../shared/fleet-runtime-status.mjs'
import { fleetRosterStatus, summarizeFleetRosterTruth } from './fleet-roster-truth.mjs'
import { announcePageJson } from '../../shared/pagination-announce.mjs'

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
    .sort((x, y) => x.rank - y.rank || y.lastSeenMs - x.lastSeenMs || y.id.localeCompare(x.id))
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
  const page = ordered.slice(start, start + limit)
  const tailEntry = orderedEntries[start + page.length - 1]
  const tail = page[page.length - 1]
  const nextCursor = start + limit < ordered.length && tail
    ? Buffer.from(JSON.stringify({
        rank: tailEntry.rank,
        lastSeen: tail.last_seen,
        id: tail.id,
      })).toString('base64url')
    : null
  return { matched: ordered.length, rows: page, nextCursor }
}


// Shared by the ordinary roster route and scoped hosted discovery.
export async function readFleetRoster(fleetStore, query = {}, { allowIds = null, projectAgent = agent => agent } = {}) {
  // No store means nothing was counted, including the dead. `null` says so;
  // `0` would be the same unmeasured zero this route just stopped reporting.
  if (!fleetStore) return { totals: { awake: 0, hibernating: 0, dead: null, total: null }, agents: [], shown: 0, matched: 0 }
  const now = Date.now()
  const limit = Math.max(1, Math.min(parseInt(query.limit) || 50, 500))
  // One store call, not three. The worker handles one message at a time, so
  // each separate await was a turn in the queue rather than a query — and
  // one of the three (getAliveAgents) reads an in-memory view and does no
  // query at all. See getFleetTableSnapshot for the measurement.
  const snapshot = await fleetStore.getFleetTableSnapshot?.() || {}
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
  const page = filteredFleetRosterPage(filterAst ? [...servedRoster, ...pendingShells] : roster, {
    filterAst,
    labelsForRow: fleetTableLabelsForAgent,
    limit,
    cursor: query.cursor || null,
  })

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
    resolved_elsewhere: resolvedElsewhere,
    totals: { ...summary.totals, pending: pendingShells.length },
    wholeFleet: wholeFleet || null,
    ...(allowIds ? { scope: 'approved messaging destinations', totals_scope: 'approved messaging destinations' } : {}),
    summary: summary.summary,
    agents: summary.agents,
    shown: summary.shown,
    matched: page.matched,
    nextCursor: page.nextCursor,
    page_limited: true,
    // `page_limited: true` and a `nextCursor` were already here, and an agent
    // still called this with limit=500, got 500 of 2154, and told Skip the
    // fleet had zero dead agents. Machine fields only work on a reader that
    // knows to look for them. This is the same two claims in a sentence, so
    // the response says what it is to anyone who reads it at all.
    pagination: announcePageJson({
      shown: summary.shown,
      total: page.matched,
      noun: 'agent row',
      nextCursor: page.nextCursor,
      nextCall: page.nextCursor
        ? `GET /api/fleet-table?limit=${limit}${query.filter ? `&filter=${encodeURIComponent(query.filter)}` : ''}&cursor=${encodeURIComponent(page.nextCursor)}`
        : null,
    }),
  }
}

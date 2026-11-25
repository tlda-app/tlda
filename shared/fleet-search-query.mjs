import { desugarMessageFilter, JuxtapositionError, parseAgentSelector as parseUnifiedAgentSelector, parseUnifiedFilter } from './unified-filter-grammar.mjs'

/**
 * The caller's own tokens with `&` written in at the junctions they left bare,
 * as segments that say which operators the editor supplied. The UI renders the
 * supplied ones ghosted, so the parse is legible without having been typed.
 *
 * Tokens that arrived quoted are re-quoted: the suggestion is a query the
 * caller pastes back, and pasting it must parse. Without this,
 * `involving:skip "voice box" since:2d` suggested the de-quoted
 * `involving:skip voice box & since:2d` — which parses here, but a quoted
 * near-miss would come back refused as a typo.
 */
function explicitConjunctionSegments(parts, junctions, quotedAt = null) {
  const at = new Set(junctions)
  const segments = []
  parts.forEach((token, i) => {
    if (at.has(i)) segments.push({ text: '&', implied: true })
    segments.push({ text: quotedAt?.has(i) ? `"${token}"` : token, implied: false })
  })
  return segments
}

function withExplicitConjunctions(parts, junctions, quotedAt = null) {
  return explicitConjunctionSegments(parts, junctions, quotedAt).map(s => s.text).join(' ')
}

const FILTER_KEYS = new Set(['from', 'to', 'involving', 'agent', 'project', 'since', 'after', 'before', 'type', 'role', 'id', 'model'])
const FILTER_OPERATORS = new Set(['&', '|', '!', '(', ')'])

// `agentSelector` is the search tool's `agent` parameter. It used to be spliced
// into the query string as `agent:(X) <query>`, which under a grammar that
// requires an operator is the caller's query with a juxtaposition prepended to
// it by us. It is composed onto the parsed expression instead.
// `autoConjoin`: a bare space between two filter terms becomes the `&` the
// grammar requires, and the caller can render `explicitQuery` to show what its
// space produced. The browser search box and MCP `search` both pass it, so one
// string gets one answer on either surface. A stored filter re-run by a thread
// card leaves it off and stays strict (threadSearchRequest in src/fleet/thread-search-request.mjs).
// `anchorMs` is passed straight through to `resolveTimeFilter`, so a caller
// re-evaluating a recorded query can have its relative time terms count back
// from the moment that query ran. Omitted, every term resolves against now,
// exactly as before.
export function parseSearchQuery(raw, { agentSelector = null, autoConjoin = false, anchorMs = undefined } = {}) {
  const quotedAt = new Set()
  const parts = splitSearchTokens(raw, quotedAt)
  const filters = {}
  const filterParts = []
  const queryParts = []
  // `& | ! ( )` are the filter language's operators, but the same characters
  // occur in ordinary prose ("wow!"). They bind to the filter language only when
  // there is one — so a query with no filter term keeps them as text, exactly as
  // before, and a query with one gets working `|` and `!` instead of an operator
  // dropped into the free-text side, where `from:a | from:b` died on
  // `filter parse error: unexpected "|"`.
  const hasFilterTerm = parts.some(part => filterKey(part))
  // Junctions where the caller abutted two filter terms. Recorded against the
  // token stream so the suggestion can be built from what they actually typed
  // rather than from the expression assembled here.
  const impliedConjunctionAt = []
  let lastEmittedWasFilterTerm = false
  // Text is matched alongside the filters at the wire, so an `&` beside a text
  // term is a redundant cross-channel join and is dropped — the same way
  // `role:` drops the `&` beside it, and the way `alpha & beta` already drops
  // it when no filter is present. But a `&` the caller wrote across a text gap
  // between two filter terms is still the conjunction they wrote: exactly one
  // `&` is honoured for the gap, so `A & text & B` keeps one, not two or zero.
  let gapAmpWritten = false
  // Whether text was emitted since the filter channel last moved. Derived from
  // lengths rather than set at each push, so a `<>` popping a text term back
  // out of the query restores the no-gap state instead of leaving it stale.
  let queryPartsLengthAtLastFilterEmit = 0
  const gapHasText = () => queryParts.length > queryPartsLengthAtLastFilterEmit
  const syncFilterEmit = (endsWithOperand) => {
    lastEmittedWasFilterTerm = endsWithOperand
    gapAmpWritten = false
    queryPartsLengthAtLastFilterEmit = queryParts.length
  }
  // A filter operand is starting at token `i`: a term, a group holding a
  // filter, or a `!` negating one. After a complete filter operand it needs a
  // written `&` — `(` and `!` included, not just terms, or `from:skip
  // (from:chief)` sails past this check and dies quoting the internal string.
  // A `&` written anywhere in the gap counts as that conjunction.
  const noteFilterOperandStart = (i) => {
    if (!lastEmittedWasFilterTerm) return
    if (gapAmpWritten) {
      filterParts.push('&')
      syncFilterEmit(false)
      return
    }
    impliedConjunctionAt.push(i)
    if (autoConjoin) filterParts.push('&')
  }
  // Indices consumed as filter values or skipped joins. The `|` lookbehind
  // walks past them: `from: X | beta` looks leftward past the consumed `X` to
  // the filter, not to something that reads as text.
  const consumed = new Set()
  // Inside a parenthesised group with no filter term, every token is text —
  // the free-text side understands `|`, `!` and parens (that is what a query
  // with no filter term at all already relies on), so `from:skip (VIP)` is
  // the filter plus the text `(VIP)`, not a broken filter group.
  let textParenDepth = 0

  for (let i = 0; i < parts.length; i++) {
    const token = parts[i]
    const key = filterKey(token)
    if (key === 'role') {
      // `role:` is lifted out of the expression into its own wire parameter,
      // because the expression language has no role term. Lifting it out silently
      // left whatever joined it behind: `from:skip & role:user` emitted
      // `"from: skip &"` and died on "unexpected end of", and `role:user &
      // from:skip` emitted a leading `&`. Measured against all eleven other
      // filter keys in both orders on 2026-09-12 — every pair containing `role:`
      // was a parse error, so `role:` could not be combined with anything at all,
      // and the message quoted the mangled internal string rather than what the
      // caller typed.
      //
      // The join goes with it, but only where that is honest. `role` is ANDed
      // against everything else at the wire, so an `&` beside it is redundant and
      // dropping it means exactly what the caller wrote. Under `|` or `!` it is
      // not expressible at all — there is no way to OR a wire parameter against
      // an expression term — and quietly treating it as an AND would answer a
      // different question, so that is refused in the caller's own words.
      const prev = filterParts[filterParts.length - 1]
      const next = parts[i + 1]
      const badJoin = (prev === '|' || prev === '!') ? prev : (next === '|' ? next : null)
      if (badJoin) {
        throw new Error(
          `"${token}" cannot be combined with "${badJoin}" in "${raw}". `
          + `role: selects which kind of entry to search and is applied to every match, `
          + `so it can only narrow a query — write it with "&", or drop it and filter the results.`,
        )
      }
      filters.role = token.slice(5)
      if (prev === '&') filterParts.pop()
      else if (next === '&') {
        // The skipped `&` still counts as the conjunction it was written as:
        // `A role:user & B` honours it for the gap, the way a dropped `&`
        // beside text does.
        consumed.add(i + 1)
        if (lastEmittedWasFilterTerm) gapAmpWritten = true
        i++
      }
      continue
    }
    if (key === 'type') filters.type = token.slice(5)

    if (key && key !== 'role') {
      // `since:`/`before:` are terms in the expression like every other filter,
      // not values lifted out of it. Lifting them out is what let
      // `to:me since:30m` look like a single term and pass, and it is why the
      // same word meant two different spans depending on which channel carried
      // it. The value is resolved to an absolute timestamp here because the
      // evaluator compares it against `row.timestamp` as a string.
      if (key === 'since' || key === 'after' || key === 'before') {
        noteFilterOperandStart(i)
        const raw = token.slice(token.indexOf(':') + 1)
        // Resolved against `anchorMs` when the caller supplied one, so a
        // recorded query's spans count back from when it ran. The term stays a
        // term in the expression -- nothing is lifted out of it.
        const resolved = resolveTimeFilter(raw, anchorMs)
        if (!resolved) throw new Error(`"${token}" is not a time I can read. Use an ISO timestamp, "now", "today", "yesterday", or a relative span like 30s, 30m, 2h, 3d, 1w, 3mo.`)
        filterParts.push(`${key === 'after' ? 'since' : key}:${resolved}`)
        syncFilterEmit(true)
        continue
      }
      noteFilterOperandStart(i)
      const collected = collectFilterValue(parts, i)
      for (let j = i + 1; j <= collected.nextIndex; j++) consumed.add(j)
      i = collected.nextIndex
      const normalized = normalizeSearchFilterToken(key, collected.valueTokens)
      filterParts.push(...normalized.filterTokens)
      syncFilterEmit(true)
      if (key === 'from') filters.from = normalized.value
      else if (key === 'to') filters.to = normalized.value
      else if (key === 'agent') filters.agent = normalized.value
      else if (key === 'project') {
        filters.project = normalized.value
        filters.agent = `project:${normalized.value}`
      }
      continue
    }

    if (textParenDepth > 0) {
      // A group already established as text-only: every token in it is text,
      // including nested parens and operators — the outer lookahead scanned
      // the whole group, so there is no filter term at any depth in here.
      if (token === '(') textParenDepth++
      else if (token === ')') textParenDepth--
      queryParts.push(token)
      continue
    }
    if (hasFilterTerm && FILTER_OPERATORS.has(token)) {
      if (token === '(') {
        if (!groupHasFilterToken(parts, i)) {
          textParenDepth = 1
          queryParts.push(token)
          continue
        }
        noteFilterOperandStart(i)
        filterParts.push(token)
        syncFilterEmit(false)
        continue
      }
      if (token === ')') {
        filterParts.push(token)
        syncFilterEmit(true)
        continue
      }
      if (token === '!') {
        // `!` negates the next operand in whichever channel holds it: before
        // text it is the free-text NOT (`alpha ! beta` already works with no
        // filter present), before a filter it joins the expression.
        if (!rightAtomIsFilter(parts, i)) {
          queryParts.push(token)
          continue
        }
        noteFilterOperandStart(i)
        filterParts.push(token)
        syncFilterEmit(false)
        continue
      }
      if (token === '&') {
        // Joins two filter operands, possibly across a text gap, as in
        // `A text & B`. Any other `&` is redundant: beside text it repeats
        // the cross-channel conjunction the wire already applies, and
        // dangling or doubled it can only ever have meant conjunction.
        if (lastEmittedWasFilterTerm && rightAtomIsFilter(parts, i)) {
          filterParts.push(token)
          syncFilterEmit(false)
        } else if (lastEmittedWasFilterTerm) {
          gapAmpWritten = true
        }
        continue
      }
      // `|`, then. It joins two filter operands with no text in the gap, or
      // two adjacent text terms — the free-text OR in `alpha | beta`, which a
      // filter elsewhere in the query must not take away. A `|` between text
      // and a filter can mean nothing: text is matched alongside the filters,
      // not ORed against them, the way `role:` refuses `|` for the same
      // reason. Unlike `&` a dangling `|` is refused rather than dropped —
      // dropping it would answer a different question.
      if (lastEmittedWasFilterTerm && !gapHasText() && rightAtomIsFilter(parts, i)) {
        filterParts.push(token)
        syncFilterEmit(false)
        continue
      }
      if (immediateTextTokenOn(parts, consumed, i, -1) != null && immediateTextTokenOn(parts, consumed, i, 1) != null) {
        queryParts.push(token)
        continue
      }
      const textSide = rightTextToken(parts, i) ?? leftTextToken(parts, consumed, i)
        ?? [...queryParts].reverse().find(t => isOperandToken(t) && !filterKey(t)) ?? null
      if (textSide != null) {
        throw new Error(`"${textSide}" is search text, so "|" cannot join it with a filter in "${raw}". "|" joins two filter terms (or two text terms); text beside filters is matched alongside them — drop the "|".`)
      }
      throw new Error(`"|" has nothing to join in "${raw}" — it joins two filter terms (or two text terms).`)
    }
    if (token === '&') continue
    if (token === '<>' && queryParts.length > 0 && parts[i + 1] != null
        && (isOperandToken(parts[i + 1]) || parts[i + 1] === '(')) {
      // `A <> B` reads messages between two parties, and the parties are bare
      // names — text terms, not filter terms. The left one is popped back out
      // of the query here. A group or a filter term on the right is parsed as
      // itself rather than swallowed as a name, with the expression awaiting
      // the right operand: `alpha <> (from:x)` reads as between alpha and the
      // group, the way it already parses.
      const left = queryParts.pop()
      if (parts[i + 1] === '(' || filterKey(parts[i + 1])) {
        filterParts.push(left, '<>')
        syncFilterEmit(false)
        continue
      }
      filterParts.push(left, '<>', parts[++i])
      consumed.add(i)
      syncFilterEmit(true)
      continue
    }
    if (token.includes('<>')) {
      filterParts.push(token)
      syncFilterEmit(false)
      continue
    }
    // A token one keystroke off a filter key is a dropped constraint, and the
    // quietest kind: `sinse:2h build` searched for the literal text "sinse:2h"
    // and answered "No results" with no indication that the time bound had been
    // read as a word. The caller gets a confident, well-formed, wrong answer —
    // and juxtaposition strictness used to land on the correct query
    // (`from:X & build` was refused) while the typo sailed through as text.
    //
    // Only near misses, and only unquoted: `https://…` and ordinary prose
    // colons must still be searchable as text, and `"sinse:2h"` in quotes is an
    // explicit statement that it is text.
    if (!quotedAt.has(i)) {
      const meant = nearestFilterKey(token)
      if (meant) {
        throw new Error(
          `"${token}" is not a filter term — did you mean "${meant}:"? `
          + `Filter keys are ${[...FILTER_KEYS].map(k => `${k}:`).join(', ')}. `
          + `If you meant to search for that text, quote it: "${token}".`,
        )
      }
    }
    queryParts.push(token)
  }

  const explicitQuery = impliedConjunctionAt.length > 0
    ? withExplicitConjunctions(parts, impliedConjunctionAt, quotedAt)
    : raw
  if (impliedConjunctionAt.length > 0 && !autoConjoin) {
    throw new JuxtapositionError(raw, impliedConjunctionAt[0], explicitQuery)
  }

  if (agentSelector) {
    filterParts.unshift('involving:', '(', agentSelector, ')', ...(filterParts.length ? ['&'] : []))
    filters.agent = agentSelector
  }

  if (filterParts.length > 0) {
    const expression = filterParts.join(' ')
    let ast
    try {
      ast = parseUnifiedFilter(expression, { sort: 'message' })
    } catch (e) {
      // The expression is assembled here, so its errors quote the assembly —
      // `from:skip )` died on `trailing ")" in "from: skip )"`, and a
      // juxtaposition inside a consumed value group suggested the internal
      // tokens back. The caller can only act on what they typed, so the
      // internal input is stripped and the raw query quoted instead. An
      // internal juxtaposition keeps its telemetry reason but carries no
      // suggestion it cannot honour.
      if (e instanceof JuxtapositionError || e?.reason === 'juxtaposition') {
        const refused = new Error(`"${raw}" is not a valid search query: two filter terms with nothing between them — join them with "&".`)
        refused.reason = 'juxtaposition'
        throw refused
      }
      const detail = String(e?.message ?? e).replace(/ at position \d+/, '').replace(/ (in|of) "[^"]*"$/, '')
      throw new Error(`"${raw}" is not a valid search query: ${detail}`)
    }
    filters.filterExpression = expression
    // The ids the query names outright. A caller renders those rows whole:
    // `id:` is a dereference, and a snippet of a message you asked for by name
    // is not the message. Everything else still snippets.
    const named = messageIdsNamed(ast)
    if (named.length) filters.messageIds = named
  }

  if (filterParts.length === 0 && queryParts.length > 0) {
    const naturalAgentQueries = queryParts.filter(isNaturalAgentCandidate)
    if (naturalAgentQueries.length > 0) {
      filters.naturalAgentQueries = naturalAgentQueries
      filters.naturalAgentQuery = naturalAgentQueries[0]
      const naturalTextParts = queryParts.filter(token => !shouldTreatAsStructuredNaturalAgentToken(token, queryParts.length))
      filters.naturalTextQuery = naturalTextParts.join(' ').trim()
    }
  }

  const selector = filters.agent ?? filters.from ?? filters.to
  if (selector && !isExplicitFleetId(selector)) {
    filters.agentResolve = parseAgentSelector(selector, filters.from ? 'from' : filters.to ? 'to' : 'any')
  }

  return {
    query: queryParts.join(' ').trim(),
    filters,
    explicitQuery,
    explicitSegments: explicitConjunctionSegments(parts, impliedConjunctionAt, quotedAt),
  }
}

/**
 * Every id an `id:` term names positively, in walk order. A negated term names
 * no row it could return, so `not` is not descended into.
 */
function messageIdsNamed(node, out = []) {
  if (!node) return out
  switch (node.t) {
    case 'id':
      out.push(node.v)
      return out
    case 'and':
    case 'or':
      messageIdsNamed(node.l, out)
      messageIdsNamed(node.r, out)
      return out
    default:
      return out
  }
}

export function parseAgentSelector(raw, scope = 'any') {
  const parsed = parseUnifiedAgentSelector(raw)
  return {
    fragment: parsed?.fragment ?? String(raw || '').trim(),
    scope,
    expansion: 'stack',
    match: parsed?.match ?? 'auto',
    ...(parsed?.position != null ? { position: parsed.position } : {}),
    ...(parsed?.range ? { range: parsed.range } : {}),
  }
}

export function buildFleetSearchFilters(filters) {
  const nameSel = filters.agent ?? filters.from ?? filters.to
  const explicitId = nameSel && isExplicitFleetId(nameSel) ? nameSel : undefined
  const agentResolve = !explicitId ? filters.agentResolve : undefined
  const payload = {
    agent: explicitId,
    agentIdentityQuery: !!filters.agent,
    agentQuery: !filters.filterExpression ? agentResolve?.fragment : undefined,
    agentResolve,
    naturalAgentQuery: filters.naturalAgentQuery,
    naturalAgentQueries: filters.naturalAgentQueries,
    naturalTextQuery: filters.naturalTextQuery,
    fromOnly: !filters.agent && !!filters.from && !filters.filterExpression,
    role: filters.role,
    filterExpression: filters.filterExpression,
    eventType: filters.type,
    project: filters.project,
  }
  for (const key of Object.keys(payload)) {
    if (payload[key] == null || payload[key] === false || payload[key] === '') delete payload[key]
  }
  return payload
}

export function rankSearchResults(results, query) {
  const q = query.trim().toLowerCase()
  if (!q) return results
  const terms = q.split(/\s+/).filter(Boolean)
  return results
    .map((result, index) => ({ result, index, score: scoreResult(result, q, terms) }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      const bt = b.result.timestamp ?? ''
      const at = a.result.timestamp ?? ''
      const tc = bt.localeCompare(at)
      return tc || a.index - b.index
    })
    .map(x => x.result)
}

export function groupFleetSearchResults(results) {
  const groups = [
    makeResultGroup('agents', 'Agents', 'Resolved agent identities matching the query'),
    makeResultGroup('conversation', 'Conversation', 'Fleet chat, reports, and delegated task messages'),
    makeResultGroup('documents', 'Documents', 'Indexed project source and document text'),
    makeResultGroup('sessions', 'Session Logs', 'Terminal and agent transcript matches'),
    makeResultGroup('activity', 'Activity', 'Tool calls and lower-signal operational events'),
  ]
  const byId = new Map(groups.map(group => [group.id, group]))
  for (const result of results || []) {
    byId.get(searchResultGroupId(result))?.results.push(result)
  }
  return groups.filter(group => group.results.length > 0)
}

// `anchorMs` moves "now", "today", "yesterday" and every relative span to a
// different instant, for a reader re-evaluating a query that ran earlier:
// `since:30m` recorded then meant thirty minutes before THAT call, not before
// this reading. Omitted, it is the current time, so every existing caller is
// unchanged. The units, the Boolean term handling and the search-limit contract
// are untouched — only the instant the spans count back from.
export function resolveTimeFilter(val, anchorMs = Date.now()) {
  const now = Number.isFinite(anchorMs) ? new Date(anchorMs) : new Date()
  const lower = String(val || '').toLowerCase()
  if (lower === 'now') return now.toISOString()
  if (lower === 'today') {
    const d = new Date(now); d.setHours(0, 0, 0, 0); return d.toISOString()
  }
  if (lower === 'yesterday') {
    const d = new Date(now); d.setDate(d.getDate() - 1); d.setHours(0, 0, 0, 0); return d.toISOString()
  }
  // `m` is MINUTES. It used to be months here while the `since` tool parameter
  // read the identical string as minutes, so `since:30m` in a query searched
  // thirty months and `since: "30m"` beside it searched thirty — the same word,
  // two spans, nothing saying which you got. Minutes is what the parameter has
  // always documented and what a duration means everywhere else; months are no
  // longer expressible, which is no loss to a chat search.
  // `mo` is months and must be tried before `m`, which is minutes. Months keep a
  // spelling of their own so that fixing the units costs nobody their meaning.
  // `s` is seconds, and it exists on both sides for the same reason `m` means
  // the same thing on both: a span written one way in a query and the identical
  // way in a `since` parameter must not mean two things, or be readable in one
  // channel and not the other.
  const relMatch = lower.match(/^(\d+)\s*(mo(?:nths?)?|s(?:ec(?:s|onds?)?)?|m(?:in(?:utes?)?)?|h(?:r(?:s)?|ours?)?|d(?:ays?)?|w(?:eeks?)?)$/)
  if (relMatch) {
    const n = parseInt(relMatch[1])
    const unit = relMatch[2].startsWith('mo') ? 'mo' : relMatch[2][0]
    const d = new Date(now)
    if (unit === 'mo') d.setMonth(d.getMonth() - n)
    else if (unit === 's') d.setSeconds(d.getSeconds() - n)
    else if (unit === 'm') d.setMinutes(d.getMinutes() - n)
    else if (unit === 'h') d.setHours(d.getHours() - n)
    else if (unit === 'd') d.setDate(d.getDate() - n)
    else if (unit === 'w') d.setDate(d.getDate() - n * 7)
    return d.toISOString()
  }
  const parsed = new Date(val)
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
  return null
}

// Returns the tokens, plus the indices that arrived quoted — quoting is how you
// say "this is text, not syntax", and the quotes are stripped here, so the fact
// has to travel alongside.
function splitSearchTokens(raw, quotedAt) {
  const matched = String(raw || '').match(/"[^"]*"|<>|[()&|!]|[^\s()&|!]+/g) ?? []
  return matched.map((t, i) => {
    if (t.startsWith('"') && t.endsWith('"')) {
      quotedAt?.add(i)
      return t.slice(1, -1)
    }
    return t
  })
}

/** An operand position: not an operator and not the between token. */
function isOperandToken(token) {
  return token != null && !FILTER_OPERATORS.has(token) && token !== '<>' && !token.includes('<>')
}

/** Whether the group opened at `openIndex` holds a filter term at any depth. */
function groupHasFilterToken(parts, openIndex) {
  let depth = 0
  for (let j = openIndex + 1; j < parts.length; j++) {
    const token = parts[j]
    if (token === '(') depth++
    else if (token === ')') {
      if (depth === 0) return false
      depth--
    } else if (filterKey(token)) return true
  }
  return false
}

/**
 * Whether the operand to the right of `i` lives in the filter channel: a
 * filter term, or a group holding one. `!` prefixes the operand, so those are
 * skipped; a group is only a filter operand when it holds a filter.
 */
function rightAtomIsFilter(parts, i) {
  let j = i + 1
  while (parts[j] === '!') j++
  if (parts[j] === '(') return groupHasFilterToken(parts, j)
  return filterKey(parts[j] ?? '') != null
}

/**
 * The text token immediately beside the operator at `i`, or null. On the left
 * the scan walks past indices consumed as filter values, so `from: X | beta`
 * sees the filter rather than the consumed `X`.
 */
function immediateTextTokenOn(parts, consumed, i, direction) {
  let j = i + direction
  if (direction < 0) while (j >= 0 && consumed.has(j)) j--
  const token = parts[j]
  if (!isOperandToken(token) || filterKey(token)) return null
  return token
}

/** The text term a refused `|` touches on its right, looking inside a group for it. */
function rightTextToken(parts, i) {
  const direct = immediateTextTokenOn(parts, new Set(), i, 1)
  if (direct != null) return direct
  if (parts[i + 1] === '(') return firstTextTokenInGroup(parts, i + 1)
  return null
}

/** The text term a refused `|` touches on its left, looking inside a group for it. */
function leftTextToken(parts, consumed, i) {
  let j = i - 1
  while (j >= 0 && consumed.has(j)) j--
  const token = parts[j]
  if (isOperandToken(token) && !filterKey(token)) return token
  if (token === ')') return lastTextTokenInGroup(parts, j)
  return null
}

function firstTextTokenInGroup(parts, openIndex) {
  let depth = 0
  for (let j = openIndex + 1; j < parts.length; j++) {
    const token = parts[j]
    if (token === '(') depth++
    else if (token === ')') {
      if (depth === 0) return null
      depth--
    } else if (isOperandToken(token) && !filterKey(token)) return token
  }
  return null
}

function lastTextTokenInGroup(parts, closeIndex) {
  let depth = 0
  let openIndex = -1
  for (let j = closeIndex - 1; j >= 0; j--) {
    if (parts[j] === ')') depth++
    else if (parts[j] === '(') {
      if (depth === 0) { openIndex = j; break }
      depth--
    }
  }
  if (openIndex < 0) return null
  let found = null
  for (let j = openIndex + 1; j < closeIndex; j++) {
    const token = parts[j]
    if (isOperandToken(token) && !filterKey(token)) found = token
  }
  return found
}

function filterKey(token) {
  const idx = token.indexOf(':')
  if (idx <= 0) return null
  const key = token.slice(0, idx).toLowerCase()
  return FILTER_KEYS.has(key) ? key : null
}

/**
 * Whether a token that resolved to no agent looks like a mistyped filter key —
 * `sinse:30m`, `cwd:/path`. It is only ever a HINT on the failure message, never
 * a syntax rule: a name is an opaque atom here, so `chief:day` is one whole name
 * and the grammar cannot tell it from a typo. Rejecting colon tokens outright
 * would make that documented name unsearchable.
 */
export function looksLikeMistypedFilterKey(token) {
  const match = /^([a-z][a-z0-9_]*):/i.exec(String(token || ''))
  if (!match) return false
  const key = match[1].toLowerCase()
  return !FILTER_KEYS.has(key) && key !== 'fleet'
}

// Damerau rather than plain Levenshtein, because an adjacent transposition is
// the commonest typo of all and plain Levenshtein scores it 2: `form:` for
// `from:` would have slipped through and been searched as text, which is the
// exact failure this is here to catch.
function editDistanceWithin(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return false
  const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)]
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      row[j] = a[i - 1] === b[j - 1]
        ? rows[i - 1][j - 1]
        : 1 + Math.min(rows[i - 1][j], row[j - 1], rows[i - 1][j - 1])
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        row[j] = Math.min(row[j], rows[i - 2][j - 2] + 1)
      }
    }
    rows.push(row)
  }
  return rows[a.length][b.length] <= max
}

/**
 * The filter key a token was probably reaching for, or null.
 *
 * Deliberately a NEAR-miss test rather than "not a known key". Any `word:` shape
 * that is not a filter key would include `https://example.com` and every
 * ordinary colon in prose, and refusing those would break searching for text
 * that happens to contain one. So this only answers for something close enough
 * to a real key to be a typo: one edit away, or a prefix of at least three
 * characters (`proj:` for `project:`).
 */
export function nearestFilterKey(token) {
  const match = /^([a-z][a-z0-9_]*):/i.exec(String(token || ''))
  if (!match) return null
  const key = match[1].toLowerCase()
  if (FILTER_KEYS.has(key) || key === 'fleet') return null
  for (const candidate of FILTER_KEYS) {
    if (key.length >= 3 && candidate.startsWith(key)) return candidate
    if (editDistanceWithin(key, candidate, 1)) return candidate
  }
  return null
}

function collectFilterValue(parts, index) {
  const token = parts[index]
  const idx = token.indexOf(':')
  const rest = token.slice(idx + 1)
  if (rest) return { valueTokens: [rest], nextIndex: index }
  if (parts[index + 1] === '(') {
    const valueTokens = []
    let depth = 0
    for (let j = index + 1; j < parts.length; j++) {
      const part = parts[j]
      if (part === '(') depth++
      if (part === ')') depth--
      valueTokens.push(part)
      if (depth === 0) return { valueTokens, nextIndex: j }
    }
    return { valueTokens, nextIndex: parts.length - 1 }
  }
  return { valueTokens: parts[index + 1] ? [parts[index + 1]] : [], nextIndex: parts[index + 1] ? index + 1 : index }
}

function normalizeSearchFilterToken(key, valueTokens) {
  const normalizedKey = key === 'agent' || key === 'project' ? 'involving' : key === 'after' ? 'since' : key
  const value = valueTokens.join(' ').trim()
  if (key === 'project') {
    return { value, filterTokens: [`involving:project:${value}`] }
  }
  if (normalizedKey === 'id') {
    return { value, filterTokens: [`${normalizedKey}:${value}`] }
  }
  // `model:` travels as one `model:<value>` token exactly the way `type:`
  // does: a value, not an agent expression, so it is never split into a bare
  // key with the value parsed as the next atom.
  if (normalizedKey === 'type' || normalizedKey === 'model') {
    return { value, filterTokens: [`${normalizedKey}:${value}`] }
  }
  return {
    value,
    filterTokens: valueTokens.length ? [`${normalizedKey}:`, ...valueTokens] : [`${normalizedKey}:`],
  }
}

function isExplicitFleetId(value) {
  return value.startsWith('fleet:')
}

function isNaturalAgentCandidate(value) {
  return !!parseUnifiedAgentSelector(value) || /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(String(value || ''))
}

function shouldTreatAsStructuredNaturalAgentToken(value, tokenCount) {
  if (tokenCount === 1) return true
  return !!parseUnifiedAgentSelector(value) || /[-_:~]/.test(String(value || ''))
}

function scoreResult(result, query, terms) {
  const serverScore = Number(result?.score)
  const base = normalizeServerScore(result, serverScore)
  const haystack = `${result.snippet || ''}\n${result.text || ''}`.toLowerCase()
  let score = base
  if (haystack.includes(query)) score += 1000
  for (const term of terms) {
    if (haystack.includes(term)) score += 20
  }
  if (terms.length > 0 && terms.every(term => haystack.includes(term))) score += 100
  score += searchResultModalityBoost(result)
  return score
}

function normalizeServerScore(result, serverScore) {
  if (!Number.isFinite(serverScore)) return 0
  if (result?.type === 'document_content') return Math.min(serverScore, 40)
  return serverScore
}

function searchResultModalityBoost(result) {
  if (result?.source === 'fleet' && result?.type === 'chat') return 80
  if (result?.source === 'fleet' && result?.type === 'report') return 55
  if (result?.source === 'fleet' && result?.type === 'delegate') return 45
  if (result?.type === 'project_agent') return 40
  if (result?.type === 'document_content') return 20
  if (result?.source === 'session') return -20
  if (result?.type === 'activity') return -60
  return 0
}

function makeResultGroup(id, label, detail) {
  return { id, label, detail, results: [] }
}

function searchResultGroupId(result) {
  if (result?.type === 'project_agent') return 'agents'
  if (result?.type === 'document_content') return 'documents'
  if (result?.source === 'session') return 'sessions'
  if (result?.type === 'activity') return 'activity'
  return 'conversation'
}

/**
 * `type:` values that name a KIND of result rather than one event type, and
 * the row types each kind is made of. `type:agent` is answered with identity
 * rows by the server and is not listed: no store row has that type.
 */
export const SEARCH_RESULT_KINDS = Object.freeze({
  task: Object.freeze(['delegate', 'task_update', 'task_done', 'report']),
  document: Object.freeze(['document_content']),
})

/**
 * A desugared message filter with every `type:<kind>` leaf replaced by the
 * disjunction of the row types that kind is made of, so the compiled SQL and
 * the row evaluator both read `type:task` as "any of a task's events" rather
 * than as an event type no row has. Agent expressions are left untouched.
 */
export function resultKindFilter(node) {
  if (!node) return node
  if (node.t === 'type' && SEARCH_RESULT_KINDS[node.v]) {
    return SEARCH_RESULT_KINDS[node.v]
      .map(v => ({ t: 'type', v }))
      .reduce((l, r) => ({ t: 'or', l, r }))
  }
  if (node.t === 'and' || node.t === 'or') return { ...node, l: resultKindFilter(node.l), r: resultKindFilter(node.r) }
  if (node.t === 'not') return { ...node, x: resultKindFilter(node.x) }
  return node
}

// `project:` historically selects a project's agents. For document results it
// selects the document's project, before `involving:` becomes from/to nodes.
export function documentResultFilter(node) {
  if (!node) return node
  if (node.t === 'involving' && node.x?.t === 'lit' && node.x.v.startsWith('project:')) {
    return { t: 'project', v: node.x.v.slice('project:'.length) }
  }
  if (node.t === 'and' || node.t === 'or') return { ...node, l: documentResultFilter(node.l), r: documentResultFilter(node.r) }
  if (node.t === 'not') return { ...node, x: documentResultFilter(node.x) }
  return desugarMessageFilter(node)
}

// Keep the Boolean context of project terms, including OR and NOT. A filter
// with no project term needs no project prefilter at either document store.
export function documentProjectFilter(node) {
  if (node?.t === 'project') return node
  if (node?.t === 'and' || node?.t === 'or') return documentProjectFilter(node.l) || documentProjectFilter(node.r) ? node : null
  if (node?.t === 'not') return documentProjectFilter(node.x) ? node : null
  return null
}

// false means this project cannot match; null means another row field still
// decides. Preserve that unknown through negation rather than dropping it.
export function documentProjectMatch(node, project) {
  if (!node) return null
  if (node.t === 'project') return project === node.v
  if (node.t === 'type') return node.v === 'document_content'
  if (node.t === 'not') {
    const x = documentProjectMatch(node.x, project)
    return x == null ? null : !x
  }
  if (node.t === 'and' || node.t === 'or') {
    const l = documentProjectMatch(node.l, project)
    const r = documentProjectMatch(node.r, project)
    if (node.t === 'and') return l === false || r === false ? false : l === true && r === true ? true : null
    return l === true || r === true ? true : l === false && r === false ? false : null
  }
  return null
}

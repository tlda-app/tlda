import { parseCanonicalEventReference } from './canonical-references.mjs'

const OP_CHARS = new Set(['&', '|', '!', '(', ')'])

/**
 * Two terms with nothing between them. Its own type because it is the one
 * rejection worth counting: every search API a model has seen does tacit AND, so
 * the rate at which agents write it — and whether they self-correct on the next
 * call — is what says whether the strict grammar can stay. A generic parse error
 * cannot answer that question a week later.
 *
 * `suggestion` is the same query with the implied `&` written in, so one
 * round-trip teaches the rule.
 */
export class JuxtapositionError extends Error {
  constructor(input, tokenIndex, explicitSuggestion = null) {
    const suggestion = explicitSuggestion ?? insertImpliedConjunctions(input)
    super(`juxtaposition is not valid syntax in "${input}" — terms must be joined with an operator. Did you mean: ${suggestion}`)
    this.name = 'JuxtapositionError'
    this.reason = 'juxtaposition'
    this.input = input
    this.tokenIndex = tokenIndex
    this.suggestion = suggestion
  }
}

/** The same expression with `&` written in wherever two terms merely abut. */
export function insertImpliedConjunctions(input) {
  const toks = tokenizeFilterExpression(input)
  const out = []
  for (let i = 0; i < toks.length; i++) {
    const prev = toks[i - 1]
    const tok = toks[i]
    const opensOperand = prev && prev.k === 'lit' && prev.v.endsWith(':')
    const abuts = prev
      && !opensOperand
      && (prev.k === 'lit' || (prev.k === 'op' && prev.v === ')'))
      && (tok.k === 'lit' || (tok.k === 'op' && (tok.v === '(' || tok.v === '!')))
    if (abuts) out.push('&')
    out.push(tok.v)
  }
  return out.join(' ')
}

export function tokenizeFilterExpression(input) {
  const toks = []
  const str = String(input || '')
  let i = 0
  while (i < str.length) {
    const c = str[i]
    if (/\s/.test(c)) { i++; continue }
    if (c === '<' && str[i + 1] === '>') { toks.push({ k: 'between', v: '<>' }); i += 2; continue }
    if (OP_CHARS.has(c)) { toks.push({ k: 'op', v: c }); i++; continue }
    let j = i
    while (j < str.length) {
      if (/\s/.test(str[j]) || OP_CHARS.has(str[j])) break
      if (str[j] === '<' && str[j + 1] === '>') break
      j++
    }
    toks.push({ k: 'lit', v: str.slice(i, j) })
    i = j
  }
  return toks
}

export function parseUnifiedFilter(input, { sort = 'agent' } = {}) {
  if (input == null) return null
  if (typeof input !== 'string') {
    throw new Error(`filter must be a string expression, got ${Array.isArray(input) ? 'array' : typeof input}`)
  }
  const toks = tokenizeFilterExpression(input)
  if (toks.length === 0) return null
  let p = 0
  const peek = () => toks[p]
  const eat = (v) => {
    const t = toks[p]
    if (!t || (v && t.v !== v)) {
      throw new Error(`filter parse error: expected ${v || 'token'} at position ${p} in "${input}"`)
    }
    p++
    return t
  }
  const atomStart = (t) => t && (t.k === 'lit' || (t.k === 'op' && t.v === '(') || (t.k === 'op' && t.v === '!'))

  function parseOr() {
    let node = parseAnd()
    while (peek()?.k === 'op' && peek().v === '|') {
      eat('|')
      node = { t: 'or', l: node, r: parseAnd() }
    }
    return node
  }

  // Conjunction is written, never implied. Juxtaposition used to mean AND here
  // while the query splitter above threw `&` away, so the operator you typed was
  // discarded and the space between terms was doing the work. One grammar, and
  // `&` is the only way to say it: an editor may insert it for you, but what is
  // parsed always carries it.
  function parseAnd() {
    let node = parseBetween()
    while (true) {
      if (peek()?.k === 'op' && peek().v === '&') {
        eat('&')
        node = { t: 'and', l: node, r: parseBetween() }
        continue
      }
      if (sort === 'message' && atomStart(peek())) {
        throw new JuxtapositionError(input, p)
      }
      return node
    }
  }

  function parseBetween() {
    let node = parseNot()
    while (peek()?.k === 'between') {
      if (sort !== 'message') throw new Error(`filter parse error: <> is only valid in message filters`)
      eat('<>')
      node = { t: 'between', l: node, r: parseNot() }
    }
    return node
  }

  function parseNot() {
    if (peek()?.k === 'op' && peek().v === '!') {
      eat('!')
      return { t: 'not', x: parseNot() }
    }
    return parseAtom()
  }

  function parseAtom() {
    const t = peek()
    if (!t) throw new Error(`filter parse error: unexpected end of "${input}"`)
    if (t.k === 'op' && t.v === '(') {
      eat('(')
      const e = parseOr()
      eat(')')
      return e
    }
    if (t.k !== 'lit') throw new Error(`filter parse error: unexpected "${t.v}" in "${input}"`)
    p++
    return parseLiteral(t.v)
  }

  function parseLiteral(value) {
    // `model:` is a VALUE term like `type:`, not an agent expression like
    // `from:`: it names no participant, so there is no next atom to parse and
    // an empty value is refused rather than read off what follows.
    for (const key of ['from', 'to', 'involving', 'since', 'before', 'type', 'id', 'model']) {
      const prefix = `${key}:`
      if (value.startsWith(prefix)) {
        if (sort !== 'message') {
          throw new Error(`filter parse error: ${key}: is only valid in message filters`)
        }
        const rest = value.slice(prefix.length)
        if (!rest) {
          if (key === 'since' || key === 'before' || key === 'type' || key === 'id' || key === 'model') throw new Error(`filter parse error: missing value after ${prefix}`)
          return { t: key, x: parseAtom() }
        }
        if (key === 'id') return parseIdLiteral(rest, value)
        if (key === 'since' || key === 'before' || key === 'type' || key === 'model') return { t: key, v: rest }
        return { t: key, x: parseAgentLiteral(rest) }
      }
    }
    return parseAgentLiteral(value)
  }

  const ast = parseOr()
  if (p !== toks.length) throw new Error(`filter parse error: trailing "${toks[p].v}" in "${input}"`)
  return ast
}

/**
 * `id:2923649` — the id the system already hands out, as a term. It is what
 * `inbox()` prints beside a message, what `chat()` returns, and what
 * `approval_id` and `amend_id` take, so a reader copies the printed `id:2923649`
 * unchanged and it is a query.
 *
 * The chips' canonical `chat#2923649` spelling is the same reference wearing the
 * presentation syntax, and it says one thing more — the type — so it desugars to
 * the conjunction it means. A canonical form naming the wrong type then matches
 * nothing, which is what keeps the type in a reference load-bearing, and it is
 * expressible in the language rather than special-cased beside it.
 */
function parseIdLiteral(rest, token) {
  const canonical = parseCanonicalEventReference(rest)
  // An untyped reference -- a bare id of six or more digits, `#<id>`,
  // `event#<id>` -- names no type, and `type:` of nothing matches no row.
  if (canonical && !canonical.type) return { t: 'id', v: canonical.id }
  if (canonical) return { t: 'and', l: { t: 'id', v: canonical.id }, r: { t: 'type', v: canonical.type } }
  if (!/^\d+$/.test(rest) || !Number.isSafeInteger(Number(rest)) || Number(rest) <= 0) {
    throw new Error(`filter parse error: "${token}" is not a message id. Pass the number an id: prefix carries (e.g. id:2923649), or its canonical form (e.g. id:chat#2923649).`)
  }
  return { t: 'id', v: Number(rest) }
}

export function parseAgentLiteral(value) {
  if (value === 'me') return { t: 'me' }
  const selector = parseAgentSelector(value)
  return selector ? { t: 'lit', v: selector.fragment, selector } : { t: 'lit', v: value }
}

export function parseAgentSelector(raw) {
  let text = String(raw || '').trim()
  if (!text) return null
  const selector = {
    fragment: text,
    expansion: 'stack',
    match: 'auto',
  }
  const range = parseRangeSuffix(text)
  if (range) {
    text = range.fragment
    if (range.range) selector.range = range.range
    else selector.position = range.position
    selector.match = 'substring'
  }
  // A `:suffix` is NOT parsed — a name is an opaque atom (e.g. `chief:day` is one
  // whole name, matched exact). Lineage "phase" is a Todd-owned naming convention;
  // the app never knows or strips it. Only the positional `~N` search syntax above
  // is a real operator.
  selector.fragment = text.trim()
  return selector.fragment === raw && selector.match === 'auto' ? null : selector
}

function parseRangeSuffix(text) {
  const single = text.match(/~(\d+)$/)
  if (single) return { fragment: text.slice(0, -single[0].length), position: parseInt(single[1], 10) }
  const tildeRange = text.match(/~(\d*)\.\.(\d*)$/)
  if (tildeRange) {
    if (!tildeRange[1] && !tildeRange[2]) return null
    return {
      fragment: text.slice(0, -tildeRange[0].length),
      range: {
        from: tildeRange[1] ? parseInt(tildeRange[1], 10) : null,
        to: tildeRange[2] ? parseInt(tildeRange[2], 10) : null,
      },
    }
  }
  const colonRange = text.match(/:(\d+)\.\.(\d*)$/)
  if (colonRange) {
    return {
      fragment: text.slice(0, -colonRange[0].length),
      range: { from: parseInt(colonRange[1], 10), to: colonRange[2] ? parseInt(colonRange[2], 10) : null },
    }
  }
  const topRange = text.match(/\.\.(\d+)$/)
  if (topRange) {
    return {
      fragment: text.slice(0, -topRange[0].length),
      range: { from: null, to: parseInt(topRange[1], 10) },
    }
  }
  return null
}

export function desugarMessageFilter(ast) {
  if (!ast) return null
  switch (ast.t) {
    case 'involving':
      return { t: 'or', l: { t: 'from', x: ast.x }, r: { t: 'to', x: ast.x } }
    // A conversation is what the two said to each other and what each said
    // in their own terminal while having it. Terminal speech is an `activity`
    // row its author addresses to itself, so the two directed disjuncts alone
    // never reach it, and a thread read showed less than the chat panel's DM
    // view shows for the same pair. This is the history meaning only: live
    // delivery evaluates `between` itself (evalExprDirectional) and still
    // requires a recipient on the other side.
    case 'between':
      return {
        t: 'or',
        l: {
          t: 'or',
          l: { t: 'and', l: { t: 'from', x: ast.l }, r: { t: 'to', x: ast.r } },
          r: { t: 'and', l: { t: 'from', x: ast.r }, r: { t: 'to', x: ast.l } },
        },
        r: {
          t: 'and',
          l: { t: 'type', v: 'activity' },
          r: { t: 'or', l: { t: 'from', x: ast.l }, r: { t: 'from', x: ast.r } },
        },
      }
    case 'and': return { t: 'and', l: desugarMessageFilter(ast.l), r: desugarMessageFilter(ast.r) }
    case 'or': return { t: 'or', l: desugarMessageFilter(ast.l), r: desugarMessageFilter(ast.r) }
    case 'not': return { t: 'not', x: desugarMessageFilter(ast.x) }
    default: return ast
  }
}

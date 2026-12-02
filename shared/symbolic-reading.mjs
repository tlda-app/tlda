import { diffTokens } from './word-diff.mjs'

// Author-written Lean readings are text. These functions never execute them.
function maskLean(content, nonCode) {
  const text = String(content || '')
  let out = '', depth = 0, string = false, lineComment = false
  const blank = c => c === '\n' ? '\n' : ' '
  for (let i = 0; i < text.length; i++) {
    const c = text[i], pair = text.slice(i, i + 2)
    if (lineComment) {
      out += nonCode ? blank(c) : c
      if (c === '\n') lineComment = false
    } else if (depth) {
      if (pair === '/-') { depth++; out += '  '; i++ }
      else if (pair === '-/') { depth--; out += '  '; i++ }
      else out += blank(c)
    } else if (string) {
      out += blank(c)
      if (c === '\\' && i + 1 < text.length) out += blank(text[++i])
      else if (c === '"') string = false
    } else if (pair === '/-') { depth++; out += '  '; i++ }
    else if (pair === '--') { lineComment = true; out += nonCode ? '  ' : pair; i++ }
    else { out += c === '"' ? ' ' : c; if (c === '"') string = true }
  }
  return out
}

export const maskLeanBlockComments = content => maskLean(content, false)
export const maskLeanNonCode = content => maskLean(content, true)

export function parseSymbolicBlocks(content) {
  const lines = String(content || '').split('\n')
  const visible = maskLeanBlockComments(content).split('\n')
  // A final newline ends the last line; it does not start another one.
  const lineCount = lines.length > 1 && lines.at(-1) === '' ? lines.length - 1 : lines.length
  const blocks = []
  for (let i = 0; i < visible.length; i++) {
    const header = /^\s*--\s*-{4,}\s*\\ref\{([^{}]+)\}\s*(.*?)\s*-{4,}\s*$/.exec(visible[i])
    if (header) {
      if (blocks.length) blocks.at(-1).endLine = Math.min(blocks.at(-1).endLine, i)
      blocks.push({ label: header[1].trim(), part: header[2].trim(), heading: lines[i].trim(), startLine: i + 1, endLine: lineCount, quotes: [] })
      continue
    }
    // A top-level Lean module-doc section header (`/-! ... -/`) starts a new
    // section of the companion and closes any open reading block before it.
    if (blocks.length && /^\/-!/.test(lines[i])) {
      blocks.at(-1).endLine = Math.min(blocks.at(-1).endLine, i)
    }
  }
  return blocks.map(block => ({ ...block,
    text: lines.slice(block.startLine - 1, block.endLine).join('\n'),
    quotes: visible.slice(block.startLine, block.endLine).flatMap((line, offset) => {
      const match = /^\s*--\s*>\s?(.*)$/.exec(line)
      return match ? [{ quote: match[1], line: block.startLine + offset + 1 }] : []
    }),
    uses: visible.slice(block.startLine, block.endLine).flatMap(line => {
      const use = USES.exec(line)
      return use ? [{ project: use[1], label: use[2].trim(), ...(use[3] ? { declaration: use[3] } : {}) }] : []
    }),
  }))
}

// `-- uses: \ref{<project>:<label>} <Declaration>` inside a block: the
// author's statement that this claim rests on another project's labelled
// claim, through that declaration. An author mapping, never Lean evidence.
// The label must have a non-space character, as the record requires: a line
// the record would refuse is ignored here, not written.
const USES = /^\s*--\s*uses:\s*\\ref\{([A-Za-z0-9][A-Za-z0-9_-]*):([^{}]*[^{}\s][^{}]*)\}\s*([^\s]+)?\s*$/

// A header identifies the TeX scope. Consecutive quote lines may describe one
// proof, but a later quote introducing a new declaration starts a new reading.
export function readingsInHeader(header) {
  if (header.quotes.length < 2) return [header]
  const lines = header.text.split('\n')
  const code = maskLeanNonCode(header.text).split('\n')
  const declaration = /^(?:(?:private|protected|noncomputable|unsafe|partial|nonrec|meta)\s+)*(?:theorem|lemma|def|abbrev|example|instance|opaque|axiom|structure|class|inductive)\b/
  const starts = [0]
  let q = 0, pending = null, previousDeclaration = null
  for (let i = 0; i < lines.length; i++) {
    if (header.quotes[q]?.line === header.startLine + i) {
      pending ??= q
      q++
      continue
    }
    const command = code[i].trim().replace(/^(?:@\[[^\]]*\]\s*)+/u, '')
    if (!command) continue
    if (declaration.test(command)) {
      const indent = code[i].search(/\S/)
      if (pending !== null) {
        const quoteLine = header.quotes[pending].line - header.startLine
        // An indented quote inside a proof is not a new top-level reading.
        if (previousDeclaration === indent && lines[quoteLine].search(/\S/) === indent) starts.push(pending)
        previousDeclaration = indent
      }
    }
    pending = null
  }
  if (starts.length === 1) return [header]
  return starts.map((from, i) => {
    const until = starts[i + 1]
    const startLine = i ? header.quotes[from].line : header.startLine
    const endLine = until === undefined ? header.endLine : header.quotes[until].line - 1
    return { ...header, quotes: header.quotes.slice(from, until), startLine, endLine,
      text: lines.slice(startLine - header.startLine, endLine - header.startLine + 1).join('\n') }
  })
}

/** Preserve source offsets, including escaped percent signs. */
export function maskTexComments(content) {
  return String(content || '').split('\n').map(line => {
    for (let i = 0; i < line.length; i++) {
      if (line[i] !== '%') continue
      let slashes = 0
      for (let j = i - 1; j >= 0 && line[j] === '\\'; j--) slashes++
      if (slashes % 2 === 0) return line.slice(0, i) + ' '.repeat(line.length - i)
    }
    return line
  }).join('\n')
}

function braced(text, start) {
  if (text[start] !== '{') return null
  let depth = 1
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue }
    if (text[i] === '{') depth++
    if (text[i] === '}' && --depth === 0) return { text: text.slice(start + 1, i), end: i + 1 }
  }
  return null
}

/** Scope by source structure, not printed numbering or a whole-file search. */
export function texReadingScopes(content) {
  const text = maskTexComments(content), environments = [], stack = [], headings = [], labels = []
  for (const match of text.matchAll(/\\(begin|end)\s*\{([^{}]+)\}/g)) {
    if (match[1] === 'begin') stack.push({ name: match[2], start: match.index, bodyStart: match.index + match[0].length })
    else {
      const at = stack.findLastIndex(item => item.name === match[2])
      if (at < 0) continue
      const [env] = stack.splice(at)
      environments.push({ ...env, end: match.index + match[0].length })
    }
  }
  for (const match of text.matchAll(/\\(section|subsection|subsubsection|paragraph)\*?\s*\{/g)) {
    const body = braced(text, match.index + match[0].lastIndexOf('{'))
    if (body) headings.push({ start: match.index, end: text.length, title: body.text, rank: ['section', 'subsection', 'subsubsection', 'paragraph'].indexOf(match[1]) })
  }
  for (let i = 0; i < headings.length; i++) headings[i].end = headings.slice(i + 1).find(h => h.rank <= headings[i].rank)?.start ?? text.length
  const proofs = [...environments.filter(e => e.name === 'proof'), ...headings.filter(h => /\bproof\b/i.test(h.title))]
  for (const match of text.matchAll(/\\label\s*\{([^{}]+)\}/g)) {
    const enclosing = environments.filter(e => e.start <= match.index && e.end > match.index).sort((a, b) => (a.end - a.start) - (b.end - b.start))
    const proof = proofs.filter(p => p.start <= match.index && p.end > match.index).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0]
    const localScopes = [...enclosing.filter(e => e.name !== 'document'),
      ...headings.filter(h => h.start <= match.index && h.end > match.index)]
      .sort((a, b) => (a.end - a.start) - (b.end - b.start))
    const own = proof || localScopes[0]
    const label = match[1].trim()
    const associated = proofs.filter(p => {
      const title = p.title ?? text.slice(p.bodyStart, p.bodyStart + 500).match(/^\s*\[([^\]]*)\]/)?.[1] ?? ''
      return [...title.matchAll(/\\(?:ref|eqref|autoref|[cC]ref)\{([^{}]+)\}/g)].some(m => m[1] === label)
        || (own && !proof && !title && p.start >= own.end && /^\s*$/.test(text.slice(own.end, p.start)))
    })
    labels.push({ label, offset: match.index, line: text.slice(0, match.index).split('\n').length,
      ranges: [...new Set([own, ...associated].filter(Boolean))].map(p => ({ start: p.start, end: p.end })) })
  }
  return { text, labels }
}

const texTokens = text => [...text.matchAll(/\\[a-zA-Z]+|[a-zA-Z]+|[0-9]+|[^\s]/gu)]
  .map(match => ({ text: match[0], start: match.index, end: match.index + match[0].length }))

/** A nearby passage is an explanation of a mismatch, never an exact placement.
 * Require an unchanged three-token anchor and at least four unchanged tokens.
 * Search only the supplied scope, with bounded quote/window counts. Refuse short,
 * substantially rewritten, or equally close passages instead of inventing one.
 */
function nearbyPassages(text, ranges, quote) {
  const wanted = texTokens(quote)
  if (wanted.length < 5 || wanted.length > 256) return []
  const values = wanted.map(t => t.text), anchors = new Map()
  for (let i = 0; i < values.length - 2; i++) {
    const key = JSON.stringify(values.slice(i, i + 3))
    if (!anchors.has(key)) anchors.set(key, [])
    anchors.get(key).push(i)
  }
  let best = Infinity, considered = 0
  const found = new Map()
  for (const range of ranges) {
    const tokens = texTokens(text.slice(range.start, range.end))
    const starts = new Set()
    for (let i = 0; i < tokens.length - 2; i++) {
      const offsets = anchors.get(JSON.stringify(tokens.slice(i, i + 3).map(t => t.text))) || []
      for (const offset of offsets) for (let delta = -2; delta <= 2; delta++) {
        const start = i - offset + delta
        if (start >= 0 && start < tokens.length) starts.add(start)
        if (starts.size > 512) return []
      }
    }
    for (const start of starts) for (let length = values.length - 2; length <= values.length + 2; length++) {
      if (start + length > tokens.length) continue
      if (++considered > 2560) return []
      const window = tokens.slice(start, start + length)
      const difference = diffTokens(values, window.map(t => t.text))
      const cost = difference.deleted.length + difference.added.length
      if (!cost || cost > Math.min(8, Math.max(2, Math.floor(values.length * 0.3)))
        || difference.matches.length < Math.max(4, Math.ceil(values.length * 0.75))) continue
      if (cost > best) continue
      if (cost < best) { best = cost; found.clear() }
      const from = range.start + window[0].start, end = range.start + window.at(-1).end
      found.set(`${from}:${end}`, { start: from, end, placement: 'nearby',
        paperChanges: difference.added.map(i => ({ start: window[i].start - window[0].start, end: window[i].end - window[0].start })),
        quoteChanges: difference.deleted.map(i => ({ start: wanted[i].start, end: wanted[i].end })),
      })
    }
  }
  return [...found.values()]
}

/** All quotes must have exactly one ordered placement in the identified scope. */
export function matchReadingQuotes(content, ranges, quotes) {
  const text = maskTexComments(content)
  const positions = [], chars = []
  for (let i = 0; i < text.length; i++) {
    if (!ranges.some(r => i >= r.start && i < r.end)) continue
    const char = /\s/.test(text[i]) ? ' ' : text[i]
    if (char === ' ' && chars.at(-1) === ' ') continue
    positions.push(i); chars.push(char)
  }
  const normalized = chars.join('')
  const exactCandidates = quotes.map(({ quote }) => {
    const needle = quote.replace(/\s+/g, ' ').trim()
    const found = []
    if (needle) for (let at = normalized.indexOf(needle); at >= 0; at = normalized.indexOf(needle, at + 1)) {
      const start = positions[at], end = positions[at + needle.length - 1] + 1
      if (ranges.some(r => start >= r.start && end <= r.end)) found.push({ start, end, placement: 'exact' })
    }
    return found
  })
  const differs = exactCandidates.some(items => !items.length)
  const candidates = exactCandidates.map((items, i) => items.length ? items : nearbyPassages(text, ranges, quotes[i].quote))
  // Count at most two suffix solutions per state. Repeated quotations must not
  // enumerate exponentially many partial paths, including impossible endings.
  const memo = new Map()
  const visit = (index, after) => {
    if (index === candidates.length) return [[]]
    const key = `${index}:${after}`
    if (memo.has(key)) return memo.get(key)
    const found = []
    for (const item of candidates[index]) {
      if (item.start < after) continue
      for (const suffix of visit(index + 1, item.end)) {
        found.push([item, ...suffix])
        if (found.length === 2) break
      }
      if (found.length === 2) break
    }
    memo.set(key, found)
    return found
  }
  const solutions = quotes.length && candidates.every(items => items.length) ? visit(0, 0) : []
  const located = quotes.length > 0 && solutions.length === 1
  const matched = located && !differs
  const reason = !quotes.length ? 'This block contains commentary without quoted TeX.'
    : candidates.some(items => !items.length) ? 'A quote differs; no uniquely identifiable nearby passage was found in the identified source block.'
      : !solutions.length ? 'Quotes do not occur in the authored order.'
        : solutions.length > 1 ? 'Quotes have more than one equally close ordered placement in this source block.'
          : differs ? 'Quoted TeX differs from the uniquely identifiable nearby passage; this is not an exact match.' : null
  return { status: matched ? 'matched' : !quotes.length ? 'commentary' : differs ? 'differs' : 'unplaced', reason,
    quotes: quotes.map((quote, i) => ({ ...quote, occurrences: exactCandidates[i].length,
      ...(located ? { sourceLine: text.slice(0, solutions[0][i].start).split('\n').length, paperText: text.slice(solutions[0][i].start, solutions[0][i].end),
        placement: solutions[0][i].placement,
        ...(solutions[0][i].placement === 'nearby' ? { paperChanges: solutions[0][i].paperChanges, quoteChanges: solutions[0][i].quoteChanges } : {}),
      } : {}),
    })),
  }
}

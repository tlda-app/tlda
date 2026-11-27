// Outline parser: a .tex region -> a clause-grain markdown outline that the
// viewer renders. Structural atoms (paragraph labels, display blocks) are kept
// whole; prose runs are clause-split by clause-split.py (spaCy, verbalized
// relations). Macros are kept verbatim; KaTeX-incompatible environments/refs
// are rewritten so the markdown renders.

import { spawnSync } from 'node:child_process'
import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLAUSE_SPLIT = join(HERE, 'clause-split.py')

const viewText = (s) => s.replace(/\s+/g, ' ').trim()

// --- structural atoms ---------------------------------------------------
function findAtomicSpans(text) {
  const spans = []
  // A header is a \textbf/\textit/\emph/\paragraph that STARTS a line — whether
  // or not prose follows on the same line ("\textit{Step A1: …} By Lemma …").
  // Only the command itself is the atomic; trailing prose stays a normal clause.
  const leadRe = /^([ \t]*)(\\(?:textbf|textit|emph|paragraph|subparagraph)\{[^{}]*\})/gm
  let m
  while ((m = leadRe.exec(text))) {
    const start = m.index + m[1].length
    spans.push({ start, end: start + m[2].length, kind: 'label' })
  }
  const reBracket = /\\\[[\s\S]*?\\\]/g
  while ((m = reBracket.exec(text))) spans.push({ start: m.index, end: m.index + m[0].length, kind: 'display' })
  // Literal $$...$$ display blocks. Must be detected as one atomic, otherwise
  // the bare $$ delimiter lines get swept into adjacent prose runs and emitted
  // as stray lone $$ that break the markdown's $$-pairing on the client.
  const reDD = /\$\$[\s\S]*?\$\$/g
  while ((m = reDD.exec(text))) spans.push({ start: m.index, end: m.index + m[0].length, kind: 'display' })
  const reEnv = /\\begin\{(equation\*?|align\*?|aligned|gather\*?|multline\*?)\}[\s\S]*?\\end\{\1\}/g
  while ((m = reEnv.exec(text))) spans.push({ start: m.index, end: m.index + m[0].length, kind: 'display' })
  spans.sort((a, b) => a.start - b.start)
  const out = []
  let lastEnd = -1
  for (const s of spans) if (s.start >= lastEnd) { out.push(s); lastEnd = s.end }
  return out
}

// --- clause split of a prose run via spaCy ------------------------------
// Returns sentences, each a list of clause leaves: [[{start,end},…], …].
// The grouping is what lets the outline nest clause-under-sentence.
function clauseSplit(prose, baseOffset) {
  const dir = mkdtempSync(join(tmpdir(), 'outline-clause-'))
  const f = join(dir, 'run.txt')
  writeFileSync(f, prose)
  const res = spawnSync('python3', [CLAUSE_SPLIT, f], { encoding: 'utf8' })
  if (res.status !== 0) throw new Error('clause-split.py failed: ' + (res.stderr || res.status))
  const sents = JSON.parse(res.stdout || '[]')
  return sents.map((clauses) =>
    clauses.map(([a, b]) => ({ start: baseOffset + a, end: baseOffset + b })))
}

// Number of enumerate/itemize environments open at a character position —
// this is the nesting depth that gives the outline its structure.
function listDepthAt(text, pos) {
  let depth = 0
  const re = /\\(begin|end)\{(enumerate|itemize|description)\}/g
  let m
  while ((m = re.exec(text)) !== null) {
    if (m.index >= pos) break
    depth += m[1] === 'begin' ? 1 : -1
  }
  return Math.max(0, depth)
}

// Sectioning rank of a header: lower = higher in the hierarchy. Drives how deep
// the content beneath a header indents (content base = rank + 1).
function headerRank(raw) {
  if (/\\subsubsection/.test(raw)) return 2
  if (/\\subsection/.test(raw)) return 1
  if (/\\section/.test(raw)) return 0
  if (/\\(sub)?paragraph/.test(raw)) return 3
  const inner = raw.replace(/^\\[a-z]+\*?\{/i, '')
  if (/^\s*Part\b/i.test(inner)) return 0
  if (/^\s*(Step|Case|Claim|Lemma|Sub-?case)\b/i.test(inner)) return 1
  return 1 // generic bold/italic header acts as a sub-section
}

// The structural parse — the single source of truth for outline depth.
// Returns ORDERED, NON-OVERLAPPING leaf spans covering the structural atoms and
// clauses of `text`: `[{start, end, level, kind, body}]`. Every character is
// either inside a leaf span or inside a joiner gap between leaves — so a
// round-trip layer can reconstruct the region from (head + Σ slice + joiner).
//   - start/end : verbatim offsets into `text` (text.slice(start,end) is the token)
//   - level     : nesting depth (section→Step→sentence→clause→display + lists)
//   - kind      : 'label' | 'clause' | 'display'
//   - body      : the rendered/KaTeX-safe display string (note + .md show this)
// Empty-after-cleaning leaves are dropped (their text falls into a joiner gap).
export function structuralLeaves(text) {
  const atomics = findAtomicSpans(text)
  const leaves = []
  let cursor = 0
  let headerBase = 1   // indent level for a sentence's first clause
  let lastLevel = 0    // level of the previous leaf — displays nest one deeper

  const emitProse = (start, end) => {
    const prose = text.slice(start, end)
    if (!prose.trim()) return
    for (const clauses of clauseSplit(prose, start)) {
      clauses.forEach((cl, i) => {
        const body = cleanInline(katexSafe(viewText(text.slice(cl.start, cl.end))))
        if (!body) return
        // first clause of a sentence sits at the section base; the rest of the
        // sentence's clauses nest one level under it.
        const level = headerBase + listDepthAt(text, cl.start) + (i === 0 ? 0 : 1)
        leaves.push({ start: cl.start, end: cl.end, level, kind: 'clause', body })
        lastLevel = level
      })
    }
  }

  for (const a of atomics) {
    if (a.start > cursor) emitProse(cursor, a.start)
    const raw = text.slice(a.start, a.end)
    if (a.kind === 'label') {
      const rank = headerRank(raw)
      headerBase = rank + 1
      const inner = raw.replace(/^\\[a-z]+\*?\{/i, '').replace(/\}\s*$/, '')
      leaves.push({ start: a.start, end: a.end, level: rank, kind: 'label', body: `**${katexSafe(viewText(inner))}**` })
      lastLevel = rank
    } else { // display — nest under the introducing clause
      const inner = raw
        .replace(/^\s*\$\$/, '').replace(/\$\$\s*$/, '')
        .replace(/^\s*\\\[/, '').replace(/\\\]\s*$/, '')
        .trim()
      if (inner) {
        const level = Math.max(headerBase + listDepthAt(text, a.start), lastLevel + 1)
        leaves.push({ start: a.start, end: a.end, level, kind: 'display', body: `$$${katexSafe(inner)}$$` })
        lastLevel = level
      }
    }
    cursor = a.end
  }
  if (cursor < text.length) emitProse(cursor, text.length)
  return leaves
}

// --- render to KaTeX-safe markdown --------------------------------------
function katexSafe(s) {
  return s
    .replace(/\\begin\{equation\*?\}/g, '').replace(/\\end\{equation\*?\}/g, '')
    .replace(/\\begin\{align\*?\}/g, '\\begin{aligned}').replace(/\\end\{align\*?\}/g, '\\end{aligned}')
    .replace(/\\begin\{proof\}(\[[^\]]*\])?/g, '').replace(/\\end\{proof\}/g, '')
    .replace(/\\label\{[^}]*\}/g, '')
    .replace(/~?\\(eqref|Cref|cref|ref|autoref)\{([^}]*)\}/g, ' @$2')
}

// Clean LaTeX list/structure control out of a prose clause and turn text-mode
// formatting into markdown so it renders instead of leaking as raw `\item`/
// `\textit{…}`. Nesting is conveyed by indent (see listDepthAt), so the list
// environment + item markers themselves are dropped.
function cleanInline(s) {
  return s
    .replace(/\\(begin|end)\{(enumerate|itemize|description)\}/g, '')
    .replace(/\\item\b\s*(\[[^\]]*\])?/g, '')
    .replace(/\\textbf\{([^{}]*)\}/g, '**$1**')
    .replace(/\\(textit|emph|textsl)\{([^{}]*)\}/g, '*$2*')
    .replace(/%+\s*$/, '')
    .trim()
}

// Slice a word-precise region out of a source file given a (line,col) span.
// Positions are 1-indexed lines, 0-indexed columns. The span is collapsed to
// whole words: if an endpoint falls inside a word, it extends outward to the
// nearest word boundary so we never cut a word in half. Lines are only an
// internal coordinate — the result is the exact continuous substring from the
// first selected word to the last.
export function regionFromSpan(text, startLine, startCol, endLine, endCol) {
  const { start, end } = regionOffsetsFromSpan(text, startLine, startCol, endLine, endCol)
  return text.slice(start, end)
}

// --- chosen depth inside a display ----------------------------------------
// `structuralLeaves` stops at a display: an equation or align block is one
// leaf. A person who wants to change one equality, or only its right-hand
// side, needs the parts below that, as exact offsets into the same text so an
// edit can replace one part and leave every other byte where it was.
//
// displayParts(text, start, end) -> null | {
//   start, end, env, bodyStart, bodyEnd,
//   rows: [{ start, end, lhs:{start,end}, relation:{start,end,text}|null,
//            rhs:{start,end}|null, label:{start,end,key}|null, attach }]
// }
// Offsets index `text`. A row is the body split at top-level `\\`; its
// relation is the first top-level relation (`=`, `\le`, `:=`, ...), with an
// alignment `&` directly before it counted as part of the left side's end.
// `label` is the row's own `\label{…}`; when a row has none, `attach` is the
// offset where one would go (after the row's last content, before trailing
// whitespace and comments). Braces, nested environments, `\text{…}` and
// comments are skipped, so a relation inside them is not a split point.
const RELATIONS = ['\\coloneqq', '\\lesssim', '\\gtrsim', '\\approx', '\\equiv', '\\simeq', '\\leq', '\\geq', '\\neq', '\\sim', '\\le', '\\ge', '\\ne', ':=', '=', '<', '>']
const TRAILING_TAGS = /^(?:\\nonumber|\\notag)\b/

function displayEnvelope(text, start, end) {
  const raw = text.slice(start, end)
  let m = raw.match(/^\\begin\{(equation\*?|align\*?|aligned|gather\*?|multline\*?)\}/)
  if (m) {
    const close = `\\end{${m[1]}}`
    if (!raw.endsWith(close)) return null
    return { env: m[1], bodyStart: start + m[0].length, bodyEnd: end - close.length }
  }
  if (raw.startsWith('\\[') && raw.endsWith('\\]')) return { env: '\\[', bodyStart: start + 2, bodyEnd: end - 2 }
  if (raw.startsWith('$$') && raw.endsWith('$$') && raw.length >= 4) return { env: '$$', bodyStart: start + 2, bodyEnd: end - 2 }
  return null
}

// Walk text[from,to) at top level (brace depth 0, outside nested
// environments and comments), calling visit(i) at each such position.
// visit may return a number of characters to skip.
function walkTopLevel(text, from, to, visit) {
  let depth = 0
  let env = 0
  for (let i = from; i < to; i++) {
    const c = text[i]
    if (c === '%' && text[i - 1] !== '\\') { while (i < to && text[i] !== '\n') i++; continue }
    if (c === '\\') {
      const m = /^\\(begin|end)\{[^}]*\}/.exec(text.slice(i, Math.min(to, i + 80)))
      if (m) { env += m[1] === 'begin' ? 1 : -1; i += m[0].length - 1; continue }
      if (depth === 0 && env === 0) {
        const skip = visit(i)
        if (skip) { i += skip - 1; continue }
      }
      i++ // a control symbol: never treat its second character as structure
      continue
    }
    if (c === '{') { depth++; continue }
    if (c === '}') { depth = Math.max(0, depth - 1); continue }
    if (depth === 0 && env === 0) {
      const skip = visit(i)
      if (skip) i += skip - 1
    }
  }
}

function trimSpan(text, s, e) {
  while (s < e && /\s/.test(text[s])) s++
  while (e > s && /\s/.test(text[e - 1])) e--
  return { start: s, end: e }
}

export function displayParts(text, start, end) {
  const envl = displayEnvelope(text, start, end)
  if (!envl) return null
  const { env, bodyStart, bodyEnd } = envl
  // Row boundaries: top-level `\\` (with an optional `*` and `[length]`).
  const cuts = []
  walkTopLevel(text, bodyStart, bodyEnd, (i) => {
    if (text.startsWith('\\\\', i)) {
      let j = i + 2
      if (text[j] === '*') j++
      const opt = /^\s*\[[^\]]*\]/.exec(text.slice(j, bodyEnd))
      if (opt) j += opt[0].length
      cuts.push({ at: i, after: j })
      return j - i
    }
    return 0
  })
  const rowRanges = []
  let s = bodyStart
  for (const c of cuts) { rowRanges.push([s, c.at]); s = c.after }
  rowRanges.push([s, bodyEnd])

  const rows = []
  for (const [rs, re] of rowRanges) {
    const span = trimSpan(text, rs, re)
    if (span.start >= span.end) continue
    // The row's content end: before trailing comments, \label, \nonumber/\notag.
    let label = null
    const tags = []
    walkTopLevel(text, span.start, span.end, (i) => {
      const lm = /^\\label\{([^{}]*)\}/.exec(text.slice(i, span.end))
      if (lm) { label = { start: i, end: i + lm[0].length, key: lm[1] }; return lm[0].length }
      const tm = TRAILING_TAGS.exec(text.slice(i, span.end))
      if (tm) { tags.push({ start: i, end: i + tm[0].length }); return tm[0].length }
      return 0
    })
    let contentEnd = span.end
    // Pull the content end back past trailing label/tags/comments/whitespace.
    for (let moved = true; moved;) {
      moved = false
      const t = trimSpan(text, span.start, contentEnd)
      contentEnd = t.end
      for (const x of [label, ...tags]) {
        if (x && x.end === contentEnd) { contentEnd = x.start; moved = true }
      }
      // A trailing comment line inside the row.
      const lineStart = text.lastIndexOf('\n', contentEnd - 1) + 1
      const pct = text.slice(lineStart, contentEnd).search(/(?<!\\)%/)
      if (pct >= 0 && lineStart + pct >= span.start) { contentEnd = lineStart + pct; moved = true }
    }
    const content = trimSpan(text, span.start, contentEnd)
    let relation = null
    walkTopLevel(text, content.start, content.end, (i) => {
      if (relation) return 0
      for (const r of RELATIONS) {
        if (!text.startsWith(r, i)) continue
        // `\le` must not match the start of `\left`; a letter after a command is a different command.
        if (r[0] === '\\' && /[A-Za-z]/.test(text[i + r.length] || '')) continue
        // `<`/`>`/`=` inside `<=`-style or `:=` is handled by the ordering above.
        relation = { start: i, end: i + r.length, text: r }
        return r.length
      }
      return 0
    })
    let lhs, rhs = null
    if (relation) {
      let lhsEnd = relation.start
      while (lhsEnd > content.start && /\s/.test(text[lhsEnd - 1])) lhsEnd--
      if (text[lhsEnd - 1] === '&') lhsEnd--
      lhs = trimSpan(text, content.start, lhsEnd)
      rhs = trimSpan(text, relation.end, content.end)
    } else {
      lhs = content
    }
    rows.push({
      start: span.start, end: span.end, lhs, relation, rhs, label,
      attach: label ? null : content.end,
    })
  }
  return { start, end, env, bodyStart, bodyEnd, rows }
}

// The exact (start,end) of the region regionFromSpan returns, so a caller
// can map region offsets back to file offsets.
export function regionOffsetsFromSpan(text, startLine, startCol, endLine, endCol) {
  const lines = text.split('\n')
  const offsetOf = (ln, col) => {
    let off = 0
    for (let i = 0; i < ln - 1 && i < lines.length; i++) off += lines[i].length + 1
    return off + col
  }
  let s = offsetOf(startLine, startCol)
  let e = offsetOf(endLine, endCol)
  if (e < s) { const t = s; s = e; e = t }
  s = Math.max(0, Math.min(s, text.length))
  e = Math.max(0, Math.min(e, text.length))
  const isWord = (c) => c != null && /\w/.test(c)
  while (s > 0 && isWord(text[s - 1]) && isWord(text[s])) s--
  while (e < text.length && isWord(text[e - 1]) && isWord(text[e])) e++
  // Offsets are UTF-16 code units. A boundary between the two halves of a
  // surrogate pair (an astral character such as 𝔼) would split the character
  // and encode as U+FFFD; widen it to the whole character.
  if (splitsSurrogatePair(text, s)) s--
  if (splitsSurrogatePair(text, e)) e++
  return { start: s, end: e }
}

// True when `offset` falls between a high and a low surrogate in `text`.
export function splitsSurrogatePair(text, offset) {
  if (offset <= 0 || offset >= text.length) return false
  const hi = text.charCodeAt(offset - 1)
  const lo = text.charCodeAt(offset)
  return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff
}

export function outlineForRegion(text) {
  // The clean human/.md render: indent by level, show the rendered body.
  return structuralLeaves(text)
    .map((lf) => `${'  '.repeat(lf.level)}- ${lf.body}`)
    .join('\n') + '\n'
}

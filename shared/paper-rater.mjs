// Paper rater: the LaTeX analog of the slide rater's mechanical checks.
//
// Pure module. It takes source text (and, optionally, a build log) and returns
// typed units and findings; reading files, git revisions, exception files and
// lock files is the CLI's job (bin/paper-rater.mjs).
//
// Four parts:
//   1. splitUnits(): splits a .tex file into typed units — statement, assumption,
//      definition, remark, proof, proof-step, display, section-opening, prose.
//   2. RULES: forbidden and discouraged checks, each scoped to unit types and
//      each traced to a correction recorded in its `source` field.
//   3. rateDocument(): runs the rules, applies recorded exceptions, limits
//      findings to units that changed since a previous revision, and flags
//      changes to locked text.
//   4. parseBuildLog(): undefined references and overfull boxes from a LaTeX log.

import { createHash } from 'node:crypto'

export const UNIT_TYPES = Object.freeze([
  'statement', 'assumption', 'definition', 'remark', 'proof', 'proof-step',
  'display', 'section-opening', 'prose',
])

const ENV_TYPES = {
  theorem: 'statement', thm: 'statement', proposition: 'statement', prop: 'statement',
  lemma: 'statement', lem: 'statement', corollary: 'statement', cor: 'statement',
  claim: 'statement', conjecture: 'statement',
  assumption: 'assumption', assum: 'assumption', condition: 'assumption', hypothesis: 'assumption',
  definition: 'definition', defn: 'definition', def: 'definition',
  remark: 'remark', rem: 'remark',
  proof: 'proof',
}
const DISPLAY_ENVS = new Set(['equation', 'align', 'gather', 'multline', 'eqnarray', 'flalign', 'alignat', 'displaymath'])
const HEADING = /^\s*\\(chapter|section|subsection|subsubsection)\*?\s*(?:\[[^\]]*\])?\s*\{/
const PARAGRAPH = /^\s*\\paragraph\*?\s*\{/
const PROOF_STEP = /\\(?:textbf|emph|textit|paragraph)\s*\{\s*Step\b|^\s*\\item\b/

// ---------------------------------------------------------------------------
// Low-level TeX helpers

function stripComment(line) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '%' && (i === 0 || line[i - 1] !== '\\')) return line.slice(0, i)
  }
  return line
}

// Index just past the brace group that opens at `open` (text[open] === '{').
function braceEnd(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') { i++; continue }
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) return i + 1 }
  }
  return text.length
}

function braceArg(text, from) {
  const open = text.indexOf('{', from)
  if (open < 0) return null
  const end = braceEnd(text, open)
  return text.slice(open + 1, end - 1)
}

function hash(text) {
  return createHash('sha256').update(text.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16)
}

function slug(text) {
  return String(text || '').toLowerCase().replace(/\\[a-z]+/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)
}

/**
 * Math regions of a text as [start, end) offsets, outermost only:
 * $...$, $$...$$, \(...\), \[...\], and display environments. A display
 * environment closed with no opening in the text (a unit that starts inside a
 * display) is math from the end of the previous region, or the start of the
 * text, through its \end.
 */
export function mathRegions(text) {
  const regions = []
  let i = 0
  const envOpen = /\\begin\{(equation|align|gather|multline|eqnarray|flalign|alignat|displaymath|aligned|split|array)(\*?)\}/y
  const envClose = /\\end\{(?:equation|align|gather|multline|eqnarray|flalign|alignat|displaymath|aligned|split|array)\*?\}/y
  while (i < text.length) {
    const c = text[i]
    if (c === '\\') {
      const nx = text[i + 1]
      if (nx === '(' || nx === '[') {
        const close = nx === '(' ? '\\)' : '\\]'
        const end = text.indexOf(close, i + 2)
        const stop = end < 0 ? text.length : end + 2
        regions.push([i, stop]); i = stop; continue
      }
      envOpen.lastIndex = i
      const m = envOpen.exec(text)
      if (m) {
        const closeTag = `\\end{${m[1]}${m[2]}}`
        const end = text.indexOf(closeTag, i + m[0].length)
        const stop = end < 0 ? text.length : end + closeTag.length
        regions.push([i, stop]); i = stop; continue
      }
      envClose.lastIndex = i
      const c2 = envClose.exec(text)
      if (c2) {
        const from = regions.length ? regions[regions.length - 1][1] : 0
        const stop = i + c2[0].length
        regions.push([from, stop]); i = stop; continue
      }
      i += 2; continue
    }
    if (c === '$') {
      const dbl = text[i + 1] === '$'
      const delim = dbl ? '$$' : '$'
      let j = i + delim.length
      while (j < text.length) {
        if (text[j] === '\\') { j += 2; continue }
        if (text.startsWith(delim, j)) break
        j++
      }
      const stop = Math.min(text.length, j + delim.length)
      regions.push([i, stop]); i = stop; continue
    }
    i++
  }
  return regions
}

// Replace math with a filler character (newlines kept) so prose patterns can be
// matched with offsets that still index the original text.
export function maskMath(text, filler = '⁣') {
  const chars = text.split('')
  for (const [a, b] of mathRegions(text)) {
    for (let k = a; k < b; k++) if (chars[k] !== '\n') chars[k] = filler
  }
  return chars.join('')
}

function mathSegments(text) {
  return mathRegions(text).map(([start, end]) => ({ start, end, body: text.slice(start, end) }))
}

// ---------------------------------------------------------------------------
// 1. Unit splitter

/**
 * Split a .tex source into typed units.
 * @param {string} tex
 * @param {{file?: string, lineOffset?: number}} [opts]
 * @returns {Array<object>} units in source order; proof-step and display units
 *   that sit inside another unit carry `parent`.
 */
export function splitUnits(tex, opts = {}) {
  const file = opts.file || 'main.tex'
  const lineOffset = opts.lineOffset || 0
  const lines = String(tex).split('\n').map(stripComment)
  const units = []
  const ordinals = new Map()
  let section = { title: '', label: '', key: 'top', level: 'top' }
  let openingActive = false
  let block = null // current prose block: {startLine, lines[], type}

  const nextId = (type, label) => {
    if (label) return `${file}#${label}`
    const k = `${section.key}/${type}`
    const n = (ordinals.get(k) || 0) + 1
    ordinals.set(k, n)
    return `${file}#${section.key}/${type}-${n}`
  }
  const push = (u) => {
    const text = u.text
    const label = u.label || (text.match(/\\label\{([^}]*)\}/) || [])[1] || ''
    const unit = {
      id: '', file, type: u.type, env: u.env || '', label, title: u.title || '',
      section: section.title, sectionKey: section.key,
      startLine: u.startLine + lineOffset, endLine: u.endLine + lineOffset,
      text, hash: hash(text), parent: u.parent || null,
    }
    unit.id = nextId(unit.type, u.type === 'proof-step' || u.type === 'display' ? '' : label)
    units.push(unit)
    return unit
  }
  const flush = () => {
    if (!block) return
    const text = block.lines.join('\n')
    if (text.trim()) {
      const type = openingActive ? 'section-opening' : 'prose'
      const para = push({ type, text, startLine: block.startLine, endLine: block.startLine + block.lines.length - 1 })
      emitDisplays(para)
    }
    block = null
  }
  const emitDisplays = (parentUnit) => {
    for (const seg of mathSegments(parentUnit.text)) {
      if (!/^(\\\[|\$\$|\\begin)/.test(seg.body)) continue
      const before = parentUnit.text.slice(0, seg.start).split('\n').length - 1
      const span = seg.body.split('\n').length - 1
      push({
        type: 'display', text: seg.body, parent: parentUnit.id,
        startLine: parentUnit.startLine - lineOffset + before,
        endLine: parentUnit.startLine - lineOffset + before + span,
      })
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const lineNo = i + 1
    if (HEADING.test(line)) {
      flush()
      const title = braceArg(line, line.search(/\{/)) || ''
      const label = (line.match(/\\label\{([^}]*)\}/) || (lines[i + 1] || '').match(/^\s*\\label\{([^}]*)\}/) || [])[1] || ''
      section = { title, label, key: label || slug(title) || `sec-${lineNo}` }
      openingActive = true
      continue
    }
    const begin = line.match(/^\s*\\begin\{([A-Za-z]+)(\*?)\}/)
    const envName = begin && begin[1]
    const typed = envName && ENV_TYPES[envName]
    if (typed || (envName && DISPLAY_ENVS.has(envName) && !block)) {
      flush()
      const closeTag = `\\end{${envName}${begin[2]}}`
      let depth = 0
      let j = i
      for (; j < lines.length; j++) {
        const opens = lines[j].split(`\\begin{${envName}${begin[2]}}`).length - 1
        const closes = lines[j].split(closeTag).length - 1
        depth += opens - closes
        if (depth <= 0) break
      }
      const end = Math.min(j, lines.length - 1)
      const text = lines.slice(i, end + 1).join('\n')
      const title = (line.match(/\\begin\{[A-Za-z]+\*?\}\s*\[([^\]]*)\]/) || [])[1] || ''
      const unit = push({ type: typed || 'display', env: envName, title, text, startLine: lineNo, endLine: end + 1 })
      if (typed === 'proof') emitProofSteps(unit, lines.slice(i, end + 1), lineNo)
      else if (typed) emitDisplays(unit)
      if (typed) openingActive = false
      i = end
      continue
    }
    if (!line.trim()) { flush(); continue }
    if (PARAGRAPH.test(line)) flush()
    if (!block) block = { startLine: lineNo, lines: [] }
    block.lines.push(line)
  }
  flush()
  return units

  function emitProofSteps(proofUnit, proofLines, firstLine) {
    const starts = []
    proofLines.forEach((l, k) => { if (k > 0 && PROOF_STEP.test(l)) starts.push(k) })
    for (let s = 0; s < starts.length; s++) {
      const a = starts[s]
      const b = (s + 1 < starts.length ? starts[s + 1] : proofLines.length - 1) - 1
      const text = proofLines.slice(a, b + 1).join('\n')
      if (!text.trim()) continue
      push({ type: 'proof-step', text, parent: proofUnit.id, startLine: firstLine + a, endLine: firstLine + b })
    }
  }
}

// ---------------------------------------------------------------------------
// Symbol helpers (for the definition and subscript checks)

const GREEK = new Set(('alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi '
  + 'pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega '
  + 'Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega').split(' '))
const DECORATIONS = new Set(['hat', 'widehat', 'bar', 'overline', 'tilde', 'widetilde', 'check', 'breve', 'dot', 'ddot', 'vec'])
const RELATION = /(?:[=<>]|\\(?:le|ge|leq|geq|to|in|sim|ne|neq|approx|asymp|gg|ll|lesssim|gtrsim|preceq|succeq|subset|subseteq|supset|coloneqq|rightharpoonup|rightsquigarrow|independent|perp|equiv|propto)(?![A-Za-z]))/
const DROP_ARG_COMMANDS = /\\(?:text|textup|textrm|textit|textbf|mathrm|operatorname|mbox|label|ref|eqref|cref|Cref|autoref|cite[pt]?|qquad|quad|mathit)\*?\s*/g
const INDEX_LETTERS = new Set(['i', 'j', 'k', 't', 'n'])

function dropBraceCommands(body) {
  let out = ''
  let i = 0
  DROP_ARG_COMMANDS.lastIndex = 0
  for (const m of body.matchAll(DROP_ARG_COMMANDS)) {
    if (m.index < i) continue
    out += body.slice(i, m.index)
    let k = m.index + m[0].length
    if (body[k] === '{') k = braceEnd(body, k)
    out += ' '
    i = k
  }
  return out + body.slice(i)
}

function dropScripts(body) {
  let out = ''
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if ((c === '_' || c === '^') && body[i - 1] !== '\\') {
      let k = i + 1
      while (body[k] === ' ') k++
      if (body[k] === '{') { i = braceEnd(body, k) - 1 }
      else if (body[k] === '\\') { const m = body.slice(k).match(/^\\[A-Za-z]+/); i = k + (m ? m[0].length : 1) - 1 }
      else i = k
      out += ' '
      continue
    }
    out += c
  }
  return out
}

/** Base symbols (Greek commands and single Latin letters, with decorations) in a math body. */
export function mathSymbols(body) {
  let s = body.replace(/^\$\$?|\$\$?$|^\\[[(]|\\[\])]$/g, ' ')
  s = s.replace(/\\(?:begin|end)\{[^}]*\}/g, ' ')
  s = dropBraceCommands(s)
  s = dropScripts(s)
  const out = new Set()
  const re = /\\([A-Za-z]+)\s*(\{\s*\\?([A-Za-z]+)\s*\}|\\([A-Za-z]+)|([A-Za-z]))?|([A-Za-z])/g
  for (const m of s.matchAll(re)) {
    if (m[6]) { if (!INDEX_LETTERS.has(m[6])) out.add(m[6]); continue }
    const cmd = m[1]
    if (DECORATIONS.has(cmd)) {
      const inner = m[3] || m[4] || m[5]
      if (!inner) continue
      if (GREEK.has(inner) || /^[A-Za-z]$/.test(inner)) out.add(`\\${cmd}${GREEK.has(inner) ? '\\' : ' '}${inner}`)
      continue
    }
    if (GREEK.has(cmd)) out.add(`\\${cmd}`)
    // a bare letter right after a command is its argument or the next token;
    // either way it is a symbol unless it is an index letter
    if (m[5] && !INDEX_LETTERS.has(m[5])) out.add(m[5])
  }
  return out
}

// Subscripted occurrences: base and the first comma-separated element of its subscript.
function subscripted(body) {
  const out = []
  const re = /(\\[A-Za-z]+|(?<![\\A-Za-z])[A-Za-z])\s*(?:\^\s*(?:\{[^{}]*\}|\\?[A-Za-z0-9]+)\s*)?_\s*(\{|\\?[A-Za-z0-9])/g
  for (const m of body.matchAll(re)) {
    const base = m[1]
    if (base.startsWith('\\') && !GREEK.has(base.slice(1))) continue
    let sub
    if (m[2] === '{') {
      const open = m.index + m[0].length - 1
      sub = body.slice(open + 1, braceEnd(body, open) - 1)
    } else sub = m[2]
    const first = sub.split(',')[0].trim()
    out.push({ base, sub, first, index: m.index })
  }
  return out
}

function escapeRe(s) { return s.replace(/[\\{}[\]().*+?^$|]/g, '\\$&') }

/**
 * Definitions of the form `SYM = OP EXPR` where OP is a population or an
 * empirical operator (the paper's macros: \P and \Pn by default). EXPR runs to
 * the end of the formula, a top-level comma, or \qand/\quad.
 */
function collectDefinitions(units, options) {
  const ops = (list) => list.map(escapeRe).join('|')
  const empiricalOps = options.empiricalOperators || ['\\Pn', '\\mathbb{P}_n', '\\mathbb P_n']
  const populationOps = options.populationOperators || ['\\P', '\\mathbb{P}', '\\mathbb P']
  const lhs = '((?:\\\\(?:hat|widehat|bar|tilde|check)\\s*\\{?\\s*)?(?:\\\\[A-Za-z]+|[A-Za-z])\\s*\\}?(?:\\s*(?:_|\\^)\\s*(?:\\{[^{}]*\\}|\\\\[A-Za-z]+|[A-Za-z0-9]))*)'
  const mk = (opList) => new RegExp(`${lhs}\\s*(?::=|\\\\coloneqq|=)\\s*(?:${ops(opList)})(?![A-Za-z_])`, 'g')
  const out = { empirical: [], population: [] }
  for (const unit of units) {
    if (unit.parent) continue
    for (const seg of mathSegments(unit.text)) {
      for (const [kind, re] of [['empirical', mk(empiricalOps)], ['population', mk(populationOps)]]) {
        for (const m of seg.body.matchAll(re)) {
          const symbol = m[1].replace(/\s+/g, '')
          const base = symbol.replace(/^\\(?:hat|widehat|bar|tilde|check)\{?/, '').match(/^\\?[A-Za-z]+/)[0]
          if (base.startsWith('\\') && !GREEK.has(base.slice(1))) continue
          const prev = seg.body[m.index - 1]
          if (prev && /[A-Za-z)\]}]/.test(prev)) continue // inside a larger left-hand side
          let k = m.index + m[0].length
          let depth = 0
          let expr = ''
          for (; k < seg.body.length; k++) {
            const c = seg.body[k]
            if (c === '{' || c === '(' || c === '[') depth++
            if (c === '}' || c === ')' || c === ']') { if (depth === 0) break; depth-- }
            if (depth === 0 && (c === ',' || c === '$' || c === ';' || seg.body.startsWith('\\qand', k) || seg.body.startsWith('\\quad', k) || seg.body.startsWith('\\\\', k) || seg.body.startsWith('\\]', k))) break
            expr += c
          }
          out[kind].push({
            unit: unit.id, symbol, kind, hatted: /^\\(?:hat|widehat)/.test(symbol),
            expr: expr.replace(/\s+/g, '').replace(/\.$/, ''),
            start: seg.start + m.index, end: seg.start + k,
          })
        }
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// 2. Rules

const REF_NAMES = '(?:Theorems?|Lemmas?|Corollar(?:y|ies)|Propositions?|Assumptions?|Sections?|Subsections?|Appendi(?:x|ces)|Equations?|Eqs?\\.|Remarks?|Definitions?|Figures?|Fig\\.|Tables?|Steps?|Parts?|Conditions?|Examples?|Chapters?|Displays?)'
const REF_TOKEN = new RegExp(`(?:${REF_NAMES}\\s*~?\\s*)?\\\\(?:eq|c|C|auto|page)?ref\\s*\\{[^}]*\\}(?:\\s*~?\\(?[a-z]{1,4}\\))?|\\\\cite[pt]?\\*?(?:\\[[^\\]]*\\])*\\{[^}]*\\}`, 'g')

function parentheticals(masked) {
  // top-level (...) groups in prose, with their depth profile
  const groups = []
  const stack = []
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === '\\') { i++; continue }
    if (c === '(') stack.push({ start: i, maxDepth: stack.length + 1 })
    else if (c === ')' && stack.length) {
      const g = stack.pop()
      if (stack.length) stack[stack.length - 1].maxDepth = Math.max(stack[stack.length - 1].maxDepth, g.maxDepth)
      else groups.push({ start: g.start, end: i + 1, maxDepth: g.maxDepth })
    }
  }
  return groups
}

function lineOf(unit, offset) {
  return unit.startLine + (unit.text.slice(0, offset).match(/\n/g) || []).length
}

function quoteAt(unit, start, end, pad = 40) {
  const a = Math.max(0, start - pad)
  const b = Math.min(unit.text.length, end + pad)
  return unit.text.slice(a, b).replace(/\s+/g, ' ').trim()
}

function hit(unit, start, end, message, extra = {}) {
  return { line: lineOf(unit, start), quote: quoteAt(unit, start, end), match: unit.text.slice(start, end).replace(/\s+/g, ' '), message, ...extra }
}

function regexHits(unit, masked, patterns, message) {
  const out = []
  for (const re of patterns) {
    for (const m of masked.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'))) {
      out.push(hit(unit, m.index, m.index + m[0].length, message))
    }
  }
  return out
}

// Words a parenthetical reference may hold besides the reference itself.
const REFERENCE_WORDS = new Set(('assumption section lemma corollary proposition theorem remark equation definition '
  + 'condition example figure table step chapter part item appendix see below above eg cf and or of the in supplementary').split(' '))
const PLURAL_REFERENCE_WORDS = new Map([['corollaries', 'corollary'], ['appendices', 'appendix']])

function isReferenceWord(word) {
  const w = word.toLowerCase()
  if (REFERENCE_WORDS.has(w) || PLURAL_REFERENCE_WORDS.has(w)) return true
  return w.endsWith('s') && REFERENCE_WORDS.has(w.slice(0, -1)) && w.length > 4
}

// "e.g.", also with its letters split by a TeX space (e.\ g., e.\,g., e.~g.)
// and in italics ({\it e.g.,}, \emph{e.g.}).
const EG = /(?:\\(?:emph|textit|textsl)\s*\{|\{\s*\\(?:it|em|sl|itshape)\b\s*)?\be\.(?:\s|~|\\[ ,;:!]|\\thinspace\b)*g\.?/gi

// Words of a (math-masked) span that are not reference words, after removing
// \ref tokens, item labels like (a) or (iii), and e.g./cf.
function nonReferenceWords(span) {
  REF_TOKEN.lastIndex = 0
  const rest = span.replace(REF_TOKEN, ' ')
    .replace(/\(\s*(?:[a-z]|[ivx]{1,4})\s*\)/g, ' ')
    .replace(EG, ' ')
    .replace(/\bcf\./gi, ' ')
  return (rest.match(/[A-Za-z]+/g) || []).filter(w => !isReferenceWord(w))
}

// A reference parenthetical opens with \\ref, \\eqref, \\cref or \\autoref, or
// with a reference word directly followed by one of those (Lemma~\\ref{a}). An
// aside that opens otherwise, or a \\cite parenthetical, is not one.
const REFERENCE_OPENING = /^\s*(?:(?:Assumptions?|Lemmas?|Sections?|Corollar(?:y|ies)|Propositions?|Theorems?|Remarks?|Equations?|Definitions?|Conditions?|Examples?|Figures?|Tables?|Steps?|Chapters?|Parts?|Items?|Appendi(?:x|ces))\s*~?\s*)?\\(?:eq|c|C|auto)?ref\s*\{/
// A reference qualified only by inline math: (\\ref{a} with $\\eta=1$).
const MATH_QUALIFIER = /^\s*(?:with|at)\s+⁣+\s*$/
const R2_REASON = 'a parenthetical reference is a lightweight pointer, so keep it reference-only; move the explanation into the sentence.'

const SUMMARY_LEAD_IN_WORDS = 8

function proseWords(text) {
  const masked = maskMath(text, ' ')
  const plain = masked.replace(/\\(?:label|ref|eqref|cref|Cref|cite[pt]?)\*?\s*\{[^}]*\}/g, ' ').replace(/\\[A-Za-z]+\*?/g, ' ')
  return plain.match(/[A-Za-z]+/g) || []
}

const LEMMA_ENVS = new Set(['lemma', 'lem'])

// Comma-led glosses only: a restrictive "for which" with no comma is part of
// a condition and does not fire.
const GLOSS_PATTERNS = [
  /,\s*for which\b/i,
  /,\s*which\b/i,
  /\b[Ii]t asks\b/,
  /\basks that\b/,
  /\bdefined above\b/i,
  /\bintroduced (?:in|above)\b/i,
]
// A sentence that summarizes or states a headline consequence: it opens with
// one of these after a sentence end, a line start or an \item.
const SUMMARY_SENTENCE = /(?:^|[.!?]\s+|\n\s*|\\item\s+)(?:In particular|Consequently|As a consequence|In summary|In short|Hence|Thus|Therefore|Overall|Under the conditions of (?:both|all|each|these|the two) parts?)\b/
const GLOSS_MESSAGE = 'gloss or summary inside a statement; the statement says "if this, then that", so take these words out of the statement and put them in a sentence or two of ordinary prose right after it'

const PROSE_TYPES = ['statement', 'assumption', 'definition', 'remark', 'proof', 'section-opening', 'prose']

/**
 * Each rule: id, severity ('forbidden' | 'discouraged'), the unit types it reads,
 * a one-line description, the correction it is traced to, and check(unit, ctx).
 */
export const RULES = [
  {
    id: 'gloss-in-statement',
    severity: 'forbidden',
    types: ['statement'],
    description: 'A theorem, lemma, proposition or corollary carries a gloss, summary or headline-consequence sentence: ", which", ", for which", "it asks", "asks that", "defined above", "introduced in/above", or a sentence opening "In particular", "Consequently", "Hence", "Thus", "In summary" or "Under the conditions of both parts".',
    source: 'chat#10667966, chat#10667971, chat#10667988',
    check(unit, { masked }) {
      return regexHits(unit, masked, [...GLOSS_PATTERNS, SUMMARY_SENTENCE], GLOSS_MESSAGE)
    },
  },
  {
    id: 'parenthetical-more-than-ref',
    severity: 'forbidden',
    types: PROSE_TYPES,
    description: 'A reference parenthetical, one that opens with \\ref, \\eqref, \\cref or \\autoref, or with a reference word (Lemma, Section, Example, ...) directly followed by one of those, holds words other than reference words, beyond a qualifier of "with" or "at" and inline math. An aside that opens otherwise, and a \\cite parenthetical, is not a reference parenthetical.',
    source: 'chat#10669010',
    check(unit, { masked }) {
      const out = []
      for (const g of parentheticals(masked)) {
        const inner = masked.slice(g.start + 1, g.end - 1)
        if (!REFERENCE_OPENING.test(inner)) continue
        const extra = nonReferenceWords(inner)
        if (!extra.length) continue
        REF_TOKEN.lastIndex = 0
        if (MATH_QUALIFIER.test(inner.replace(REF_TOKEN, ' '))) continue
        out.push(hit(unit, g.start, g.end, `parenthetical reference holds more than the reference (${extra.join(' ')}): ${R2_REASON}`))
      }
      return out
    },
  },
  {
    id: 'nested-parenthetical',
    severity: 'forbidden',
    types: PROSE_TYPES,
    description: 'A parenthetical aside of 3 or more non-reference words that contains another parenthetical. Pure reference lists are not asides.',
    source: 'chat#10671288, chat#10671290',
    check(unit, { masked }) {
      return parentheticals(masked)
        .filter(g => g.maxDepth >= 2 && nonReferenceWords(masked.slice(g.start + 1, g.end - 1)).length >= 3)
        .map(g => hit(unit, g.start, g.end, 'nested parenthetical; split it into sentences'))
    },
  },
  {
    id: 'defined-above',
    severity: 'forbidden',
    types: ['statement', 'section-opening'],
    description: '"defined above" or "Section~\\ref{...} introduced" inside a lemma or in a section opening.',
    source: 'chat#10668493, chat#10668496',
    check(unit, { masked }) {
      if (unit.type === 'statement' && !LEMMA_ENVS.has(unit.env)) return []
      return regexHits(unit, masked, [
        /\bdefined above\b/i,
        /\bSections?\s*~?\s*\\(?:c|C|auto)?ref\s*\{[^}]*\}\s+introduced\b/,
      ], 'lemma or opening points elsewhere for its definitions; carry them here')
    },
  },
  {
    id: 'then-in-assumption',
    severity: 'discouraged',
    types: ['assumption'],
    description: '"Then" inside an assumption environment; an assumption states conditions, not conclusions.',
    source: 'chat#10668681, chat#10668687',
    check(unit, { masked }) {
      return regexHits(unit, masked, [/(?:^|[.!?:]\s+|\n\s*|\\item\s+)Then\b/], '"Then" inside an assumption reads as a conclusion')
    },
  },
  {
    id: 'described-subset-of-assumption',
    severity: 'forbidden',
    types: ['statement', 'assumption'],
    description: 'A hypothesis cites a described subset of an assumption ("the ... conditions/parts/clauses of Assumption~\\ref").',
    source: 'chat#10667229, chat#10670988',
    check(unit, { masked }) {
      return regexHits(unit, masked, [
        /\bthe\s+(?:[\w⁣-]+(?:\s+|~))+?(?:conditions|clauses|parts)\s+of\s+Assumptions?\s*~?\s*\\(?:c|C|auto)?ref\b/i,
      ], 'cites a described subset of an assumption; state the conditions or cite the assumption')
        .filter(h => !/^the\s+(?:conditions|clauses|parts)\s/i.test(h.match))
    },
  },
  {
    id: 'summary-under-lead-in',
    severity: 'forbidden',
    types: ['section-opening', 'prose'],
    description: 'A \\paragraph{Summary} preceded by more than 8 words of prose in the same section; the opening is the summary.',
    source: 'chat#10668327',
    check(unit, { sectionBefore }) {
      if (!/^\s*\\paragraph\*?\s*\{\s*Summary/.test(unit.text)) return []
      const leadIn = sectionBefore.filter(u => !u.parent && (u.type === 'section-opening' || u.type === 'prose'))
      const words = leadIn.reduce((n, u) => n + proseWords(u.text).length, 0)
      if (words <= SUMMARY_LEAD_IN_WORDS) return []
      return [hit(unit, 0, unit.text.indexOf('}') + 1, `${words} words of prose precede the Summary heading in this section (from line ${leadIn[0].startLine}); the opening is the summary, so cut the lead-in or fold it into the summary`)]
    },
  },
  {
    id: 'undefined-symbol-in-statement',
    severity: 'discouraged',
    types: ['statement'],
    description: 'A symbol used in a statement with no definition in the statement or earlier in the section.',
    source: 'chat#10669440, chat#10669465',
    check(unit, { sectionBefore, options }) {
      const defined = new Set(options.knownSymbols || [])
      const addDefined = (u) => {
        for (const seg of mathSegments(u.text)) if (RELATION.test(seg.body)) for (const s of mathSymbols(seg.body)) defined.add(s)
        const masked = maskMath(u.text, '⁣')
        // "Let $X$", "$X$ denote(s)", "$X$ be", "write $X$ for", "define $X$"
        for (const seg of mathSegments(u.text)) {
          const pre = masked.slice(Math.max(0, seg.start - 24), seg.start)
          const post = masked.slice(seg.end, seg.end + 24)
          if (/\b(?:[Ll]et|[Ww]rite|[Dd]efine|[Dd]enote|[Ff]ix)\s*$/.test(pre) || /^\s*(?:denotes?|be|for the|is defined)\b/.test(post)) {
            for (const s of mathSymbols(seg.body)) defined.add(s)
          }
        }
      }
      for (const u of sectionBefore) if (!u.parent) addDefined(u)
      addDefined(unit)
      const out = []
      const reported = new Set()
      for (const seg of mathSegments(unit.text)) {
        for (const s of mathSymbols(seg.body)) {
          if (defined.has(s) || reported.has(s)) continue
          reported.add(s)
          out.push(hit(unit, seg.start, seg.end, `symbol ${s} is used without a definition in the statement or earlier in the section`, { symbol: s }))
        }
      }
      return out
    },
  },
  {
    id: 'comma-for-that-is',
    severity: 'discouraged',
    types: ['statement', 'assumption'],
    description: 'A comma standing for "that is" between a phrase and a formula. A comma is not a word.',
    source: 'chat#10667946, chat#10667949, chat#10667950',
    check(unit, { masked }) {
      const out = []
      const NOT_A_PHRASE = /^(?:and|or|where|with|if|then|that|since|because|when|whenever|so|hence|thus|therefore|of|for|by|under|let|suppose|as|moreover|finally|similarly|namely|is|are|i\.e\.|e\.g\.)$/i
      const INTRODUCTORY = /^(?:for|under|on|in|at|with|given|conditional|conditionally|uniformly|by|as|when|if|since|because|after|before|throughout|here|then|thus|hence|so|moreover|finally|similarly|also)\b/i
      for (const seg of mathSegments(unit.text)) {
        if (!RELATION.test(seg.body) || /^(\\\[|\$\$|\\begin)/.test(seg.body)) continue
        const pre = masked.slice(0, seg.start)
        const m = pre.match(/([A-Za-z][A-Za-z.-]*)\s*,\s*$/)
        if (!m || NOT_A_PHRASE.test(m[1])) continue
        // the clause the comma sits in: back to the last . ; : \item or "and"/"that"
        const commaAt = pre.length - m[0].length + m[1].length
        const clauseStart = Math.max(
          pre.lastIndexOf('.', commaAt - 1), pre.lastIndexOf(';', commaAt - 1), pre.lastIndexOf(':', commaAt - 1),
          pre.lastIndexOf('\\item', commaAt - 1),
        )
        let clause = pre.slice(clauseStart + 1, commaAt)
        const joint = clause.match(/^(?:.*\s)?(?:and|that)\s+(.*)$/s)
        if (joint) clause = joint[1]
        clause = clause.replace(/^\s*(?:\\item\s*)?/, '').replace(/\\emph\{[^}]*\}\s*/, '').trim()
        if (INTRODUCTORY.test(clause)) continue // "For every h, $...$" opens a clause
        if (clause.includes(',')) continue // one item of a list
        const post = masked.slice(seg.end, seg.end + 16)
        if (/^\s*,\s*\u2063/.test(post)) continue // a list of formulas
        if (!/^\s*(?:[.;,]|$|\\end\b|\\item\b|(?:and|or)\b)/.test(post)) continue
        out.push(hit(unit, commaAt - m[1].length, seg.end, 'comma between a phrase and a formula stands for "that is"; say it'))
      }
      return out
    },
  },
  {
    id: 'subscript-collides-with-unit-index',
    severity: 'discouraged',
    types: ['statement', 'assumption', 'definition', 'remark', 'proof', 'proof-step', 'section-opening', 'prose'],
    description: 'A new numeric subscript on a symbol the paper indexes by unit (e.g. Delta_0 beside Delta_i).',
    source: 'chat#10671171, chat#10671172',
    check(unit, { unitIndexed }) {
      const out = []
      const seen = new Set()
      for (const seg of mathSegments(unit.text)) {
        for (const s of subscripted(seg.body)) {
          if (!/^\d+$/.test(s.first) || !unitIndexed.has(s.base)) continue
          // a numbered sequence (B_1, ..., B_n) is the unit index itself
          if (new RegExp(`${s.base.replace(/\\/g, '\\\\')}\\s*_\\s*\\{?\\s*[nNm]\\b`).test(unit.text)) continue
          const key = `${s.base}_${s.first}`
          if (seen.has(key)) continue
          seen.add(key)
          out.push(hit(unit, seg.start + s.index, seg.start + s.index + s.base.length + 2 + s.sub.length,
            `${s.base}_${s.first} collides with the unit-indexed ${s.base}_i`, { symbol: key }))
        }
      }
      return out
    },
  },
  {
    id: 'empirical-without-hat',
    severity: 'discouraged',
    types: ['statement', 'assumption', 'definition', 'remark', 'proof', 'proof-step', 'section-opening', 'prose'],
    description: 'The empirical counterpart of a population quantity is named without a hat (empirical/population = hat/no hat).',
    source: 'chat#10671066, chat#10671071',
    check(unit, { definitions }) {
      const out = []
      for (const d of definitions.empirical) {
        if (d.unit !== unit.id || d.hatted) continue
        const pop = definitions.population.find(p => p.expr === d.expr)
        if (!pop) continue
        out.push(hit(unit, d.start, d.end, `${d.symbol} is the empirical counterpart of ${pop.symbol} and has no hat`, { symbol: d.symbol }))
      }
      return out
    },
  },
]

export const RULE_IDS = Object.freeze([...RULES.map(r => r.id), 'locked-text-changed', 'build-undefined-reference', 'build-overfull-box'])

// ---------------------------------------------------------------------------
// 4. Build log

/**
 * Undefined references/citations and overfull boxes from a LaTeX log.
 * File attribution follows the most recently opened `(./path.tex` in the log.
 */
export function parseBuildLog(log, { disabledRules = [] } = {}) {
  const disabled = new Set(disabledRules)
  const findings = []
  let file = ''
  const lines = String(log).split('\n')
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k]
    for (const m of line.matchAll(/\((\.?\/?[^\s()]+\.tex)/g)) file = m[1].replace(/^\.\//, '')
    let m
    if ((m = line.match(/(?:LaTeX|Package \w+) Warning: (Reference|Citation) [`'"]([^'"]+)['"] (?:on page \d+ )?undefined(?: on input line (\d+))?/))) {
      findings.push({ rule: 'build-undefined-reference', severity: 'forbidden', file, line: m[3] ? Number(m[3]) : null, quote: line.trim(), message: `${m[1].toLowerCase()} ${m[2]} is undefined in the build`, logLine: k + 1 })
    } else if ((m = line.match(/^(Overfull|Underfull) \\[hv]box \(([\d.]+)pt too (?:wide|high)\) (?:in paragraph|in alignment|detected) at lines? (\d+)(?:--(\d+))?/))) {
      if (m[1] === 'Underfull') continue
      findings.push({ rule: 'build-overfull-box', severity: 'discouraged', file, line: Number(m[3]), endLine: Number(m[4] || m[3]), quote: line.trim(), message: `overfull box, ${m[2]}pt too wide`, logLine: k + 1 })
    }
  }
  return findings.filter(f => !disabled.has(f.rule))
}

// ---------------------------------------------------------------------------
// 3. Rating

function matchesUnit(ref, unit) {
  return ref === unit.id || (unit.label && ref === unit.label) || ref === `${unit.file}#${unit.label}`
}

/**
 * Rate one revision of a document.
 *
 * @param {object} input
 * @param {Array<{file: string, text: string}>} input.files current sources
 * @param {Array<{file: string, text: string}>} [input.previous] sources at the previous revision; when given,
 *   findings are limited to units whose text changed
 * @param {Array<{unit: string, rule: string, reason: string}>} [input.exceptions] recorded exceptions
 * @param {Array<{unit: string, hash?: string, by?: string, at?: string}>} [input.locks] passed or locked text
 * @param {string} [input.buildLog] LaTeX log of the build of the current revision
 * @param {object} [input.options] knownSymbols, empiricalOperators, unitIndexSymbols, unitIndexedSymbols, disabledRules
 */
export function rateDocument(input) {
  const options = input.options || {}
  const disabled = new Set(options.disabledRules || [])
  const units = input.files.flatMap(f => splitUnits(f.text, { file: f.file }))
  const prevUnits = input.previous ? input.previous.flatMap(f => splitUnits(f.text, { file: f.file })) : null
  const prevHashes = prevUnits ? new Set(prevUnits.map(u => `${u.file}\u0000${u.hash}`)) : null
  const changed = (u) => !prevHashes || !prevHashes.has(`${u.file}\u0000${u.hash}`)

  for (const e of input.exceptions || []) {
    if (!e || !e.unit || !e.rule || !String(e.reason || '').trim()) {
      throw new Error(`exception ${JSON.stringify(e)} needs unit, rule and a reason`)
    }
    if (!RULE_IDS.includes(e.rule)) throw new Error(`exception names unknown rule ${e.rule}; rules are ${RULE_IDS.join(', ')}`)
  }

  const unitIndexLetters = new Set(options.unitIndexSymbols || ['i', 'j'])
  const unitIndexed = new Set(options.unitIndexedSymbols || [])
  for (const u of units) {
    for (const seg of mathSegments(u.text)) {
      for (const s of subscripted(seg.body)) if (unitIndexLetters.has(s.first)) unitIndexed.add(s.base)
    }
  }

  const definitions = collectDefinitions(units, options)
  const raw = []
  const bySection = new Map()
  for (const unit of units) {
    const key = `${unit.file}\u0000${unit.sectionKey}`
    const sectionBefore = bySection.get(key) || []
    const masked = maskMath(unit.text)
    for (const rule of RULES) {
      if (disabled.has(rule.id) || !rule.types.includes(unit.type)) continue
      for (const h of rule.check(unit, { masked, sectionBefore, options, unitIndexed, definitions })) {
        raw.push({ rule: rule.id, severity: rule.severity, unit: unit.id, unitType: unit.type, label: unit.label, file: unit.file, ...h })
      }
    }
    sectionBefore.push(unit)
    bySection.set(key, sectionBefore)
  }

  if (input.buildLog) {
    for (const f of parseBuildLog(input.buildLog, { disabledRules: [...disabled] })) {
      const unit = f.line == null ? null : units.find(u => !u.parent && (!f.file || u.file === f.file || u.file.endsWith(f.file) || f.file.endsWith(u.file)) && u.startLine <= f.line && f.line <= u.endLine)
      raw.push({ ...f, unit: unit ? unit.id : null, unitType: unit ? unit.type : null, label: unit ? unit.label : '' })
    }
  }

  // Locked text: a change to it is reported as such, whatever else it carries.
  const locked = []
  if (!disabled.has('locked-text-changed')) {
    for (const lock of input.locks || []) {
      const current = units.find(u => matchesUnit(lock.unit, u))
      const before = lock.hash || (prevUnits && prevUnits.find(u => matchesUnit(lock.unit, u))?.hash)
      if (!before) continue
      if (current && current.hash === before) continue
      if (current && units.some(u => u.file === current.file && u.hash === before)) continue
      locked.push({
        rule: 'locked-text-changed', severity: 'forbidden', unit: current ? current.id : lock.unit,
        unitType: current ? current.type : null, label: current ? current.label : '', file: current ? current.file : '',
        line: current ? current.startLine : null, quote: current ? quoteAt(current, 0, 0, 120) : '',
        message: current
          ? `locked text changed (locked ${before}${lock.by ? ` by ${lock.by}` : ''}${lock.at ? ` at ${lock.at}` : ''}, now ${current.hash})`
          : `locked text removed (locked ${before}${lock.by ? ` by ${lock.by}` : ''})`,
      })
    }
  }

  const unitById = new Map(units.map(u => [u.id, u]))
  const inScope = raw.filter(f => {
    // an undefined reference can be caused by a change elsewhere, so it is always reported
    if (!prevUnits || f.unit == null || f.rule === 'build-undefined-reference') return true
    const u = unitById.get(f.unit)
    return !u || changed(u)
  })

  const excepted = []
  const kept = []
  for (const f of [...locked, ...inScope]) {
    const u = f.unit ? unitById.get(f.unit) : null
    const ex = (input.exceptions || []).find(e => e.rule === f.rule && (u ? matchesUnit(e.unit, u) : e.unit === f.unit))
    if (ex) excepted.push({ ...f, exception: ex })
    else kept.push(f)
  }

  return {
    units: units.length,
    unitsByType: Object.fromEntries(UNIT_TYPES.map(t => [t, units.filter(u => u.type === t).length])),
    changedUnits: prevUnits ? units.filter(changed).map(u => u.id) : null,
    forbidden: kept.filter(f => f.severity === 'forbidden'),
    discouraged: kept.filter(f => f.severity === 'discouraged'),
    excepted,
    unitList: units,
  }
}

/** Plain-text report card. */
export function formatReportCard(result, { title = 'Paper rater' } = {}) {
  const out = []
  const scope = result.changedUnits ? `${result.changedUnits.length} changed of ${result.units} units` : `${result.units} units (no previous revision: all units checked)`
  out.push(`${title}: ${scope}`)
  out.push(`forbidden: ${result.forbidden.length}  discouraged: ${result.discouraged.length}  excepted: ${result.excepted.length}`)
  const show = (f) => `  [${f.rule}] ${f.file}${f.line ? `:${f.line}` : ''}${f.label ? ` (${f.label})` : ''} — ${f.message}\n      ${f.quote}`
  if (result.forbidden.length) { out.push('', 'Forbidden:'); for (const f of result.forbidden) out.push(show(f)) }
  if (result.discouraged.length) {
    const counts = {}
    for (const f of result.discouraged) counts[f.rule] = (counts[f.rule] || 0) + 1
    out.push('', `Discouraged: ${Object.entries(counts).map(([r, n]) => `${r} ×${n}`).join(', ')}`)
    for (const f of result.discouraged) out.push(show(f))
  }
  if (result.excepted.length) { out.push('', 'Excepted:'); for (const f of result.excepted) out.push(`  [${f.rule}] ${f.unit} — ${f.exception.reason}`) }
  return out.join('\n')
}

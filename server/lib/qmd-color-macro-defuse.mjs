/**
 * qmd-color-macro-defuse.mjs — keep pandoc from truncating math on `#` in macro bodies.
 *
 * Pandoc's Markdown reader collects `\newcommand` / `\renewcommand` definitions
 * from body text (the course keeps its 60-odd TeX macros in a `$$` block that
 * blank lines split into text paragraphs, which is what makes them visible to
 * the collector) and textually expands later uses in math. Its expander reads
 * a bare `#` in a body as a parameter token, so a color macro such as
 * `\newcommand{\faded}{\color{#404040}}` aborts expansion mid-macro — and the
 * abort takes the whole enclosing math block with it. Measured on the real
 * book: `\E[\hat\mu] = \mu \qfor \underset{\text{\faded{...}}}{...}` serves
 * as `\mathop{\mathrm{E}}[\hat\mu] = \mu \qfor \underset{\text{\color{`,
 * everything from the `#` gone, in both a chapter and (inline `$...$` form)
 * a deck.
 *
 * `##` expands cleanly through the same path but emits a literal `##`, which
 * KaTeX rejects (`Invalid color: '##404040'`), so the defuse is paired: the
 * build doubles the hash going in and restores it coming out. Both directions
 * are no-ops without their marker — the restore only touches math spans, where
 * `##` can never legitimately appear — and files the walk finds nothing in
 * are left byte-identical.
 *
 * Runs over the render-tree copy, never the source: see `dropAbsentSupportFilters`
 * in incremental-qmd-build.mjs, which this sits beside and mirrors.
 */

import { readdirSync, readFileSync, writeFileSync } from 'fs'
import { join, relative } from 'path'

const NEWCOMMAND_RE = /\\(newcommand|renewcommand)\*?\{/g
const FENCE_RE = /^\s*(`{3,}|~{3,})/
const FRONTMATTER_OPEN_RE = /^---\s*\n/

/** True when `text[pos]` is escaped (odd run of preceding backslashes). */
function isEscaped(text, pos) {
  let slashes = 0
  for (let i = pos - 1; i >= 0 && text[i] === '\\'; i--) slashes++
  return slashes % 2 === 1
}

/**
 * Match the brace group opening at `open` (which must be `{`). Returns the
 * inner text and the index just past the closing brace, or null when
 * unbalanced. `\{` and `\}` are literal braces and never change depth.
 */
function extractBrace(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const char = text[i]
    if ((char === '{' || char === '}') && !isEscaped(text, i)) {
      if (char === '{') depth++
      else {
        depth--
        if (depth === 0) return { inner: text.slice(open + 1, i), end: i + 1 }
      }
    }
  }
  return null
}

function skipBlank(text, i) {
  while (i < text.length && /[ \t\r\n]/.test(text[i])) i++
  return i
}

/** Skip one `[...]` group (nargs or default). Returns past it, or `i` when absent. */
function skipBracket(text, i) {
  i = skipBlank(text, i)
  if (text[i] !== '[') return i
  const close = text.indexOf(']', i)
  return close === -1 ? i : close + 1
}

/**
 * Line ranges (0-based, end-exclusive) that are fenced code or YAML
 * frontmatter. Everything in them is bytes pandoc never macro-expands.
 */
function protectedLineRanges(text) {
  const lines = text.split('\n')
  const ranges = []
  let i = 0
  if (FRONTMATTER_OPEN_RE.test(text)) {
    i = 1
    while (i < lines.length && !/^(---|\.\.\.)\s*$/.test(lines[i])) i++
    ranges.push([0, Math.min(i + 1, lines.length)])
    i += 1
  }
  let fence = null
  let fenceStart = 0
  for (; i < lines.length; i++) {
    const match = FENCE_RE.exec(lines[i])
    if (!match) continue
    const run = match[1]
    if (!fence) {
      fence = run
      fenceStart = i
    } else if (run[0] === fence[0] && run.length >= fence.length) {
      ranges.push([fenceStart, i + 1])
      fence = null
    }
  }
  if (fence) ranges.push([fenceStart, lines.length])
  return { lines, ranges }
}

function inRanges(ranges, index) {
  return ranges.some(([start, end]) => index >= start && index < end)
}

/** Offset ranges of inline code spans (backtick runs) outside protected lines. */
function codeSpanRanges(text, lines, protectedRanges) {
  const lineStart = []
  let offset = 0
  for (const line of lines) {
    lineStart.push(offset)
    offset += line.length + 1
  }
  const spans = []
  const pattern = /`+/g
  let match
  let open = null
  while ((match = pattern.exec(text)) !== null) {
    if (isEscaped(text, match.index)) continue
    const line = lineStart.findIndex((start, i) => (
      match.index >= start && (i + 1 >= lineStart.length || match.index < lineStart[i + 1])
    ))
    if (line >= 0 && inRanges(protectedRanges, line)) continue
    if (!open) {
      open = { run: match[0], start: match.index }
    } else if (match[0].length === open.run.length) {
      spans.push([open.start, pattern.lastIndex])
      open = null
    }
  }
  return spans
}

function inSpans(spans, index, length) {
  return spans.some(([start, end]) => index < end && index + length > start)
}

/**
 * Double `#` in `{#RRGGBB}` inside `\newcommand` / `\renewcommand` bodies.
 * Code (fenced blocks, inline spans) and frontmatter are never touched: an
 * R color string or a prose `{#...}` must keep its single hash.
 */
export function defuseColorMacroHashes(qmd) {
  const { lines, ranges } = protectedLineRanges(qmd)
  const spans = codeSpanRanges(qmd, lines, ranges)
  let text = String(qmd)
  let count = 0
  let delta = 0
  let editedThrough = -1
  NEWCOMMAND_RE.lastIndex = 0
  let match
  while ((match = NEWCOMMAND_RE.exec(qmd)) !== null) {
    const at = match.index
    if (at < editedThrough) continue
    const line = qmd.slice(0, at).split('\n').length - 1
    if (inRanges(ranges, line) || inSpans(spans, at, match[0].length)) continue
    const name = extractBrace(qmd, at + match[0].length - 1)
    if (!name) continue
    let next = skipBracket(qmd, skipBlank(qmd, name.end))
    next = skipBracket(qmd, next)
    next = skipBlank(qmd, next)
    if (qmd[next] !== '{') continue
    const body = extractBrace(qmd, next)
    if (!body) continue
    const defused = body.inner.replace(/\{#[0-9a-fA-F]{6}\}/g, (hit) => {
      count++
      return hit.replace('#', '##')
    })
    if (defused === body.inner) continue
    const from = next + 1 + delta
    text = text.slice(0, from) + defused + text.slice(from + body.inner.length)
    delta += defused.length - body.inner.length
    editedThrough = body.end
  }
  return { text, count }
}

/**
 * Restore `{#RRGGBB}` from `{##RRGGBB}` inside math spans. Pandoc emits the
 * doubled hash verbatim (a span containing `##` always takes its
 * render-as-TeX path), so the restore sees exactly what the defuse wrote.
 */
export function restoreColorMacroHashes(html) {
  let count = 0
  const text = String(html).replace(
    /<span\s+class="math[^"]*">(.*?)<\/span>/gs,
    (span) => span.replace(/\{##([0-9a-fA-F]{6})\}/g, (hit, hex) => {
      count++
      return `{#${hex}}`
    }),
  )
  return { text, count }
}

/**
 * Restore wrapper for the page loop: returns the HTML to write, logging only
 * pages that carried a doubled hash. Idempotent — a page without `##`
 * passes through byte-identical, so reprocessing a page is a no-op.
 */
export function restorePageColorHashes(html, label, addLog = () => {}) {
  const { text, count } = restoreColorMacroHashes(html)
  if (count > 0) addLog(`[qmd] ${label}: restored ${count} defused color-macro hash(es) in math`)
  return text
}

/**
 * Defuse every qmd/md document under the render-tree copy. Freeze state is
 * deliberately included: quarto renders frozen markdown instead of knitting,
 * so a frozen copy of the macro block would truncate exactly like fresh
 * source. Must run after the persisted freeze is staged into the tree.
 */
export function defuseColorMacrosInTree(outDir, addLog = () => {}) {
  const documents = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      if (entry.name === '_book' || entry.name.endsWith('_files')) continue
      // Never write through a link: the include symlinks (chapters/ and decks/
      // into shared/) resolve to real files the walk reaches directly, and a
      // link escaping the tree must not take a write outside the render copy.
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(qmd|md)$/i.test(entry.name)) documents.push(full)
    }
  }
  try { walk(outDir) } catch { return 0 }
  let files = 0
  for (const document of documents) {
    let original
    try { original = readFileSync(document, 'utf8') } catch { continue }
    if (!original.includes('\\newcommand') && !original.includes('\\renewcommand')) continue
    const { text, count } = defuseColorMacroHashes(original)
    if (!count) continue
    try {
      writeFileSync(document, text)
      files++
      addLog(`[qmd] ${relative(outDir, document)}: defused ${count} #-in-macro-body color(s) pandoc would truncate math on`)
    } catch (e) {
      addLog(`[qmd] ${relative(outDir, document)}: could not defuse #-in-macro-body color(s): ${e.message}`)
    }
  }
  return files
}

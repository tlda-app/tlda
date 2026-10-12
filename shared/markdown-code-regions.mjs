// Executable regions of a document, for cache invalidation that tells prose
// apart from code.
//
// `clearStaleChunkCaches` clears a document's whole knitr chunk cache whenever
// the document is in the change set — including a prose-only edit, which then
// pays a full R re-execution. Knitr's own keys would hit on that edit: they
// cover chunk code and options, not surrounding prose. So when the only change
// intersecting a document's closure is the document itself, this module decides
// whether anything that executes actually changed. Anything it cannot prove
// prose reads as code: an over-clear costs a slow build, an over-keep serves
// stale output, and only one of those is visible.
//
// What counts as executable in a qmd/Rmd/md document:
// - YAML front matter (params and execute options run the render),
// - fenced code blocks, whole (info string, option lines, body),
// - inline code spans of any run length (inline `r` execution),
// - `{{< shortcodes >}}` (includes and parameterized directives).
// Everything else — prose, whitespace, HTML comments — is inert.
//
// `.ipynb` always reads as changed (see below): jupyter's caches are not the
// knitr `_cache` directories this decision governs.
//
// Boundary, shared with the dependency scanner's walker rule: computed chunk
// sources (`read_chunk`, `knit_child`, `child=`) are not followed and their
// files are in no closure, so this comparison cannot see them. None appear in
// the course sources (measured 2026-10-12); content that uses them needs the
// recognised-reads list extended before it can trust a kept cache.
const FRONT_MATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/
const SHORTCODE_RE = /{{[\s\S]*?}}/g
const INLINE_CODE_RE = /(`+)([\s\S]*?)\1/g

function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n/g, '\n')
}

function stripFrontMatter(text) {
  const match = FRONT_MATTER_RE.exec(text)
  if (!match) return { frontMatter: null, rest: text }
  return { frontMatter: match[0], rest: text.slice(match[0].length) }
}

function splitFences(text) {
  const fences = []
  const outside = []
  const lines = text.split('\n')
  let i = 0
  while (i < lines.length) {
    // Indented fences (inside list items) are still fences: missing one would
    // leave executable code in the prose pile, which is the false-keep this
    // module must never produce.
    const open = lines[i].match(/^[ \t]*(`{3,}|~{3,})(.*)$/)
    if (!open) {
      outside.push(lines[i])
      i += 1
      continue
    }
    const fenceChar = open[1][0]
    const fenceLen = open[1].length
    const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}\\s*$`)
    const block = [lines[i]]
    i += 1
    while (i < lines.length && !closeRe.test(lines[i])) {
      block.push(lines[i])
      i += 1
    }
    if (i < lines.length) {
      block.push(lines[i])
      i += 1
    }
    fences.push(block.join('\n'))
  }
  return { fences, outside: outside.join('\n') }
}

function collectAll(re, text) {
  const found = []
  re.lastIndex = 0
  let match = re.exec(text)
  while (match) {
    found.push(match[0])
    match = re.exec(text)
  }
  return found
}

function textRegions(text) {
  const normalized = normalizeNewlines(text)
  const { frontMatter, rest } = stripFrontMatter(normalized)
  const { fences, outside } = splitFences(rest)
  return {
    frontMatter,
    fences,
    inlines: collectAll(INLINE_CODE_RE, outside),
    shortcodes: collectAll(SHORTCODE_RE, outside),
  }
}



function arraysEqual(a, b) {
  if (a.length !== b.length) return false
  return a.every((entry, index) => entry === b[index])
}

/**
 * Whether two revisions of one document execute identically: every region
 * that can run is byte-identical, so only prose changed. `extension`
 * includes the leading dot and is matched case-insensitively; unknown
 * extensions compare as text. Any doubt — unparseable notebook, unreadable
 * input — answers false, which clears.
 */
export function codeRegionsEqual(oldText, newText, extension = '.qmd') {
  if (oldText == null || newText == null) return false
  if (oldText === newText) return true
  const ext = String(extension || '').toLowerCase()
  // `.ipynb` always reads as changed: its caches are jupyter's, not knitr
  // `_cache` directories, so no `_cache` invalidation decision ever consults
  // this path for one — and if that changes, the safe default is today's
  // behavior (clear), not a cell comparison nobody asked to maintain.
  if (ext === '.ipynb') return false
  const oldRegions = textRegions(oldText)
  const newRegions = textRegions(newText)
  return oldRegions.frontMatter === newRegions.frontMatter
    && arraysEqual(oldRegions.fences, newRegions.fences)
    && arraysEqual(oldRegions.inlines, newRegions.inlines)
    && arraysEqual(oldRegions.shortcodes, newRegions.shortcodes)
}

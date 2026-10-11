/**
 * Render-side source lines for quarto HTML.
 *
 * The editor coupling (FleetSourceEditorShape + htmlSourceAnchors) follows
 * `data-source-line` anchors, and tlda's markdown renderer emits them — but
 * stock quarto HTML carries none, so qmd coupling degraded to a no-op. This
 * module stamps them at render time without changing the rendered page:
 *
 *   1. `injectQuartoSourceLines` rewrites a COPY of the qmd source (never the
 *      person's file), placing inert `<!--tlda:N-->` sentinel comments that
 *      pandoc passes through untouched. Only blocks with an exact 1:1
 *      source mapping mark: ATX headings and visible paragraphs take a
 *      trailing inline comment — before the heading's trailing `{...}`
 *      attribute block when it has one, because pandoc parses that block only
 *      while it ends the line; top-level fenced code and display math take
 *      an own-line comment before the block. Everything else is skipped —
 *      tight-list content (a trailing comment loosens `<li>a</li>` into
 *      `<li><p>a</p></li>`, measured), setext underlines, tables, div
 *      fences, shortcodes, footnotes, raw HTML, thematic breaks, and YAML
 *      front matter. Skipped blocks degrade gracefully through the reader's
 *      nearest-anchor fallback.
 *   2. Quarto renders the marked copy once.
 *   3. `stampQuartoSourceLines` transfers each sentinel onto its block as
 *      `data-source-line` and strips it, retaking the injected spacing so
 *      the shipped bytes match the clean render modulo the attributes.
 */
import MarkdownIt from 'markdown-it'
import { JSDOM } from 'jsdom'

const SENTINEL = (line) => `<!--tlda:${line}-->`
const SENTINEL_RE = /^\s*tlda:(\d+)\s*$/
// A block that comes from an INCLUDED file carries its file with it. The root
// file's stamp (`data-source-line`) keeps meaning "a line of the root", so a
// reader that predates this attribute sees an included block exactly as it
// always did -- as an unstamped one -- instead of mistaking `part2.qmd` line 34
// for root line 34. The path is percent-encoded so nothing in a file name can
// end the HTML comment it travels in.
const INCLUDE_SENTINEL = (file, line) => `<!--tlda-inc:${encodeURIComponent(file)}:${line}-->`
const INCLUDE_SENTINEL_RE = /^\s*tlda-inc:([^:\s]+):(\d+)\s*$/

const BLOCK_TAGS = new Set([
  'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'PRE',
  'BLOCKQUOTE', 'TABLE', 'FIGURE', 'DT', 'DD', 'DIV',
  // Executable-cell output with no caption renders as a bare replaced element
  // (an R plot is a lone <img>), not inside any block above. Without these an
  // own-line sentinel ahead of such a cell resolves past its output onto the
  // NEXT section's heading — a false anchor, measured on a reveal deck where
  // line 15's sentinel stamped the following slide's h2 and the true heading
  // sentinel then lost first-wins. Media elements anchor like blocks: readers
  // querySelector any element, and the stamp is an attribute, not layout.
  'IMG', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO',
])

const OWN_LINE_BEFORE_RE = /^\s*(`{3,}|~{3,})/
const DIV_FENCE_RE = /^\s*:::+/
const SHORTCODE_RE = /^\s*\{\{</
const FOOTNOTE_DEF_RE = /^\s*\[\^[^\]]+\]:/
const TABLE_ROW_RE = /^\s*\|/
const SETEXT_RE = /^\s*(=+|-+)\s*$/
const FRONT_MATTER_OPEN_RE = /^---\s*$/
const FRONT_MATTER_CLOSE_RE = /^(---|\.\.\.)\s*$/
const DISPLAY_MATH_RE = /^\s*\$\$\s*$/
const HTML_TAG_LINE_RE = /^\s*<\/?[a-zA-Z][^>]*>\s*$/
// A trailing brace group on an ATX heading line: `{#id}`, `{.class}`, or their
// combination, with no nesting. Only for headings — nothing else in markdown
// gives a trailing `{...}` meaning, and pandoc only reads one there.
const TRAILING_BRACE_GROUP_RE = /\{[^{}]*\}\s*$/

function frontMatterEnd(lines) {
  if (!FRONT_MATTER_OPEN_RE.test(lines[0] ?? '')) return -1
  for (let i = 1; i < lines.length; i++) {
    if (FRONT_MATTER_CLOSE_RE.test(lines[i])) return i
  }
  return -1
}

function structurallySignificant(line) {
  return (
    OWN_LINE_BEFORE_RE.test(line) ||
    DIV_FENCE_RE.test(line) ||
    SHORTCODE_RE.test(line) ||
    FOOTNOTE_DEF_RE.test(line) ||
    TABLE_ROW_RE.test(line) ||
    SETEXT_RE.test(line) ||
    DISPLAY_MATH_RE.test(line) ||
    HTML_TAG_LINE_RE.test(line)
  )
}

function isAtxHeadingLine(line) {
  return /^#{1,6}\s/.test(line)
}

/**
 * Place sentinel comments into a copy of qmd source. Returns the marked
 * text plus the marker list (ascending, 1-based source lines).
 */
export function injectQuartoSourceLines(sourceText, { file = null } = {}) {
  // `file` names an INCLUDED file: its markers then carry that file, and the
  // rendered blocks are stamped `data-source-inc` instead of `data-source-line`.
  const sentinel = file ? (line) => INCLUDE_SENTINEL(file, line) : SENTINEL
  // Normalize line endings in the marked copy only (the original bytes are
  // restored before staging): a trailing `\r` would turn an inline sentinel
  // into a standalone line and misattribute it to the following block.
  // Strip pre-existing sentinels first so a render killed mid-flight cannot
  // double-mark the tree on the next build.
  const clean = String(sourceText ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => !/^\s*<!--tlda(?:-inc:[^:\s]+)?:\d+-->\s*$/.test(line))
    .join('\n')
    .replace(/ <!--tlda(?:-inc:[^:\s]+)?:\d+-->/g, '')
  const lines = clean.split('\n')
  const fmEnd = frontMatterEnd(lines)
  const md = new MarkdownIt({ html: true })
  const tokens = md.parse(lines.join('\n'), {})
  const injections = []
  const mark = (index, text, mode, line, extra = null) => {
    if (index <= fmEnd) return
    injections.push({ index, text, mode, line, ...(extra || {}) })
  }

  for (const token of tokens) {
    if (!token.map) continue
    const [start, end] = token.map
    if (start <= fmEnd) continue
    if (token.type === 'heading_open') {
      if (!isAtxHeadingLine(lines[start] ?? '')) continue
      const index = end - 1
      const line = lines[index] ?? ''
      // AN ATTRIBUTE BLOCK MUST STAY LAST ON THE LINE, or pandoc does not
      // parse it: `## T {#id} <!--tlda:N-->` ships `{#id}` as literal text
      // with a slug id, and every `@sec-...` pointing at it stays a question
      // mark. Measured against the bundled pandoc, 2026-10-09: appending the
      // sentinel after `{#sec-sds-squaring-sums}` produced exactly that on
      // the served Means page. So when the heading ends with a brace group,
      // the sentinel goes before it — `## T <!--tlda:N--> {#id}` parses the
      // same as the clean line and stamps the same h2.
      const trailingGroup = TRAILING_BRACE_GROUP_RE.exec(line)
      if (trailingGroup) {
        mark(index, sentinel(start + 1), 'before-attr', start + 1, { suffix: trailingGroup[0] })
      } else {
        mark(index, ` ${sentinel(start + 1)}`, 'trailing', start + 1)
      }
    } else if (token.type === 'paragraph_open') {
      if (token.hidden) continue
      const first = lines[start] ?? ''
      const last = lines[end - 1] ?? ''
      // Display-math opener: a lone `$$` paragraph at top level marks
      // own-line so the math block itself never carries inline content.
      if (token.level === 0 && end - start === 1 && DISPLAY_MATH_RE.test(first)) {
        mark(start, sentinel(start + 1), 'own-line', start + 1)
        continue
      }
      if (structurallySignificant(first) || structurallySignificant(last)) continue
      // Display-math content lines sit between `$$` delimiters; an inline
      // comment inside the math would corrupt it.
      let touchesMath = false
      for (let i = Math.max(0, start - 1); i <= Math.min(lines.length - 1, end); i++) {
        if (DISPLAY_MATH_RE.test(lines[i] ?? '')) { touchesMath = true; break }
      }
      if (touchesMath) continue
      mark(end - 1, ` ${sentinel(start + 1)}`, 'trailing', start + 1)
    } else if (token.type === 'fence' || token.type === 'code') {
      if (token.level !== 0) continue
      mark(start, sentinel(start + 1), 'own-line', start + 1)
    }
    // Every other token (containers, closers, hrs, html blocks, inline):
    // no marker of its own. Containers mark through their children.
  }

  // Bottom-up so splices never invalidate earlier line numbers.
  const out = [...lines]
  for (const inj of injections.sort((a, b) => b.index - a.index)) {
    if (inj.mode === 'trailing') out[inj.index] = `${out[inj.index] ?? ''}${inj.text}`
    else if (inj.mode === 'before-attr') {
      // `suffix` is the trailing brace group verbatim; the text before it
      // loses its run of whitespace to the single space the sentinel brings.
      const line = out[inj.index] ?? ''
      const before = line.slice(0, line.length - inj.suffix.length).replace(/\s+$/, '')
      out[inj.index] = `${before} ${inj.text} ${inj.suffix}`
    }
    else out.splice(inj.index, 0, inj.text)
  }
  return {
    text: out.join('\n'),
    markers: injections.map(({ mode, line }) => ({ mode, line })).sort((a, b) => a.line - b.line),
  }
}

/**
 * Transfer sentinels in rendered quarto HTML onto blocks as
 * `data-source-line` (root file) or `data-source-inc="file:line"` (an included
 * file) and strip them. Inline (trailing) sentinels resolve to
 * the nearest block ancestor; standalone (own-line) sentinels resolve to the
 * nearest following block. First marker wins; unknown comments are ignored.
 */
export function stampQuartoSourceLines(html) {
  const dom = new JSDOM(String(html ?? ''))
  const doc = dom.window.document
  const NF = dom.window.NodeFilter
  const walker = doc.createTreeWalker(doc.body ?? doc, NF.SHOW_COMMENT)
  const comments = []
  while (walker.nextNode()) comments.push(walker.currentNode)

  let stamped = 0
  let unstamped = 0
  for (const comment of comments) {
    const data = String(comment.data ?? '')
    const root = SENTINEL_RE.exec(data)
    const included = root ? null : INCLUDE_SENTINEL_RE.exec(data)
    if (!root && !included) continue
    // What the block is stamped with: a root line, or `file:line` of an include.
    const attribute = root ? 'data-source-line' : 'data-source-inc'
    let value
    if (root) value = root[1]
    else {
      let decoded
      try { decoded = decodeURIComponent(included[1]) } catch { decoded = included[1] }
      value = `${decoded}:${included[2]}`
    }
    const prev = comment.previousSibling
    const inline = !!prev && prev.nodeType === 3 && /\S/.test(prev.textContent || '')
    let target = null
    if (inline) {
      let el = comment.parentElement
      while (el && !BLOCK_TAGS.has(el.tagName)) el = el.parentElement
      target = el
    } else {
      target = nextBlockElement(doc, comment)
    }
    // An include's own-line marker (ahead of a code cell) can resolve past a cell
    // that rendered nothing onto the NEXT visible block, which has a marker of
    // its own. Left alone it would claim that block under the wrong line, and
    // the block's true marker would lose first-wins. A block that carries
    // another marker is that marker's to stamp, so this one steps aside. Root
    // markers keep their existing behaviour: existing annotations are anchored
    // to the lines they stamp today.
    if (included && !inline && target && containsOtherSentinel(target, comment, dom.window.NodeFilter)) {
      unstamped++
      comment.remove()
      continue
    }
    // First marker wins, across both kinds: a block belongs to one file.
    if (target && !target.hasAttribute('data-source-line') && !target.hasAttribute('data-source-inc')) {
      target.setAttribute(attribute, value)
      stamped++
    } else {
      unstamped++
    }
    if (inline && prev.nodeType === 3 && prev.textContent.endsWith(' ')) {
      prev.textContent = prev.textContent.slice(0, -1)
    }
    comment.remove()
  }
  return { html: dom.serialize(), stamped, unstamped }
}

function containsOtherSentinel(block, own, NF) {
  const walker = block.ownerDocument.createTreeWalker(block, NF.SHOW_COMMENT)
  while (walker.nextNode()) {
    const node = walker.currentNode
    if (node === own) continue
    const data = String(node.data ?? '')
    if (SENTINEL_RE.test(data) || INCLUDE_SENTINEL_RE.test(data)) return true
  }
  return false
}

function nextBlockElement(doc, comment) {
  const NF = doc.defaultView.NodeFilter
  const walker = doc.createTreeWalker(doc.body ?? doc, NF.SHOW_ELEMENT)
  walker.currentNode = comment
  let node = walker.nextNode()
  while (node) {
    if (BLOCK_TAGS.has(node.tagName)) return node
    node = walker.nextNode()
  }
  return null
}

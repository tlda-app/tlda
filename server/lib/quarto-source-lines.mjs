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
 *      an own-line comment before the block. Tight-list content uses an empty
 *      inline span instead: a trailing comment loosens `<li>a</li>` into
 *      `<li><p>a</p></li>`. Setext underlines, tables, div fences, shortcodes,
 *      footnotes, raw HTML, thematic breaks, and YAML front matter are skipped.
 *      Skipped blocks degrade gracefully through the reader's
 *      nearest-anchor fallback.
 *   2. Quarto renders the marked copy once.
 *   3. `stampQuartoSourceLines` transfers each sentinel onto its block as
 *      `data-source-line` and strips it, retaking the injected spacing so
 *      the shipped bytes match the clean render modulo the attributes.
 */
import MarkdownIt from 'markdown-it'
import { JSDOM } from 'jsdom'

// A root's own lines carry `tlda:N`. An included file's lines carry
// `tlda:N@K`, K indexing the file list the stamp is given, so a block from
// `moments-visuals.qmd` line 40 is not mistaken for the root's line 40.
const SENTINEL = (line, fileIndex = null) => `<!--tlda:${line}${fileIndex == null ? '' : `@${fileIndex}`}-->`
const SENTINEL_RE = /^\s*tlda:(\d+)(?:@(\d+))?\s*$/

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
// A closing `$$` followed by an equation label: `$$ {#eq-name}`.
const DISPLAY_MATH_LABELED_RE = /^\s*\$\$\s*\{#[^}]*\}\s*$/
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
export function injectQuartoSourceLines(sourceText, { fileIndex = null } = {}) {
  // Normalize line endings in the marked copy only (the original bytes are
  // restored before staging): a trailing `\r` would turn an inline sentinel
  // into a standalone line and misattribute it to the following block.
  // Strip pre-existing sentinels first so a render killed mid-flight cannot
  // double-mark the tree on the next build.
  const clean = String(sourceText ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => !/^\s*<!--tlda:\d+(?:@\d+)?-->\s*$/.test(line))
    .join('\n')
    .replace(/ <!--tlda:\d+(?:@\d+)?-->/g, '')
    .replace(/ \[\]\{data-tlda-line="\d+"(?: data-tlda-file="\d+")?\}/g, '')
  const lines = clean.split('\n')
  const fmEnd = frontMatterEnd(lines)
  const md = new MarkdownIt({ html: true })
  const tokens = md.parse(lines.join('\n'), {})
  // An author's `<!--` can stay open across lines, even across a blank line,
  // which markdown-it then splits into separate paragraphs. A sentinel placed
  // inside such a comment ends it early with its own `-->`, and the rest of the
  // comment renders as visible text on the page. Record, per line, whether an
  // author comment is open at its start and at its end, and place no marker
  // inside one. Code fences are skipped: `<!--` in code is not a comment.
  const openAtEnd = new Array(lines.length).fill(false)
  {
    let open = false
    let fence = null
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? ''
      const f = /^\s*(`{3,}|~{3,})/.exec(line)
      if (!open && f) {
        if (!fence) fence = f[1][0]
        else if (f[1][0] === fence) fence = null
        openAtEnd[i] = false
        continue
      }
      if (fence) { openAtEnd[i] = false; continue }
      let pos = 0
      while (pos <= line.length) {
        if (open) {
          const close = line.indexOf('-->', pos)
          if (close < 0) break
          open = false
          pos = close + 3
        } else {
          const start = line.indexOf('<!--', pos)
          if (start < 0) break
          open = true
          pos = start + 4
        }
      }
      openAtEnd[i] = open
    }
  }
  const openAtStart = (index) => index > 0 && openAtEnd[index - 1]
  const injections = []
  const mark = (index, text, mode, line, extra = null) => {
    if (index <= fmEnd) return
    if (mode === 'own-line' ? openAtStart(index) : (openAtStart(index) || openAtEnd[index])) return
    injections.push({ index, text, mode, line, ...(extra || {}) })
  }

  const trimLeadingFences = (from, to) => {
    let i = from
    while (i < to && DIV_FENCE_RE.test(lines[i] ?? '')) i++
    return i
  }
  const trimTrailingFences = (from, to) => {
    let i = to
    while (i > from && DIV_FENCE_RE.test(lines[i - 1] ?? '')) i--
    return i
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
        mark(index, SENTINEL(start + 1, fileIndex), 'before-attr', start + 1, { suffix: trailingGroup[0], endLine: end })
      } else {
        mark(index, ` ${SENTINEL(start + 1, fileIndex)}`, 'trailing', start + 1, { endLine: end })
      }
    } else if (token.type === 'paragraph_open') {
      // markdown-it does not know pandoc's `:::` divs, so text that starts on
      // the line under a fence -- every exercise and solution callout in the
      // QTM 285 sources -- arrives as one paragraph with the fence as its
      // first line (and the closing `:::` as its last, when no blank line
      // separates them). Marking skipped any paragraph with a fence at either
      // end, so whole callouts carried no line: measured on the practice
      // final, nothing between lines 350 and 476. The text is the paragraph
      // without its fence lines, and that is what gets marked.
      const start = trimLeadingFences(token.map[0], token.map[1])
      const end = trimTrailingFences(start, token.map[1])
      if (start >= end) continue
      const first = lines[start] ?? ''
      const last = lines[end - 1] ?? ''
      // Display-math opener: a lone `$$` paragraph at top level marks
      // own-line so the math block itself never carries inline content.
      if (token.level === 0 && end - start === 1 && DISPLAY_MATH_RE.test(first)) {
        mark(start, SENTINEL(start + 1, fileIndex), 'own-line', start + 1, { endLine: end })
        continue
      }
      // A paragraph that contains display math (`$$` on its own line, with or
      // without prose around it, optionally closed by `$$ {#eq-x}`) used to get
      // no marker at all, so the highlighter and every region-to-source mapping
      // snapped to a neighbour. Mark it on its own line before the paragraph:
      // nothing is appended to a math or label line, so an equation label stays
      // last on its line and cross-references keep working.
      const opensMath = (l) => DISPLAY_MATH_RE.test(l) || DISPLAY_MATH_LABELED_RE.test(l)
      let mathLines = 0
      for (let i = start; i < end; i++) if (opensMath(lines[i] ?? '')) mathLines++
      if (mathLines > 0) {
        if (token.level !== 0 || mathLines % 2 !== 0) continue
        if (DIV_FENCE_RE.test(first) || TABLE_ROW_RE.test(first) || SHORTCODE_RE.test(first)) continue
        mark(start, SENTINEL(start + 1, fileIndex), 'own-line', start + 1, { endLine: end })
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
      const marker = token.hidden
        ? `[]{data-tlda-line="${start + 1}"${fileIndex === null ? '' : ` data-tlda-file="${fileIndex}"`}}`
        : SENTINEL(start + 1, fileIndex)
      mark(end - 1, ` ${marker}`, 'trailing', start + 1, { endLine: end })
    } else if (token.type === 'fence' || token.type === 'code') {
      if (token.level !== 0) continue
      mark(start, SENTINEL(start + 1, fileIndex), 'own-line', start + 1, { endLine: end })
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
    markers: injections.map(({ mode, line, endLine }) => ({ mode, line, endLine })).sort((a, b) => a.line - b.line),
  }
}

/**
 * Transfer sentinels in rendered quarto HTML onto blocks as
 * `data-source-line` and strip them. A block from an included file also gets
 * `data-source-file`, its project-relative path from `files`; a root block
 * gets none, and readers take the page's own source for it. Inline (trailing) sentinels resolve to
 * the nearest block ancestor; standalone (own-line) sentinels resolve to the
 * nearest following block without crossing a heading. A heading's own inline
 * marker supplies its line. First marker wins; unknown comments are ignored.
 */
export function stampQuartoSourceLines(html, { files = [], ranges = {} } = {}) {
  const dom = new JSDOM(String(html ?? ''))
  const doc = dom.window.document
  const NF = dom.window.NodeFilter
  const walker = doc.createTreeWalker(doc.body ?? doc, NF.SHOW_COMMENT)
  const comments = []
  while (walker.nextNode()) comments.push(walker.currentNode)
  // Empty inline spans keep tight lists tight through Pandoc. Once rendered,
  // they use exactly the same stamping and whitespace removal as comments.
  for (const span of doc.querySelectorAll('span[data-tlda-line]')) {
    const line = span.getAttribute('data-tlda-line')
    const fileIndex = span.getAttribute('data-tlda-file')
    if (!/^\d+$/.test(line) || fileIndex !== null && !/^\d+$/.test(fileIndex)) continue
    const comment = doc.createComment(`tlda:${line}${fileIndex === null ? '' : `@${fileIndex}`}`)
    span.replaceWith(comment)
    comments.push(comment)
  }

  let stamped = 0
  let unstamped = 0
  for (const comment of comments) {
    const match = SENTINEL_RE.exec(String(comment.data ?? ''))
    if (!match) continue
    const prev = comment.previousSibling
    const inline = !!prev && prev.nodeType === 3 && /\S/.test(prev.textContent || '')
    let target = null
    if (/^H[1-6]$/.test(comment.parentElement?.tagName || '')) {
      target = comment.parentElement
    } else if (inline) {
      let el = comment.parentElement
      while (el && !BLOCK_TAGS.has(el.tagName)) el = el.parentElement
      target = el
    } else {
      target = nextBlockElement(doc, comment)
    }
    const file = match[2] == null ? null : files[Number(match[2])]
    if (target && !target.hasAttribute('data-source-line') && (match[2] == null || file)) {
      target.setAttribute('data-source-line', match[1])
      const endLine = ranges[file || '']?.[match[1]]
      if (Number.isInteger(endLine)) target.setAttribute('data-source-end-line', String(endLine))
      if (file) target.setAttribute('data-source-file', file)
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

function nextBlockElement(doc, comment) {
  const NF = doc.defaultView.NodeFilter
  const walker = doc.createTreeWalker(doc.body ?? doc, NF.SHOW_ELEMENT)
  walker.currentNode = comment
  let node = walker.nextNode()
  while (node) {
    // An executable cell can render nothing (include:false), leaving its
    // marker ahead of the next heading. That heading has its own marker;
    // assigning the cell's line here would steal the first-wins stamp.
    if (/^H[1-6]$/.test(node.tagName)) return null
    if (BLOCK_TAGS.has(node.tagName)) return node
    node = walker.nextNode()
  }
  return null
}

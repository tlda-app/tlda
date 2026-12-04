import { StateEffect, StateField, type EditorState, type Extension, type Range, type Text } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { foldable, foldedRanges, foldEffect, unfoldEffect } from '@codemirror/language'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { createRoot, type Root } from 'react-dom/client'
import { extractQmdMacros, FALLBACK_TIP_MACROS, type KatexMacroMap } from '../deckOutlineRichText'
import { baseMacros } from '../../shared/katex-base-macros.mjs'
import { SlidePicture } from '../SlidePicture'
import { STORE_HTTP } from '../activeConfig'
import { appendToken } from '../authToken'
import { documentBase } from '../pageSource'
import { parsePandocAttrs } from '../../shared/deck-outline.mjs'
import { decorateTrackGroup, groupTracks, isTrackOpen, trackVisibility, type TrackFocus, type TrackGroup } from './source-editor-tracks'

interface ReadingOptions {
  project: string
  file: string
  pictures: boolean
  notes?: boolean
  macros: KatexMacroMap
  jump: (line: number) => void
  onTrackFocus?: (focus: TrackFocus | null) => void
}

// Outline is the file, edited as text, laid out as an outline. Skip,
// 2026-12-01: "this is supposed to just be editing a file"; "I expected it
// would actually look like the headers"; "it's like quasi-rendered,
// transforming all the time". Every character stays real, editable text and
// nothing changes form under the caret or after a pause:
//
// - headings are styled as headings, their `#` markers dimmed;
// - each line is indented for display by the heading it sits under (`#` at
//   the left, `##` one step in, a slide's body one further), on top of the
//   file's own leading spaces -- nobody types it and the source never has it;
// - a bullet with children is its own fold arrow (the `-` stays in the text);
// - images are shown beside the text that names them: a Markdown image after
//   its line, an R chunk's built figure above the chunk, which stays folded
//   until its own toggle asks for the code.
//
// Folding is CodeMirror's: the heading arrows in the gutter, and the Depth
// control folds everything to a level.

const HEADING = /^(#{1,6})[ \t]+/
const HEADING_ATTRS = /[ \t]+\{[^{}]*(?:#[\w:.-]+|\.[A-Za-z0-9_-]+|[A-Za-z0-9_-]+\s*=)[^{}]*\}\s*$/
const FENCE = /^\s*(```|~~~)/
const R_FENCE = /^\s*```\s*\{\s*r\b/i
const HTML_FENCE = /^\s*```\s*\{\s*=html\b/i
const QUOTE = /^\s*>/
const BULLET = /^(\s*)([-*])\s+\S/
const IMAGE = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g
const IMAGE_WITH_ATTRS = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)(\{[^{}]+\})/g
const SLIDE_ID = /\{[^}]*#([\w:.-]+)[^}]*\}\s*$/
const STEP_EM = 1.5
const DIV_OPEN = /^\s*:{3,}\s*\S/
const DIV_CLOSE = /^\s*:{3,}\s*$/
const R_STACK = /\.r-stack\b/
const FRAGMENT_INDEX = /fragment-index\s*=\s*"?(\d+)/
const NOTES_OR_DISCUSSION = /\.(?:notes|discussion)\b/
const SAFE_COLOR = /^(?:#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20}|(?:rgb|hsl)a?\([0-9.,%\s/]+\))$/

export type FencedDiv = {
  open: number
  close: number
  rawOpen: string
  label: string
  kind: 'center' | 'notes' | 'hidden' | 'block' | 'slides' | 'prose' | 'solution'
  contextLevel: number
  /** First non-blank, non-fence, non-code/math content line inside (open, close), or 0 if none. */
  anchorLine: number
}

export type MathBlock = {
  open: number
  close: number
  tex: string
  contextLevel: number
}

export type HtmlBlock = {
  open: number
  close: number
  kind: 'style' | 'script' | 'html'
  lines: number
  rawOpen: string
  contextLevel: number
}

/** Distill a Pandoc/Quarto fenced-div opener (`::: { ... }` or `::: name`) into a tiny quiet label. */
export function fenceAnnotation(openText: string): { label: string; kind: FencedDiv['kind'] } {
  const body = openText.replace(/^\s*:{3,}\s*/, '').trim()
  const inner = body.startsWith('{') && body.endsWith('}') ? body.slice(1, -1).trim() : body
  const { classes: parsedClasses, attrs } = parsePandocAttrs(inner)
  const classes = [...parsedClasses]
  if (!classes.length && /^[A-Za-z][A-Za-z0-9_-]*$/.test(inner)) classes.push(inner)
  const lower = classes.map(c => c.toLowerCase())
  if (lower.includes('hidden')) return { label: 'hidden', kind: 'hidden' }
  if (classes.includes('prose')) return { label: 'Chapter prose', kind: 'prose' }
  if (classes.includes('outline')) return { label: 'Slide outline', kind: 'slides' }
  if (classes.includes('chapter-frosted')) return { label: attrs['data-reveal-label'] || 'Show solution', kind: 'solution' }
  if (classes.includes('fragment') && classes.includes('answer')) {
    const step = attrs['data-fragment-index']
    const label = attrs['data-answer-label'] || attrs['data-reveal-label'] || 'Solution'
    return { label: step === undefined ? label : `${label} · step ${step}`, kind: 'solution' }
  }
  if (lower.includes('notes')) return { label: 'notes', kind: 'notes' }
  if (lower.includes('discussion')) return { label: 'discussion', kind: 'notes' }
  if (lower.includes('center') || lower.includes('centered') || /text-align\s*:\s*center\b/i.test(inner)) {
    return { label: 'center', kind: 'center' }
  }
  if (lower.includes('fragment')) {
    const idx = FRAGMENT_INDEX.exec(inner)?.[1]
    return { label: idx !== undefined ? `step ${idx}` : 'fragment', kind: 'block' }
  }
  if (lower.includes('column')) {
    const width = /\bwidth\s*=\s*"?([^"\s}]+)"?/i.exec(inner)?.[1]
    return { label: width ? `col ${width}` : 'col', kind: 'block' }
  }
  if (lower.includes('r-stack')) return { label: 'stack', kind: 'block' }
  const callout = lower.find(c => c.startsWith('callout-'))
  if (callout) return { label: callout.slice('callout-'.length) || 'callout', kind: 'block' }
  if (classes.length) return { label: classes[0], kind: 'block' }
  const id = /#([A-Za-z0-9_:-]+)/.exec(inner)?.[1]
  if (id) return { label: `#${id}`, kind: 'block' }
  return { label: 'block', kind: 'block' }
}

/** Map a Pandoc bracketed-span attribute string (`{.bg style="--col: #7df97d;"}`) to clean outline classes & inline CSS. */
export function parseSpanStyle(attrs: string, inProse = false): { className: string; style: string; title: string } {
  const parsed = parsePandocAttrs(attrs)
  const classes = [...parsed.classes].map(c => c.toLowerCase())
  const cls = ['cm-outline-span']
  const styles: string[] = []
  const styleAttr = /\bstyle\s*=\s*"([^"]*)"|\bstyle\s*=\s*'([^']*)'/i.exec(attrs)
  const rawStyle = styleAttr?.[1] ?? styleAttr?.[2] ?? ''
  let bgCol = ''
  let fgCol = ''
  if (rawStyle) {
    for (const decl of rawStyle.split(';')) {
      const idx = decl.indexOf(':')
      if (idx < 0) continue
      const prop = decl.slice(0, idx).trim().toLowerCase()
      const val = decl.slice(idx + 1).trim()
      if (!SAFE_COLOR.test(val)) continue
      if (prop === '--col' || prop === 'background' || prop === 'background-color') bgCol = val
      else if (prop === 'color') fgCol = val
    }
  }
  if (bgCol) {
    cls.push('cm-outline-span-bg')
    styles.push(`background-color: color-mix(in srgb, ${bgCol} 42%, transparent)`)
  }
  if (fgCol) styles.push(`color: ${fgCol}`)
  for (const name of ['groupa', 'groupb', 'polla', 'pollb', 'pollc', 'polld', 'blue', 'shadedpurple', 'step-cue', 'role-label', 'panel-label', 'draft', 'todo', 'target']) {
    if (classes.includes(name)) cls.push(`cm-outline-span-${name}`)
  }
  if (cls.length === 1 && !styles.length) cls.push('cm-outline-span-generic')
  let title = `{${attrs}}`
  if (inProse && classes.includes('step-cue')) {
    cls.push('cm-outline-prose-cue')
    const steps = parsed.attrs['data-steps']?.split(',').map(s => s.trim()).join(', ')
    const step = parsed.attrs['data-step']
    const label = parsed.attrs['data-label']
    title = [label, steps ? `Steps ${steps}` : step !== undefined ? `Step ${step}` : 'Step cue'].filter(Boolean).join(' · ')
  }
  return { className: cls.join(' '), style: styles.join('; '), title }
}

/** True when a display-math block contains only TeX macro definitions and comments (nothing visual). */
function isMacroOnlyTex(tex: string): boolean {
  let s = tex.replace(/(?<!\\)%[^\n]*/g, '')
  s = s.replace(/\\(?:re)?newcommand\s*\{?\\[A-Za-z]+\}?(?:\[\d+\])?\{(?:[^{}]|\{[^{}]*\})*\}/g, '')
  s = s.replace(/\\(?:re)?newcommand\s*\{?[A-Za-z]+\}?\{(?:[^{}]|\{[^{}]*\})*\}/g, '')
  s = s.replace(/\\DeclareMathOperator\*?\s*\{[^}]*\}\s*\{[^}]*\}/g, '')
  return !s.trim()
}

type InlineToken =
  | { kind: 'code'; from: number; to: number }
  | { kind: 'span'; from: number; closeBracket: number; to: number; attrs: string }
  | { kind: 'link'; from: number; closeBracket: number; to: number; url: string }
  | { kind: 'math'; from: number; to: number; tex: string }
  | { kind: 'bold' | 'italic'; from: number; to: number; markerLen: number }

function findBacktickCodeSpans(line: string): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = []
  let i = 0
  while (i < line.length) {
    if (line[i] !== '`') { i++; continue }
    let ticks = 0
    while (i + ticks < line.length && line[i + ticks] === '`') ticks++
    const close = line.indexOf('`'.repeat(ticks), i + ticks)
    if (close < 0) { i += ticks; continue }
    out.push({ from: i, to: close + ticks })
    i = close + ticks
  }
  return out
}

function insideAny(pos: number, ranges: { from: number; to: number }[]): boolean {
  return ranges.some(r => pos >= r.from && pos < r.to)
}

const PANDOC_ATTR_START = /^(?:[.#]|[A-Za-z_-]+\s*=)/

function chapterHeadingValue(attributes: string): { from: number; to: number } | null {
  for (const match of attributes.matchAll(/(?:^|[\s{])([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s}]+))/g)) {
    if (match[1] !== 'chapter-heading') continue
    const value = match[3] ?? match[4] ?? match[5]
    const from = match.index + match[0].length - match[2].length + (match[5] === undefined ? 1 : 0)
    return value ? { from, to: from + value.length } : null
  }
  return null
}

/** Scan one prose line for Pandoc bracketed spans, inline math, and emphasis outside code spans. */
export function scanOutlineInline(line: string): InlineToken[] {
  const codeSpans = findBacktickCodeSpans(line)
  const tokens: InlineToken[] = []

  // 1. Pandoc bracketed spans `[inner]{attrs}` and Markdown links `[label](url)` (not images `![alt](url)`)
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '[' || insideAny(i, codeSpans)) continue
    if (i > 0 && (line[i - 1] === '!' || line[i - 1] === '\\')) continue
    let j = i + 1
    while (j < line.length) {
      if (line[j] === '\\') { j += 2; continue }
      if (line[j] === '`' && insideAny(j, codeSpans)) {
        const span = codeSpans.find(r => j >= r.from && j < r.to)
        j = span ? span.to : j + 1
        continue
      }
      if (line[j] === '[' || line[j] === ']') break
      j++
    }
    if (j >= line.length || line[j] !== ']' || j === i + 1) continue
    if (line[j + 1] === '{') {
      const closeBrace = line.indexOf('}', j + 2)
      if (closeBrace < 0) continue
      const attrs = line.slice(j + 2, closeBrace).trim()
      if (!attrs || !PANDOC_ATTR_START.test(attrs)) continue
      tokens.push({ kind: 'span', from: i, closeBracket: j, to: closeBrace + 1, attrs })
      i = closeBrace
    } else if (line[j + 1] === '(') {
      let k = j + 2
      let depth = 1
      while (k < line.length && depth > 0) {
        if (line[k] === '\\') { k += 2; continue }
        if (line[k] === '(') depth++
        else if (line[k] === ')') depth--
        if (depth > 0) k++
      }
      if (depth === 0 && k > j + 2) {
        const url = line.slice(j + 2, k).trim()
        if (url && !/\s/.test(url.replace(/\s+"[^"]*"$/, ''))) {
          tokens.push({ kind: 'link', from: i, closeBracket: j, to: k + 1, url })
          i = k
        }
      }
    }
  }

  // 2. Inline math: $...$ (Pandoc rules: no space after opening $, no space before closing $,
  //    closing $ not followed by digit, no backtick knitr expression inside)
  const mathRanges: { from: number; to: number }[] = []
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '$' || insideAny(i, codeSpans)) continue
    if (i > 0 && line[i - 1] === '\\') continue
    if (line[i + 1] === '$' || !line[i + 1] || /\s/.test(line[i + 1])) continue
    let j = i + 1
    let found = -1
    while (j < line.length) {
      if (line[j] === '\\') { j += 2; continue }
      if (line[j] === '`') { found = -1; break }
      if (line[j] === '$') {
        if (!/\s/.test(line[j - 1]) && !(j + 1 < line.length && /\d/.test(line[j + 1]))) {
          found = j
        }
        break
      }
      j++
    }
    if (found > i + 1) {
      const tex = line.slice(i + 1, found)
      // Don't cross a span delimiter `]{` or link URL `](...)`
      const crossesTail = tokens.some(t =>
        (t.kind === 'span' || t.kind === 'link')
        && ((i < t.closeBracket && found >= t.closeBracket) || (i >= t.closeBracket && i < t.to)),
      )
      if (!crossesTail) {
        tokens.push({ kind: 'math', from: i, to: found + 1, tex })
        mathRanges.push({ from: i, to: found + 1 })
        i = found
      }
    }
  }

  // 3. Lightweight bold (**...**) and italic (*...*) outside code/math/span-attrs/link-urls
  const blocked = [
    ...codeSpans,
    ...mathRanges,
    ...tokens
      .filter((t): t is Extract<InlineToken, { kind: 'span' | 'link' }> => t.kind === 'span' || t.kind === 'link')
      .map(t => ({ from: t.closeBracket, to: t.to })),
  ]
  const boldRe = /\*\*([^*\n]+?)\*\*/g
  let m: RegExpExecArray | null
  const boldRanges: { from: number; to: number }[] = []
  while ((m = boldRe.exec(line)) !== null) {
    const from = m.index, to = from + m[0].length
    if (blocked.some(r => from < r.to && to > r.from)) continue
    if (/^\s|\s$/.test(m[1])) continue
    tokens.push({ kind: 'bold', from, to, markerLen: 2 })
    boldRanges.push({ from, to })
  }
  const italicBlocked = [...blocked, ...boldRanges]
  const italicRe = /(^|[\s([{"'])\*([^*\n]+?)\*(?=[\s).,;:!?\]}"']|$)/g
  while ((m = italicRe.exec(line)) !== null) {
    const from = m.index + m[1].length
    const to = from + m[2].length + 2
    if (italicBlocked.some(r => from < r.to && to > r.from)) continue
    if (/^\s|\s$/.test(m[2])) continue
    tokens.push({ kind: 'italic', from, to, markerLen: 1 })
  }

  return tokens
}

type Outline = {
  /** Heading level of each line (1-based index), 0 when not a heading. */
  heading: Uint8Array
  /** Level of the heading each line sits under, 0 above the first. */
  context: Uint8Array
  /** Lines inside front matter, a code fence or display math, their delimiters included. */
  inFence: Uint8Array
  /** Lines inside HTML comments (`<!-- ... -->`) outside code/math. */
  inComment: Uint8Array
  /** Lines that open or close a matched `:::` fenced div. */
  isDivDelimiter: Uint8Array
  /** Lines that open an R chunk, in document order. */
  rChunks: number[]
  /** Matching closing fence line for each R chunk (0 if unclosed while typing). */
  rChunkEnds: number[]
  /** Context heading level for each R chunk. */
  rChunkContext: number[]
  /** The fragment-index of the innermost fragment div around each R chunk, or -1. */
  chunkFragment: { index: number; solution?: string }[]
  /** Outermost `::: {.r-stack}` blocks: their opening and closing lines, context level, and chunks inside. */
  stacks: { open: number; close: number; contextLevel: number; chunks: number[] }[]
  /** Matched `::: ... :::` fenced divs in opening order. */
  fencedDivs: FencedDiv[]
  tracks: TrackGroup[]
  inProse: Uint8Array
  /** Matched `$$ ... $$` display math blocks (multi-line or single-line). */
  mathBlocks: MathBlock[]
  /** Matched ` ```{=html} ... ``` ` blocks (style/script/html). */
  htmlBlocks: HtmlBlock[]
  /** Closing line of YAML frontmatter (0 if none or unclosed). */
  frontMatterEnd: number
  /** Extracted `title:` value from YAML frontmatter, if present. */
  frontMatterTitle: string
  /** Macros declared directly inside this document (`\newcommand` / `\DeclareMathOperator`). */
  docMacros: Record<string, string>
}

/** One pass over the lines: headings, R fences, math/html blocks, and matched fenced divs outside code and front matter. */
function scanOutline(doc: Text): Outline {
  const heading = new Uint8Array(doc.lines + 1)
  const context = new Uint8Array(doc.lines + 1)
  const inFence = new Uint8Array(doc.lines + 1)
  const inComment = new Uint8Array(doc.lines + 1)
  const isDivDelimiter = new Uint8Array(doc.lines + 1)
  const rChunks: number[] = []
  const rChunkEnds: number[] = []
  const rChunkContext: number[] = []
  const chunkFragment: Outline['chunkFragment'] = []
  const stacks: Outline['stacks'] = []
  const fencedDivs: FencedDiv[] = []
  const mathBlocks: MathBlock[] = []
  const htmlBlocks: HtmlBlock[] = []
  const divs: { line: number; stack: boolean; fragment: number; divIndex: number }[] = []
  let level = 0
  let fence: string | null = null
  let openRChunkIndex = -1
  let htmlOpen: { line: number; rawOpen: string; kind: HtmlBlock['kind']; contextLevel: number } | null = null
  let mathOpen: { line: number; lines: string[]; contextLevel: number } | null = null
  let commentOpen = false
  let hasMacroDecl = false
  let frontMatter = doc.lines > 0 && doc.line(1).text.trim() === '---'
  let frontMatterEnd = 0
  let frontMatterTitle = ''
  for (let n = 1; n <= doc.lines; n++) {
    const text = doc.line(n).text
    if (!hasMacroDecl && (text.includes('\\newcommand') || text.includes('\\DeclareMathOperator'))) hasMacroDecl = true
    if (frontMatter) {
      inFence[n] = 1
      if (n > 1 && !frontMatterTitle) {
        const tm = /^title\s*:\s*(.+)$/.exec(text.trim())
        if (tm) frontMatterTitle = tm[1].trim().replace(/^["']|["']$/g, '')
      }
      if (n > 1 && text.trim() === '---') {
        frontMatterEnd = n
        frontMatter = false
      }
      continue
    }
    const mathMarks = (text.match(/\$\$/g) || []).length
    if (mathOpen) {
      inFence[n] = 1
      context[n] = level
      if (mathMarks % 2) {
        const idx = text.lastIndexOf('$$')
        const tail = idx >= 0 ? text.slice(0, idx) : text
        if (tail.trim()) mathOpen.lines.push(tail)
        const tex = mathOpen.lines.join('\n').trim()
        if (tex && !isMacroOnlyTex(tex)) {
          mathBlocks.push({ open: mathOpen.line, close: n, tex, contextLevel: mathOpen.contextLevel })
        }
        mathOpen = null
      } else {
        mathOpen.lines.push(text)
      }
      continue
    }
    const fenceMatch = FENCE.exec(text)
    if (fence) {
      inFence[n] = 1
      if (htmlOpen) {
        if (htmlOpen.kind === 'html') {
          if (/<style\b/i.test(text)) htmlOpen.kind = 'style'
          else if (/<script\b/i.test(text)) htmlOpen.kind = 'script'
        }
      }
      if (fenceMatch && fenceMatch[1] === fence) {
        if (openRChunkIndex >= 0) {
          rChunkEnds[openRChunkIndex] = n
          openRChunkIndex = -1
        }
        if (htmlOpen) {
          htmlBlocks.push({
            open: htmlOpen.line,
            close: n,
            kind: htmlOpen.kind,
            lines: n - htmlOpen.line + 1,
            rawOpen: htmlOpen.rawOpen,
            contextLevel: htmlOpen.contextLevel,
          })
          htmlOpen = null
        }
        fence = null
      }
      context[n] = level
      continue
    }
    if (fenceMatch) {
      fence = fenceMatch[1]
      inFence[n] = 1
      if (R_FENCE.test(text)) {
        openRChunkIndex = rChunks.length
        rChunks.push(n)
        rChunkEnds.push(0)
        rChunkContext.push(level)
        const parents = [...divs].reverse()
        const solution = parents.find(d => fencedDivs[d.divIndex].kind === 'solution')
        chunkFragment.push({
          index: parents.find(d => d.fragment >= 0)?.fragment ?? -1,
          solution: solution && fencedDivs[solution.divIndex].label,
        })
        const stack = divs.find(d => d.stack)
        if (stack) stacks.find(s => s.open === stack.line)?.chunks.push(rChunks.length - 1)
      } else if (HTML_FENCE.test(text)) {
        htmlOpen = { line: n, rawOpen: text.trim(), kind: 'html', contextLevel: level }
      }
      context[n] = level
      continue
    }
    if (mathMarks % 2) {
      const idx = text.indexOf('$$')
      const head = idx >= 0 ? text.slice(idx + 2) : ''
      mathOpen = { line: n, lines: head.trim() ? [head] : [], contextLevel: level }
      inFence[n] = 1
      context[n] = level
      continue
    }
    const trimmed = text.trim()
    if (mathMarks >= 2 && trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length > 4) {
      const tex = trimmed.slice(2, -2).trim()
      inFence[n] = 1
      context[n] = level
      if (tex && !isMacroOnlyTex(tex)) {
        mathBlocks.push({ open: n, close: n, tex, contextLevel: level })
      }
      continue
    }
    if (commentOpen) {
      inComment[n] = 1
      context[n] = level
      if (text.includes('-->')) commentOpen = false
      continue
    }
    if (trimmed.startsWith('<!--')) {
      inComment[n] = 1
      context[n] = level
      if (!trimmed.includes('-->')) commentOpen = true
      continue
    }
    if (DIV_CLOSE.test(text)) {
      const div = divs.pop()
      if (div) {
        isDivDelimiter[div.line] = 1
        isDivDelimiter[n] = 1
        fencedDivs[div.divIndex].close = n
        if (div.stack) {
          const stack = stacks.find(s => s.open === div.line)
          if (stack) stack.close = n
        }
      }
    } else if (DIV_OPEN.test(text)) {
      const stack = R_STACK.test(text) && !divs.some(d => d.stack)
      if (stack) stacks.push({ open: n, close: 0, contextLevel: level, chunks: [] })
      const { label, kind } = fenceAnnotation(text)
      const divIndex = fencedDivs.length
      fencedDivs.push({ open: n, close: 0, rawOpen: text.trim(), label, kind, contextLevel: level, anchorLine: 0 })
      divs.push({ line: n, stack, fragment: Number(FRAGMENT_INDEX.exec(text)?.[1] ?? -1), divIndex })
    }
    const h = HEADING.exec(text)
    if (h) {
      level = h[1].length
      heading[n] = level
    }
    context[n] = level
  }
  const matchedDivs = fencedDivs.filter(d => d.close > d.open)
  const inProse = new Uint8Array(doc.lines + 1)
  for (const div of matchedDivs) {
    if (div.kind === 'prose') inProse.fill(1, div.open + 1, div.close)
    if (div.kind === 'notes' || div.kind === 'hidden' || NOTES_OR_DISCUSSION.test(div.rawOpen)) continue
    for (let n = div.open + 1; n < div.close; n++) {
      if (isDivDelimiter[n] || inFence[n]) continue
      if (doc.line(n).text.trim()) {
        div.anchorLine = n
        break
      }
    }
  }
  const docMacros = hasMacroDecl ? extractQmdMacros(doc.toString()) : {}
  return {
    heading, context, inFence, inComment, isDivDelimiter, rChunks, rChunkEnds, rChunkContext, chunkFragment,
    stacks: stacks.filter(s => s.close > s.open),
    fencedDivs: matchedDivs,
    tracks: groupTracks(doc, matchedDivs), inProse,
    mathBlocks,
    htmlBlocks,
    frontMatterEnd,
    frontMatterTitle,
    docMacros,
  }
}

const outlineField = StateField.define<Outline>({
  create: state => scanOutline(state.doc),
  update: (value, tr) => (tr.docChanged ? scanOutline(tr.newDoc) : value),
})
const trackField = trackVisibility(state => state.field(outlineField).tracks)

const headingLine = [0, 1, 2, 3, 4, 5, 6].map(level => Decoration.line({
  class: `cm-outline-heading cm-outline-h${level}`,
  attributes: { style: `padding-left: ${Math.max(0, level - 1) * STEP_EM}em` },
}))
const bodyLine = [0, 1, 2, 3, 4, 5, 6].map(level => level === 0 ? null : Decoration.line({
  attributes: { style: `padding-left: ${level * STEP_EM}em` },
}))
const quoteLine = [0, 1, 2, 3, 4, 5, 6].map(level => Decoration.line({
  class: 'cm-outline-quote',
  attributes: { style: `padding-left: ${level * STEP_EM}em` },
}))
const commentLine = [0, 1, 2, 3, 4, 5, 6].map(level => Decoration.line({
  class: 'cm-outline-comment',
  attributes: { style: `padding-left: ${level * STEP_EM}em` },
}))
const marker = Decoration.mark({ class: 'cm-outline-marker' })
const boldMark = Decoration.mark({ class: 'cm-outline-bold' })
const italicMark = Decoration.mark({ class: 'cm-outline-italic' })
const shortcodeMark = Decoration.mark({ class: 'cm-outline-shortcode' })
const hiddenSyntax = Decoration.replace({})

class BulletArrow extends WidgetType {
  readonly folded: boolean
  constructor(folded: boolean) { super(); this.folded = folded }
  override eq(other: BulletArrow) { return other.folded === this.folded }
  override toDOM() {
    const span = document.createElement('span')
    span.className = 'cm-outline-bullet-arrow'
    span.textContent = this.folded ? '▸' : '▾'
    span.setAttribute('aria-hidden', 'true')
    return span
  }
  override ignoreEvent() { return false }
}

class InlineMathWidget extends WidgetType {
  readonly tex: string
  readonly html: string
  readonly extraClass: string
  readonly extraStyle: string
  readonly toggle: () => void
  constructor(tex: string, html: string, toggle: () => void, extraClass = '', extraStyle = '') {
    super(); this.tex = tex; this.html = html; this.toggle = toggle; this.extraClass = extraClass; this.extraStyle = extraStyle
  }
  override eq(other: InlineMathWidget) {
    return other.tex === this.tex && other.html === this.html && other.extraClass === this.extraClass && other.extraStyle === this.extraStyle
  }
  override toDOM() {
    const span = document.createElement('span')
    span.className = this.extraClass ? `cm-outline-math-inline ${this.extraClass}` : 'cm-outline-math-inline'
    if (this.extraStyle) span.setAttribute('style', this.extraStyle)
    span.title = `$${this.tex}$ — click to edit raw TeX`
    span.innerHTML = this.html
    const toggle = this.toggle
    span.addEventListener('mousedown', event => { event.preventDefault(); toggle() })
    return span
  }
  override ignoreEvent() { return true }
}

class DisplayMathBlock extends WidgetType {
  readonly tex: string
  readonly html: string
  readonly contextLevel: number
  readonly toggle: () => void
  constructor(tex: string, html: string, contextLevel: number, toggle: () => void) {
    super(); this.tex = tex; this.html = html; this.contextLevel = contextLevel; this.toggle = toggle
  }
  override eq(other: DisplayMathBlock) {
    return other.tex === this.tex && other.html === this.html && other.contextLevel === this.contextLevel
  }
  override toDOM() {
    const host = document.createElement('div')
    host.className = 'cm-outline-math-block'
    if (this.contextLevel > 0) host.style.paddingLeft = `${this.contextLevel * STEP_EM}em`
    host.title = 'Click to edit raw TeX'
    const rendered = document.createElement('div')
    rendered.className = 'cm-outline-math-rendered'
    rendered.innerHTML = this.html
    const toggle = this.toggle
    rendered.addEventListener('mousedown', event => { event.preventDefault(); toggle() })
    host.appendChild(rendered)
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-outline-fence-badge cm-outline-math-toggle'
    button.textContent = 'tex'
    button.title = 'Show raw TeX source'
    button.addEventListener('mousedown', event => { event.preventDefault(); event.stopPropagation(); toggle() })
    host.appendChild(button)
    return host
  }
  override ignoreEvent() { return true }
}

class CollapsedCodeChip extends WidgetType {
  readonly label: string
  readonly rawOpen: string
  readonly contextLevel: number
  readonly toggle: () => void
  constructor(label: string, rawOpen: string, contextLevel: number, toggle: () => void) {
    super(); this.label = label; this.rawOpen = rawOpen; this.contextLevel = contextLevel; this.toggle = toggle
  }
  override eq(other: CollapsedCodeChip) {
    return other.label === this.label && other.rawOpen === this.rawOpen && other.contextLevel === this.contextLevel
  }
  override toDOM() {
    const host = document.createElement('div')
    host.className = 'cm-outline-collapsed-block'
    if (this.contextLevel > 0) host.style.paddingLeft = `${this.contextLevel * STEP_EM}em`
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-outline-fence-badge cm-outline-fence-badge--line'
    button.textContent = this.label
    button.title = `${this.rawOpen} — click to show raw block`
    const toggle = this.toggle
    button.addEventListener('mousedown', event => { event.preventDefault(); toggle() })
    host.appendChild(button)
    return host
  }
  override ignoreEvent() { return true }
}

class SmallToggleBadge extends WidgetType {
  readonly label: string
  readonly title: string
  readonly toggle: () => void
  constructor(label: string, title: string, toggle: () => void) {
    super(); this.label = label; this.title = title; this.toggle = toggle
  }
  override eq(other: SmallToggleBadge) { return other.label === this.label && other.title === this.title }
  override toDOM() {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-outline-fence-badge cm-outline-fence-badge--raw'
    button.textContent = this.label
    button.title = this.title
    const toggle = this.toggle
    button.addEventListener('mousedown', event => { event.preventDefault(); toggle() })
    return button
  }
  override ignoreEvent() { return true }
}

const imageHosts = new WeakMap<HTMLElement, Root>()

class OutlineImage extends WidgetType {
  readonly urls: string[]
  readonly label: string
  readonly contextLevel: number
  readonly toggle: (() => void) | null
  constructor(urls: string[], label: string, toggle: (() => void) | null, contextLevel = 2) {
    super(); this.urls = urls; this.label = label; this.toggle = toggle; this.contextLevel = contextLevel
  }
  override eq(other: OutlineImage) {
    return other.label === this.label && other.contextLevel === this.contextLevel && other.urls.length === this.urls.length
      && other.urls.every((url, i) => url === this.urls[i]) && !!other.toggle === !!this.toggle
  }
  override toDOM() {
    const host = document.createElement('div')
    host.className = 'cm-outline-image'
    host.style.marginLeft = `${this.contextLevel * STEP_EM}em`
    host.title = this.label
    for (const url of this.urls) {
      const img = document.createElement('img')
      img.src = url
      img.alt = this.label
      img.loading = 'lazy'
      host.appendChild(img)
    }
    if (this.toggle) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'cm-outline-image-toggle'
      button.textContent = 'code'
      button.title = 'Show the code that makes this figure'
      const toggle = this.toggle
      button.addEventListener('mousedown', event => { event.preventDefault(); toggle() })
      host.appendChild(button)
    }
    return host
  }
  override ignoreEvent() { return true }
}

/** A whole r-stack as one row: one thumbnail per fragment step, in fragment order, and one code toggle. */
type StackStep = { urls: string[]; label: string; html: boolean; solution?: string }
class StackStrip extends WidgetType {
  readonly steps: StackStep[]
  readonly contextLevel: number
  readonly toggle: () => void
  constructor(steps: StackStep[], toggle: () => void, contextLevel = 2) {
    super(); this.steps = steps; this.toggle = toggle; this.contextLevel = contextLevel
  }
  override eq(other: StackStrip) {
    return other.contextLevel === this.contextLevel && JSON.stringify(other.steps) === JSON.stringify(this.steps)
  }
  override toDOM() {
    const host = document.createElement('div')
    host.className = 'cm-outline-stack'
    host.style.marginLeft = `${this.contextLevel * STEP_EM}em`
    host.title = this.steps.map(s => s.label).filter(Boolean).join(' · ')
    // The toggle leads, so a long strip never pushes it out of view.
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-outline-image-toggle'
    button.textContent = 'code'
    button.title = 'Show the source of this block'
    button.addEventListener('mousedown', event => { event.preventDefault(); this.toggle() })
    host.appendChild(button)
    for (const step of this.steps) {
      let container = host
      if (step.solution) {
        container = document.createElement('div')
        container.className = 'cm-outline-solution-step'
        const caption = document.createElement('span')
        caption.textContent = step.solution
        container.append(caption)
        host.append(container)
      }
      if (!step.urls.length && step.html) {
        // An `output: asis` chunk writes HTML into the page, not an image file.
        const box = document.createElement('div')
        box.className = 'cm-outline-stack-html'
        box.textContent = 'HTML figure'
        box.title = step.label
        container.appendChild(box)
      }
      for (const url of step.urls) {
        const img = document.createElement('img')
        img.src = url
        img.alt = step.label
        img.title = step.label
        img.loading = 'lazy'
        container.appendChild(img)
      }
    }
    return host
  }
  override ignoreEvent() { return true }
}

class FigureToggle extends WidgetType {
  readonly toggle: () => void
  constructor(toggle: () => void) { super(); this.toggle = toggle }
  override eq() { return true }
  override toDOM() {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-outline-image-toggle'
    button.textContent = 'figure'
    button.title = 'Show the figure this code makes'
    button.addEventListener('mousedown', event => { event.preventDefault(); this.toggle() })
    return button
  }
  override ignoreEvent() { return true }
}

class HiddenFenceLine extends WidgetType {
  override eq() { return true }
  override toDOM() {
    const el = document.createElement('div')
    el.className = 'cm-outline-fence-hidden'
    el.setAttribute('aria-hidden', 'true')
    return el
  }
  override ignoreEvent() { return true }
}
const hiddenFenceLine = new HiddenFenceLine()

class FenceBadge extends WidgetType {
  readonly label: string
  readonly rawOpen: string
  readonly revealed: boolean
  readonly standalone: boolean
  readonly toggle: () => void
  constructor(label: string, rawOpen: string, revealed: boolean, standalone: boolean, toggle: () => void) {
    super()
    this.label = label
    this.rawOpen = rawOpen
    this.revealed = revealed
    this.standalone = standalone
    this.toggle = toggle
  }
  override eq(other: FenceBadge) {
    return other.label === this.label && other.rawOpen === this.rawOpen
      && other.revealed === this.revealed && other.standalone === this.standalone
  }
  override toDOM() {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-outline-fence-badge'
      + (this.revealed ? ' cm-outline-fence-badge--raw' : '')
      + (this.standalone ? ' cm-outline-fence-badge--line' : '')
    button.textContent = this.revealed ? 'hide fence' : this.label
    button.title = this.revealed ? `Collapse ${this.rawOpen}` : `${this.rawOpen} — click to show raw fence`
    const toggle = this.toggle
    button.addEventListener('mousedown', event => { event.preventDefault(); toggle() })
    return button
  }
  override ignoreEvent() { return true }
}

class ReadingPicture extends WidgetType {
  readonly options: ReadingOptions
  readonly id: string
  readonly title: string
  constructor(options: ReadingOptions, id: string, title: string) {
    super(); this.options = options; this.id = id; this.title = title
  }
  override eq(other: ReadingPicture) {
    return this.options.project === other.options.project && this.options.file === other.options.file
      && this.id === other.id && this.title === other.title
  }
  override toDOM(view: EditorView) {
    const host = document.createElement('div')
    host.className = 'cm-outline-reading-picture'
    // CodeMirror may construct/destroy a widget during a React update. Mount
    // after that update and unmount when CodeMirror releases this actual DOM.
    queueMicrotask(() => {
      if (!host.isConnected) return
      const root = createRoot(host)
      imageHosts.set(host, root)
      root.render(<SlidePicture project={this.options.project} file={this.options.file}
        slideId={this.id} title={this.title}
        onClick={() => this.options.jump(view.state.doc.lineAt(view.posAtDOM(host)).number)} />)
    })
    return host
  }
  override destroy(host: HTMLElement) {
    const root = imageHosts.get(host)
    if (root) queueMicrotask(() => root.unmount())
    imageHosts.delete(host)
  }
  override ignoreEvent() { return true }
}

/** A chunk's label, from `{r label}` or `#| label:` -- shown only as a tooltip. */
function chunkLabel(doc: Text, fenceLine: number) {
  const inline = /^\s*```\s*\{\s*r[\s,]+([^\s,}=]+)\s*[,}]/i.exec(doc.line(fenceLine).text)?.[1]
  if (inline) return inline
  for (let n = fenceLine + 1; n <= doc.lines; n++) {
    const text = doc.line(n).text
    if (!/^\s*#\|/.test(text)) break
    const label = /^\s*#\|\s*label:\s*["']?([^"'\s]+)/.exec(text)?.[1]
    if (label) return label
  }
  return ''
}

/** Whether a chunk writes its output into the page as-is (HTML or SVG) rather than as an image file. */
function chunkIsAsis(doc: Text, fenceLine: number) {
  if (/results\s*=\s*['"]asis['"]/i.test(doc.line(fenceLine).text)) return true
  for (let n = fenceLine + 1; n <= doc.lines; n++) {
    const text = doc.line(n).text
    if (!/^\s*#\|/.test(text)) break
    if (/^\s*#\|\s*(?:output|results)\s*:\s*["']?asis/.test(text)) return true
  }
  return false
}

/** Replace inline knitr R expressions inside TeX with a quiet placeholder so KaTeX renders cleanly. */
function sanitizeInlineRForKatex(tex: string): string {
  return tex.replace(/`r\s+[^`\n]+`/g, '\\textcolor{#888}{\\text{[r]}}')
}

/** Extract plain string KaTeX macro entries (`"\\E": "\\operatorname{E}"`) from built Quarto HTML scripts. */
function extractHtmlScriptMacros(html: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of html.matchAll(/"(\\\\[A-Za-z]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
    try {
      const key = JSON.parse(`"${m[1]}"`)
      const val = JSON.parse(`"${m[2]}"`)
      if (typeof key === 'string' && key.startsWith('\\') && typeof val === 'string') out[key] = val
    } catch {
      // Skip malformed string escapes in unrelated inline scripts.
    }
  }
  return out
}

function normalizeProjectPath(baseFile: string, target: string): string {
  const raw = target.startsWith('/') ? target.slice(1) : fileDir(baseFile) + target
  const parts: string[] = []
  for (const part of raw.split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return parts.join('/')
}

/** Follow `{{< include ... >}}` shortcodes (bounded) to harvest shared TeX macros for Outline KaTeX rendering. */
async function loadIncludedMacros(project: string, rootFile: string, rootSource: string): Promise<Record<string, string>> {
  const macros: Record<string, string> = {}
  const visited = new Set<string>([rootFile])
  const queue: { file: string; source: string; depth: number }[] = [{ file: rootFile, source: rootSource, depth: 0 }]
  const includeRe = /\{\{<\s*include\s+([^\s>]+)\s*>\}\}/g
  while (queue.length && visited.size < 10) {
    const item = queue.shift()!
    if (item.depth >= 3) continue
    for (const m of item.source.matchAll(includeRe)) {
      const rawTarget = m[1].replace(/^["']|["']$/g, '')
      if (!rawTarget || !/\.qmd$/i.test(rawTarget)) continue
      const primary = normalizeProjectPath(item.file, rawTarget)
      const candidates = rawTarget.startsWith('/')
        ? [primary, normalizeProjectPath(rootFile, rawTarget.slice(1))]
        : [primary]
      for (const candidate of candidates) {
        if (!candidate || visited.has(candidate)) continue
        visited.add(candidate)
        try {
          const res = await fetch(appendToken(`${STORE_HTTP}/api/projects/${encodeURIComponent(project)}/source/${encodeURIComponent(candidate)}`))
          if (!res.ok) continue
          const text = await res.text()
          Object.assign(macros, extractQmdMacros(text))
          queue.push({ file: candidate, source: text, depth: item.depth + 1 })
          break
        } catch {
          // Optional include fetch failed; continue trying fallback path or remaining includes.
        }
      }
    }
  }
  return macros
}

function fileDir(file: string) {
  const at = file.lastIndexOf('/')
  return at < 0 ? '' : file.slice(0, at + 1)
}

/** A Markdown image's URL: absolute and data URLs as written, a project path through the source route. */
function sourceImageUrl(project: string, file: string, src: string) {
  if (/^(?:[a-z]+:|\/\/)/i.test(src)) return src
  const parts: string[] = []
  for (const part of (fileDir(file) + src).split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return appendToken(`${STORE_HTTP}/api/projects/${encodeURIComponent(project)}/source/${encodeURIComponent(parts.join('/'))}`)
}

/** The fold currently hiding the chunk that opens at `lineEnd`, if any. */
function foldedChunkAt(state: EditorState, lineEnd: number) {
  let found: { from: number; to: number } | null = null
  foldedRanges(state).between(lineEnd, lineEnd, (from, to) => { if (from === lineEnd) found = { from, to } })
  return found as { from: number; to: number } | null
}

const setFigures = StateEffect.define<string[][]>()
const setBuiltMacros = StateEffect.define<Record<string, string>>()
const toggleChunkCode = StateEffect.define<number>()
const toggleStackCode = StateEffect.define<number>()
const toggleFenceCode = StateEffect.define<number>()
const toggleMathCode = StateEffect.define<number>()
const toggleHtmlCode = StateEffect.define<number>()
const toggleFrontMatterCode = StateEffect.define<void>()
const toggleInlineMathLine = StateEffect.define<number>()

function toggleSetMember(set: Set<number>, key: number): Set<number> {
  const next = new Set(set)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

/**
 * The outline as the file, styled. See the comment at the top of this module.
 */
export function outlineReading(options: ReadingOptions): Extension {
  type ReadingState = {
    figures: string[][]
    builtMacros: Record<string, string>
    showingCode: Set<number>
    stackCode: Set<number>
    fenceCode: Set<number>
    mathCode: Set<number>
    htmlCode: Set<number>
    frontMatterOpen: boolean
    inlineMathCode: Set<number>
  }
  // The R chunks whose code was asked for, by their order in the file, and the
  // built figures of each chunk in the same order.
  const figureState = StateField.define<ReadingState>({
    create: () => ({
      figures: [],
      builtMacros: {},
      showingCode: new Set(),
      stackCode: new Set(),
      fenceCode: new Set(),
      mathCode: new Set(),
      htmlCode: new Set(),
      frontMatterOpen: false,
      inlineMathCode: new Set(),
    }),
    update(value, tr) {
      let next = value
      for (const effect of tr.effects) {
        if (effect.is(setFigures)) next = { ...next, figures: effect.value }
        if (effect.is(setBuiltMacros)) next = { ...next, builtMacros: effect.value }
        if (effect.is(toggleChunkCode)) next = { ...next, showingCode: toggleSetMember(next.showingCode, effect.value) }
        if (effect.is(toggleStackCode)) next = { ...next, stackCode: toggleSetMember(next.stackCode, effect.value) }
        if (effect.is(toggleFenceCode)) next = { ...next, fenceCode: toggleSetMember(next.fenceCode, effect.value) }
        if (effect.is(toggleMathCode)) next = { ...next, mathCode: toggleSetMember(next.mathCode, effect.value) }
        if (effect.is(toggleHtmlCode)) next = { ...next, htmlCode: toggleSetMember(next.htmlCode, effect.value) }
        if (effect.is(toggleFrontMatterCode)) next = { ...next, frontMatterOpen: !next.frontMatterOpen }
        if (effect.is(toggleInlineMathLine)) next = { ...next, inlineMathCode: toggleSetMember(next.inlineMathCode, effect.value) }
      }
      return next
    },
  })

  // Cache rendered KaTeX HTML for one extension instance; invalidated only when macros change.
  let cachedMacroKey = ''
  let mergedMacrosCache: KatexMacroMap = {}
  const katexCache = new Map<string, string>()
  const renderMath = (state: EditorState, tex: string, displayMode: boolean): string => {
    const docMacros = state.field(outlineField).docMacros
    const builtMacros = state.field(figureState).builtMacros
    const macroKey = `${Object.keys(builtMacros).length}:${Object.keys(docMacros).length}`
    if (macroKey !== cachedMacroKey) {
      cachedMacroKey = macroKey
      mergedMacrosCache = { ...baseMacros, ...FALLBACK_TIP_MACROS, ...builtMacros, ...docMacros, ...options.macros }
      katexCache.clear()
    }
    const cacheKey = `${displayMode ? 'D' : 'I'}\0${tex}`
    const hit = katexCache.get(cacheKey)
    if (hit !== undefined) return hit
    let html: string
    try {
      html = katex.renderToString(sanitizeInlineRForKatex(tex.trim()), {
        displayMode,
        throwOnError: false,
        strict: false,
        macros: { ...mergedMacrosCache },
      })
    } catch {
      // KaTeX parse failure falls back to leaving raw TeX visible.
      html = ''
    }
    if (katexCache.size > 600) katexCache.clear()
    katexCache.set(cacheKey, html)
    return html
  }

  const blocks = (state: EditorState, view: () => EditorView | null): DecorationSet => {
    const { heading, context, rChunks, rChunkEnds, rChunkContext, chunkFragment, stacks, fencedDivs, tracks, mathBlocks, htmlBlocks, frontMatterEnd, frontMatterTitle } = state.field(outlineField)
    const { figures, showingCode, stackCode, fenceCode, mathCode, htmlCode, frontMatterOpen } = state.field(figureState)
    const ranges: Range<Decoration>[] = []
    const inStack = new Set<number>()
    const activeStackRanges: { open: number; close: number }[] = []
    const visibility = state.field(trackField)
    const collapsedHiddenRanges: { open: number; close: number }[] = tracks.flat().filter(block => !isTrackOpen(visibility, block))
    const inCollapsedHidden = (openLine: number, closeLine: number) =>
      collapsedHiddenRanges.some(h => openLine >= h.open && closeLine <= h.close)

    // 0. Collapse lengthy YAML frontmatter (>= 5 lines) into a quiet expandable header chip
    if (frontMatterEnd >= 5) {
      const open = state.doc.line(1)
      const close = state.doc.line(frontMatterEnd)
      const toggle = () => view()?.dispatch({ effects: toggleFrontMatterCode.of(undefined) })
      if (frontMatterOpen) {
        ranges.push(Decoration.widget({
          widget: new SmallToggleBadge('hide frontmatter', 'Collapse YAML frontmatter', toggle),
          side: 1,
        }).range(open.to))
      } else {
        const chipLabel = frontMatterTitle
          ? `frontmatter · ${frontMatterTitle} (${frontMatterEnd} lines)`
          : `frontmatter (${frontMatterEnd} lines)`
        ranges.push(Decoration.replace({
          widget: new CollapsedCodeChip(chipLabel, 'YAML frontmatter', 0, toggle),
          block: true,
        }).range(open.from, close.to))
      }
    }

    // 1. Collapsed ::: {.hidden} setup blocks (e.g., 755 lines of R/CSS setup at top of deck)
    fencedDivs.forEach((div, index) => {
      if (div.kind !== 'hidden' || inCollapsedHidden(div.open, div.close)) return
      const open = state.doc.line(div.open)
      const close = state.doc.line(div.close)
      const toggle = () => view()?.dispatch({ effects: toggleFenceCode.of(index) })
      if (fenceCode.has(index)) {
        ranges.push(Decoration.widget({
          widget: new SmallToggleBadge('hide hidden', `Collapse ${div.rawOpen}`, toggle),
          side: 1,
        }).range(open.to))
        return
      }
      collapsedHiddenRanges.push({ open: div.open, close: div.close })
      const count = div.close - div.open + 1
      ranges.push(Decoration.replace({
        widget: new CollapsedCodeChip(`hidden (${count} lines)`, div.rawOpen, div.contextLevel, toggle),
        block: true,
      }).range(open.from, close.to))
    })
    // 2. r-stack thumbnail strips
    stacks.forEach((stack, index) => {
      if (inCollapsedHidden(stack.open, stack.close)) return
      // Keep an explicitly editable track inside a mixed stack reachable.
      if (tracks.some(group => group[0].open > stack.open && group[0].open < stack.close)) return
      const steps = stack.chunks
        .map((ordinal, i) => ({ ordinal, i, fragment: chunkFragment[ordinal].index }))
        .sort((a, b) => (a.fragment < 0 || b.fragment < 0 ? 0 : a.fragment - b.fragment) || a.i - b.i)
        .map(({ ordinal }) => ({ urls: figures[ordinal] || [], label: chunkLabel(state.doc, rChunks[ordinal]), html: chunkIsAsis(state.doc, rChunks[ordinal]), solution: chunkFragment[ordinal].solution }))
        .filter(step => step.urls.length || step.html)
      if (!steps.some(step => step.urls.length)) return
      for (const ordinal of stack.chunks) inStack.add(ordinal)
      activeStackRanges.push({ open: stack.open, close: stack.close })
      const open = state.doc.line(stack.open)
      if (stackCode.has(index)) {
        // The source was asked for: the opening line carries the way back.
        ranges.push(Decoration.widget({ widget: new FigureToggle(() => view()?.dispatch({ effects: toggleStackCode.of(index) })), side: 1 }).range(open.to))
        return
      }
      const toggle = () => {
        const v = view()
        if (!v) return
        // Open the block's own folds too, so its whole source is there to edit.
        const now = v.state.field(outlineField).stacks[index]
        const from = now ? v.state.doc.line(now.open).from : open.from
        const to = now ? v.state.doc.line(now.close).to : state.doc.line(stack.close).to
        const unfold: StateEffect<unknown>[] = []
        foldedRanges(v.state).between(from, to, (a, b) => { unfold.push(unfoldEffect.of({ from: a, to: b })) })
        v.dispatch({ effects: [toggleStackCode.of(index), ...unfold] })
      }
      ranges.push(Decoration.replace({ widget: new StackStrip(steps, toggle, stack.contextLevel), block: true }).range(open.from, state.doc.line(stack.close).to))
    })

    // 3. Fenced divs (non-hidden, outside active r-stacks and collapsed hidden blocks)
    for (const group of tracks) {
      const first = group[0].open
      const last = group[group.length - 1].close
      if (collapsedHiddenRanges.some(r => r.open < first && r.close >= last)) continue
      if (activeStackRanges.some(r => r.open < first && r.close >= last)) continue
      ranges.push(...decorateTrackGroup(state.doc, group, visibility, hiddenFenceLine))
    }
    fencedDivs.forEach((div, index) => {
      if (div.kind === 'hidden' || div.kind === 'slides' || div.kind === 'prose') return
      if (inCollapsedHidden(div.open, div.close)) return
      // An r-stack handled by StackStrip owns all fences inside it (collapsed strip or raw code view).
      if (activeStackRanges.some(s => div.open >= s.open && div.close <= s.close)) return
      const open = state.doc.line(div.open)
      const close = state.doc.line(div.close)
      const toggle = () => view()?.dispatch({ effects: toggleFenceCode.of(index) })
      if (fenceCode.has(index)) {
        ranges.push(Decoration.widget({ widget: new FenceBadge(div.label, div.rawOpen, true, false, toggle), side: 1 }).range(open.to))
        return
      }
      if (div.anchorLine) {
        // Text-bearing div: hide both `:::` delimiter lines and annotate the first content line.
        ranges.push(Decoration.replace({ widget: hiddenFenceLine, block: true }).range(open.from, open.to))
        ranges.push(Decoration.replace({ widget: hiddenFenceLine, block: true }).range(close.from, close.to))
        const anchor = state.doc.line(div.anchorLine)
        ranges.push(Decoration.widget({ widget: new FenceBadge(div.label, div.rawOpen, false, false, toggle), side: 1 }).range(anchor.to))
      } else {
        // Notes/discussion (which fold at `open.to`) or code/math-only/empty divs:
        // replace the opening fence inline with a quiet badge and hide the closing `:::`.
        ranges.push(Decoration.replace({ widget: new FenceBadge(div.label, div.rawOpen, false, true, toggle) }).range(open.from, open.to))
        ranges.push(Decoration.replace({ widget: hiddenFenceLine, block: true }).range(close.from, close.to))
      }
    })

    // 4. Raw {=html} / <style> / <script> code blocks -> quiet expandable chip
    htmlBlocks.forEach((block, index) => {
      if (inCollapsedHidden(block.open, block.close)) return
      if (activeStackRanges.some(s => block.open >= s.open && block.close <= s.close)) return
      const open = state.doc.line(block.open)
      const close = state.doc.line(block.close)
      const toggle = () => view()?.dispatch({ effects: toggleHtmlCode.of(index) })
      if (htmlCode.has(index)) {
        ranges.push(Decoration.widget({
          widget: new SmallToggleBadge(`hide ${block.kind}`, `Collapse ${block.rawOpen}`, toggle),
          side: 1,
        }).range(open.to))
        return
      }
      ranges.push(Decoration.replace({
        widget: new CollapsedCodeChip(`${block.kind} (${block.lines} lines)`, block.rawOpen, block.contextLevel, toggle),
        block: true,
      }).range(open.from, close.to))
    })

    // 5. Display math blocks ($$ ... $$) -> rendered KaTeX with click/button toggle to raw TeX
    mathBlocks.forEach((block, index) => {
      if (inCollapsedHidden(block.open, block.close)) return
      if (activeStackRanges.some(s => block.open >= s.open && block.close <= s.close)) return
      const open = state.doc.line(block.open)
      const close = state.doc.line(block.close)
      const toggle = () => view()?.dispatch({ effects: toggleMathCode.of(index) })
      if (mathCode.has(index)) {
        ranges.push(Decoration.widget({
          widget: new SmallToggleBadge('math', 'Render this equation with KaTeX', toggle),
          side: 1,
        }).range(open.to))
        return
      }
      const html = renderMath(state, block.tex, true)
      if (!html) return
      ranges.push(Decoration.replace({
        widget: new DisplayMathBlock(block.tex, html, block.contextLevel, toggle),
        block: true,
      }).range(open.from, close.to))
    })

    // 6. R chunks: figure-bearing chunks become a clean card replacing the whole chunk;
    //    code-only / asis chunks collapse to a quiet chip with 1-click expand & refold.
    rChunks.forEach((lineNo, ordinal) => {
      const endLineNo = rChunkEnds[ordinal] || 0
      if (endLineNo <= lineNo) return
      if (inCollapsedHidden(lineNo, endLineNo)) return
      if (inStack.has(ordinal)) return
      if (activeStackRanges.some(s => lineNo >= s.open && endLineNo <= s.close)) return
      const line = state.doc.line(lineNo)
      const endLine = state.doc.line(endLineNo)
      const urls = figures[ordinal]
      const hasFigure = Boolean(urls?.length)
      const label = chunkLabel(state.doc, lineNo)
      const isAsis = chunkIsAsis(state.doc, lineNo)
      const count = endLineNo - lineNo + 1
      if (showingCode.has(ordinal)) {
        // The code was asked for: the opening fence carries the 1-click refold toggle back.
        const back = () => {
          const v = view()
          if (!v) return
          const l = v.state.doc.line(v.state.field(outlineField).rChunks[ordinal] ?? lineNo)
          const body = foldable(v.state, l.from, l.to)
          v.dispatch({ effects: [toggleChunkCode.of(ordinal), ...(body ? [foldEffect.of(body)] : [])] })
        }
        ranges.push(Decoration.widget({
          widget: hasFigure
            ? new FigureToggle(back)
            : new SmallToggleBadge('hide R', 'Collapse this R chunk', back),
          side: 1,
        }).range(line.to))
        return
      }
      const toggle = () => {
        const v = view()
        if (!v) return
        const l = v.state.doc.line(v.state.field(outlineField).rChunks[ordinal] ?? lineNo)
        const body = foldedChunkAt(v.state, l.to) ?? foldable(v.state, l.from, l.to)
        v.dispatch({ effects: [toggleChunkCode.of(ordinal), ...(body ? [unfoldEffect.of(body)] : [])] })
      }
      if (hasFigure) {
        ranges.push(Decoration.replace({
          widget: new OutlineImage(urls!, label || `figure ${ordinal + 1}`, toggle, rChunkContext[ordinal] || 0),
          block: true,
        }).range(line.from, endLine.to))
      } else {
        const chipText = isAsis
          ? (label ? `HTML · ${label} (${count} lines)` : `HTML figure (${count} lines)`)
          : (label ? `R · ${label} (${count} lines)` : `R (${count} lines)`)
        ranges.push(Decoration.replace({
          widget: new CollapsedCodeChip(chipText, line.text.trim(), rChunkContext[ordinal] || 0, toggle),
          block: true,
        }).range(line.from, endLine.to))
      }
    })

    // 7. Markdown images and slide pictures
    for (let n = 1; n <= state.doc.lines; n++) {
      if (inCollapsedHidden(n, n)) continue
      const line = state.doc.line(n)
      if (line.text.includes('![')) {
        const urls: string[] = []
        let label = ''
        for (const m of line.text.matchAll(IMAGE)) { urls.push(sourceImageUrl(options.project, options.file, m[2])); label ||= m[1] }
        if (urls.length) ranges.push(Decoration.widget({ widget: new OutlineImage(urls, label, null, context[n] || 0), block: true, side: 1 }).range(line.to))
      }
      if (options.pictures && heading[n] >= 2) {
        const id = SLIDE_ID.exec(line.text)?.[1]
        if (id) ranges.push(Decoration.widget({ widget: new ReadingPicture(options, id, line.text.replace(HEADING, '').replace(SLIDE_ID, '').trim()), block: true, side: 1 }).range(line.to))
      }
    }
    return Decoration.set(ranges, true)
  }

  let currentView: EditorView | null = null
  const blockField = StateField.define<DecorationSet>({
    create: state => blocks(state, () => currentView),
    update(value, tr) {
      const touched = tr.docChanged || tr.startState.field(trackField, false) !== tr.state.field(trackField) || tr.effects.some(e =>
        e.is(setFigures) || e.is(setBuiltMacros) || e.is(toggleChunkCode)
        || e.is(toggleStackCode) || e.is(toggleFenceCode) || e.is(toggleMathCode)
        || e.is(toggleHtmlCode) || e.is(toggleFrontMatterCode),
      )
      return touched ? blocks(tr.state, () => currentView) : value
    },
    provide: field => [
      EditorView.decorations.from(field),
      // A picture or chip is one object to the caret. A seam can stand for
      // whole paragraphs: Backspace at its edge must never erase it as one atom.
      EditorView.atomicRanges.compute([field], state => {
        const atoms = state.field(field).update({ filter: (_from, _to, deco) => !deco.spec.chapterSeam })
        return () => atoms
      }),
    ],
  })

  /** Visible-line styling + inline TeX / Pandoc spans / heading attrs: O(visible lines), zero shift on caret move. */
  const outlineLines = ViewPlugin.fromClass(class {
    decorations: DecorationSet
    constructor(view: EditorView) { this.decorations = this.build(view) }
    update(update: ViewUpdate) {
      const folds = foldedRanges(update.startState) !== foldedRanges(update.state)
      const effects = update.transactions.some(tr => tr.effects.some(e => e.is(setBuiltMacros) || e.is(toggleInlineMathLine)))
      if (update.docChanged || update.viewportChanged || folds || effects) this.decorations = this.build(update.view)
    }
    build(view: EditorView) {
      const { heading, context, inFence, inComment, isDivDelimiter, inProse } = view.state.field(outlineField)
      const { inlineMathCode } = view.state.field(figureState)
      const folded = foldedRanges(view.state)
      const ranges: Range<Decoration>[] = []
      for (const { from, to } of view.visibleRanges) {
        for (let pos = from; pos <= to;) {
          const line = view.state.doc.lineAt(pos)
          const n = line.number
          if (heading[n]) {
            const attrMatch = HEADING_ATTRS.exec(line.text)
            if (attrMatch) {
              ranges.push(Decoration.line({
                class: `cm-outline-heading cm-outline-h${heading[n]}`,
                attributes: {
                  style: `padding-left: ${Math.max(0, heading[n] - 1) * STEP_EM}em`,
                  title: attrMatch[0].trim(),
                },
              }).range(line.from))
            } else {
              ranges.push(headingLine[heading[n]].range(line.from))
            }
            const m = HEADING.exec(line.text)!
            ranges.push(marker.range(line.from, line.from + m[0].length))
            if (attrMatch) {
              // Leave the chapter wording itself in the editor, so edits go straight
              // into the attribute. Other heading metadata stays in its tooltip.
              const role = chapterHeadingValue(attrMatch[0])
              const start = line.from + attrMatch.index
              if (role) {
                ranges.push(hiddenSyntax.range(start, start + role.from))
                ranges.push(Decoration.mark({ class: 'cm-outline-chapter-heading', attributes: { title: 'Chapter heading' } }).range(start + role.from, start + role.to))
                ranges.push(hiddenSyntax.range(start + role.to, line.to))
              } else {
                ranges.push(hiddenSyntax.range(start, line.to))
              }
            }
          } else {
            const isComment = Boolean(inComment[n])
            const quote = QUOTE.test(line.text) && !inFence[n] && !isComment
            const lineDeco = isComment
              ? commentLine[context[n]]
              : (quote ? quoteLine : bodyLine)[context[n]]
            if (lineDeco) ranges.push(lineDeco.range(line.from))
            if (!inFence[n] && !isComment && !isDivDelimiter[n]) {
              const bullet = BULLET.exec(line.text)
              const range = bullet ? foldable(view.state, line.from, line.to) : null
              let hasRealChild = false
              if (bullet && range) {
                const endLine = view.state.doc.lineAt(range.to).number
                for (let k = n + 1; k <= endLine; k++) {
                  if (!isDivDelimiter[k] && view.state.doc.line(k).text.trim()) { hasRealChild = true; break }
                }
              }
              if (bullet && range && hasRealChild) {
                const at = line.from + bullet[1].length
                let isFolded = false
                folded.between(range.from, range.from, (a, b) => { if (a === range.from && b === range.to) isFolded = true })
                ranges.push(Decoration.replace({ widget: new BulletArrow(isFolded) }).range(at, at + 1))
              }
              // Hide trailing {fig-alt="..."} on Markdown image lines (image preview already shows it)
              if (line.text.includes('![')) {
                for (const m of line.text.matchAll(IMAGE_WITH_ATTRS)) {
                  const attrText = m[3]
                  const attrStart = line.from + m.index! + m[0].length - attrText.length
                  ranges.push(hiddenSyntax.range(attrStart, attrStart + attrText.length))
                }
              }
              // Inline Pandoc spans, Markdown links, inline KaTeX math, and emphasis
              if (line.text.includes('[') || line.text.includes('$') || line.text.includes('*')) {
                const tokens = scanOutlineInline(line.text)
                const spanTokens = tokens.filter((t): t is Extract<InlineToken, { kind: 'span' }> => t.kind === 'span')
                let hadRawMath = false
                for (const tok of tokens) {
                  if (tok.kind === 'span') {
                    const { className, style, title } = parseSpanStyle(tok.attrs, Boolean(inProse[n]))
                    const attributes: Record<string, string> = { title }
                    if (style) attributes.style = style
                    ranges.push(hiddenSyntax.range(line.from + tok.from, line.from + tok.from + 1))
                    ranges.push(Decoration.mark({ class: className, attributes }).range(line.from + tok.from + 1, line.from + tok.closeBracket))
                    ranges.push(hiddenSyntax.range(line.from + tok.closeBracket, line.from + tok.to))
                  } else if (tok.kind === 'link') {
                    ranges.push(hiddenSyntax.range(line.from + tok.from, line.from + tok.from + 1))
                    ranges.push(Decoration.mark({ class: 'cm-outline-link', attributes: { title: tok.url } }).range(line.from + tok.from + 1, line.from + tok.closeBracket))
                    ranges.push(hiddenSyntax.range(line.from + tok.closeBracket, line.from + tok.to))
                  } else if (tok.kind === 'math') {
                    if (inlineMathCode.has(n)) {
                      hadRawMath = true
                    } else {
                      const html = renderMath(view.state, tok.tex, false)
                      if (html) {
                        const parentSpan = spanTokens.find(s => tok.from >= s.from + 1 && tok.to <= s.closeBracket)
                        const styled = parentSpan ? parseSpanStyle(parentSpan.attrs, Boolean(inProse[n])) : null
                        const toggle = () => view.dispatch({ effects: toggleInlineMathLine.of(n) })
                        ranges.push(Decoration.replace({
                          widget: new InlineMathWidget(tok.tex, html, toggle, styled?.className || '', styled?.style || ''),
                        }).range(line.from + tok.from, line.from + tok.to))
                      }
                    }
                  } else if (tok.kind === 'bold' || tok.kind === 'italic') {
                    const mark = tok.kind === 'bold' ? boldMark : italicMark
                    ranges.push(marker.range(line.from + tok.from, line.from + tok.from + tok.markerLen))
                    ranges.push(mark.range(line.from + tok.from + tok.markerLen, line.from + tok.to - tok.markerLen))
                    ranges.push(marker.range(line.from + tok.to - tok.markerLen, line.from + tok.to))
                  }
                }
                if (hadRawMath) {
                  ranges.push(Decoration.widget({
                    widget: new SmallToggleBadge('math', 'Render inline TeX on this line', () => view.dispatch({ effects: toggleInlineMathLine.of(n) })),
                    side: 1,
                  }).range(line.to))
                }
              }
              // Quietly style Quarto shortcodes (`{{< include ... >}}`) and dim trailing hard-break `\`
              if (line.text.includes('{{<')) {
                for (const sm of line.text.matchAll(/\{\{<[^>\n]+>\}\}/g)) {
                  ranges.push(shortcodeMark.range(line.from + sm.index!, line.from + sm.index! + sm[0].length))
                }
              }
              if (line.text.endsWith('\\') && !line.text.endsWith('\\\\')) {
                ranges.push(marker.range(line.to - 1, line.to))
              }
            }
          }
          pos = line.to + 1
        }
      }
      return Decoration.set(ranges, true)
    }
  }, {
    decorations: plugin => plugin.decorations,
    eventHandlers: {
      mousedown(event, view) {
        const target = event.target as HTMLElement | null
        if (!target?.classList.contains('cm-outline-bullet-arrow')) return false
        const line = view.state.doc.lineAt(view.posAtDOM(target))
        const range = foldable(view.state, line.from, line.to)
        if (!range) return false
        let isFolded = false
        foldedRanges(view.state).between(range.from, range.from, (a, b) => { if (a === range.from && b === range.to) isFolded = true })
        view.dispatch({ effects: (isFolded ? unfoldEffect : foldEffect).of(range) })
        event.preventDefault()
        return true
      },
    },
  })

  // The built figures: the cells of the last build, by the line each chunk
  // opened on in the accepted source, mapped to chunks by order so editing
  // above a chunk does not detach its figure. A chunk with no built figure
  // yet shows its code. Also extracts any included TeX macros from the built HTML.
  const figureLoader = ViewPlugin.fromClass(class {
    alive = true
    constructor(view: EditorView) {
      currentView = view
      void this.load(view)
    }
    async load(view: EditorView) {
      if (!/\.qmd$/i.test(options.file) || !options.project) return
      try {
        const page = `${documentBase(options.project)}${options.file.replace(/\.qmd$/i, '.html')}`
        const [html, source] = await Promise.all([
          fetch(appendToken(page)).then(r => (r.ok ? r.text() : '')),
          fetch(appendToken(`${STORE_HTTP}/api/projects/${encodeURIComponent(options.project)}/source/${encodeURIComponent(options.file)}`)).then(r => (r.ok ? r.text() : '')),
        ])
        if (!this.alive || !html || !source) return
        const built = new DOMParser().parseFromString(html, 'text/html')
        const effects: StateEffect<unknown>[] = []
        const includedMacros = source.includes('include') ? await loadIncludedMacros(options.project, options.file, source) : {}
        const extractedMacros = {
          ...extractHtmlScriptMacros(html),
          ...extractQmdMacros(built.body?.textContent || html),
          ...includedMacros,
        }
        if (Object.keys(extractedMacros).length) effects.push(setBuiltMacros.of(extractedMacros))
        const chunkLines: number[] = []
        source.split('\n').forEach((text, i) => { if (R_FENCE.test(text)) chunkLines.push(i + 1) })
        const pageDir = page.slice(0, page.lastIndexOf('/') + 1)
        const figures: string[][] = chunkLines.map(() => [])
        // A chunk's output is its own cell (or an image carrying the line).
        // Other elements carry source lines too, and not always their own: a
        // fragment div after an `output: asis` chunk is tagged with that
        // chunk's lines while holding the next chunk's figure.
        for (const cell of built.querySelectorAll('.cell[data-source-line], img[data-source-line]')) {
          const ordinal = chunkLines.indexOf(Number(cell.getAttribute('data-source-line')))
          if (ordinal < 0) continue
          const images = cell.tagName === 'IMG' ? [cell] : [...cell.querySelectorAll('img')]
          for (const img of images) {
            const src = img.getAttribute('data-src') || img.getAttribute('src')
            if (src && !figures[ordinal].includes(src)) figures[ordinal].push(src)
          }
        }
        const resolved = figures.map(list => list.map(src => (/^(?:[a-z]+:|\/\/|\/)/i.test(src) ? src : appendToken(pageDir + src))))
        if (resolved.some(list => list.length)) effects.push(setFigures.of(resolved))
        if (this.alive && effects.length) view.dispatch({ effects })
      } catch {
        // No build yet, or none reachable: every chunk shows its code.
      }
    }
    update(update: ViewUpdate) { currentView = update.view }
    destroy() { this.alive = false; if (currentView) currentView = null }
  })

  const notifyTrackFocus = (state: EditorState) =>
    options.onTrackFocus?.(state.field(outlineField).tracks.length ? state.field(trackField).focus : null)
  const trackListener = ViewPlugin.fromClass(class {
    constructor(view: EditorView) { notifyTrackFocus(view.state) }
    update(update: ViewUpdate) {
      if (update.docChanged || update.startState.field(trackField, false) !== update.state.field(trackField)) notifyTrackFocus(update.state)
    }
  })
  return [outlineField, trackField, figureState, blockField, outlineLines, figureLoader, trackListener, EditorView.theme({
    '.cm-outline-heading': { fontFamily: 'var(--font-ui, sans-serif)', color: 'var(--text-bright)' },
    // Size and weight together mark the level, so neither is heavy.
    '.cm-outline-h1': { fontWeight: '600', fontSize: '1.15em' },
    '.cm-outline-h2': { fontWeight: '500', fontSize: '1.05em' },
    '.cm-outline-h3, .cm-outline-h4, .cm-outline-h5, .cm-outline-h6': { fontWeight: '500' },
    '.cm-outline-quote': { borderLeft: '3px solid var(--border, #8884)', fontStyle: 'italic' },
    '.cm-outline-comment': { opacity: '0.52', fontSize: '0.92em' },
    '.cm-outline-marker': { opacity: '0.3' },
    '.cm-outline-bold': { fontWeight: '600' },
    '.cm-outline-italic': { fontStyle: 'italic' },
    '.cm-outline-link': { textDecoration: 'underline', textDecorationStyle: 'dotted', textUnderlineOffset: '2px', color: 'var(--link, #58a6ff)' },
    '.cm-outline-shortcode': { opacity: '0.52', fontSize: '0.9em', fontFamily: 'var(--font-mono, monospace)' },
    '.cm-outline-bullet-arrow': { cursor: 'pointer', display: 'inline-block', width: '1ch', opacity: '0.7' },
    '.cm-outline-span-bg': { borderRadius: '3px', padding: '0 3px' },
    '.cm-outline-span-shadedpurple': { backgroundColor: 'rgba(226, 184, 248, 0.42)', borderRadius: '3px', padding: '0 3px' },
    '.cm-outline-span-groupa': { color: '#d9534f' },
    '.cm-outline-span-groupb': { color: '#00969a' },
    '.cm-outline-span-polla': { color: '#38a3d1' },
    '.cm-outline-span-pollb': { color: '#ef476f' },
    '.cm-outline-span-pollc': { color: '#118ab2' },
    '.cm-outline-span-polld': { color: '#059669' },
    '.cm-outline-span-blue': { color: '#2563eb' },
    '.cm-outline-span-step-cue:not(.cm-outline-prose-cue)': {
      display: 'inline-block',
      marginLeft: '0.35em',
      padding: '0 5px',
      fontSize: '0.82em',
      fontFamily: 'var(--font-ui, sans-serif)',
      color: 'var(--text-muted, #666)',
      border: '1px solid var(--border, #8884)',
      borderRadius: '999px',
      opacity: '0.82',
    },
    '.cm-outline-span-draft': { borderBottom: '1px dotted rgba(217, 119, 6, 0.55)' },
    '.cm-outline-prose-cue': { textDecoration: 'underline dotted', textUnderlineOffset: '0.2em', textDecorationColor: 'var(--text-muted, #888)' },
    '.cm-outline-chapter-heading, .cm-outline-span-role-label': { fontStyle: 'italic', fontWeight: '500' },
    '.cm-outline-chapter-heading': { marginLeft: '0.7em', paddingLeft: '0.7em', borderLeft: '1px solid var(--border, #8886)', color: 'var(--text-muted, #888)' },
    '.cm-outline-span-panel-label': { fontFamily: 'var(--font-ui, sans-serif)', fontWeight: '600' },
    '.cm-outline-solution-step': { display: 'grid', gap: '2px' },
    '.cm-outline-solution-step > span': { font: '500 0.85em var(--font-ui, sans-serif)' },
    '.cm-track-seam': { display: 'flex', alignItems: 'center', gap: '0.65em', margin: '0.3em 0', minHeight: '1.45em' },
    '.cm-track-seam::after': { content: '""', flex: '1', borderTop: '1px solid var(--border, #8885)' },
    '.cm-track-seam button': { background: 'transparent', padding: '0 2px', border: 'none', color: 'var(--text-muted, #888)', cursor: 'pointer', font: '500 0.85em var(--font-ui, sans-serif)' },
    '.cm-track-seam button:hover, .cm-track-seam button:focus-visible': { color: 'var(--text-bright, currentColor)', textDecoration: 'underline' },
    '.cm-track-seam button::before': { content: '"▸ "', display: 'inline-block', width: '1em' },
    '.cm-track-seam button[aria-expanded=true]::before': { content: '"▾ "' },
    '.cm-track-seam:has(button + button) button[data-track=slides][aria-expanded=true]::before': { content: '"▴ "' },
    '.cm-outline-span-todo': { backgroundColor: 'rgba(251, 191, 36, 0.25)', borderRadius: '3px', padding: '0 3px' },
    '.cm-outline-span-generic': { borderBottom: '1px dotted var(--border, #8885)' },
    '.cm-outline-math-inline': { cursor: 'pointer', display: 'inline-block', verticalAlign: 'baseline' },
    '.cm-outline-math-inline:hover': { backgroundColor: 'rgba(128, 128, 128, 0.08)', borderRadius: '3px' },
    '.cm-outline-math-inline .katex': { fontSize: '1.02em' },
    '.cm-outline-math-block': {
      position: 'relative',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      margin: '4px 0 6px 0',
      paddingRight: '8px',
      overflowX: 'auto',
    },
    '.cm-outline-math-rendered': { cursor: 'pointer', flex: '0 1 auto', minWidth: '0' },
    '.cm-outline-math-rendered .katex-display': { margin: '0.2em 0', textAlign: 'left' },
    '.cm-outline-math-rendered:hover': { backgroundColor: 'rgba(128, 128, 128, 0.06)', borderRadius: '4px' },
    '.cm-outline-math-toggle': { opacity: '0', transition: 'opacity 120ms ease', flex: 'none' },
    '.cm-outline-math-block:hover .cm-outline-math-toggle': { opacity: '0.75' },
    '.cm-outline-collapsed-block': { margin: '2px 0' },
    '.cm-outline-image': {
      display: 'inline-flex',
      flexWrap: 'wrap',
      gap: '6px',
      alignItems: 'flex-start',
      margin: '4px 0 8px 0',
      padding: '6px',
      borderRadius: '6px',
      border: '1px solid var(--border, #8883)',
      background: 'var(--bg-subtle, rgba(128, 128, 128, 0.03))',
    },
    // A fixed box, so an image arriving never moves the text under the caret or the pointer.
    '.cm-outline-image img': { width: 'min(100%, 320px)', height: '200px', objectFit: 'contain', background: 'white', borderRadius: '4px' },
    '.cm-outline-stack': {
      display: 'flex',
      gap: '6px',
      alignItems: 'flex-start',
      overflowX: 'auto',
      margin: '4px 0 8px 0',
      padding: '6px',
      borderRadius: '6px',
      border: '1px solid var(--border, #8883)',
      background: 'var(--bg-subtle, rgba(128, 128, 128, 0.03))',
    },
    '.cm-outline-stack img': { flex: 'none', width: '144px', height: '90px', objectFit: 'contain', background: 'white', borderRadius: '4px' },
    '.cm-outline-stack .cm-outline-image-toggle': { flex: 'none' },
    '.cm-outline-stack-html': { flex: 'none', width: '144px', height: '90px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', opacity: '0.7', border: '1px dashed var(--border, #8886)', borderRadius: '4px' },
    '.cm-outline-image-toggle': {
      fontSize: '10px',
      lineHeight: '1.35',
      padding: '1px 5px',
      fontFamily: 'var(--font-ui, sans-serif)',
      color: 'var(--text-muted, #666)',
      background: 'transparent',
      border: '1px solid var(--border, #8884)',
      borderRadius: '3px',
      opacity: '0.72',
      cursor: 'pointer',
    },
    '.cm-outline-image-toggle:hover': { opacity: '1' },
    '.cm-outline-fence-hidden': { height: '0', overflow: 'hidden', margin: '0', padding: '0', lineHeight: '0' },
    '.cm-outline-fence-badge': {
      display: 'inline-block',
      marginLeft: '0.5em',
      padding: '0 4px',
      fontSize: '10px',
      lineHeight: '1.35',
      fontFamily: 'var(--font-ui, sans-serif)',
      color: 'var(--text-muted, #666)',
      background: 'transparent',
      border: '1px solid var(--border, #8884)',
      borderRadius: '3px',
      opacity: '0.7',
      cursor: 'pointer',
      verticalAlign: 'middle',
    },
    '.cm-outline-fence-badge:hover': { opacity: '1' },
    '.cm-outline-fence-badge--raw': { opacity: '0.85' },
    '.cm-outline-fence-badge--line': { marginLeft: '0' },
    '.cm-outline-reading-picture': { width: 'min(100%, 320px)', margin: '6px 0 12px 20px' },
  })]
}

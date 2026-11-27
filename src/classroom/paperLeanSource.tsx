// The cited Lean file as one small page for the canvas: a heading that names
// what cites it, the whole file as published with the cited lines marked,
// and, in the app's quiet warning style, a note only when the build found
// the paper's quotation diverging. It is
// the source as published; nothing here claims it compiles.

import { leanTokens } from '../../shared/lean-highlight.mjs'
import type { LeanCheck } from '../leanReading'

export const LEAN_LINE = 18
/** A card's own width, and the height above its first line, in its pixels. */
export const LEAN_WIDTH = 560
export const LEAN_HEADER = 74
const HEADER = 64, PAD = 10, WIDTH = LEAN_WIDTH

const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

export interface LeanReference {
  line: number; label: string; top: number; before: string; text: string
  /** A reference longer than a row wraps; each visible piece is linked, and
   * piece 0 is its one keyboard and screen-reader destination. */
  piece?: number
  /** Which reference on the card this is: its pieces share it. */
  occurrence: number
}
export interface LeanPage { html: string; cssW: number; cssH: number; citedTop: number; warning: string | null; references: LeanReference[] }
/** The card's code font and where a line's text starts: for placing a link over one reference. */
export const LEAN_FONT = '12px ui-monospace,SFMono-Regular,Menlo,monospace'
export const LEAN_TEXT_LEFT = 10 + 4 * 12

const REFERENCE = /\\(?:[cC]ref|ref|eqref|autoref)\{([^{}]+)\}/g

// The width the code text has on each row, after the line-number column.
const TEXT_WIDTH = WIDTH - (10 + 4 * 12) - PAD - 4

interface Segment { text: string; style: string; reference?: { label: string } }

export function leanPage({ text, path, start, end, name, part, status, revision, names, measure, evidence = null }: {
  text: string; path: string; start: number; end: number; name: string | null; part: string; status: string; revision: string
  /** The Lean check this card's claim has, one line, where there is one. */
  evidence?: string | null
  /** What \Cref prints for a label the file refers to, where known. */
  names: Record<string, string | undefined>
  /** Width of text in the card's code font; the browser's own measurement. */
  measure?: (text: string) => number
}): LeanPage {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const warning = leanQuoteWarning(status)
  // What \Cref prints, where the paper names it; otherwise the file.
  const heading = name ? [name, part].filter(Boolean).join(' ') : path
  // Coloured by the official Lean 4 grammar, in the source editor's palette.
  const coloured = leanTokens(lines.join('\n'))
  const widthOf = measure || ((value: string) => Array.from(value).length * 7.2)
  const charWidths = new Map<string, number>()
  const charWidth = (char: string) => { if (!charWidths.has(char)) charWidths.set(char, widthOf(char)); return charWidths.get(char)! }
  const widthOfText = (value: string) => Array.from(value).reduce((sum, char) => sum + charWidth(char), 0)

  // A line is coloured segments; a TeX reference is one segment that reads as
  // the paper prints it.
  const segmentsOf = (index: number): Segment[] => (coloured[index] || []).flatMap(token => {
    const style = [token.color && token.color.toLowerCase() !== '#222222' ? `color:${token.color}` : '', token.fontStyle === 1 ? 'font-style:italic' : ''].filter(Boolean).join(';')
    const out: Segment[] = []
    let at = 0
    for (const match of token.content.matchAll(REFERENCE)) {
      if (match.index > at) out.push({ text: token.content.slice(at, match.index), style })
      out.push({ text: names[match[1]] || match[0], style, reference: { label: match[1] } })
      at = match.index + match[0].length
    }
    if (at < token.content.length) out.push({ text: token.content.slice(at), style })
    return out
  })

  // A long line wraps onto continuation rows rather than running out of the
  // card: every character stays visible. A reference is never split across
  // rows unless it is longer than a whole row.
  const rows: { line: number; first: boolean; segments: Segment[] }[] = []
  const references: LeanReference[] = []
  let occurrences = 0
  const firstRow: number[] = []
  lines.forEach((_line, index) => {
    firstRow[index] = rows.length
    let row = { line: index + 1, first: true, segments: [] as Segment[] }, used = 0
    const next = () => { rows.push(row); row = { line: index + 1, first: false, segments: [] }; used = 0 }
    const rowText = () => row.segments.map(segment => segment.text).join('')
    for (const segment of segmentsOf(index)) {
      if (segment.reference) {
        const width = widthOfText(segment.text)
        if (width <= TEXT_WIDTH) {
          // A reference that fits a row stays whole, moving to the next row if need be.
          if (used > 0 && used + width > TEXT_WIDTH) next()
          references.push({ line: index + 1, label: segment.reference.label, top: 0, before: rowText(), text: segment.text, occurrence: occurrences++, row: rows.length } as LeanReference & { row: number })
          row.segments.push(segment)
          used += width
          continue
        }
        // Longer than a row: it wraps by character like any text, and each
        // row's piece is linked to the same label.
        let part = '', pieces = 0
        const occurrence = occurrences++
        const place = () => {
          if (!part) return
          references.push({ line: index + 1, label: segment.reference!.label, top: 0, before: rowText(), text: part, piece: pieces++, occurrence, row: rows.length } as LeanReference & { row: number })
          row.segments.push({ ...segment, text: part })
          part = ''
        }
        for (const char of Array.from(segment.text)) {
          const charW = charWidth(char)
          if (used + charW > TEXT_WIDTH && (used > 0 || part)) { place(); next() }
          part += char
          used += charW
        }
        place()
        continue
      }
      let piece = ''
      for (const char of Array.from(segment.text)) {
        const width = charWidth(char)
        if (used + width > TEXT_WIDTH && (used > 0 || piece)) {
          if (piece) row.segments.push({ text: piece, style: segment.style })
          piece = ''
          next()
        }
        piece += char
        used += width
      }
      if (piece) row.segments.push({ text: piece, style: segment.style })
    }
    rows.push(row)
  })
  // An evidence line sits between the heading and the file.
  const top = HEADER + (evidence ? LEAN_LINE : 0)
  for (const reference of references as (LeanReference & { row: number })[]) {
    reference.top = top + PAD + reference.row * LEAN_LINE
    delete (reference as Partial<{ row: number }>).row
  }

  const body = rows.map(row => {
    const cited = row.line >= start && row.line <= end
    const content = row.segments.map(segment => {
      const inner = segment.reference ? `<span class="r">${escape(segment.text)}</span>` : escape(segment.text)
      return segment.style ? `<span style="${segment.style}">${inner}</span>` : inner
    }).join('')
    const number = row.first ? `<span class="n">${row.line}</span>` : '<span class="n k" aria-hidden="true">&#8618;</span>'
    return `<div class="l${cited ? ' c' : ''}${row.first ? '' : ' w2'}"${row.first && row.line === start ? ' id="cited"' : ''}>${number}${content || ' '}</div>`
  }).join('')
  const cssH = top + rows.length * LEAN_LINE + PAD * 2
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent;color:#222;font:13px/1.35 system-ui,sans-serif}
header{height:${HEADER - 12}px;padding:6px ${PAD}px;overflow:hidden}
header b{display:block;font-weight:inherit;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
header span{opacity:.6;font-size:12px}
.w{opacity:.55;font-size:11px}
pre{margin:0;padding:${PAD}px 0;font:12px/${LEAN_LINE}px ui-monospace,SFMono-Regular,Menlo,monospace}
.l{height:${LEAN_LINE}px;padding:0 ${PAD}px;white-space:pre}
.c{background:rgba(255,200,0,.14)}
.r{color:#5fa8a0;text-decoration:underline;text-decoration-style:dotted;font-style:normal}
.n{display:inline-block;width:3em;opacity:.4;text-align:right;margin-right:1em;font:inherit;font-style:normal}
.k{opacity:.3}
.e{height:${LEAN_LINE}px;padding:0 ${PAD}px;opacity:.6;font-size:11px;line-height:${LEAN_LINE}px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
</style></head><body><header><b>${escape(heading || path)}</b><span>${name ? `${escape(path)}, lines` : 'Lines'} ${start}–${end} · source as published at ${escape(revision.slice(0, 12))}</span>${
    warning ? ` <span class="w" role="note">&#9888; ${escape(warning)}</span>` : ''}</header>${
    evidence ? `<div class="e">${escape(evidence)}</div>` : ''}<pre>${body}</pre></body></html>`
  return { html, cssW: WIDTH, cssH, citedTop: top + PAD + firstRow[start - 1] * LEAN_LINE, warning, references }
}

/** The build's finding on a citation's quotation, in a reader's words, or null. */
export function leanQuoteWarning(status: string) {
  return status === 'differs' ? 'The quotation differs from the paper.'
    : status === 'unplaced' ? 'The quotation could not be found in the paper.' : null
}

/** What the reader is told about a claim's Lean check: its status in words, and whether it is a warning. */
export function leanCheckSummary(check: LeanCheck): { text: string; warning: boolean } {
  const short = (revision: string | null) => revision ? revision.slice(0, 12) : 'unknown'
  switch (check.status) {
    // The badge names the revision its evidence is for: a card pinned to that
    // revision keeps it, and it never reads as a claim about a later one.
    case 'checked': return { text: `Checked${check.checkedRevision ? ` at ${short(check.checkedRevision)}` : ''}${check.assumes.length ? ` · assumes ${check.assumes.join(', ')}` : ''}`, warning: false }
    case 'partial': return { text: `Partial: ${[check.admitted ? 'the proof admits a gap (sorry)' : '', check.part ? `covers only ${check.part}` : ''].filter(Boolean).join('; ')}${check.assumes.length ? ` · assumes ${check.assumes.join(', ')}` : ''}`, warning: true }
    case 'check-failed': return { text: `Check failed: ${check.error || 'the Lean run failed'}`, warning: true }
    case 'stale': return { text: `Stale: checked at revision ${short(check.checkedRevision)}; the Lean file has changed since`, warning: true }
    default: return { text: check.error ? `Not checked: ${check.error}` : 'Not checked', warning: true }
  }
}

/** The check's evidence in one line: what was run, on which bytes, when. */
export function leanCheckEvidence(check: LeanCheck) {
  if (!check.toolchain) return 'No Lean check record for this claim.'
  return [`Checked with ${check.toolchain}`, check.checkedRevision && `revision ${check.checkedRevision.slice(0, 12)}`,
    check.checkedSha256 && `sha256 ${check.checkedSha256.slice(0, 12)}`, check.checkedAt && `at ${check.checkedAt}`].filter(Boolean).join(' · ')
}

/**
 * A claim's Lean interface as one small page for the canvas: the claim as the
 * paper names it, the status of its Lean endpoint, the declaration, the
 * statement Lean checked, the named external inputs it assumes, and which
 * revision and toolchain the check ran on. Status is this endpoint's only;
 * nothing here speaks for the paper or the whole claim beyond it.
 */
export function leanInterfacePage({ check, name, label, revision, measure }: {
  check: LeanCheck; name: string | null; label: string
  /** The paper's current source revision. */
  revision: string
  measure?: (text: string) => number
}) {
  const summary = leanCheckSummary(check)
  const widthOf = measure || ((value: string) => Array.from(value).length * 7.2)
  // Rows the statement takes in the code font at the card's width.
  const statementRows = (check.statement || '').split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(widthOf(line) / (WIDTH - PAD * 2 - 4))), 0)
  const short = (value: string | null) => value ? value.slice(0, 12) : null
  const rows: [string, string][] = [
    ['Declaration', check.name ? `<code>${escape(check.name)}</code>` : 'The block names no single declaration.'],
    ['Statement', check.statement ? `<pre>${escape(check.statement)}</pre>` : check.status === 'check-failed' ? 'Lean did not elaborate it.' : 'Not available: Lean has not checked it.'],
    ['Assumes', check.assumes.length ? check.assumes.map(name => `<code>${escape(name)}</code>`).join(', ') + ' <span class="q">named external inputs</span>' : check.statement ? 'No named external inputs.' : '—'],
    ['Checked', check.toolchain ? `revision ${escape(short(check.checkedRevision) || 'not recorded')} · ${escape(check.toolchain)}` : 'No check record.'],
  ]
  if (check.status === 'stale') rows.push(['Current', `revision ${escape(short(revision) || 'unknown')}`])
  // The author's mappings onto other projects' claims: statements, not
  // evidence, and never given a revision they were checked at.
  const MAPPING_NOTE = 'author mapping — no Lean evidence · no checked revision'
  const wrapped = (text: string, width = WIDTH - PAD * 2) => Math.max(1, Math.ceil(text.length * 6.6 / width))
  // A Uses row wraps in its definition column, beside the 6.5em term column;
  // rows.length counts each once, mappingRows its further lines.
  let mappingRows = 0
  for (const mapping of check.mappings || []) {
    const via = mapping.declaration ? ` via ${mapping.declaration}` : ''
    mappingRows += wrapped(`${mapping.project}:${mapping.label}${via} ${MAPPING_NOTE}`, WIDTH - PAD * 2 - 6.5 * 13) - 1
    rows.push(['Uses', `<code>${escape(mapping.project)}:${escape(mapping.label)}</code>${mapping.declaration ? ` via <code>${escape(mapping.declaration)}</code>` : ''}`
      + ` <span class="q" data-mapping="author">${MAPPING_NOTE}</span>`])
  }
  const cssH = HEADER + LEAN_LINE * (wrapped(summary.text) + rows.length + mappingRows + statementRows + 1) + PAD * 2
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent;color:#222;font:13px/${LEAN_LINE}px system-ui,sans-serif}
header{height:${HEADER - 12}px;padding:6px ${PAD}px;overflow:hidden}
header b{display:block;font-weight:inherit;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.35}
header span{opacity:.6;font-size:12px}
.s{margin:0 ${PAD}px ${LEAN_LINE / 2}px}
.w{opacity:.55;font-size:11px}
dl{margin:0 ${PAD}px;display:grid;grid-template-columns:6.5em 1fr;row-gap:2px}
dt{opacity:.55;font-size:12px}
dd{margin:0;min-width:0}
code,pre{font:12px/${LEAN_LINE}px ui-monospace,SFMono-Regular,Menlo,monospace}
pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.q{opacity:.55;font-size:11px}
</style></head><body><header><b>${escape(name || label)}</b><span>Lean interface for this claim</span></header>${
    summary.warning ? `<p class="s w" role="note" data-status="${check.status}">&#9888; ${escape(summary.text)}</p>`
      : `<p class="s" data-status="${check.status}">${escape(summary.text)}</p>`}<dl>${
    rows.map(([term, value]) => `<dt>${term}</dt><dd>${value}</dd>`).join('')}</dl></body></html>`
  return { html, cssW: WIDTH, cssH, summary }
}

/** Another project's passage a published paper carries for an author mapping: upstream.json's row. */
export interface UpstreamPassage { project: string; label: string; revision: string; number: string | null; page: number; file: string; sha256: string; yTop: number | null; yBottom: number | null }

const PASSAGE_VIEW = 240
/**
 * The cited passage in another project, as one small page for the canvas: that
 * project's page at the revision it had when this paper was published, scrolled
 * to the label. The author mapped this claim onto it; nothing checked it, and
 * the card says so. The page is the snapshot's own copy, never the project's
 * current state.
 */
export function upstreamPassagePage({ passage, svg }: { passage: UpstreamPassage; svg: string }) {
  const viewBox = /viewBox="\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*"/.exec(svg)
  const pageW = viewBox ? Number(viewBox[1]) : 612, pageH = viewBox ? Number(viewBox[2]) : 792
  const scale = (WIDTH - PAD * 2) / pageW
  const middle = passage.yTop === null ? 0 : ((passage.yTop + (passage.yBottom ?? passage.yTop)) / 2) * scale
  const top = Math.max(0, Math.min(pageH * scale - PASSAGE_VIEW, middle - PASSAGE_VIEW / 3))
  const bytes = new TextEncoder().encode(svg)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  const title = `${passage.project} · ${passage.number ? `#${passage.number}` : passage.label}`
  const line = `current revision ${passage.revision.slice(0, 12)} when published · author mapping, not checked`
  const cssH = HEADER + PASSAGE_VIEW + PAD
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent;color:#222;font:13px/${LEAN_LINE}px system-ui,sans-serif}
header{height:${HEADER - 12}px;padding:6px ${PAD}px;overflow:hidden}
header b{display:block;font-weight:inherit;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.35}
header span{opacity:.6;font-size:12px}
.v{position:relative;height:${PASSAGE_VIEW}px;margin:0 ${PAD}px;overflow:hidden;background:#fff}
.v img{position:absolute;left:0;top:${-top}px;width:${WIDTH - PAD * 2}px}
</style></head><body><header><b>${escape(title)}</b><span data-upstream-revision="${escape(passage.revision)}">${escape(line)}</span></header>
<div class="v"><img alt="${escape(`${title}, page ${passage.page}`)}" src="data:image/svg+xml;base64,${btoa(binary)}"></div></body></html>`
  return { html, cssW: WIDTH, cssH, title, line }
}

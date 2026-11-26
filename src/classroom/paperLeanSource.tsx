// The cited Lean file as one small page for the canvas: a heading that names
// what cites it, the whole file as published with the cited lines marked,
// and, in the app's quiet warning style, a note only when the build found
// the paper's quotation diverging. It is
// the source as published; nothing here claims it compiles.

import { leanTokens } from '../../shared/lean-highlight.mjs'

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

export function leanPage({ text, path, start, end, name, part, status, revision, names, measure }: {
  text: string; path: string; start: number; end: number; name: string | null; part: string; status: string; revision: string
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
  for (const reference of references as (LeanReference & { row: number })[]) {
    reference.top = HEADER + PAD + reference.row * LEAN_LINE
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
  const cssH = HEADER + rows.length * LEAN_LINE + PAD * 2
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
</style></head><body><header><b>${escape(heading || path)}</b><span>${name ? `${escape(path)}, lines` : 'Lines'} ${start}–${end} · source as published at ${escape(revision.slice(0, 12))}</span>${
    warning ? ` <span class="w" role="note">&#9888; ${escape(warning)}</span>` : ''}</header><pre>${body}</pre></body></html>`
  return { html, cssW: WIDTH, cssH, citedTop: HEADER + PAD + firstRow[start - 1] * LEAN_LINE, warning, references }
}

/** The build's finding on a citation's quotation, in a reader's words, or null. */
export function leanQuoteWarning(status: string) {
  return status === 'differs' ? 'The quotation differs from the paper.'
    : status === 'unplaced' ? 'The quotation could not be found in the paper.' : null
}

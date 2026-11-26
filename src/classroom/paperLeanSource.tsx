// The cited Lean file as one small page for the canvas: a heading that names
// what cites it, the whole file as published with the cited lines marked,
// and, in the app's quiet warning style, a note only when the build found
// the paper's quotation diverging. It is
// the source as published; nothing here claims it compiles.

import { leanTokens } from '../leanHighlight'

export const LEAN_LINE = 18
const HEADER = 64, PAD = 10, WIDTH = 560

const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

export interface LeanPage { html: string; cssW: number; cssH: number; citedTop: number; warning: string | null }

export function leanPage({ text, path, start, end, name, part, status, revision }: {
  text: string; path: string; start: number; end: number; name: string | null; part: string; status: string; revision: string
}): LeanPage {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const warning = leanQuoteWarning(status)
  // What \Cref prints, where the paper names it; otherwise the file.
  const heading = name ? [name, part].filter(Boolean).join(' ') : path
  // Coloured by the official Lean 4 grammar, in the source editor's palette.
  const coloured = leanTokens(lines.join('\n'))
  const paint = (index: number) => (coloured[index] || []).map(token => {
    const style = [token.color && token.color.toLowerCase() !== '#222222' ? `color:${token.color}` : '', token.fontStyle === 1 ? 'font-style:italic' : ''].filter(Boolean).join(';')
    return style ? `<span style="${style}">${escape(token.content)}</span>` : escape(token.content)
  }).join('')
  const rows = lines.map((_line, index) => {
    const number = index + 1
    const cited = number >= start && number <= end
    return `<div class="l${cited ? ' c' : ''}"${number === start ? ' id="cited"' : ''}><span class="n">${number}</span>${paint(index) || ' '}</div>`
  }).join('')
  const cssH = HEADER + lines.length * LEAN_LINE + PAD * 2
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent;color:#222;font:13px/1.35 system-ui,sans-serif}
header{height:${HEADER - 12}px;padding:6px ${PAD}px;overflow:hidden}
header b{display:block;font-weight:inherit;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
header span{opacity:.6;font-size:12px}
.w{opacity:.55;font-size:11px}
pre{margin:0;padding:${PAD}px 0;font:12px/${LEAN_LINE}px ui-monospace,SFMono-Regular,Menlo,monospace}
.l{height:${LEAN_LINE}px;padding:0 ${PAD}px;white-space:pre;overflow:hidden}
.c{background:rgba(255,200,0,.14)}
.n{display:inline-block;width:3em;opacity:.4;text-align:right;margin-right:1em}
</style></head><body><header><b>${escape(heading || path)}</b><span>${name ? `${escape(path)}, lines` : 'Lines'} ${start}–${end} · source as published at ${escape(revision.slice(0, 12))}</span>${
    warning ? ` <span class="w" role="note">&#9888; ${escape(warning)}</span>` : ''}</header><pre>${rows}</pre></body></html>`
  return { html, cssW: WIDTH, cssH, citedTop: HEADER + PAD + (start - 1) * LEAN_LINE, warning }
}

/** The build's finding on a citation's quotation, in a reader's words, or null. */
export function leanQuoteWarning(status: string) {
  return status === 'differs' ? 'The quotation differs from the paper.'
    : status === 'unplaced' ? 'The quotation could not be found in the paper.' : null
}

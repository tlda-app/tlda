// The cited Lean file as one small page for the canvas: a heading that names
// what cites it, the whole file as published with the cited lines marked,
// and, in the app's quiet warning style, a note only when the build found
// the paper's quotation diverging. It is
// the source as published; nothing here claims it compiles.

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
  const rows = lines.map((line, index) => {
    const number = index + 1
    const cited = number >= start && number <= end
    return `<div class="l${cited ? ' c' : ''}"${number === start ? ' id="cited"' : ''}><span class="n">${number}</span>${escape(line) || ' '}</div>`
  }).join('')
  const cssH = HEADER + lines.length * LEAN_LINE + PAD * 2
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:#fff;color:#222;font:13px/1.35 system-ui,sans-serif}
header{height:${HEADER - 12}px;padding:6px ${PAD}px;border-bottom:1px solid #ddd;overflow:hidden}
header b{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
header span{color:#666;font-size:12px}
.w{opacity:.55;font-size:11px}
pre{margin:0;padding:${PAD}px 0;font:12px/${LEAN_LINE}px ui-monospace,SFMono-Regular,Menlo,monospace}
.l{height:${LEAN_LINE}px;padding:0 ${PAD}px;white-space:pre;overflow:hidden}
.c{background:rgba(255,200,0,.28)}
.n{display:inline-block;width:3em;color:#999;text-align:right;margin-right:1em}
</style></head><body><header><b>${escape(heading || path)}</b><span>${escape(path)}, lines ${start}–${end} · source as published at ${escape(revision.slice(0, 12))}</span>${
    warning ? ` <span class="w" role="note">&#9888; ${escape(warning)}</span>` : ''}</header><pre>${rows}</pre></body></html>`
  return { html, cssW: WIDTH, cssH, citedTop: HEADER + PAD + (start - 1) * LEAN_LINE, warning }
}

/** The build's finding on a citation's quotation, in a reader's words, or null. */
export function leanQuoteWarning(status: string) {
  return status === 'differs' ? 'The quotation differs from the paper.'
    : status === 'unplaced' ? 'The quotation could not be found in the paper.' : null
}

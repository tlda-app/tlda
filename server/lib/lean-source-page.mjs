import { leanSourceLocation } from '../../shared/lean-line-reference.mjs'
import { leanTokens } from '../../shared/lean-highlight.mjs'

function escapeText(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

// The caller supplies only the source already admitted by the upload or
// message-owner reader. A real fragment puts the cited line in view without JS.
// Without a line (a shared Lean file rather than a citation), the whole file
// is shown and nothing is marked.
export async function sendLeanSourcePage(res, file, { line, endLine }, read) {
  const whole = (line === undefined || line === '') && (endLine === undefined || endLine === '')
  if (whole && !/\.lean$/i.test(String(file))) return res.status(400).type('text').send('Expected a Lean file.')
  const ref = whole ? null : leanSourceLocation(file, line, endLine)
  if (!whole && !ref) return res.status(400).type('text').send('Expected a Lean file and a positive source line.')
  const text = await read()
  const lines = text.split(/\r?\n/)
  const finalNewline = text.endsWith('\n')
  if (finalNewline || !text) lines.pop()
  const headers = {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    'X-Content-Type-Options': 'nosniff',
  }
  if (whole) {
    const title = escapeText(String(file).split(/[\\/]/).pop())
    return res.set(headers).type('html').send(`<!doctype html><meta charset="utf-8"><title>${title}</title>
<style>body{font:1rem/1.5 monospace}</style>
<header>${title}</header><pre>${escapeText(lines.join('\n'))}${finalNewline ? '\n' : ''}</pre>`)
  }
  const last = ref.endLine || ref.line
  if (last > lines.length) {
    return res.status(404).type('text').send(`${file} has ${lines.length} lines. The cited location ${line} is unavailable.`)
  }
  const before = lines.slice(0, ref.line - 1).join('\n')
  const cited = lines.slice(ref.line - 1, last).join('\n')
  const after = lines.slice(last).join('\n')
  const title = escapeText(`${file}:${line}${endLine ? '-' + endLine : ''}`)
  return res.set(headers).type('html').send(`<!doctype html><meta charset="utf-8"><title>${title}</title>
<style>body{font:1rem/1.5 monospace}mark{scroll-margin-block:25vh}</style>
<header>${title}</header><pre>${escapeText(before)}${ref.line > 1 ? '\n' : ''}<mark id="L${ref.line}">${escapeText(cited)}</mark>${last < lines.length ? '\n' : ''}${escapeText(after)}${finalNewline ? '\n' : ''}</pre>`)
}

function escapeAttribute(text) {
  return escapeText(text).replaceAll('"', '&quot;')
}

// A Lean file filed as a project document is served at `/docs` like a
// Markdown document: rendered from the current source on each request,
// coloured by the official Lean grammar. Each line carries `id="L<n>"`, the
// fragment a cited Lean line already uses, and `data-source-line`, which the
// rendered-page Cmd-click reads to open the source editor at that line.
// How the app draws Lean code: flat, in the official grammar's colours.
export const LEAN_CODE_STYLE = "margin: 0; font: 0.8rem/1.55 'SF Mono', 'Fira Mono', monospace; white-space: pre; overflow-x: auto;"

function renderTokenContent(text, tooltips) {
  if (!tooltips?.size || !text) return escapeText(text)
  const parts = text.split(/([A-Za-z_][A-Za-z0-9_'.]*)/)
  return parts.map((part, idx) => {
    if (idx % 2 === 1 && tooltips.has(part)) {
      return `<span class="lean-ns" title="${escapeAttribute(tooltips.get(part))}">${escapeText(part)}</span>`
    }
    return escapeText(part)
  }).join('')
}

/** Lean source as coloured line spans. `anchors` gives each line its
 *  `id="L<n>"` and `data-source-line`, for a page that is the file itself.
 *  `dimLines` optionally marks boilerplate line indices (0-based) with class
 *  `lean-bp` and an optional hover tooltip (when a Map of index → title).
 *  `tooltips` optionally annotates shortened identifiers with full names on hover. */
export function leanLinesHtml(source, { anchors = true, dimLines = null, tooltips = null } = {}) {
  const lines = leanTokens(source)
  if (source.endsWith('\n') || !source) lines.pop()
  return lines.map((tokens, index) => {
    const isDim = dimLines instanceof Map ? dimLines.has(index) : Boolean(dimLines?.has(index))
    const tip = dimLines instanceof Map ? dimLines.get(index) : null
    const cls = isDim ? 'line lean-bp' : 'line'
    const titleAttr = tip ? ` title="${escapeAttribute(tip)}"` : ''
    return `<span class="${cls}"${anchors ? ` id="L${index + 1}" data-source-line="${index + 1}"` : ''}${titleAttr}>${tokens.map(token => {
      const italic = token.fontStyle & 1 ? ';font-style:italic' : ''
      return `<span style="color:${escapeAttribute(String(token.color || ''))}${italic}">${renderTokenContent(token.content, tooltips)}</span>`
    }).join('')}</span>`
  }).join('\n')
}

/** A Lean excerpt inside another page (a Markdown section): the same drawing,
 *  with no box behind it whatever that page's own code style is. Pass
 *  `wrap: true` for narrow side-by-side columns so long lines wrap instead of
 *  clipping. */
export function leanCodeBlockHtml(source, { wrap = false, dimLines = null, tooltips = null } = {}) {
  const style = wrap
    ? LEAN_CODE_STYLE.replace('white-space: pre; overflow-x: auto;', 'white-space: pre-wrap; overflow-wrap: anywhere;')
    : LEAN_CODE_STYLE
  return `<pre style="${style} background: transparent; padding: 0;"><code class="language-lean">${leanLinesHtml(source, { anchors: false, dimLines, tooltips })}</code></pre>`
}

export function renderLeanDocumentHtml({ source, title }) {
  const body = leanLinesHtml(source)
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeText(String(title))}</title>
  <style>
    html, body { background: transparent; }
    body { color: #222222; margin: 0; padding: 48px 40px 80px; }
    pre { ${LEAN_CODE_STYLE} }
    .line:target { background: rgba(255, 213, 79, 0.35); }
  </style>
</head>
<body data-tlda-lean>
<pre><code class="language-lean">${body}${source.endsWith('\n') ? '\n' : ''}</code></pre>
</body>
</html>`
}

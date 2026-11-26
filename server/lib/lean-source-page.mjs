import { leanSourceLocation } from '../../shared/lean-line-reference.mjs'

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

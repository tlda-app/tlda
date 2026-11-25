import katex from 'katex'
import { baseMacros } from '../shared/katex-base-macros.mjs'

export type QuoteChange = { start: number; end: number }
const escape = (text: string) => text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!))
const highlightStyle = 'background-color: #fff3b0'

/** The parser supplies localized source spans; the view never guesses a diff. */
function markedSource(text: string, changes: QuoteChange[], offset = 0): string {
  let cursor = 0, html = ''
  for (const range of changes) {
    const start = Math.max(0, range.start - offset), end = Math.min(text.length, range.end - offset)
    if (start < cursor || end <= start || start >= text.length) continue
    html += escape(text.slice(cursor, start)) + `<mark>${escape(text.slice(start, end))}</mark>`
    cursor = end
  }
  return html + escape(text.slice(cursor))
}

function renderMath(tex: string, changes: QuoteChange[], offset: number, displayMode: boolean, macros: Record<string, string>): string {
  const local = changes.filter(range => range.start < offset + tex.length && range.end > offset)
  let marked = tex, canMark = true
  // Wrap complete, independently renderable atoms only. Wrapping an argument
  // command such as \frac would change its meaning; that case retains the
  // original rendered expression and highlights its exact source below.
  for (const range of [...local].reverse()) {
    const start = range.start - offset, end = range.end - offset
    const token = tex.slice(start, end)
    if (start < 0 || end > tex.length || !/^(?:[A-Za-z0-9+\-=<>|.,:;!?]|\\[A-Za-z]+)$/.test(token)) { canMark = false; break }
    try {
      const atom = katex.renderToString(token, { throwOnError: true, trust: false, macros: { ...baseMacros, ...macros } })
      const visible = atom.split('class="katex-html"')[1]?.replace(/<[^>]*>/g, '').replace(/^.*?>/, '').trim()
      if (!visible) { canMark = false; break }
    } catch { canMark = false; break }
    marked = marked.slice(0, start) + `\\htmlStyle{${highlightStyle}}{${token}}` + marked.slice(end)
  }
  try {
    const html = katex.renderToString(canMark ? marked : tex, { displayMode, throwOnError: true, strict: 'ignore', macros: { ...baseMacros, ...macros },
      trust: context => context.command === '\\htmlStyle' && 'style' in context && context.style === highlightStyle })
    return html + (!canMark && local.length ? `<span style="display:block;font:12px monospace">Changed source: ${markedSource(tex, local, offset)}</span>` : '')
  } catch {
    // Unknown author macros remain inspectable, never replaced with a guessed
    // meaning from the currently active paper's different-version preamble.
    return `<code>${markedSource(tex, local, offset)}</code>`
  }
}

export function renderReadingPassage(text: string, suppliedChanges: QuoteChange[] = [], macros: Record<string, string> = {}): string {
  const changes = suppliedChanges.filter(r => Number.isInteger(r.start) && Number.isInteger(r.end) && r.start >= 0 && r.end > r.start && r.end <= text.length).sort((a, b) => a.start - b.start)
  const math = /(?<!\\)(\$\$)([\s\S]*?)(?<!\\)\$\$|(?<!\\)\$([^$\n]+?)(?<!\\)\$|\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]/g
  let cursor = 0, html = ''
  for (const match of text.matchAll(math)) {
    html += markedSource(text.slice(cursor, match.index), changes, cursor)
    const content = match[2] ?? match[3] ?? match[4] ?? match[5]
    const prefix = match[1] || match[0].slice(0, 2) === '\\(' || match[0].slice(0, 2) === '\\[' ? 2 : 1
    html += renderMath(content, changes, match.index + prefix, !!match[1] || match[5] !== undefined, macros)
    cursor = match.index + match[0].length
  }
  return html + markedSource(text.slice(cursor), changes, cursor)
}

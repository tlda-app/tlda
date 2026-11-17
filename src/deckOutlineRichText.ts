import katex, { type KatexOptions } from 'katex'
import 'katex/dist/katex.min.css'

export type KatexMacroMap = NonNullable<KatexOptions['macros']>
export type OutlineRichHtml = { __html: string }

// Kept by a component's useMemo for one source/macro/query scope. React compares
// this prop by identity; a fresh object resets innerHTML even for the same text.
export function createOutlineRichHtmlRenderer(macros: KatexMacroMap, highlightQuery?: string) {
  const rendered = new Map<string, OutlineRichHtml>()
  return (text: string): OutlineRichHtml => {
    let html = rendered.get(text)
    if (!html) {
      html = { __html: renderOutlineRichHtml(text, macros, highlightQuery) }
      rendered.set(text, html)
    }
    return html
  }
}

interface KatexMacroExpander {
  consumeArgs(numArgs: number): unknown[][]
  pushTokens(tokens: unknown[]): void
}

export const FALLBACK_TIP_MACROS: KatexMacroMap = {
  '\\texttip': ctx => {
    const expander = ctx as KatexMacroExpander
    const args = expander.consumeArgs(2)
    expander.pushTokens(args[0])
    return ''
  },
  '\\mathtip': ctx => {
    const expander = ctx as KatexMacroExpander
    const args = expander.consumeArgs(2)
    expander.pushTokens(args[0])
    return ''
  },
  '\\class': ctx => {
    const expander = ctx as KatexMacroExpander
    const args = expander.consumeArgs(2)
    expander.pushTokens(args[1])
    return ''
  },
}

export function extractQmdMacros(tex: string): Record<string, string> {
  const out: Record<string, string> = {}
  const newcommandRe = /\\newcommand\{\\(\w+)\}(?:\[(\d+)\])?\{/g
  let match: RegExpExecArray | null
  while ((match = newcommandRe.exec(tex)) !== null) {
    const name = match[1]
    const argCount = match[2] ? Number(match[2]) : 0
    const start = newcommandRe.lastIndex
    let end = start
    let depth = 1
    while (end < tex.length && depth > 0) {
      if (tex[end] === '\\') {
        end += 2
        continue
      }
      if (tex[end] === '{') depth++
      if (tex[end] === '}') depth--
      end++
    }
    if (depth !== 0) continue
    let body = tex.slice(start, end - 1)
    if (argCount > 0) {
      body = body
        .replace(/#(?!#)(.)/g, (full, next: string) => {
          const paramIdx = Number(next)
          return Number.isInteger(paramIdx) && paramIdx >= 1 && paramIdx <= argCount
            ? full
            : `##${next}`
        })
        .replace(/\\hashmark(?![A-Za-z])/g, '##')
    } else {
      body = body.replace(/\\hashmark(?![A-Za-z])/g, '#')
    }
    if (name !== 'hashmark') {
      out[`\\${name}`] = body
    }
    newcommandRe.lastIndex = end
  }
  const opRe = /\\DeclareMathOperator(\*?)\{\\(\w+)\}\{([^}]+)\}/g
  while ((match = opRe.exec(tex)) !== null) {
    out[`\\${match[2]}`] = match[1] === '*' ? `\\operatorname*{${match[3]}}` : `\\operatorname{${match[3]}}`
  }
  return out
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function highlightEscapedPlainText(safeHtml: string, rawQuery?: string): string {
  const q = (rawQuery || '').trim()
  if (!q) return safeHtml
  const escapedQ = escapeHtml(q)
  if (!escapedQ) return safeHtml
  const re = new RegExp(`(${escapeRegExp(escapedQ)})`, 'gi')
  // Only highlight outside HTML tags (`<strong>`, `<em>`)
  return safeHtml
    .split(/(<[^>]+>)/g)
    .map(part => (part.startsWith('<') ? part : part.replace(re, '<mark class="deck-library-mark">$1</mark>')))
    .join('')
}

/**
 * Render inline/display LaTeX math (`$...$` / `$$...$$`), inline code,
 * lightweight bold/italic emphasis, and optional search-query `<mark>` highlights.
 */
export function renderOutlineRichHtml(
  text: string,
  macros: KatexMacroMap = {},
  highlightQuery?: string,
): string {
  if (!text) return ''
  const tokens: string[] = []
  const stash = (html: string) => {
    const idx = tokens.length
    tokens.push(html)
    return `@@TLDAOUTLINETOK${idx}@@`
  }

  const mergedMacros: KatexMacroMap = { ...FALLBACK_TIP_MACROS, ...macros }

  // 1. Inline code spans
  let work = text.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    stash(`<code>${highlightEscapedPlainText(escapeHtml(code), highlightQuery)}</code>`),
  )

  // 2. Display math $$...$$
  work = work.replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex: string) => {
    try {
      return stash(
        katex.renderToString(tex.trim(), {
          displayMode: true,
          throwOnError: false,
          strict: false,
          macros: { ...mergedMacros },
        }),
      )
    } catch {
      return stash(`<code>${escapeHtml(tex)}</code>`)
    }
  })

  // 3. Inline math $...$
  work = work.replace(/\$(?:\\.|[^$\n\\])+\$/g, (full: string) => {
    const tex = full.slice(1, -1)
    try {
      return stash(
        katex.renderToString(tex.trim(), {
          displayMode: false,
          throwOnError: false,
          strict: false,
          macros: { ...mergedMacros },
        }),
      )
    } catch {
      return stash(`<code>${escapeHtml(tex)}</code>`)
    }
  })

  // 4. Escape remaining plain text and apply lightweight **bold** / *italic* + optional search highlight
  let safe = escapeHtml(work)
  safe = safe.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  safe = safe.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
  safe = highlightEscapedPlainText(safe, highlightQuery)

  // 5. Restore stashed HTML
  return safe.replace(/@@TLDAOUTLINETOK(\d+)@@/g, (_m, idx: string) => tokens[Number(idx)] ?? '')
}

import katex from 'katex'
import type MarkdownIt from 'markdown-it'
import { getActiveMacros } from './katexMacros'

export function renderMarkdownMathWith(text: string, showErrors: boolean, md: MarkdownIt): string {
  const katexOptions = { macros: getActiveMacros(), throwOnError: true }
  const placeholders: string[] = []

  const renderMath = (content: string, displayMode: boolean): string => {
    try {
      return katex.renderToString(content.trim(), { ...katexOptions, displayMode })
    } catch (e) {
      if (!showErrors) return ''
      const msg = String((e as { message?: unknown }).message || e || 'parse error').replace(/</g, '&lt;')
      return displayMode
        ? `<div style="color:#b91c1c;font-size:11px;margin:4px 0">${msg}</div>`
        : `<span style="color:#b91c1c;font-size:11px">${msg}</span>`
    }
  }

  const makeToken = (html: string): string => {
    const idx = placeholders.length
    placeholders.push(html)
    // Alphanumeric token survives markdown-it untouched. Padded with letters
    // so markdown-it doesn't see digits-only and treat as a list/ordinal.
    return `MATHPLACEHOLDERZZZ${idx}ZZZ`
  }

  // Replace display math first ($$...$$), then inline ($...$).
  // Standalone display math (on its own line) gets blank-line padding so
  // markdown-it treats it as its own paragraph. Inline display math (inside
  // a bullet or sentence) stays inline to avoid breaking list structure.
  let processed = text.replace(/\$\$([\s\S]+?)\$\$/g, (_m, content, offset) => {
    const token = makeToken(renderMath(content, true))
    const before = text.slice(Math.max(0, offset - 1), offset)
    const afterEnd = offset + _m.length
    const after = text.slice(afterEnd, afterEnd + 1)
    const standalone = (offset === 0 || before === '\n') && (afterEnd >= text.length || after === '\n')
    return standalone ? `\n\n${token}\n\n` : token
  })
  processed = processed.replace(/\$([^$\n]+)\$/g, (_m, content) => {
    return makeToken(renderMath(content, false))
  })

  // Render the whole thing as markdown in one pass so paragraph/inline
  // structure is correct.
  let html = md.render(processed)

  // Swap placeholders back. Display-math placeholders end up in their own
  // <p>...</p>; unwrap those so the KaTeX block isn't nested in a paragraph.
  html = html.replace(/<p>\s*(MATHPLACEHOLDERZZZ\d+ZZZ)\s*<\/p>/g, '$1')
  html = html.replace(/MATHPLACEHOLDERZZZ(\d+)ZZZ/g, (_m, idx) => placeholders[Number(idx)] || '')

  return html
}

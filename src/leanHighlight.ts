// Lean 4 colouring from the official grammar (leanprover's vscode-lean4
// TextMate grammar, as Shiki distributes it), run with Shiki's JavaScript
// regex engine: no WebAssembly, and only this grammar is bundled. It colours
// text; it never runs or checks Lean.
import { createHighlighterCoreSync, type HighlighterCore, type ThemedToken } from '@shikijs/core'
import { createJavaScriptRegexEngine } from '@shikijs/engine-javascript'
import lean from '@shikijs/langs/lean'

// The grammar's line-comment rule includes `source.lean4.markdown`, a grammar
// the Shiki package does not ship; with the include unresolved, no `--`
// comment is recognised at all. An empty grammar under that name lets the
// rule work: comments are comments, their Markdown is not sub-coloured.
const leanCommentMarkdown = { name: 'lean4-markdown', scopeName: 'source.lean4.markdown', patterns: [], repository: {} }

// The source editor's palette (FleetSourceEditorShape's sourceHighlightStyle).
const theme = {
  name: 'tlda-source', type: 'light' as const,
  colors: { 'editor.foreground': '#222222', 'editor.background': '#00000000' },
  tokenColors: [
    { scope: ['comment'], settings: { foreground: '#8a8f98', fontStyle: 'italic' } },
    { scope: ['keyword', 'storage.modifier', 'keyword.other'], settings: { foreground: '#c0607a' } },
    { scope: ['storage.type', 'support.type'], settings: { foreground: '#9a7fd1' } },
    { scope: ['string', 'constant.numeric', 'constant.character'], settings: { foreground: '#c08a3e' } },
    { scope: ['entity.name', 'entity.name.function'], settings: { foreground: '#6aa0e0' } },
  ],
}

let highlighter: HighlighterCore | null = null

/** Lines of coloured tokens for Lean source. */
export function leanTokens(code: string): ThemedToken[][] {
  highlighter ??= createHighlighterCoreSync({ themes: [theme], langs: [leanCommentMarkdown, ...lean], engine: createJavaScriptRegexEngine() })
  return highlighter.codeToTokens(code, { lang: 'lean', theme: 'tlda-source' }).tokens
}

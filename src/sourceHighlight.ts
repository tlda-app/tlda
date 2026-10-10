import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags as t } from '@lezer/highlight'

// Colours for the source editor's syntax tree. Nothing installed one, so the
// language parsed the file and the tokens were drawn in the plain text colour.
//
// The colours are the theme's own variables rather than a palette of ours, so
// each theme (light and dark) supplies values it already reads well in; the
// fallbacks only apply where a theme defines none.
const sourceHighlight = syntaxHighlighting(HighlightStyle.define([
  { tag: [t.keyword, t.operator], color: 'var(--purple, #8e6bd1)' },
  { tag: t.heading, color: 'var(--blue, #4a86c8)', fontWeight: '600' },
  { tag: [t.className, t.typeName], color: 'var(--cyan, #2a9ba6)' },
  { tag: [t.variableName, t.number], color: 'var(--orange, #c97a2b)' },
  { tag: [t.processingInstruction, t.meta], color: 'var(--yellow, #b8902c)' },
  { tag: [t.string, t.special(t.string)], color: 'var(--green, #3f9b5b)' },
  { tag: [t.link, t.url], color: 'var(--blue, #4a86c8)' },
  { tag: [t.comment, t.bracket], color: 'var(--text-dim, #8888a0)' },
  { tag: t.comment, fontStyle: 'italic' },
]))

// Only where the parser's reading of the file is the file's own: in TeX a `%` is
// a comment, in a `.qmd` it is a percent sign in prose, and the same parser
// draws the rest of that line as a comment. Other files keep today's colours.
const TEX_FAMILY = /\.(tex|sty|cls|bib|ltx|dtx)$/i

export function sourceHighlightFor(file: string) {
  return TEX_FAMILY.test(file) ? sourceHighlight : []
}

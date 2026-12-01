/**
 * Quarto support for the source editor, from CodeMirror's own pieces.
 *
 * Markdown already folds headings (to the end of the section), fenced code
 * and list items, so bullets fold by level with nothing added here. What
 * Markdown does not know is Quarto's own syntax: `:::` divs, `{.class}`
 * attributes and `#|` cell options. Those get one fold rule and three marks.
 *
 * R chunks start folded: in a deck, more than half the source can be chunk
 * code that never appears on a slide. A chunk that arrives later, from another
 * editor's edit, folds too, and every fold keeps to the structure it stands
 * for (`structuralFolds`).
 */
import { type Extension } from '@codemirror/state'
import { Decoration, EditorView, MatchDecorator, ViewPlugin, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { LanguageDescription, LanguageSupport, StreamLanguage, bracketMatching, foldEffect, foldGutter, foldKeymap, foldService } from '@codemirror/language'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { autocompletion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { deckPageRoutes, deckSlides } from '../sourceSlideHover'
import { rChunkRanges } from './source-editor-chunks'
import { deferredStructuralFolds, foldDepthKeymap, quartoCodeFolding } from './source-editor-fold'

// legacy-modes types its parsers against @codemirror/streamparser; the parser
// objects are the ones StreamLanguage takes.
const streamLanguage = (parser: unknown) => StreamLanguage.define(parser as Parameters<typeof StreamLanguage.define>[0])

const chunkLanguages = [
  LanguageDescription.of({
    name: 'r',
    alias: ['R', '{r}'],
    load: () => import('@codemirror/legacy-modes/mode/r').then(m => new LanguageSupport(streamLanguage(m.r))),
  }),
  LanguageDescription.of({
    name: 'yaml',
    alias: ['yml'],
    load: () => import('@codemirror/legacy-modes/mode/yaml').then(m => new LanguageSupport(streamLanguage(m.yaml))),
  }),
]

// A fence's info string is `{r}`, `{r label}` or `r`. Markdown hands over the
// whole info; the language is its first word without the brace.
function chunkLanguage(info: string) {
  const name = info.replace(/^\{/, '').split(/[\s,}]/, 1)[0]
  return LanguageDescription.matchLanguageName(chunkLanguages, name, true)
}

const DIV_FENCE = /^\s*(:{3,})/

// `:::` to its matching close. Pandoc closes a div with a fence at least as
// long as the opener's colons that carries no attributes.
const quartoDivFold = foldService.of((state, lineStart) => {
  const line = state.doc.lineAt(lineStart)
  const open = DIV_FENCE.exec(line.text)
  if (!open || !/\S/.test(line.text.slice(open[0].length))) return null
  let depth = 0
  for (let n = line.number + 1; n <= state.doc.lines; n++) {
    const text = state.doc.line(n).text
    const fence = DIV_FENCE.exec(text)
    if (!fence) continue
    if (/\S/.test(text.slice(fence[0].length))) depth += 1
    else if (depth > 0) depth -= 1
    else return { from: line.to, to: state.doc.line(n).to }
  }
  return null
})

const quartoMarks = [
  { re: /^\s*:{3,}.*$/g, cls: 'cm-quarto-div' },
  { re: /\{[.#][^{}\n]*\}/g, cls: 'cm-quarto-attr' },
  { re: /^#\|.*$/g, cls: 'cm-quarto-option' },
]

function marksPlugin(re: RegExp, cls: string) {
  const decorator = new MatchDecorator({ regexp: re, decoration: Decoration.mark({ class: cls }) })
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet
    constructor(view: EditorView) { this.decorations = decorator.createDeco(view) }
    update(update: ViewUpdate) { this.decorations = decorator.updateDeco(update, this.decorations) }
  }, { decorations: v => v.decorations })
}

const quartoTheme = EditorView.theme({
  '.cm-quarto-div': { color: '#9a7fd1' },
  '.cm-quarto-attr': { color: '#8a8f98' },
  '.cm-quarto-option': { color: '#8a8f98', fontStyle: 'italic' },
  '.cm-foldGutter .cm-gutterElement': { cursor: 'pointer', opacity: '0.7' },
  '.cm-foldPlaceholder': {
    backgroundColor: 'transparent',
    border: '1px solid var(--glass-5, rgba(255,255,255,0.12))',
    color: 'var(--text-dim, #8888a0)',
    padding: '0 4px',
  },
  '.cm-foldPlaceholder--notes': {
    border: '1px dashed var(--glass-5, rgba(255,255,255,0.14))',
    borderRadius: '3px',
    color: 'var(--text-dim, #8888a0)',
    opacity: '0.78',
    fontSize: '0.92em',
    padding: '0 5px',
    marginLeft: '4px',
    cursor: 'pointer',
  },
  '.cm-foldPlaceholder--notes:hover': {
    opacity: '1',
    color: 'var(--text-bright, #c0c0d4)',
  },
})

// Completion only inside a place link, never for ordinary words: the deck
// pages after `/docs/`, and a deck's slides after `.html#`.
function placeLinkCompletions(context: CompletionContext): CompletionResult | null {
  const slide = context.matchBefore(/\/docs\/[^\s)"'\]#]+?\.html#[\w.:-]*/)
  if (slide) {
    const hash = slide.text.indexOf('#')
    const options = deckSlides(slide.text.slice(0, hash)).map(s => ({ label: s.id, detail: s.title, type: 'text' }))
    return options.length ? { from: slide.from + hash + 1, options, validFor: /^[\w.:-]*$/ } : null
  }
  const page = context.matchBefore(/\/docs\/[^\s)"'\]#]*/)
  if (page) {
    const options = deckPageRoutes().map(route => ({ label: route, type: 'text' }))
    return options.length ? { from: page.from, options, validFor: /^\/docs\/[^\s)"'\]#]*$/ } : null
  }
  return null
}

/** Markdown and Quarto editing: highlighting, folding, bracket matching. */
export function quartoEditing(): Extension {
  return [
    markdown({ base: markdownLanguage, codeLanguages: chunkLanguage, completeHTMLTags: false }),
    autocompletion({ override: [placeLinkCompletions], icons: false }),
    quartoDivFold,
    quartoCodeFolding(),
    ...quartoMarks.map(m => marksPlugin(m.re, m.cls)),
    foldGutter(),
    deferredStructuralFolds,
    keymap.of(foldKeymap),
    keymap.of(foldDepthKeymap),
    bracketMatching(),
    quartoTheme,
  ]
}

/** Fold every R chunk. Run once when a file opens. */
export function foldRChunks(view: EditorView) {
  const effects = rChunkRanges(view.state).map(range => foldEffect.of(range))
  if (effects.length) view.dispatch({ effects })
}

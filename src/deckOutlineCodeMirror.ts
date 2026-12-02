// CodeMirror for editing a deck outline. The outline view renders without it
// and needs it only in its Edit mode, so DeckOutlineView loads it then.
import {
  Decoration,
  EditorView,
  GutterMarker,
  MatchDecorator,
  ViewPlugin,
  gutter,
  keymap,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view'
import { EditorState, Prec, RangeSetBuilder, type Extension } from '@codemirror/state'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { MergeView } from '@codemirror/merge'
import { vim, getCM, Vim } from '@replit/codemirror-vim'
import { vimEscapeBeforeCompletion } from './shapes/source-editor-history'

export { EditorView, EditorState, MergeView }

// The id token every outline line ends in. It stays in the text, so moving or
// rewriting a line keeps it, and is drawn small and faint so it does not
// compete with the outline itself.
const ID_TOKEN_RE = /[ \t]*\{(?:#[^{}]*|[^{}]*\b(?:from|rev)=[^{}]*)\}[ \t]*$/g

const idTokens = new MatchDecorator({
  regexp: ID_TOKEN_RE,
  decoration: match => Decoration.mark({
    class: /\b(?:from|rev)=/.test(match[0]) ? 'cm-outline-id cm-outline-id--copied' : 'cm-outline-id',
  }),
})

const idTokenPlugin = ViewPlugin.fromClass(class {
  decorations: DecorationSet
  constructor(view: EditorView) {
    this.decorations = idTokens.createDeco(view)
  }
  update(update: ViewUpdate) {
    this.decorations = idTokens.updateDeco(update, this.decorations)
  }
}, { decorations: plugin => plugin.decorations })

function lineClasses(text: string): string | null {
  const heading = text.match(/^(#{1,2})[ \t]/)
  const classes: string[] = []
  if (heading) classes.push(heading[1].length === 1 ? 'cm-outline-section' : 'cm-outline-slide')
  else if (/^[ \t]*[-*+][ \t]/.test(text)) classes.push('cm-outline-beat')
  else return null
  const token = text.match(/\{([^{}]*)\}[ \t]*$/)?.[1] || ''
  if (/(^|\s)\.locked(\s|$)/.test(token)) classes.push('cm-outline-locked')
  if (/(^|\s)\.library(\s|$)/.test(token)) classes.push('cm-outline-library')
  return classes.join(' ')
}

const linePlugin = ViewPlugin.fromClass(class {
  decorations: DecorationSet
  constructor(view: EditorView) {
    this.decorations = this.build(view)
  }
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged) this.decorations = this.build(update.view)
  }
  build(view: EditorView) {
    const builder = new RangeSetBuilder<Decoration>()
    for (const { from, to } of view.visibleRanges) {
      for (let pos = from; pos <= to;) {
        const line = view.state.doc.lineAt(pos)
        const cls = lineClasses(line.text)
        if (cls) builder.add(line.from, line.from, Decoration.line({ class: cls }))
        pos = line.to + 1
      }
    }
    return builder.finish()
  }
}, { decorations: plugin => plugin.decorations })

class EyeMarker extends GutterMarker {
  toDOM() {
    const el = document.createElement('span')
    el.className = 'cm-outline-eye'
    el.textContent = '◉'
    el.title = 'Hover to preview this entry'
    return el
  }
}
const eyeMarker = new EyeMarker()

export interface OutlineEditorOptions {
  doc: string
  useVim: boolean
  onChange?: (doc: string) => void
  /** Hovering a line's eye: show what the line stands for. */
  onPeek?: (lineText: string, anchor: HTMLElement) => void
  onPeekEnd?: (event: MouseEvent) => void
  extensions?: Extension[]
}

function leaveVimModeWithEscape(view: EditorView): boolean {
  const cm = getCM(view)
  const vimState = cm?.state.vim
  if (!cm || !(vimState?.insertMode || vimState?.visualMode)) return false
  Vim.handleKey(cm, '<Esc>', 'user')
  return true
}

const outlineTheme = EditorView.theme({
  '&': { height: '100%', fontSize: '13px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: '"SF Mono", Menlo, Monaco, "Courier New", monospace', lineHeight: '1.55' },
  '.cm-content': { padding: '10px 0' },
  '.cm-gutters': { backgroundColor: 'transparent', border: 'none' },
  '.cm-outline-eye-gutter .cm-gutterElement': { padding: '0 4px 0 6px', cursor: 'default' },
})

export function createOutlineEditor(parent: HTMLElement, options: OutlineEditorOptions): EditorView {
  const extensions = [
    ...(options.useVim ? [vim(), vimEscapeBeforeCompletion(leaveVimModeWithEscape)] : []),
    history(),
    keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
    EditorView.lineWrapping,
    outlineTheme,
    idTokenPlugin,
    linePlugin,
    ...(options.extensions ?? []),
    ...(options.onPeek ? [gutter({
      class: 'cm-outline-eye-gutter',
      lineMarker: (view, block) => (lineClasses(view.state.doc.lineAt(block.from).text) ? eyeMarker : null),
      domEventHandlers: {
        mouseover: (view, block, event) => {
          const target = (event.target as HTMLElement | null)?.closest('.cm-gutterElement') as HTMLElement | null
          if (target && options.onPeek) options.onPeek(view.state.doc.lineAt(block.from).text, target)
          return false
        },
        mouseout: (_view, _block, event) => {
          options.onPeekEnd?.(event as MouseEvent)
          return false
        },
      },
    })] : []),
    // Every key typed in the outline is the outline's: none reaches the
    // canvas as a shortcut, and Escape does not take focus away (tldraw's
    // container answers Escape by focusing itself).
    Prec.highest(EditorView.domEventHandlers({
      keydown: event => {
        event.stopPropagation()
        return false
      },
    })),
    EditorView.updateListener.of(update => {
      if (update.docChanged) options.onChange?.(update.state.doc.toString())
    }),
  ]
  return new EditorView({
    state: EditorState.create({ doc: options.doc, extensions }),
    parent,
  })
}

/** A read-only side-by-side diff of two texts, unchanged stretches folded. */
export function createReadOnlyMerge(parent: HTMLElement, a: string, b: string): MergeView {
  const readOnly = [EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.lineWrapping, outlineTheme]
  return new MergeView({
    a: { doc: a, extensions: readOnly },
    b: { doc: b, extensions: readOnly },
    parent,
    collapseUnchanged: { margin: 3, minSize: 6 },
    highlightChanges: true,
    gutter: true,
  })
}

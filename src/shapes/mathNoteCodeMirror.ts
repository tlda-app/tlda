// CodeMirror for editing a math note. A note renders from markdown and KaTeX
// and needs this only while it is being edited, so MathNoteShape loads it then
// rather than carrying CodeMirror in the main chunk.
import { EditorView, keymap } from '@codemirror/view'
import { EditorState, Prec } from '@codemirror/state'
import { vim, getCM, Vim, CodeMirror as CM5 } from '@replit/codemirror-vim'
import { latex } from 'codemirror-lang-latex'

export { EditorView, EditorState, keymap, Prec, vim, getCM, Vim, CM5, latex }

// On a touch device the on-screen keyboard stays down while editing; see
// _isTouchDevice in MathNoteShape.
export function noKeyboardOnTouch(isTouchDevice: boolean) {
  return isTouchDevice ? [EditorView.contentAttributes.of({ inputmode: 'none' })] : []
}

// CodeMirror theme: minimal, transparent, monospace
export const cmTheme = EditorView.theme({
  '&': {
    backgroundColor: 'transparent',
    height: '100%',
  },
  '.cm-content': {
    fontFamily: '"SF Mono", Menlo, Monaco, "Courier New", monospace',
    fontSize: '13px',
    padding: '8px',
    color: '#1a1a1a',
    caretColor: '#1a1a1a',
  },
  '.cm-gutters': { display: 'none' },
  '&.cm-focused': { outline: 'none' },
  '.cm-activeLine': { backgroundColor: 'rgba(0,0,0,0.04)' },
  '.cm-selectionBackground, ::selection': { backgroundColor: 'rgba(0,0,0,0.15) !important' },
  '.cm-panels': { fontSize: '12px' },
  '.cm-panels input': { fontFamily: 'monospace', fontSize: '12px' },
  '.cm-tooltip-autocomplete': {
    opacity: '0.5',
    fontSize: '11px',
    border: '1px solid rgba(0,0,0,0.1)',
    boxShadow: '0 1px 3px rgba(0,0,0,0.08)',
  },
})

// A held key as typing: a character, Enter or Backspace at the selection.
// Returns whether the key was one of those.
function typeKey(view: EditorView, e: KeyboardEvent): boolean {
  const { from, to } = view.state.selection.main
  const insert = e.key === 'Enter' ? '\n' : e.key.length === 1 && !e.metaKey && !e.ctrlKey ? e.key : null
  if (insert != null) {
    view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length } })
    return true
  }
  if (e.key === 'Backspace') {
    if (from !== to || from > 0) {
      const start = from === to ? from - 1 : from
      view.dispatch({ changes: { from: start, to }, selection: { anchor: start } })
    }
    return true
  }
  return false
}

// Keys typed into a note while this module was loading, replayed into its
// editor in order as if typed there. With vim on, a key goes to vim except
// while vim is in insert mode, where typing is plain text as it is live.
// Returns false when a key asked to leave the editor (Escape, outside vim's
// insert mode), which ends the replay.
export function replayHeldKeys(view: EditorView, keys: KeyboardEvent[], useVim: boolean): boolean {
  const cm = useVim ? getCM(view) : null
  for (const e of keys) {
    if (cm) {
      const vimState = cm.state.vim ?? undefined
      const insertMode = !!vimState?.insertMode
      const key = Vim.vimKeyFromEvent(e, vimState)
      if (key === '<Esc>' && !insertMode) return false
      if (insertMode && typeKey(view, e)) continue
      if (key) Vim.handleKey(cm, key, 'user')
      continue
    }
    if (e.key === 'Escape') return false
    typeKey(view, e)
  }
  return true
}

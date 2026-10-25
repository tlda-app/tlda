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

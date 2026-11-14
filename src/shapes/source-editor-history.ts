import { EditorState, Prec, Transaction, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { undo, undoDepth } from '@codemirror/commands'

/** Record the actual caret before undo, rather than letting history infer the
 * redo selection from the original insertion boundary. A remote insertion at
 * that same boundary makes the inferred position ambiguous after mapping. */
export function undoPreservingRedoSelection(target: Pick<EditorView, 'state' | 'dispatch'>): boolean {
  if (!undoDepth(target.state)) return false
  target.dispatch(target.state.update({ selection: target.state.selection, userEvent: 'select' }))
  return undo(target)
}

/**
 * A collaborator's edit arrives in the editor as an ordinary transaction, so
 * history() would record it as the local user's own and the next undo would
 * delete their text. Keep it out of the undo stack; history still maps it, so
 * local undo and redo land on the right text around it.
 */
export function remoteEditsStayOutOfHistory(isApplyingRemoteEdit: () => boolean): Extension {
  return EditorState.transactionExtender.of(() => (
    isApplyingRemoteEdit() ? { annotations: Transaction.addToHistory.of(false) } : null
  ))
}

/**
 * Cmd-Z / Cmd-Y in a Vim editor run Vim's own undo and redo, which only work in
 * normal mode. Leave insert mode, run it, and re-enter insert mode if the
 * person was typing, so undo does not silently turn their next keystrokes into
 * normal-mode commands.
 *
 * Leaving insert mode moves the cursor one character left, and nothing moves it
 * back when there was nothing to undo. With a `selection` guard, a call that
 * left the document unchanged puts the selection back as it was.
 */
export type EditorSelectionGuard<T> = {
  capture: () => T
  documentChanged: (before: T) => boolean
  restore: (before: T) => void
}

export function vimUndoRedoKeepingMode<T = never>(
  handleKey: (key: string) => unknown,
  wasInsertMode: boolean,
  redoRequested: boolean,
  selection?: EditorSelectionGuard<T>,
): void {
  const before = selection?.capture()
  handleKey('<Esc>')
  handleKey(redoRequested ? '<C-r>' : 'u')
  if (wasInsertMode) handleKey('i')
  if (selection && !selection.documentChanged(before as T)) selection.restore(before as T)
}

/** The guard for a CodeMirror view: the document and selection before the call. */
export function viewSelectionGuard(view: Pick<EditorView, 'state' | 'dispatch'>): EditorSelectionGuard<EditorState> {
  return {
    capture: () => view.state,
    documentChanged: (before) => !view.state.doc.eq(before.doc),
    restore: (before) => view.dispatch({ selection: before.selection }),
  }
}

/**
 * The LaTeX language extension installs autocompletion, whose Escape binding
 * runs before Vim's. While a completion popup is open or pending, Escape closed
 * the popup and never reached Vim, so the editor stayed in insert mode, and the
 * event kept bubbling up to tldraw, which took focus away from the editor.
 *
 * Run Vim's Escape first when Vim is in insert or visual mode. In a Vim editor
 * Escape is always Vim's key, so it never bubbles out of the editor: tldraw's
 * container keydown answers Escape with `container.focus()` whatever has focus,
 * and in normal mode, where Vim treats Escape as a no-op, that took focus out of
 * the editor and sent every following command to the canvas. The handler
 * returns false so Vim's own binding and the completion binding still run.
 */
export function vimEscapeBeforeCompletion(leaveVimMode: (view: EditorView) => boolean): Extension {
  return Prec.highest(EditorView.domEventHandlers({
    keydown: (event, view) => handleEscapeForVim(event, view, leaveVimMode),
  }))
}

export function handleEscapeForVim(
  event: Pick<KeyboardEvent, 'key' | 'stopPropagation'>,
  view: EditorView,
  leaveVimMode: (view: EditorView) => boolean,
): boolean {
  if (event.key !== 'Escape') return false
  leaveVimMode(view)
  event.stopPropagation()
  return false
}

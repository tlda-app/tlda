import { EditorState, Transaction, type Extension } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'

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

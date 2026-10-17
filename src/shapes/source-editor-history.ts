import { EditorState, Transaction, type Extension } from '@codemirror/state'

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
 */
export function vimUndoRedoKeepingMode(
  handleKey: (key: string) => unknown,
  wasInsertMode: boolean,
  redoRequested: boolean,
): void {
  handleKey('<Esc>')
  handleKey(redoRequested ? '<C-r>' : 'u')
  if (wasInsertMode) handleKey('i')
}

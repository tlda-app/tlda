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

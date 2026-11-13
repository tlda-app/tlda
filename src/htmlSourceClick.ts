import { openSource } from './sourceEditorJump'
import { showSourceJumpNotice } from './texsync'

/** The existing Cmd-click convention, on the rendered HTML block itself.
 * Cmd-Shift-click opens the other editor (browser or local). */
export function attachHtmlSourceClick(doc: Document, projectName: string, sourceFile: string, noticeDoc?: Document) {
  const click = (event: MouseEvent) => {
    if (event.button !== 0 || !(event.metaKey || event.ctrlKey) || event.altKey) return
    const win = doc.defaultView || (typeof window !== 'undefined' ? window : null)
    const selection = win?.getSelection?.()
    if (selection && !selection.isCollapsed && String(selection).trim().length > 0) return
    const target = event.target as Element | null
    if (
      !target?.closest ||
      target.closest('a[href],button,input,textarea,select,[contenteditable="true"],.doc-link,[role="button"],[role="tab"],[role="link"]')
    ) {
      return
    }
    const block = target.closest<HTMLElement>('[data-source-line], [data-line], [id^="line-"]')
    event.preventDefault()
    event.stopImmediatePropagation()
    const fail = (reason: string) =>
      showSourceJumpNotice(
        `Could not open this passage in the source editor (${projectName}, ${sourceFile || 'source file unavailable'}): ${reason}`,
        noticeDoc || doc,
      )
    if (!block) {
      fail('The clicked passage has no source location in this rendered document.')
      return
    }
    const rawLine = block.dataset.sourceLine || block.getAttribute('data-line') || block.id.match(/^line-(\d+)$/)?.[1]
    const line = Number(rawLine)
    if (!Number.isInteger(line) || line < 1) {
      fail(`The clicked passage has an invalid source line: ${rawLine || block.id}.`)
      return
    }
    const file =
      block.closest('[data-source-file]')?.getAttribute('data-source-file') ||
      doc.documentElement?.getAttribute('data-source-file') ||
      doc.body?.getAttribute('data-source-file') ||
      sourceFile
    if (!file) {
      fail(`The clicked passage names source line ${line}, but no source file.`)
      return
    }
    const column = Number(block.getAttribute('data-source-column') || block.getAttribute('data-column'))
    void openSource(projectName, file, line, column > 0 ? column : undefined, event.shiftKey)
  }
  doc.addEventListener('click', click, true)
  return () => doc.removeEventListener('click', click, true)
}

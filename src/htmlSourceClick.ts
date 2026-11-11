import { openSource } from './sourceEditorJump'

/** The existing Cmd-click convention, on the rendered HTML block itself.
 * Cmd-Shift-click opens the other editor (browser or local). */
export function attachHtmlSourceClick(doc: Document, projectName: string, sourceFile: string) {
  const click = (event: MouseEvent) => {
    if (event.button !== 0 || !(event.metaKey || event.ctrlKey) || event.altKey) return
    const target = event.target as Element | null
    if (!target?.closest || target.closest('input,textarea,select,[contenteditable="true"]')) return
    const block = target.closest<HTMLElement>('[data-source-line], [id^="line-"]')
    if (!block && target.closest('a[href]')) return
    event.preventDefault()
    event.stopImmediatePropagation()
    const fail = (reason: string) => window.alert(`Could not open this passage in the source editor (${projectName}, ${sourceFile || 'source file unavailable'}): ${reason}`)
    if (!block) {
      fail('The clicked passage has no source location in this rendered document.')
      return
    }
    const line = Number(block.dataset.sourceLine || block.id.match(/^line-(\d+)$/)?.[1])
    if (!Number.isInteger(line) || line < 1) {
      fail(`The clicked passage has an invalid source line: ${block.dataset.sourceLine || block.id}.`)
      return
    }
    const file = block.closest('[data-source-file]')?.getAttribute('data-source-file') || sourceFile
    if (!file) {
      fail(`The clicked passage names source line ${line}, but no source file.`)
      return
    }
    const column = Number(block.getAttribute('data-source-column'))
    void openSource(projectName, file, line, column > 0 ? column : undefined, event.shiftKey)
  }
  doc.addEventListener('click', click, true)
  return () => doc.removeEventListener('click', click, true)
}

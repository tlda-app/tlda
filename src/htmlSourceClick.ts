import { openInEditor } from './texsync'

/** The existing Cmd-click convention, on the rendered HTML block itself. */
export function attachHtmlSourceClick(doc: Document, projectName: string, sourceFile: string) {
  const click = (event: MouseEvent) => {
    if (event.button !== 0 || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
    const target = event.target as Element | null
    if (!target?.closest || target.closest('input,textarea,select,[contenteditable="true"]')) return
    const block = target.closest<HTMLElement>('[data-source-line], [id^="line-"]')
      || target.closest('.scroll-page')?.querySelector<HTMLElement>('[data-source-line], [id^="line-"]')
    if (!block) return
    const line = Number(block.dataset.sourceLine || block.id.match(/^line-(\d+)$/)?.[1])
    if (!Number.isInteger(line) || line < 1) return
    const file = block.closest('[data-source-file]')?.getAttribute('data-source-file') || sourceFile
    if (!file) return
    event.preventDefault()
    event.stopImmediatePropagation()
    const column = Number(block.getAttribute('data-source-column'))
    void openInEditor(projectName, file, line, column > 0 ? column : undefined)
  }
  doc.addEventListener('click', click, true)
  return () => doc.removeEventListener('click', click, true)
}

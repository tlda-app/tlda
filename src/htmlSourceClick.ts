import { openSource } from './sourceEditorJump'
import { showSourceJumpNotice } from './texsync'
import { parseDocPlace } from '../shared/doc-place.mjs'

/** A filed column or an inline document card showing this project's current page. */
export function filedSourcePath(
  shape: { props: { url?: string; source?: string }; meta: Record<string, unknown> },
  project: string, displayed: URL, inlineCard: boolean,
) {
  const { source, url } = shape.props
  if (!source || !url || !/\.(md|markdown|lean)$/i.test(source) || shape.meta.markdownPartState) return null
  if (!inlineCard && (shape.meta.materializedDoc !== project || shape.meta.materializedProjectPath !== source)) return null
  try {
    const address = new URL(url, window.location.href)
    if (address.origin !== window.location.origin || displayed.origin !== address.origin || displayed.pathname !== address.pathname) return null
    const page = parseDocPlace(address.pathname)
    if (!page || page.version || decodeURIComponent(page.project) !== project) return null
    // Direct inline cards carry the filed source name without column metadata.
    // A .lean suffix stays in the rendered name; a Markdown suffix is replaced.
    const output = shape.meta.materializedFile || source.replace(/\.(md|markdown)$/i, '') + '.html'
    if (decodeURIComponent(page.file) !== output) return null
    return source
  } catch { return null }
}

/** The existing Cmd-click convention, on the rendered HTML block itself.
 * Cmd-Shift-click opens the other editor (browser or local). */
export function htmlSourceClick(doc: Document, projectName: string, sourceFile: string, noticeDoc?: Document) {
  return (event: MouseEvent, target = event.target as Element | null) => {
    if (event.button !== 0 || !(event.metaKey || event.ctrlKey) || event.altKey) return
    const win = doc.defaultView || (typeof window !== 'undefined' ? window : null)
    const selection = win?.getSelection?.()
    if (selection && !selection.isCollapsed && String(selection).trim().length > 0) return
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
}

export function attachHtmlSourceClick(doc: Document, projectName: string, sourceFile: string, noticeDoc?: Document) {
  const click = htmlSourceClick(doc, projectName, sourceFile, noticeDoc)
  doc.addEventListener('click', click, true)
  return () => doc.removeEventListener('click', click, true)
}

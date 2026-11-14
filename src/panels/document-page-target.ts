import type { Editor, TLPageId } from 'tldraw'

/**
 * The TLDraw page a document page's shape stands on, when its shape is not
 * loaded yet. Its declared page is not always a page: the first chapter is
 * placed on the editor's default page (createHtmlShapes' reuseDefaultPage),
 * so its own id names nothing, and switching to it left the viewer on no page
 * at all. A declared page that does not exist is never a target.
 */
export function existingDocumentPageId(editor: Pick<Editor, 'getPages'>, declared: string | undefined, pageNum: number): TLPageId | undefined {
  if (!declared) return undefined
  const pages = editor.getPages()
  if (pages.some(page => page.id === declared)) return declared as TLPageId
  return pageNum === 1 ? pages[0]?.id : undefined
}

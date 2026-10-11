import type { Editor } from 'tldraw'
import { htmlSourceLineAnchorAtCanvasY } from './htmlSourceAnchors'

/** Which project, and which past build if any, a rendered page's URL serves. */
export function renderedPageRef(url: string): { project: string; version: string | null } | null {
  const match = String(url || '').match(/\/docs\/([^/?#]+)\/(?:history\/shadow-([0-9a-f]{7,40})\/quarto\/)?/i)
  if (!match) return null
  return { project: decodeURIComponent(match[1]), version: match[2] || null }
}

/**
 * Where a point lands on an embedded copy of another document (a card's page,
 * parked on this canvas): which project and build, which file and line. Null
 * when the point is not on one, or the page has not drawn its lines yet.
 */
export function embeddedCopyAt(editor: Editor, x: number, y: number) {
  for (const shape of editor.getCurrentPageShapes()) {
    if ((shape.type as string) !== 'html-page' || !(shape.meta as any)?.spatialWorldDocument) continue
    const bounds = editor.getShapePageBounds(shape.id)
    if (!bounds || x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) continue
    const ref = renderedPageRef(String((shape.props as any)?.url || ''))
    if (!ref) continue
    const anchor = htmlSourceLineAnchorAtCanvasY(shape as any, bounds, y)
    return {
      project: ref.project,
      version: ref.version,
      pageShapeId: String(shape.id),
      ...(anchor && anchor.anchored ? { file: anchor.file, line: anchor.line } : {}),
    }
  }
  return null
}

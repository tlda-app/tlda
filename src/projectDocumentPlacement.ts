import type { Editor, TLShapeId } from 'tldraw'
import {
  placeSpatialDocument,
  spatialDocumentIdentity,
  spatialDocumentShapeId,
  spatialMapActivationSource,
  spatialWorldDocuments,
  type SpatialDocumentNode,
} from './spatialDocumentWorld'
import { type ProjectDocument, unplacedProjectDocuments, withoutBook } from './projectDocumentRules'

export { firstDeclaredRootNode, unplacedProjectDocuments, type ProjectDocument } from './projectDocumentRules'

/**
 * Every document of a project is a column on its canvas.
 *
 * A project is a set of documents, each with its own format, and none is the
 * project's "main" one. The document the build writes as pages (a paper's
 * TeX targets, a deck, a book's chapters) is placed by its own loader at the
 * origin; every other declared root -- a note beside a paper, a TeX paper
 * beside a deck, a filed PDF or Lean file -- is placed here as a column beside
 * it, once, by its identity, and stays where it was put.
 */



/** The project's documents, in the order its roots are declared. */
export async function fetchProjectDocuments(projectName: string): Promise<ProjectDocument[]> {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectName)}/files`)
  if (!response.ok) throw new Error(`${projectName}: its documents could not be listed (HTTP ${response.status})`)
  const payload = await response.json()
  return Array.isArray(payload?.documents) ? payload.documents : []
}



/** The project's declared roots, in the order it declares them. */
async function fetchDeclaredRoots(projectName: string): Promise<string[]> {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectName)}`)
  if (!response.ok) throw new Error(`${projectName}: its record could not be read (HTTP ${response.status})`)
  const record = await response.json()
  return (Array.isArray(record?.documentRoots) ? record.documentRoots : [])
    .map((root: unknown) => typeof root === 'string' ? root : (root as { path?: unknown } | null)?.path)
    .filter((path: unknown): path is string => typeof path === 'string' && path.length > 0)
}

/** The output paths the canvas already shows, whether as built pages or as columns. */
export function placedProjectPaths(editor: Editor, projectName: string, nodes: SpatialDocumentNode[]): Set<string> {
  // The built document's map node carries no path; its pages' URLs do.
  const prefix = `/docs/${encodeURIComponent(projectName)}/`
  const builtPaths = editor.getCurrentPageShapes().flatMap(anyShape => {
    const shape = anyShape as { type: string, meta?: Record<string, unknown>, props: unknown }
    if (shape.type !== 'html-page' || shape.meta?.spatialWorldDocument || shape.meta?.temporaryMarkdownColumn) return []
    const url = String((shape.props as { url?: unknown }).url || '')
    const pathname = url ? new URL(url, window.location.href).pathname : ''
    return pathname.startsWith(prefix) ? [decodeURIComponent(pathname.slice(prefix.length))] : []
  })
  return new Set([
    ...builtPaths,
    ...nodes.flatMap(node => node.documentRef.path ? [node.documentRef.path] : []),
  ].flatMap(path => [path, withoutBook(path)]))
}

/** Put one document on the canvas as a column beside `source`, unless it is already there. */
export function placeProjectDocument(editor: Editor, projectName: string, document: ProjectDocument, source: SpatialDocumentNode): TLShapeId {
  const url = `/docs/${encodeURIComponent(projectName)}/${document.outputFile}`
  const identity = spatialDocumentIdentity(document.title, url, { materializedFile: document.outputFile })
  const shapeId = spatialDocumentShapeId(identity)
  // The page names its source file, as every other document page does: notes
  // anchored to source read it (annotationSourceAnchor). A page placed before
  // it was set gets it now.
  const existing = editor.getShape(shapeId) as { props?: { source?: string } } | undefined
  if (existing && document.sourceFile && !existing.props?.source) {
    editor.run(() => editor.updateShape({ id: shapeId, type: 'html-page', props: { source: document.sourceFile } } as never), { ignoreShapeLock: true })
  }
  if (!existing) {
    const bounds = placeSpatialDocument(editor, identity, source, { w: 800, h: 1200 }, editor.getViewportPageBounds().center)
    editor.createShape({
      id: shapeId,
      type: 'html-page',
      x: bounds.x,
      y: bounds.y,
      isLocked: true,
      props: { w: 800, h: 1200, url, ...(document.sourceFile ? { source: document.sourceFile } : {}) },
      meta: {
        spatialWorldDocument: true,
        spatialWorldIdentity: identity,
        spatialWorldTitle: document.title,
        materializedDoc: projectName,
        materializedFile: document.outputFile,
      },
    } as never)
  }
  return shapeId
}

/**
 * Place every document of the project that is not on the canvas yet, and
 * return the project's documents and its map nodes after placing them.
 */
export async function placeEveryProjectDocument(editor: Editor, projectName: string, projectTitle?: string) {
  const [documents, roots] = await Promise.all([fetchProjectDocuments(projectName), fetchDeclaredRoots(projectName)])
  const before = spatialWorldDocuments(editor, projectName, projectTitle)
  const source = spatialMapActivationSource(editor, before)
  if (source) {
    for (const document of unplacedProjectDocuments(documents, placedProjectPaths(editor, projectName, before))) {
      placeProjectDocument(editor, projectName, document, source)
    }
  }
  return { documents, roots, nodes: spatialWorldDocuments(editor, projectName, projectTitle) }
}


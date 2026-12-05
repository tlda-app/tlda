import type { SpatialDocumentNode } from './spatialDocumentWorld'

/** The rules for placing a project's documents (projectDocumentPlacement.ts), free of the canvas. */

export type ProjectDocument = { sourceFile: string; outputFile: string; title: string; format: string }

export const withoutBook = (path: string) => path.replace(/^_book\//, '')

/**
 * The documents not on the canvas yet. An `svg` row is a TeX target the build
 * places as pages itself; every other row is a column.
 */
export function unplacedProjectDocuments(documents: ProjectDocument[], placed: Set<string>): ProjectDocument[] {
  return documents.filter(document => document.format !== 'svg'
    && !placed.has(document.outputFile) && !placed.has(withoutBook(document.outputFile)))
}

/**
 * The node of the project's first declared root: where a first visit lands
 * when neither the URL nor a saved view says where to look. `roots` is the
 * project's declaration, in its order; the files listing is not in that order
 * (it lists the built document first).
 */
export function firstDeclaredRootNode(roots: string[], documents: ProjectDocument[], nodes: SpatialDocumentNode[]): SpatialDocumentNode | null {
  const first = roots[0]
  if (!first) return null
  const listed = documents.find(document => document.sourceFile === first)
  const paths = listed ? new Set([listed.outputFile, withoutBook(listed.outputFile)]) : new Set<string>()
  // A column's node carries its path. A root with no column of its own is
  // part of the built document, whose node is the project's primary one.
  return nodes.find(node => node.documentRef.path && paths.has(node.documentRef.path))
    ?? nodes.find(node => node.documentRef.kind === 'primary')
    ?? null
}

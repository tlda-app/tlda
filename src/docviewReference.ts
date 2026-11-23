import type { Editor } from 'tldraw'
import type { BuildError } from './useYjsSync'
import { loadLookup } from './synctexLookup'
import { lookupSourceLine, pdfToEditorCanvas, SYNCTEX_VIEWBOX_OFFSET } from './synctexAnchor'
import { PDF_HEIGHT } from './layoutConstants'
import { buildErrorReferenceFromPosition, updateReferenceDocviews as updateOwnedReferenceDocviews } from '../shared/docview-reference.mjs'
import { isMyFleetShape } from './shapes/fleet-ownership'

export interface DocviewReference {
  label: string
  page: number
  yTop: number
  yBottom: number
  title: string
}

export function updateReferenceDocviews(editor: Editor, reference: DocviewReference): number {
  return updateOwnedReferenceDocviews(editor, reference, isMyFleetShape)
}

export async function showBuildErrorInReferenceDocviews(
  editor: Editor,
  projectName: string,
  error: Pick<BuildError, 'file' | 'line' | 'message'>,
): Promise<boolean> {
  if (!error.file || error.line == null) return false
  const entry = lookupSourceLine(await loadLookup(projectName), error.file, error.line)
  const reference = buildErrorReferenceFromPosition(error, entry, {
    viewboxOffset: SYNCTEX_VIEWBOX_OFFSET,
    pageHeight: PDF_HEIGHT,
  }) as DocviewReference | null
  if (!reference) return false
  if (updateReferenceDocviews(editor, reference) > 0) return true
  // No ref docview is open: go to the place on the canvas instead, as a
  // reference clicked in chat does. A click on a located error must arrive
  // somewhere (Skip, chat#9648324: "it doesn't do shit").
  const at = entry ? pdfToEditorCanvas(editor, entry.page, entry.x, entry.y) : null
  if (!at) return false
  editor.centerOnPoint({ x: at.canvasX, y: at.canvasY }, { animation: { duration: 300 } })
  return true
}

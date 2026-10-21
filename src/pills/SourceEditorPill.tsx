/**
 * SourceEditorPill — "Edit source": the one action that opens the in-app
 * source editor by itself.
 *
 * Until this pill the editor existed only inside the Fleet pill's
 * drag-for-layout, which lays out chat, agents and editor together, so writing
 * in the app meant accepting the agent furniture. Skip, 2026-10-20: "Tools that
 * I can use myself ... Don't require me to interact with agents at all."
 *
 * One editor per person per document: a second click brings the existing one
 * into view instead of making another. The panel is placed just right of the
 * document, the height of the document (within reason), and opens on the
 * project's main file (`file: ''`), exactly as the layout's editor does.
 */
import { useEditor } from 'tldraw'
import type { TLShapeId } from 'tldraw'
import { createOwnedFleetPanelShape } from '../shapes/fleet-utils'
import { getDocumentPageBounds } from '../shapes/fleet-layout-context'
import { getHumanId } from '../fleet/fleet-data.mjs'
import './SourceEditorPill.css'

const EDITOR_W = 720
const EDITOR_MIN_H = 520
const EDITOR_MAX_H = 1400
const GAP = 40

export function SourceEditorPill() {
  const editor = useEditor()

  const open = async () => {
    if (!editor) return
    const myId = getHumanId()
    // Fleet panel types are registered at runtime, so the editor's shape union
    // does not name them; compare as strings.
    const mine = editor.getCurrentPageShapes().find(s =>
      (s.type as string) === 'fleet-source-editor'
      && (!myId || (s.props as { userId?: string }).userId === myId))
    let id: string | null = mine ? (mine.id as string) : null
    if (!id) {
      const docBounds = getDocumentPageBounds(editor)
      const vp = editor.getViewportPageBounds()
      const x = docBounds ? docBounds.maxRight + GAP : vp.x + vp.w / 2
      const y = docBounds ? docBounds.minTop : vp.y + GAP
      const h = docBounds
        ? Math.max(EDITOR_MIN_H, Math.min(docBounds.maxBottom - docBounds.minTop, EDITOR_MAX_H))
        : EDITOR_MIN_H
      id = await createOwnedFleetPanelShape(editor, {
        type: 'fleet-source-editor',
        x, y,
        isLocked: false,
        props: { w: EDITOR_W, h, file: '', line: 1, title: 'Source' },
      })
      if (!id) return
    }
    const bounds = editor.getShapePageBounds(id as TLShapeId)
    if (bounds) editor.zoomToBounds(bounds, { inset: 48, animation: { duration: 220 } })
  }

  return (
    <button
      type="button"
      className="source-editor-pill"
      title="Open the source editor beside the document"
      onClick={() => { void open() }}
      onPointerDown={e => e.stopPropagation()}
    >
      Edit source
    </button>
  )
}

import type { Editor } from 'tldraw'
import { htmlSourceLineCanvasPosition } from '../htmlSourceAnchors'

export const MINI_CHAT_TYPE = 'mini-chat'

/** Take the canvas to the line a mini chat is about, or to the chat when it has none. */
export function goMiniChatHome(editor: Editor, shape: any) {
  const anchor = shape.meta?.sourceAnchor
  const page = anchor?.shapeId ? editor.getShape(anchor.shapeId) as any : null
  const pageBounds = page ? editor.getShapePageBounds(page.id) : null
  const at = page && pageBounds && Number.isFinite(Number(anchor.line))
    ? htmlSourceLineCanvasPosition(page, pageBounds, Number(anchor.line), anchor.file)
    : null
  const bounds = editor.getShapePageBounds(shape.id)
  const y = at && 'canvasY' in at ? at.canvasY : bounds ? bounds.y + bounds.h / 2 : null
  const x = bounds ? bounds.x + bounds.w / 2 : null
  if (x === null || y === null) return
  editor.centerOnPoint({ x, y }, { animation: { duration: 300 } })
}

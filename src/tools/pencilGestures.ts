import { DefaultColorStyle, type Editor, type StateNode, type TLPointerEventInfo } from 'tldraw'

/** Holding the Pencil still switches tools (hold erases, an empty erase tap
 * toggles Browse). Off: a resting pen must never change the tool. Tests flip
 * `enabled` to exercise the gesture code. */
export const pencilHoldGestures = { enabled: false }

export const PENCIL_HOLD_MS = 500
export const PENCIL_HOLD_DRIFT_PX = 12

export function distance(a: { x: number; y: number }, b: { x: number; y: number }) {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

export function isPlainPencil(info: TLPointerEventInfo) {
  return info.isPen && info.button === 0 && !info.shiftKey && !info.altKey && !info.ctrlKey && !info.metaKey
}

/** True when pointer capture moved to an ancestor or the editor container rather than leaving the surface. */
export function hasInternalPointerCapture(target: EventTarget | null, pointerId: number, container?: Element | null) {
  for (let el = target && typeof (target as Element).hasPointerCapture === 'function' ? (target as Element) : null; el; el = el.parentElement) {
    if (el.hasPointerCapture?.(pointerId)) return true
  }
  return !!container?.hasPointerCapture?.(pointerId)
}

type BrowseMemory = StateNode & { lastDrawingTool?: 'draw' | 'highlight'; lastDrawingColor?: string }

export function rememberDrawingTool(editor: Editor) {
  const tool = editor.getCurrentToolId()
  const browse = editor.getStateDescendant('select') as BrowseMemory | undefined
  if (browse && (tool === 'draw' || tool === 'highlight')) {
    browse.lastDrawingTool = tool
    browse.lastDrawingColor = editor.getInstanceState().stylesForNextShape['tldraw:color'] as string | undefined
  }
}

export function togglePencilBrowse(editor: Editor) {
  const tool = editor.getCurrentToolId()
  if (tool === 'draw' || tool === 'highlight') {
    rememberDrawingTool(editor)
    editor.setCurrentTool('select')
  } else if (tool === 'select') {
    const browse = editor.getStateDescendant('select') as BrowseMemory | undefined
    if (browse?.lastDrawingColor) editor.setStyleForNextShapes(DefaultColorStyle, browse.lastDrawingColor)
    editor.setCurrentTool(browse?.lastDrawingTool ?? 'highlight')
  }
}

export function beginPencilErase(editor: Editor, info: TLPointerEventInfo) {
  const returnToTool = editor.getCurrentToolId()
  rememberDrawingTool(editor)
  editor.setCurrentTool('eraser', { returnToTool, pointerId: info.pointerId })
  // Transition directly: the pointer is already down. Dispatching a second
  // pointer_down would restart input tracking and the native click classifier.
  editor.getCurrentTool().transition('pointing', info)
}

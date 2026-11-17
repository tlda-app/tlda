import { atom, type Editor, type TLShape, type TLShapeId } from 'tldraw'
import { getPref, setPref } from '../preferences'
import { exitFleetLayoutMode } from '../overlays/fleet-layout-mode'

export const FLEET_MAXIMIZED_VIEWPORT_ID = 'wm:fleet-maximized'
type MaximizedPanel = {
  editor: Editor
  id: TLShapeId
  original: { x: number; y: number; rotation: number; w: number; h: number; isLocked: boolean }
  bounds: { x: number; y: number; w: number; h: number }
}
export const maximizedFleetPanel = atom<MaximizedPanel | null>('maximized fleet panel', null)

export function restoreFleetPanel() {
  const state = maximizedFleetPanel.get()
  if (!state) return
  maximizedFleetPanel.set(null)
  const { editor, id, original } = state
  editor.cancel().selectNone()
  exitFleetLayoutMode()
  const shape = editor.getShape(id)
  if (!shape) return
  const { w, h, ...geometry } = original
  editor.run(() => editor.updateShape({ id, type: shape.type, ...geometry, props: { w, h } } as any), { history: 'ignore', ignoreShapeLock: true })
}

export function maximizeFleetPanel(editor: Editor, shape: TLShape) {
  restoreFleetPanel()
  const current: any = editor.getShape(shape.id)
  const bounds = editor.getShapePageBounds(shape.id)
  if (!current || !bounds) return
  const saved = getPref('fleet-maximized-size')
  const w = Math.min(saved?.w || 760, Math.max(180, window.innerWidth - 80))
  const h = Math.min(saved?.h || window.innerHeight - 100, Math.max(180, window.innerHeight - 80))
  const original = { x: current.x, y: current.y, rotation: current.rotation,
    w: current.props.w, h: current.props.h, isLocked: current.isLocked }
  editor.cancel().selectNone()
  exitFleetLayoutMode()
  maximizedFleetPanel.set({ editor, id: shape.id, original, bounds: { x: bounds.x, y: bounds.y, w, h } })
  editor.run(() => editor.updateShape({ id: shape.id, type: shape.type, rotation: 0, props: { w, h } } as any), { history: 'ignore', ignoreShapeLock: true })
}

export function lockMaximizedFleetSize() {
  const state = maximizedFleetPanel.get()
  const shape: any = state?.editor.getShape(state.id)
  if (!shape) return
  setPref('fleet-maximized-size', { w: shape.props.w, h: shape.props.h })
  state!.editor.cancel().selectNone()
  exitFleetLayoutMode()
}

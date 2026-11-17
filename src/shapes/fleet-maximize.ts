import { atom, react } from '@tldraw/state'
import type { Editor, TLShape, TLShapeId } from 'tldraw'
import { getPref, setPref } from '../preferences'
import { exitFleetLayoutMode } from '../overlays/fleet-layout-mode'
import { windowPanelStorageKey, type WindowPanelStorage } from './window-panel-geometry'

export const FLEET_MAXIMIZED_VIEWPORT_ID = 'wm:fleet-maximized'
type MaximizedPanel = {
  editor: Editor
  id: TLShapeId
  original: { x: number; y: number; rotation: number; w: number; h: number; isLocked: boolean }
  bounds: { x: number; y: number; w: number; h: number }
}
export const maximizedFleetPanel = atom<MaximizedPanel | null>('maximized fleet panel', null)
type SavedMaximizedPanel = Pick<MaximizedPanel, 'original' | 'bounds'>
type MaximizeStorage = {
  read: (id: TLShapeId) => SavedMaximizedPanel | null
  write: (id: TLShapeId, value: SavedMaximizedPanel | null) => void
  retain: (shape: TLShape) => void
}
const maximizeStorage = new WeakMap<Editor, MaximizeStorage>()

/** The maximized view and its restore rectangle belong to this window too. */
export function installFleetMaximizePersistence(editor: Editor, options: {
  storage: WindowPanelStorage
  roomId: string
  tabId: string
  isPanel: (shape: TLShape) => boolean
  retain: (shape: TLShape) => void
}) {
  const key = (id: TLShapeId) => `${windowPanelStorageKey(options.roomId, options.tabId, id)}:maximized`
  const persistence: MaximizeStorage = {
    read: id => {
      const value = options.storage.getItem(key(id))
      return value ? JSON.parse(value) : null
    },
    write: (id, value) => {
      if (value) options.storage.setItem(key(id), JSON.stringify({ original: value.original, bounds: value.bounds }))
      else options.storage.removeItem(key(id))
    },
    retain: options.retain,
  }
  maximizeStorage.set(editor, persistence)
  const stop = react('restore window maximized panel', () => {
    if (maximizedFleetPanel.get()) return
    for (const shape of editor.getCurrentPageShapes()) {
      if (!options.isPanel(shape)) continue
      const saved = persistence.read(shape.id)
      if (saved) {
        maximizedFleetPanel.set({ editor, id: shape.id, ...saved })
        break
      }
    }
  })
  const stopDelete = editor.store.sideEffects.registerAfterDeleteHandler('shape', (shape, source) => {
    if (source === 'user' && options.isPanel(shape)) {
      persistence.write(shape.id, null)
      const current = maximizedFleetPanel.get()
      if (current?.editor === editor && current.id === shape.id) maximizedFleetPanel.set(null)
    }
  })
  return () => {
    stop()
    stopDelete()
    maximizeStorage.delete(editor)
    // Unmount is not a user restore. Leave the saved mode and geometry for
    // this window's next visit, without writing a resize into another window.
    if (maximizedFleetPanel.get()?.editor === editor) maximizedFleetPanel.set(null)
  }
}

export function restoreFleetPanel() {
  const state = maximizedFleetPanel.get()
  if (!state) return
  maximizeStorage.get(state.editor)?.write(state.id, null)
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
  const state = { editor, id: shape.id, original, bounds: { x: bounds.x, y: bounds.y, w, h } }
  maximizeStorage.get(editor)?.write(shape.id, state)
  maximizedFleetPanel.set(state)
  editor.run(() => editor.updateShape({ id: shape.id, type: shape.type, rotation: 0, props: { w, h } } as any), { history: 'ignore', ignoreShapeLock: true })
  // Maximize is a local choice even if the chosen size already fits exactly.
  const maximized = editor.getShape(shape.id)
  if (maximized) maximizeStorage.get(editor)?.retain(maximized)
}

export function lockMaximizedFleetSize() {
  const state = maximizedFleetPanel.get()
  const shape: any = state?.editor.getShape(state.id)
  if (!shape) return
  setPref('fleet-maximized-size', { w: shape.props.w, h: shape.props.h })
  state!.editor.cancel().selectNone()
  exitFleetLayoutMode()
}

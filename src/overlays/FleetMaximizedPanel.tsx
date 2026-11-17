import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useValue, type Editor, type TLShape } from 'tldraw'
import { CanvasClipPanel } from '../CanvasClipPanel'
import { getEditorWMCore, removeLayers } from '../wm/editor-wm'
import { isFleetLayoutInteractionActive } from './fleet-layout-mode'
import { maximizedFleetPanel, restoreFleetPanel, FLEET_MAXIMIZED_VIEWPORT_ID } from '../shapes/fleet-maximize'
import './FleetMaximizedPanel.css'

export function FleetMaximizedPanel({ editor }: { editor: Editor }) {
  const state = useValue('maximized fleet panel', () => maximizedFleetPanel.get(), [])
  const [settled, setSettled] = useState<{ session: NonNullable<typeof state>; x: number; y: number; w: number; h: number } | null>(null)
  const settledBounds = useValue('maximized panel settled bounds', () => {
    if (!state || state.editor !== editor || isFleetLayoutInteractionActive(editor)) return null
    return editor.getShapePageBounds(state.id)
  }, [editor, state])
  useEffect(() => {
    if (!state || !settledBounds) return
    const { x, y, w, h } = settledBounds
    setSettled(previous => previous?.session === state && previous.x === x && previous.y === y
      && previous.w === w && previous.h === h ? previous : { session: state, x, y, w, h })
  }, [state, settledBounds])
  const [viewport, setViewport] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }))
  const surface = useMemo(() => {
    const wm = getEditorWMCore(editor)
    return { wm, layerId: FLEET_MAXIMIZED_VIEWPORT_ID }
  }, [editor])
  const shapeExists = useValue('maximized panel exists', () => !state || !!editor.getShape(state.id), [editor, state])
  useEffect(() => {
    if (state?.editor === editor) return () => removeLayers(surface.wm, [surface.layerId])
  }, [editor, state, surface])
  useEffect(() => { if (!shapeExists) restoreFleetPanel() }, [shapeExists])
  useEffect(() => {
    if (!state || state.editor !== editor) return
    document.body.classList.add('fleet-panel-maximized')
    const resize = () => setViewport({ w: window.innerWidth, h: window.innerHeight })
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') restoreFleetPanel() }
    window.addEventListener('resize', resize)
    window.addEventListener('keydown', escape)
    window.addEventListener('pagehide', restoreFleetPanel)
    return () => {
      document.body.classList.remove('fleet-panel-maximized')
      window.removeEventListener('resize', resize)
      window.removeEventListener('keydown', escape)
      window.removeEventListener('pagehide', restoreFleetPanel)
    }
  }, [editor, state])
  useEffect(() => () => { if (maximizedFleetPanel.get()?.editor === editor) restoreFleetPanel() }, [editor])
  const predicate = useMemo(() => (shape: TLShape) => shape.id === state?.id, [state?.id])
  if (!state || state.editor !== editor) return null
  // Hold the camera during a drag so the handle stays under the pointer, then
  // centre the resulting shape instead of the size it had on entering maximize.
  const bounds = settled?.session === state ? settled : state.bounds
  const camera = { x: (viewport.w - bounds.w) / 2 - bounds.x,
    y: (viewport.h - bounds.h) / 2 - bounds.y, z: 1 }
  surface.wm.defineOrUpdateLayer(surface.layerId, {
    parent: surface.wm.rootLayerId, policy: { x: 'pin', y: 'pin', zoom: 'lock' },
    transform: { x: camera.x, y: camera.y, scale: 1 },
  })
  return createPortal(
    <div className="fleet-maximized-panel" role="dialog" aria-label="Maximized panel" aria-modal="true">
      <CanvasClipPanel mainEditor={editor} bounds={bounds} fullViewport lockCamera
        viewportId={FLEET_MAXIMIZED_VIEWPORT_ID} wmSurface={surface} cameraOverride={camera}
        shapePredicate={predicate} disableCulling />
    </div>, editor.getContainer(),
  )
}

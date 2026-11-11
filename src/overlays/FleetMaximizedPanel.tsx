import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useValue, type Editor, type TLShape } from 'tldraw'
import { CanvasClipPanel } from '../CanvasClipPanel'
import { getEditorWMCore, removeLayers } from '../wm/editor-wm'
import { maximizedFleetPanel, restoreFleetPanel, FLEET_MAXIMIZED_VIEWPORT_ID } from '../shapes/fleet-maximize'
import './FleetMaximizedPanel.css'

export function FleetMaximizedPanel({ editor }: { editor: Editor }) {
  const state = useValue('maximized fleet panel', () => maximizedFleetPanel.get(), [])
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
  const camera = { x: (viewport.w - state.bounds.w) / 2 - state.bounds.x,
    y: (viewport.h - state.bounds.h) / 2 - state.bounds.y, z: 1 }
  surface.wm.defineOrUpdateLayer(surface.layerId, {
    parent: surface.wm.rootLayerId, policy: { x: 'pin', y: 'pin', zoom: 'lock' },
    transform: { x: camera.x, y: camera.y, scale: 1 },
  })
  return createPortal(
    <div className="fleet-maximized-panel" role="dialog" aria-label="Maximized panel" aria-modal="true">
      <CanvasClipPanel mainEditor={editor} bounds={state.bounds} fullViewport lockCamera
        viewportId={FLEET_MAXIMIZED_VIEWPORT_ID} wmSurface={surface} cameraOverride={camera}
        shapePredicate={predicate} disableCulling />
    </div>, editor.getContainer(),
  )
}

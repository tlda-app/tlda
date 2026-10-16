import type { Editor, TLViewportId } from 'tldraw'

/** The fork observes viewport size, but an ancestor can move or scale the
 * panel without resizing it. Refresh its client frame before inputs convert
 * a pointer into page coordinates. */
export function attachCanvasClipInput(
  editor: Editor,
  viewportId: TLViewportId,
  element: HTMLElement,
  camera: { x: number; y: number; z: number },
) {
  const refresh = (info: { type: string; viewportId?: TLViewportId }) => {
    if (info.type !== 'pointer' || info.viewportId !== viewportId) return
    const rect = element.getBoundingClientRect()
    if (!element.clientWidth || !rect.width || !rect.height) return
    const viewport = editor.getViewport(viewportId)
    const scale = rect.width / element.clientWidth
    const z = camera.z * scale
    const bounds = viewport.screenBounds
    if (bounds.x === rect.left && bounds.y === rect.top &&
      bounds.w === rect.width && bounds.h === rect.height && viewport.camera.z === z) return
    editor.updateViewport(viewportId, {
      screenBounds: { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
      camera: { ...camera, z },
    })
  }
  editor.on('before-event', refresh)
  return () => { editor.off('before-event', refresh) }
}

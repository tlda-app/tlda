/**
 * Camera moves the app makes on the reader's behalf, told apart from the
 * reader's own by which change produced the camera, not by time.
 *
 * A move made here marks the camera it produced on its editor. The mark names
 * that one camera change: it lasts while the camera stays where the app put it,
 * and expires the moment a different camera is seen, so a reader who moves away
 * and comes back to exactly the same place has made their own move. A reader
 * of camera changes (the editor's following, the elastic offer, the recording
 * sampler, a slide hover's return) asks whether the camera it sees still
 * carries the mark; any other camera is the reader's. Time windows could not
 * tell the two apart: a real pan inside a window was taken for the app's and
 * lost.
 */
type Camera = { x: number; y: number; z: number }
type CameraEditor = {
  getCamera: () => Camera
  setCamera: (camera: Camera, options?: { animation?: { duration: number } }) => void
  store?: { listen: (fn: () => void, filter: { scope: 'session'; source: 'all' }) => () => void }
}

type CameraMark = { key: string; focus?: { id: string; from: Camera } }
const appCameras = new WeakMap<object, CameraMark>()
const watched = new WeakSet<object>()

export function cameraKeyOf(camera: Camera) {
  return `${camera.x},${camera.y},${camera.z}`
}

// Expire the mark on the first camera seen that is not the marked one. The
// store reports changes once a frame, so a camera that differs from the mark
// is also refused directly, in cameraIsAppMade, before any report arrives.
function expireOnOtherCameras(editor: CameraEditor) {
  if (watched.has(editor) || !editor.store) return
  watched.add(editor)
  editor.store.listen(() => {
    const marked = appCameras.get(editor)
    if (marked !== undefined && marked.key !== cameraKeyOf(editor.getCamera())) appCameras.delete(editor)
  }, { scope: 'session', source: 'all' })
}

/** Move the camera for the app, and mark this camera change as the app's. */
export function setCameraForApp(editor: CameraEditor, camera: Camera) {
  expireOnOtherCameras(editor)
  // Marked before the call, for a listener that runs inside it; replaced by
  // the camera actually set, which the editor may have constrained.
  appCameras.set(editor, { key: cameraKeyOf(camera) })
  editor.setCamera(camera, { animation: { duration: 0 } })
  appCameras.set(editor, { key: cameraKeyOf(editor.getCamera()) })
}

/**
 * Whether this camera is the one the app last set, with no other camera seen
 * since, rather than the reader's.
 */
export function cameraIsAppMade(editor: object, camera: Camera) {
  const marked = appCameras.get(editor)
  if (marked === undefined) return false
  if (marked.key !== cameraKeyOf(camera)) {
    // Something else moved it; the app's change is over.
    const current = (editor as Partial<CameraEditor>).getCamera?.()
    if (current && cameraKeyOf(current) !== marked.key) appCameras.delete(editor)
    return false
  }
  return true
}

// Keep a transient reading-card focus in the editor's existing camera mark.
// A different camera, another focused card, or the card's dismissal consumes it.
export function focusWithCameraReturn(editor: CameraEditor, id: string, move: () => void) {
  expireOnOtherCameras(editor)
  const { x, y, z } = editor.getCamera()
  move()
  appCameras.set(editor, { key: cameraKeyOf(editor.getCamera()), focus: { id, from: { x, y, z } } })
}

export function returnFromCameraFocus(editor: CameraEditor, id: string) {
  const focus = appCameras.get(editor)?.focus
  if (focus?.id !== id || !cameraIsAppMade(editor, editor.getCamera())) return false
  setCameraForApp(editor, focus.from)
  return true
}

/**
 * Keep the slide the reader is looking at still when a deck strip is re-laid
 * out by something other than the reader.
 *
 * A rebuilt deck frame reports its slide heights before its lazily loaded
 * figures have a size, then again when they do (measured on a real deck: slide
 * 4 at 1000 px, then 1013 px six seconds later), and each report re-lays the
 * whole strip. Every slide beyond a growing one moved under a camera nobody
 * touched. The correction moves the camera by exactly the amount the slide at
 * the centre of the view moved, so on screen nothing does.
 *
 * The correction is this reader's alone. While cameras are linked (another
 * viewer follows this one, or this one follows a presenter) it does nothing:
 * the linked camera is the one that governs, and a correction would travel to
 * the others. It never fights the reader: while they point, pan, drag or the
 * camera is moving, the re-layout stands as it is. It moves the camera through
 * `setCameraForApp`, so the editor's following, the elastic offer and the
 * recording can tell this change from the reader's.
 */
import type { Editor } from 'tldraw'
import { getCameraLinked } from './cameraLink'
import { cameraIsAppMade, setCameraForApp } from './appCameraMoves'
import type { DeckSlideRect } from './loaders/deckLayout'

type Axis = 'x' | 'y'

// The layout each deck frame last applied, per editor and kept across reloads:
// the frame is replaced on a rebuild, the strip it lays out is the same.
const appliedLayouts = new WeakMap<Editor, Map<string, DeckSlideRect[]>>()

// The camera counts as moving for a short while after any setCamera, the
// app's own included (64 ms in the pinned tldraw). Moving while the camera is
// still the one the app set is the app's correction settling, not the reader;
// counting it as the reader skipped the next correction.
function readerIsMoving(editor: Editor) {
  const inputs = editor.inputs as { isPointing?: boolean; isPanning?: boolean; isDragging?: boolean }
  if (inputs.isPointing || inputs.isPanning || inputs.isDragging) return true
  return editor.getCameraState() === 'moving' && !cameraIsAppMade(editor, editor.getCamera())
}

/**
 * The slide the reader is looking at: the one under the centre of the view
 * along the strip's axis, or the last one starting before it.
 */
function slideAtCentre(rects: DeckSlideRect[], origin: number, centre: number, axis: Axis) {
  let at = -1
  for (let i = 0; i < rects.length; i++) {
    const start = origin + (axis === 'y' ? rects[i].y : rects[i].x)
    if (start <= centre) at = i
    else break
  }
  return at
}

/** Apply a deck frame's new layout to the camera, unless the reader is moving it. */
export function holdDeckStill(editor: Editor, shapeId: string, next: DeckSlideRect[], axis: Axis) {
  let layouts = appliedLayouts.get(editor)
  if (!layouts) appliedLayouts.set(editor, layouts = new Map())
  const previous = layouts.get(shapeId)
  // The new layout is the baseline whether or not it is corrected. A report
  // skipped because the reader was moving, or cameras are linked, already
  // showed its shift to someone who governs this camera; correcting it later
  // would move the view under them after they settled.
  layouts.set(shapeId, next)
  if (!previous || previous.length !== next.length) return
  if (getCameraLinked() || editor.getCameraOptions().isLocked || readerIsMoving(editor)) return
  const bounds = editor.getShapePageBounds(shapeId as Parameters<Editor['getShapePageBounds']>[0])
  const view = editor.getViewportPageBounds()
  if (!bounds || !bounds.collides(view)) return
  const origin = axis === 'y' ? bounds.y : bounds.x
  const centre = axis === 'y' ? view.center.y : view.center.x
  const i = slideAtCentre(previous, origin, centre, axis)
  if (i < 0) return
  // Its top (left, across) stays put, even when it is the slide that changed size.
  const delta = axis === 'y' ? next[i].y - previous[i].y : next[i].x - previous[i].x
  if (Math.abs(delta) < 0.5) return
  const camera = editor.getCamera()
  setCameraForApp(editor, axis === 'y' ? { ...camera, y: camera.y - delta } : { ...camera, x: camera.x - delta })
}

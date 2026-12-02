import type { Editor } from 'tldraw'
import { EditorView } from '@codemirror/view'

const CLICK_SLOP_PX = 4

/**
 * A click without movement on a selected source editor's text puts the caret
 * there. A selected fleet shape in the HUD is a drag handle (`fleet-drag-mode`
 * makes its content inert so tldraw can move it), and placing an editor leaves
 * it selected, so the first click into its text landed on the handle and the
 * editor never focused. Skip, 2026-12-01: plain file editing. A press that
 * moves is left to tldraw exactly as before, and every other fleet shape keeps
 * the drag-handle rule.
 *
 * Capture phase on the window, so it sees the press whichever element is hit
 * (the HUD wrap renders only once its anchor is ready, so it is found by class
 * rather than held); the caret is placed after tldraw has finished with the
 * pointer-up.
 */
export function installSourceEditorClickThrough(editor: Editor): () => void {
  let press: { x: number; y: number; id: string } | null = null

  const selectedEditorAt = (x: number, y: number) => {
    const selected = editor.getSelectedShapes() as unknown as { id: string; type: string }[]
    if (selected.length !== 1 || selected[0].type !== 'fleet-source-editor') return null
    const id = selected[0].id
    for (const shapeEl of document.querySelectorAll<HTMLElement>(`.fleet-hud-wrap .tl-shape[data-shape-id="${id}"]`)) {
      const editorEl = shapeEl.querySelector<HTMLElement>('.cm-editor')
      const view = editorEl ? EditorView.findFromDOM(editorEl) : null
      if (!view) continue
      const r = view.scrollDOM.getBoundingClientRect()
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return { id, view }
    }
    return null
  }

  let target: EditorView | null = null
  const onDown = (e: PointerEvent) => {
    const hit = e.button === 0 ? selectedEditorAt(e.clientX, e.clientY) : null
    press = hit ? { x: e.clientX, y: e.clientY, id: hit.id } : null
    target = hit?.view ?? null
  }
  const onMove = (e: PointerEvent) => {
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > CLICK_SLOP_PX) { press = null; target = null }
  }
  const onUp = (e: PointerEvent) => {
    const p = press
    const view = target
    press = null
    target = null
    if (!p || !view || Math.hypot(e.clientX - p.x, e.clientY - p.y) > CLICK_SLOP_PX) return
    // After tldraw has handled the pointer-up (which may itself deselect or
    // take focus), the press belongs to the text it landed on.
    setTimeout(() => {
      if (!view.dom.isConnected) return
      if (editor.getSelectedShapeIds().includes(p.id as never)) editor.selectNone()
      for (const el of document.querySelectorAll(`.fleet-hud-wrap [data-shape-id="${p.id}"]`)) el.classList.remove('fleet-drag-mode')
      const pos = view.posAtCoords({ x: p.x, y: p.y }) ?? view.posAtCoords({ x: p.x, y: p.y }, false)
      view.dispatch({ selection: { anchor: pos }, userEvent: 'select.pointer' })
      view.focus()
    }, 0)
  }
  window.addEventListener('pointerdown', onDown, true)
  window.addEventListener('pointermove', onMove, true)
  window.addEventListener('pointerup', onUp, true)
  return () => {
    window.removeEventListener('pointerdown', onDown, true)
    window.removeEventListener('pointermove', onMove, true)
    window.removeEventListener('pointerup', onUp, true)
  }
}

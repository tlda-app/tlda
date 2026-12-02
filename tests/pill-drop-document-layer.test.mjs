// Skip, 2026-12-02 08:42:54Z: a chat pill dropped in the index page's chat threw
// `Layer "document-page" is not defined` from WMCore.hitTest ← dropPillOnTarget.
// The index and standalone-chat editors deliberately define no document layer;
// a drop there is a drop in their root, and must find the chat under it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { fleetInteractionFrame, fleetShapesUnderPointer } from '../src/wm/fleet-interaction-frame.ts'
import { getEditorWMCore } from '../src/wm/editor-wm.ts'

function bareEditor(shapes) {
  return {
    getCurrentPageShapes: () => shapes,
    getShapePageBounds: id => shapes.find(shape => shape.id === id)?.bounds ?? null,
    pageToScreen: point => point,
    screenToPage: point => point,
    getViewportScreenBounds: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
  }
}

const chat = { id: 'shape:chat', type: 'fleet-chat', bounds: { x: 100, y: 100, w: 300, h: 200 } }

test('a drop in an editor with no document layer finds the chat under it, in that editor’s root', () => {
  const editor = bareEditor([chat])
  const frame = fleetInteractionFrame(editor, undefined)
  assert.equal(frame.resolution.kind, 'document')
  assert.equal(getEditorWMCore(editor).hasLayer(frame.layerId), false, 'this editor has no document-page layer')
  assert.deepEqual(fleetShapesUnderPointer(editor, frame, { x: 150, y: 150 }, [chat]).map(hit => hit.shape.id), ['shape:chat'])
  assert.deepEqual(fleetShapesUnderPointer(editor, frame, { x: 50, y: 50 }, [chat]), [])
})

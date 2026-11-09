import assert from 'node:assert/strict'
import test from 'node:test'

import { chatTargetsInView } from './chat-targets-in-view.mjs'

const agents = [
  { id: 'fleet:writer', friendly_name: 'writer', labels: [] },
  { id: 'fleet:builder', friendly_name: 'builder', labels: [] },
  { id: 'fleet:offscreen', friendly_name: 'offscreen', labels: [] },
]

function editorWith(shapes) {
  return {
    getCurrentPageShapes: () => shapes,
    getShapePageBounds: shape => shape.bounds,
  }
}

const viewport = { minX: 0, maxX: 1000, minY: 0, maxY: 800 }

test('the send targets of chats overlapping the viewport, as fleet ids', () => {
  const editor = editorWith([
    { type: 'fleet-chat', props: { filter: [[['to', 'writer']]] }, bounds: { minX: 900, maxX: 1300, minY: 100, maxY: 500 } },
    { type: 'fleet-chat', props: { filter: [[['to', 'fleet:builder'], ['from', 'skip']]] }, bounds: { minX: 10, maxX: 300, minY: 10, maxY: 300 } },
    { type: 'fleet-chat', props: { filter: [[['to', 'offscreen']]] }, bounds: { minX: 2000, maxX: 2400, minY: 0, maxY: 400 } },
    { type: 'note', props: {}, bounds: { minX: 0, maxX: 10, minY: 0, maxY: 10 } },
  ])
  assert.deepEqual(chatTargetsInView(editor, viewport, agents).sort(), ['fleet:builder', 'fleet:writer'])
})

test('no viewport or no chats: nothing in view', () => {
  assert.deepEqual(chatTargetsInView(editorWith([]), viewport, agents), [])
  assert.deepEqual(chatTargetsInView(editorWith([]), null, agents), [])
})

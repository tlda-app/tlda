import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as clipPredicate from '../src/canvas-clip-shape-predicate.ts'
import { isProjectMapShape } from '../src/panels/project-map-shape-predicate.ts'
import { isFleetDocviewContentShape } from '../src/shapes/fleet-docview-shape-predicate.ts'
import { FLEET_SHAPE_TYPES } from '../src/shapes/fleet-panel-registry.ts'

const { createCanvasClipShapePredicate, isDocumentClipContentShape } = clipPredicate

const shape = (type) => ({ id: `shape:${type}`, type })

test('read-only canvas clips honor a host shape predicate', () => {
  const predicate = createCanvasClipShapePredicate({
    lockCamera: false,
    readOnly: true,
    hostShapePredicate: (candidate) => candidate.type === 'svg-page',
  })

  assert.equal(predicate(shape('svg-page')), true)
  assert.equal(predicate(shape('fleet-docview')), false)
  assert.equal(predicate(shape('fleet-chat')), false)
})

test('read-only canvas clips without a host predicate keep legacy all-shape rendering', () => {
  const predicate = createCanvasClipShapePredicate({
    lockCamera: false,
    readOnly: true,
  })

  assert.equal(predicate(shape('fleet-docview')), true)
})

test('Project tab map clips render document page shapes only', () => {
  assert.equal(isProjectMapShape(shape('svg-page')), true)
  assert.equal(isProjectMapShape(shape('html-page')), true)
  assert.equal(isProjectMapShape(shape('fleet-docview')), false)
  assert.equal(isProjectMapShape(shape('fleet-chat')), false)
})

test('fleet document views exclude fleet panels from their nested viewport', () => {
  assert.equal(isFleetDocviewContentShape(shape('svg-page')), true)
  assert.equal(isFleetDocviewContentShape(shape('html-page')), true)
  assert.equal(isFleetDocviewContentShape(shape('math-note')), true)
  assert.equal(isFleetDocviewContentShape(shape('fleet-docview')), false)
  assert.equal(isFleetDocviewContentShape(shape('fleet-chat')), false)
})

test('document clip viewports admit document pages and annotations while excluding cards, mini-chats, pills, and all fleet panels', () => {
  const predicate = createCanvasClipShapePredicate({
    lockCamera: false,
    readOnly: true,
    hostShapePredicate: isDocumentClipContentShape,
  })
  for (const allowed of ['html-page', 'svg-page', 'pdf-page', 'draw', 'highlight', 'note', 'geo', 'arrow', 'text', 'math-note']) {
    assert.equal(predicate(shape(allowed)), true, `${allowed} should render in document clips`)
  }
  for (const fleetType of FLEET_SHAPE_TYPES) {
    assert.equal(predicate(shape(fleetType)), false, `${fleetType} should be excluded from document clips`)
  }
  for (const excluded of ['inline-doc', 'mini-chat', 'fleet-pill']) {
    assert.equal(predicate(shape(excluded)), false, `${excluded} should be excluded from document clips`)
  }
})

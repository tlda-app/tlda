import assert from 'node:assert/strict'
import test from 'node:test'

import { staleFigureShapeIds } from '../src/shapes/figureReportInvalidation'

// When a tlda-figures membership key changes, the page's every svg-figure
// record is suspect — including indices the new report skips — so the
// handler removes exactly this set and rebuilds. Measured on the RV
// chapter: stale records for figures absent from the current document
// painting over the active tab panel, plus duplicated content at
// reassigned indices.

function record(id: string, type: string, parentShapeId?: string, typeName = 'shape') {
  return { id, typeName, type, props: { parentShapeId } }
}

test('collects only svg-figure records parented to the page', () => {
  const records = [
    record('shape:fig-page-12', 'svg-figure', 'page'),
    record('shape:fig-page-13', 'svg-figure', 'page'),
    record('shape:fig-other-3', 'svg-figure', 'other-page'),
    record('shape:page', 'html-page', undefined),
    record('shape:note-1', 'note', 'page'),
  ]
  assert.deepEqual(staleFigureShapeIds(records, 'page'), ['shape:fig-page-12', 'shape:fig-page-13'])
})

test('ignores malformed records without throwing', () => {
  const records = [
    null,
    undefined,
    { id: 12, typeName: 'shape', type: 'svg-figure', props: { parentShapeId: 'page' } },
    { id: 'shape:fig-page-1', typeName: 'shape', type: 'svg-figure', props: null },
    { id: 'shape:fig-page-2', typeName: 'shape', type: 'svg-figure', props: {} },
    { id: 'shape:fig-page-3', typeName: 'shape', type: 'svg-figure', props: { parentShapeId: 'page' } },
  ]
  assert.deepEqual(
    staleFigureShapeIds(records, 'page'),
    ['shape:fig-page-3'],
  )
})

test('empty store yields no deletions', () => {
  assert.deepEqual(staleFigureShapeIds([], 'page'), [])
})

test('explicitly unlocked figures retain user placement across membership reports', () => {
  const unlocked = { ...record('shape:user-figure', 'svg-figure', 'page'), isLocked: false }
  const managed = { ...record('shape:managed-figure', 'svg-figure', 'page'), isLocked: true }
  assert.deepEqual(staleFigureShapeIds([unlocked, managed], 'page'), ['shape:managed-figure'])
})

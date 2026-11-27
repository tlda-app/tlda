import assert from 'node:assert/strict'
import test from 'node:test'
import {
  dropZoneRectsToPage,
  filterPreviewForDropRole,
  resolveReleaseRole,
} from '../src/shapes/fleet-filter-drop-preview.ts'

// Release-point role resolution (fast-release repair): the drop location wins
// over any hover state, so a fast release without hover-settle (role null) or
// with a stale hovered role can never commit the wrong zone. The resolver
// takes no hover role at all — staleness is structurally impossible.
// Same frame as tests/chat-filter-destination.test.mjs; five zones tile it.
const RECTS = {
  group: { x: 500, y: 600, w: 100, h: 200 },
  replace: { x: 500, y: 800, w: 100, h: 200 },
  send: { x: 600, y: 600, w: 200, h: 130 },
  to: { x: 600, y: 730, w: 200, h: 135 },
  from: { x: 600, y: 865, w: 200, h: 135 },
}

test('release point resolves all five zones; outside refuses', () => {
  assert.equal(resolveReleaseRole(RECTS, { x: 550, y: 700 }), 'group')
  assert.equal(resolveReleaseRole(RECTS, { x: 550, y: 900 }), 'replace')
  assert.equal(resolveReleaseRole(RECTS, { x: 700, y: 665 }), 'send')
  assert.equal(resolveReleaseRole(RECTS, { x: 700, y: 797 }), 'to')
  assert.equal(resolveReleaseRole(RECTS, { x: 700, y: 932 }), 'from')
  // Outside every zone (beyond pad) refuses instead of guessing.
  assert.equal(resolveReleaseRole(RECTS, { x: 5, y: 5 }), null)
  assert.equal(resolveReleaseRole(null, { x: 700, y: 665 }), null)
  assert.equal(resolveReleaseRole(RECTS, null), null)
  assert.equal(resolveReleaseRole(undefined, undefined), null)
})

test('stale hover can never win: the resolver takes no role input', () => {
  // A fast TO→SEND flick releases over SEND while hover still says 'to'.
  // The release point alone decides: SEND, never the stale filter role.
  // (resolveReleaseRole's arity IS the counterfactual — there is no role
  // parameter to smuggle staleness through.)
  assert.equal(resolveReleaseRole.length, 2)
  assert.equal(resolveReleaseRole(RECTS, { x: 700, y: 665 }), 'send')
  // Same for a GROUP release with a stale DM hover: union, never replace.
  assert.equal(resolveReleaseRole(RECTS, { x: 550, y: 700 }), 'group')
})

test('zone rects convert client frame to page frame exactly', () => {
  const identity = (x, y) => ({ x, y })
  assert.deepEqual(dropZoneRectsToPage(identity, RECTS), RECTS)
  // Offset + 2x zoom camera: (screen - cam) is page here simplified as affine.
  const cam = (x, y) => ({ x: (x - 100) / 2, y: (y - 200) / 2 })
  assert.deepEqual(dropZoneRectsToPage(cam, { send: RECTS.send }), {
    send: { x: 250, y: 200, w: 100, h: 65 },
  })
  assert.equal(dropZoneRectsToPage(identity, null), null)
  assert.equal(dropZoneRectsToPage(identity, undefined), null)
})

// Follow-up: SEND commits a send list, never a filter, so the filter role-fn
// resolves null for it (SEE falls back to the unchanged current filter).
// RED on ceddd1f (role-fn still returns the filter sendPreview); GREEN after.
test('R6 resolves group previews by role; send is not a filter role', () => {
  const state = {
    toPreview: [[['to', 'a']]],
    fromPreview: [[['from', 'a']]],
    replacePreview: [[['to', 'a']], [['from', 'a']]],
    // ceddd1f filter slot (must be ignored after the split) + new list slot.
    sendPreview: [[['to', 'a'], ['to', 'b']]],
    sendTargetsPreview: ['a', 'b'],
    groupPreview: [[['to', 'a']], [['from', 'a']], [['to', 'b']], [['from', 'b']]],
    activePaneRole: null,
  }
  assert.equal(filterPreviewForDropRole(state, 'send'), null)
  assert.deepEqual(filterPreviewForDropRole(state, 'group'), state.groupPreview)
  // Legacy roles keep resolving exactly as before.
  assert.deepEqual(filterPreviewForDropRole(state, 'to'), state.toPreview)
  assert.deepEqual(filterPreviewForDropRole(state, 'from'), state.fromPreview)
  assert.deepEqual(filterPreviewForDropRole(state, 'replace'), state.replacePreview)
  assert.equal(filterPreviewForDropRole(state, null), null)
})

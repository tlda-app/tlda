import assert from 'node:assert/strict'
import test from 'node:test'

// Dynamic import + presence assertions: on the pre-R6 base the module exists
// but lacks the new exports, so each test fails on its FIRST assertion (red
// for "capability absent") instead of failing the whole file at link time.
const mod = await import('../src/shapes/fleet-filter-drop-preview.ts')

function need(name) {
  assert.equal(typeof mod[name], 'function', `exports ${name}`)
  return mod[name]
}

test('drop commits resolve per role: send-list, filter, or filter-plus-reset', () => {
  const resolveDropCommit = need('resolveDropCommit')
  const previews = {
    toPreview: [[['to', 'dan']]],
    fromPreview: [[['from', 'dan']]],
    replacePreview: [[['to', 'dan']], [['from', 'dan']]],
    sendTargetsPreview: ['dan-opus', 'dan'],
    groupPreview: [[['to', 'dan-opus']], [['from', 'dan-opus']], [['to', 'dan']], [['from', 'dan']]],
    activePaneRole: null,
  }
  // SEND commits a send list, never a filter.
  assert.deepEqual(
    resolveDropCommit(previews, 'send'),
    { kind: 'sendTargets', targets: ['dan-opus', 'dan'] },
  )
  // GROUP/DM commit a filter AND reset any explicit send list to derived.
  assert.deepEqual(
    resolveDropCommit(previews, 'group'),
    { kind: 'filter', preview: previews.groupPreview, clearSendTargets: true },
  )
  assert.deepEqual(
    resolveDropCommit(previews, 'replace'),
    { kind: 'filter', preview: previews.replacePreview, clearSendTargets: true },
  )
  // TO/FROM commit a filter only; an explicit send list is left untouched.
  assert.deepEqual(
    resolveDropCommit(previews, 'to'),
    { kind: 'filter', preview: previews.toPreview, clearSendTargets: false },
  )
  assert.deepEqual(
    resolveDropCommit(previews, 'from'),
    { kind: 'filter', preview: previews.fromPreview, clearSendTargets: false },
  )
  // No role or no preview: nothing to commit (never a phantom write).
  assert.equal(resolveDropCommit(previews, null), null)
  assert.equal(resolveDropCommit({ ...previews, sendTargetsPreview: null }, 'send'), null)
  assert.equal(resolveDropCommit({ ...previews, toPreview: null }, 'to'), null)
})

test('GROUP preview unions the current filter with the candidate conversation', () => {
  const groupPreviewForDrop = need('groupPreviewForDrop')
  const filter = [[['to', 'dan-opus']], [['from', 'dan-opus']]]
  // The brief's "adding both to:X and from:X", composed of existing term types.
  assert.deepEqual(
    groupPreviewForDrop(filter, 'agent', 'dan'),
    [[['to', 'dan-opus']], [['from', 'dan-opus']], [['to', 'dan']], [['from', 'dan']]],
  )
  // Team pills keep the existing team-to/team-from mapping.
  assert.deepEqual(
    groupPreviewForDrop([], 'team', 'dan'),
    [[['team-to', 'dan']], [['team-from', 'dan']]],
  )
  // Dedupe: candidate already present leaves the filter unchanged.
  assert.deepEqual(groupPreviewForDrop(filter, 'agent', 'dan-opus'), filter)
  // Empty value never commits destructive or empty terms.
  assert.deepEqual(groupPreviewForDrop(filter, 'agent', ''), filter)
  assert.equal(groupPreviewForDrop.length, 3, 'signature admits no hover input')
})

test('SEE shows the active role preview, else the current filter', () => {
  const seePreviewForRole = need('seePreviewForRole')
  const previews = {
    toPreview: 'TO',
    fromPreview: 'FROM',
    replacePreview: 'REPLACE',
    // ceddd1f filter slot (must be ignored after the split) + new list slot.
    sendPreview: 'OLD-FILTER',
    sendTargetsPreview: ['x'],
    groupPreview: 'GROUP',
    activePaneRole: null,
  }
  assert.equal(seePreviewForRole(previews, 'to', 'CUR'), 'TO')
  assert.equal(seePreviewForRole(previews, 'from', 'CUR'), 'FROM')
  assert.equal(seePreviewForRole(previews, 'replace', 'CUR'), 'REPLACE')
  // Hovering SEND leaves the read filter unchanged: SEE shows current, and the
  // send list preview never leaks into the read expression.
  assert.equal(seePreviewForRole(previews, 'send', 'CUR'), 'CUR')
  assert.equal(seePreviewForRole(previews, 'group', 'CUR'), 'GROUP')
  // Nothing hovered: the resulting expression is the unchanged filter.
  assert.equal(seePreviewForRole(previews, null, 'CUR'), 'CUR')
  // A missing preview for a role falls back to current, never an empty lie.
  assert.equal(seePreviewForRole({ ...previews, toPreview: null }, 'to', 'CUR'), 'CUR')
})

test('SEE dashes exactly the terms a drop would add', () => {
  const addedPreviewTerms = need('addedPreviewTerms')
  const filter = [[['to', 'dan-opus']], [['from', 'dan-opus']]]
  // Mocked FROM-hover: one added term.
  assert.deepEqual(
    [...addedPreviewTerms(filter, [...filter, [['from', 'dan']]])].sort(),
    ['from\0dan'],
  )
  // GROUP-hover: both directions dashed.
  assert.deepEqual(
    [...addedPreviewTerms(filter, [...filter, [['to', 'dan']], [['from', 'dan']]])].sort(),
    ['from\0dan', 'to\0dan'],
  )
  // DM-hover (replace): added X-terms dashed; removed partner terms are absent,
  // never dashed (they are not in the resulting expression at all).
  assert.deepEqual(
    [...addedPreviewTerms(filter, [[['to', 'dan']], [['from', 'dan']]])].sort(),
    ['from\0dan', 'to\0dan'],
  )
  // No-op drop: nothing dashed (honest — nothing would change).
  assert.deepEqual([...addedPreviewTerms(filter, filter)], [])
})

test('SEND zone lists current recipients plus the held candidate', () => {
  const sendZoneNames = need('sendZoneNames')
  assert.deepEqual(sendZoneNames(['dan-opus'], 'dan'), ['dan-opus', 'dan'])
  assert.deepEqual(sendZoneNames([], 'dan'), ['dan'])
  assert.deepEqual(sendZoneNames(['dan-opus', 'dan'], 'dan'), ['dan-opus', 'dan'])
})

test('GROUP zone lists current partners plus the held candidate', () => {
  const groupZoneNames = need('groupZoneNames')
  const filter = [[['to', 'dan-opus']], [['from', 'dan-opus']]]
  assert.deepEqual(groupZoneNames(filter, 'dan'), ['dan-opus', 'dan'])
  assert.deepEqual(groupZoneNames([], 'dan'), ['dan'])
  assert.deepEqual(groupZoneNames(filter, 'dan-opus'), ['dan-opus'])
  // Synthetic descendant labels never leak into the plain-name display.
  assert.deepEqual(groupZoneNames([[['team-to', 'dan-opus']]], 'dan'), ['dan-opus', 'dan'])
})

test('zone hit-testing resolves the five R6 zones (pads cover the seams)', () => {
  const hitTestFleetDropZone = need('hitTestFleetDropZone')
  // Desktop geometry: 900x600 overlay; left column splits group/dm; SEE
  // straddles the to/from divider (y=350..360) without owning hits.
  const rects = {
    group: { x: 0, y: 0, w: 300, h: 280 },
    replace: { x: 0, y: 280, w: 300, h: 320 },
    send: { x: 300, y: 0, w: 600, h: 120 },
    to: { x: 300, y: 120, w: 600, h: 230 },
    from: { x: 300, y: 360, w: 600, h: 240 },
  }
  assert.equal(hitTestFleetDropZone(rects, { x: 150, y: 100 }), 'group')
  assert.equal(hitTestFleetDropZone(rects, { x: 150, y: 400 }), 'replace')
  assert.equal(hitTestFleetDropZone(rects, { x: 600, y: 60 }), 'send')
  assert.equal(hitTestFleetDropZone(rects, { x: 600, y: 200 }), 'to')
  assert.equal(hitTestFleetDropZone(rects, { x: 600, y: 500 }), 'from')
  // Points on the divider band resolve deterministically (pads overlap; order wins).
  assert.equal(hitTestFleetDropZone(rects, { x: 600, y: 355 }), 'to')
  // Column seam prefers the left column (preserves the legacy left-first bias).
  assert.equal(hitTestFleetDropZone(rects, { x: 305, y: 100 }), 'group')
  assert.equal(hitTestFleetDropZone(rects, { x: 305, y: 400 }), 'replace')
  // Outside every zone (pads included): null, never a phantom commit.
  assert.equal(hitTestFleetDropZone(rects, { x: -50, y: -50 }), null)
  assert.equal(hitTestFleetDropZone(rects, null), null)
  // An unmounted zone (null rect) never matches.
  assert.equal(hitTestFleetDropZone({ ...rects, send: null }, { x: 600, y: 60 }), null)
})

test('zone hit-testing resolves identically on a narrow retiling', () => {
  const hitTestFleetDropZone = need('hitTestFleetDropZone')
  // Same topology at 320px wide: narrow layout must stay fully hittable.
  const narrow = {
    group: { x: 0, y: 0, w: 106, h: 280 },
    replace: { x: 0, y: 280, w: 106, h: 320 },
    send: { x: 106, y: 0, w: 214, h: 120 },
    to: { x: 106, y: 120, w: 214, h: 230 },
    from: { x: 106, y: 360, w: 214, h: 240 },
  }
  assert.equal(hitTestFleetDropZone(narrow, { x: 50, y: 100 }), 'group')
  assert.equal(hitTestFleetDropZone(narrow, { x: 50, y: 400 }), 'replace')
  assert.equal(hitTestFleetDropZone(narrow, { x: 200, y: 60 }), 'send')
  assert.equal(hitTestFleetDropZone(narrow, { x: 200, y: 200 }), 'to')
  assert.equal(hitTestFleetDropZone(narrow, { x: 200, y: 500 }), 'from')
  assert.equal(hitTestFleetDropZone(narrow, { x: 200, y: 355 }), 'to')
  assert.equal(hitTestFleetDropZone(narrow, { x: -50, y: -50 }), null)
})

test('moved DNF helpers keep exact behavior (simplify + preview append)', () => {
  const simplifyDnf = need('simplifyDnf')
  const buildFilterPreview = need('buildFilterPreview')
  // Dedupe within a group, dedupe identical groups, absorption.
  assert.deepEqual(simplifyDnf([[['to', 'a'], ['to', 'a']]]), [[['to', 'a']]])
  assert.deepEqual(simplifyDnf([[['to', 'a']], [['to', 'a']]]), [[['to', 'a']]])
  assert.deepEqual(
    simplifyDnf([[['to', 'a']], [['to', 'a'], ['from', 'b']]]),
    [[['to', 'a']]],
  )
  // Preview append: empty filter, OR-append, AND-into-group, exists-no-op.
  assert.deepEqual(buildFilterPreview([], 'to', 'a', -1), [[['to', 'a']]])
  assert.deepEqual(
    buildFilterPreview([[['to', 'a']]], 'from', 'b', -1),
    [[['to', 'a']], [['from', 'b']]],
  )
  assert.deepEqual(
    buildFilterPreview([[['to', 'a']]], 'from', 'b', 0),
    [[['to', 'a'], ['from', 'b']]],
  )
  const f = [[['to', 'a']]]
  assert.equal(buildFilterPreview(f, 'to', 'a', 0), f)
})

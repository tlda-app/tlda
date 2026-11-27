import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import { filterPreviewForDropRole, resolveDropCommit, resolveReleaseRole } from '../src/shapes/fleet-filter-drop-preview.ts'

function extract(file, name) {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8')
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let result
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) result = node.getText(ast)
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) result = `export const ${name} = ${node.initializer.getText(ast)}`
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(result)
  return ts.transpileModule(result, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
}

// Five zones tile the x500 y600 w300 h400 frame (same frame as
// tests/r6-drop-roles.test.mjs).
const ZONE_RECTS = {
  group: { x: 500, y: 600, w: 100, h: 200 },
  replace: { x: 500, y: 800, w: 100, h: 200 },
  send: { x: 600, y: 600, w: 200, h: 130 },
  to: { x: 600, y: 730, w: 200, h: 135 },
  from: { x: 600, y: 865, w: 200, h: 135 },
}
const ZONE_CENTER = {
  group: { x: 550, y: 700 },
  replace: { x: 550, y: 900 },
  send: { x: 700, y: 665 },
  to: { x: 700, y: 797 },
  from: { x: 700, y: 932 },
}

function commitHarness(preview) {
  const chat = { id: 'shape:inbox', type: 'fleet-chat' }
  const editor = { getShape: id => id === chat.id ? chat : undefined, markHistoryStoppingPoint() {} }
  const sourceEditor = { getShape: () => undefined }
  const appliedFilters = [], appliedSends = [], events = []
  const exports = {}
  runInNewContext(extract('../src/shapes/FleetPillShape.tsx', 'commitRegisteredChatFilterDrop'), {
    exports, filterDropPreview: preview, filterPreviewForDropRole,
    resolveReleaseRole, resolveDropCommit,
    applyFilterPreviewWithIntent: (...args) => appliedFilters.push(args),
    applySendTargetsPreviewWithIntent: (...args) => appliedSends.push(args),
    chatInsertBus: { dispatchEvent: event => events.push(event) },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail } },
    completeFleetAgentChatDrop() {}, getHumanId() {}, getDeviceId() {},
  })
  let target
  const wiring = {}
  runInNewContext(extract('../src/shapes/FleetChatShape.tsx', 'setShapeContainer'), {
    exports: wiring, useCallback: fn => fn, editor, shape: chat, isMiniChat: false,
    shapeContainerRef: {}, dropRegistrationRef: {}, setPillOver() {}, interactionFrameRef: { current: {} },
    registerWMDropTarget: (_element, registered) => { target = registered; return () => {} },
    commitRegisteredChatFilterDrop: exports.commitRegisteredChatFilterDrop,
    dropPillOnTarget: () => assert.fail('an accepted target must not run the canvas fallback'),
  })
  wiring.setShapeContainer({ getBoundingClientRect: () => ({ x: 500, y: 600, width: 300, height: 400 }) })
  const payload = { kind: 'fleet-pill', data: { editor: sourceEditor, pillId: 'shape:pill', pillType: 'label' } }
  return { chat, editor, target, payload, appliedFilters, appliedSends, events }
}

test('a registered inbox target commits to its own editor; no preview never becomes a canvas drop', () => {
  const preview = { shapeId: 'shape:inbox', activePaneRole: null, zoneRects: ZONE_RECTS,
    toPreview: [[['to', 'reader']]], fromPreview: [[['from', 'reader']]],
    replacePreview: [[['agent', 'reader']]], sendTargetsPreview: ['reader'],
    groupPreview: [[['to', 'reader']], [['from', 'reader']]] }
  const { chat, editor, target, payload, appliedFilters, appliedSends, events } = commitHarness(preview)
  assert.equal(target.accepts(payload), true)
  // Release point decides: TO/FROM centers commit their previews to the chat's
  // own editor even with no hover role published (fast release).
  target.drop(payload, ZONE_CENTER.to)
  assert.deepEqual([appliedFilters.at(-1)[0], appliedFilters.at(-1)[1], appliedFilters.at(-1)[2]],
    [editor, chat, preview.toPreview])
  target.drop(payload, ZONE_CENTER.from)
  assert.deepEqual([appliedFilters.at(-1)[0], appliedFilters.at(-1)[1], appliedFilters.at(-1)[2]],
    [editor, chat, preview.fromPreview])
  // Another chat's preview never commits here.
  preview.shapeId = 'shape:other'
  target.drop(payload, ZONE_CENTER.to)
  assert.equal(appliedFilters.length, 2)
  preview.shapeId = chat.id
  // Outside every zone refuses instead of guessing a role.
  target.drop(payload, { x: 5, y: 5 })
  assert.equal(appliedFilters.length, 2)
  assert.equal(appliedSends.length, 0)
  assert.equal(events.length, 2)
})

// Fast-release 5-zone contract: with hover unsettled (role null) or stale (a
// role from another zone), the release point alone decides. SEND commits
// SEND-only (never a `to` filter write); GROUP commits GROUP-union (never
// DM/replace); TO/FROM commit their filters without reset.
test('fast release resolves the release point across all five zones', () => {
  const preview = { shapeId: 'shape:inbox', activePaneRole: null, zoneRects: ZONE_RECTS,
    toPreview: [[['to', 'reader']]], fromPreview: [[['from', 'reader']]],
    replacePreview: [[['to', 'reader']], [['from', 'reader']]],
    sendTargetsPreview: ['reader', 'held'],
    groupPreview: [[['to', 'reader']], [['from', 'reader']], [['to', 'held']], [['from', 'held']]] }
  const { chat, editor, target, payload, appliedFilters, appliedSends, events } = commitHarness(preview)
  const drop = (zone, role) => {
    preview.activePaneRole = role
    target.drop(payload, ZONE_CENTER[zone])
  }
  // SEND, null and stale-'to': send-list applier only, filter stays quiet.
  for (const role of [null, 'to']) {
    const filtersBefore = appliedFilters.length
    drop('send', role)
    assert.deepEqual(appliedSends.at(-1).slice(0, 3), [editor, chat, ['reader', 'held']])
    assert.equal(appliedFilters.length, filtersBefore, `no filter write on SEND (role ${role})`)
    assert.equal(events.at(-1).type, 'send-targets-applied')
  }
  // GROUP, null and stale-'replace': union filter plus send-list reset.
  for (const role of [null, 'replace']) {
    drop('group', role)
    assert.deepEqual(appliedFilters.at(-1)[2], preview.groupPreview)
    assert.equal(appliedFilters.at(-1)[5]?.clearSendTargets, true, `GROUP resets (role ${role})`)
    assert.equal(events.at(-1).type, 'filter-applied')
  }
  // DM/replace: replace filter plus reset.
  drop('replace', null)
  assert.deepEqual(appliedFilters.at(-1)[2], preview.replacePreview)
  assert.equal(appliedFilters.at(-1)[5]?.clearSendTargets, true)
  // TO/FROM, stale foreign roles: their filters, no reset.
  drop('to', 'send')
  assert.deepEqual(appliedFilters.at(-1)[2], preview.toPreview)
  assert.equal(appliedFilters.at(-1)[5], undefined, 'TO leaves the send list alone')
  drop('from', 'group')
  assert.deepEqual(appliedFilters.at(-1)[2], preview.fromPreview)
  assert.equal(appliedFilters.at(-1)[5], undefined, 'FROM leaves the send list alone')
  assert.equal(appliedSends.length, 2)
  assert.equal(appliedFilters.length, 5)
  assert.equal(events.length, 7)
})

// R6 split commits route send-list, filter, and filter-plus-reset. Release
// point decides; the hovered role is ignored, so each drop lands on its own
// zone center with a foreign (stale) hover role set.
test('R6 split commits route send-list, filter, and filter-plus-reset', async () => {
  const mod = await import('../src/shapes/fleet-filter-drop-preview.ts')
  assert.equal(typeof mod.resolveDropCommit, 'function', 'exports resolveDropCommit')
  const preview = { shapeId: 'shape:inbox', activePaneRole: null, zoneRects: ZONE_RECTS,
    toPreview: [[['to', 'reader']]], fromPreview: [[['from', 'reader']]],
    replacePreview: [[['to', 'reader']], [['from', 'reader']]],
    sendTargetsPreview: ['reader', 'held'],
    groupPreview: [[['to', 'reader']], [['from', 'reader']], [['to', 'held']], [['from', 'held']]] }
  const { chat, editor, target, payload, appliedFilters, appliedSends, events } = commitHarness(preview)
  assert.equal(target.accepts(payload), true)
  // SEND: send-list applier only; the filter applier stays quiet.
  preview.activePaneRole = 'to' // stale: release point still wins
  target.drop(payload, ZONE_CENTER.send)
  assert.equal(appliedSends.length, 1, 'send list applied')
  assert.deepEqual(appliedSends[0].slice(0, 3), [editor, chat, ['reader', 'held']])
  assert.equal(appliedFilters.length, 0, 'no filter write on SEND')
  assert.equal(events[0].type, 'send-targets-applied')
  assert.equal(events[0].detail.chatId, chat.id)
  // GROUP/DM: filter applier with send-list reset.
  for (const [zone, role] of [['group', 'from'], ['replace', 'send']]) {
    preview.activePaneRole = role
    target.drop(payload, ZONE_CENTER[zone])
    assert.equal(appliedFilters.at(-1)[2], preview[`${zone}Preview`])
    assert.equal(appliedFilters.at(-1)[5]?.clearSendTargets, true, `${zone} resets the send list`)
  }
  // TO/FROM: filter applier without reset (explicit list untouched).
  for (const [zone, role] of [['to', 'group'], ['from', 'replace']]) {
    preview.activePaneRole = role
    target.drop(payload, ZONE_CENTER[zone])
    assert.equal(appliedFilters.at(-1)[2], preview[`${zone}Preview`])
    assert.equal(appliedFilters.at(-1)[5], undefined, `${zone} leaves the send list alone`)
  }
  assert.equal(appliedFilters.length, 4)
  assert.equal(appliedSends.length, 1)
  assert.equal(events.length, 5)
  assert.deepEqual(events.map(e => e.type), [
    'send-targets-applied', 'filter-applied', 'filter-applied', 'filter-applied', 'filter-applied',
  ])
})

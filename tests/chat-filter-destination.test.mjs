import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import { filterPreviewForDropRole, inferFleetFilterDropRole } from '../src/shapes/fleet-filter-drop-preview.ts'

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

test('a registered inbox target commits to its own editor; no preview never becomes a canvas drop', () => {
  const chat = { id: 'shape:inbox', type: 'fleet-chat' }
  const editor = { getShape: id => id === chat.id ? chat : undefined, markHistoryStoppingPoint() {} }
  const sourceEditor = { getShape: () => undefined }
  const preview = { shapeId: chat.id, activePaneRole: 'replace', replacePreview: [[['agent', 'reader']]],
    toPreview: [[['to', 'reader']]], fromPreview: [[['from', 'reader']]] }
  const applied = [], events = []
  const exports = {}
  runInNewContext(extract('../src/shapes/FleetPillShape.tsx', 'commitRegisteredChatFilterDrop'), {
    exports, filterDropPreview: preview, filterPreviewForDropRole, inferFleetFilterDropRole,
    applyFilterPreviewWithIntent: (...args) => applied.push(args),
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
  assert.equal(target.accepts(payload), true)
  for (const role of ['replace', 'to', 'from']) {
    preview.activePaneRole = role
    target.drop(payload, { x: 510, y: 610 })
    assert.equal(applied.at(-1)[0], editor)
    assert.equal(applied.at(-1)[1], chat)
    assert.equal(applied.at(-1)[2], preview[`${role}Preview`])
  }
  preview.shapeId = 'shape:other'
  target.drop(payload, { x: 510, y: 610 })
  preview.shapeId = chat.id
  preview.activePaneRole = null
  for (const [point, role] of [[{ x: 510, y: 610 }, 'replace'], [{ x: 750, y: 610 }, 'to'], [{ x: 750, y: 950 }, 'from']]) {
    target.drop(payload, point)
    assert.equal(applied.at(-1)[2], preview[`${role}Preview`], 'fast release uses the destination DOM frame')
  }
  target.drop(payload, { x: 5, y: 5 })
  assert.equal(applied.length, 6)
  assert.equal(events.length, 6)
})

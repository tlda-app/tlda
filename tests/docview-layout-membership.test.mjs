import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import { docviewInLayoutExtent } from '../src/html-page-navigation-helpers.ts'
import { FLEET_SHAPE_TYPES } from '../src/shapes/fleet-panel-registry.ts'

// Execute the private production selector and its production classifiers without
// mounting React. Only the session identity and Editor record access are supplied.
function declarations(path, names) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8')
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  return names.map(name => {
    const node = ast.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === name
      || ts.isVariableStatement(s) && s.declarationList.declarations.some(d => d.name.getText(ast) === name))
    assert.ok(node, `production declaration ${name} exists`)
    return node.getText(ast).replace(/^export\s+/, '')
  }).join('\n')
}

const source = [
  declarations('../src/shapes/HtmlPageShape.tsx', ['isFleetDocviewShapeRecord', 'memberLayoutDocview']),
  declarations('../src/shapes/fleet-ownership.ts', ['isFleetShapeForOwnerKey', 'isMyFleetShape']),
  declarations('../src/shapes/document-pages.ts', ['asShapeLike', 'isDocumentPageShape']),
  declarations('../src/loaders/deckWriting.ts', ['DECK_WRITING_KIND', 'isDeckWritingShape']),
].join('\n')
const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const select = runInNewContext(`${code}\nmemberLayoutDocview`, {
  docviewInLayoutExtent, FLEET_SHAPE_TYPES,
  readIdentityEpoch() {}, isDeviceReady: () => true,
  getHumanId: () => 'reader', getDeviceId: () => 'device',
})

const document = { id: 'shape:chapter', type: 'html-page', x: 0, y: 0, props: { w: 1351, h: 10534 } }
function panel(id, { x = -503, y = -751, userId = 'reader', deviceId = 'device', offset } = {}) {
  return { id, type: 'fleet-docview', x, y, props: { w: 468, h: 136, userId, deviceId },
    meta: offset ? { fleetLayoutOffset: offset } : {} }
}
function editor(panels, documents = [document]) {
  const shapes = [...documents, ...panels]
  return {
    getCurrentPageShapes: () => shapes,
    getShapePageBounds(id) {
      const s = shapes.find(s => s.id === id)
      return s ? { x: s.x, y: s.y, w: s.props.w, h: s.props.h } : undefined
    },
    getCamera() { throw Error('Layout membership must not depend on the camera') },
  }
}
const translated = () => panel('shape:owned', {
  x: -56503, y: 19249, offset: { x: -56000, y: 20000 },
})

test('the actual selector finds the captured owner-lane DocView', () => {
  const own = translated()
  assert.equal(select(editor([own])), own)
})

test('another identity or device never qualifies, even at a valid translated position', () => {
  for (const props of [{ userId: 'other' }, { deviceId: 'other-device' }]) {
    const foreign = translated()
    Object.assign(foreign.props, props)
    assert.equal(select(editor([foreign])), undefined)
    const own = panel('shape:ordinary')
    assert.equal(select(editor([foreign, own])), own)
  }
})

test('an owned panel genuinely outside its layout stays excluded after translation', () => {
  const displaced = translated()
  displaced.x -= 24000
  assert.equal(select(editor([displaced])), undefined)
  const below = translated()
  below.y += 50000
  assert.equal(select(editor([below])), undefined)
})

test('normal no-offset and zero-offset panels retain their selection behavior', () => {
  for (const offset of [undefined, { x: 0, y: 0 }]) {
    const own = panel('shape:ordinary', { offset })
    assert.equal(select(editor([own])), own)
    assert.equal(select(editor([panel('shape:far', { x: -24533, y: -584, offset })])), undefined)
  }
})

test('a qualifying local panel retains preference over another qualifying owned panel', () => {
  const own = panel('shape:ordinary'), local = { ...translated(), id: 'shape:preferred-app-local' }
  assert.equal(select(editor([own, local])), local)
  local.x -= 24000
  assert.equal(select(editor([own, local])), own)
})

test('imported spatial documents do not expand the membership extent', () => {
  const imported = { ...document, id: 'shape:imported', x: -90000, meta: { spatialWorldDocument: true } }
  assert.equal(select(editor([panel('shape:far', { x: -24533 })], [document, imported])), undefined)
})

test('no document or no owned panel still yields no selection', () => {
  assert.equal(select(editor([translated()], [])), undefined)
  assert.equal(select(editor([])), undefined)
})

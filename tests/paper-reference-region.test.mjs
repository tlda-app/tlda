import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

// Exercise the callback installed by the document, rather than a parallel
// implementation of its navigation. SVG <view> bounds describe a viewport;
// source-map bounds describe the passage the reader clicked.
const path = process.env.PAPER_REFERENCE_SOURCE || new URL('../src/SvgDocument.tsx', import.meta.url)
const source = readFileSync(path, 'utf8')
const ast = ts.createSourceFile('SvgDocument.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
let callback
function visit(node) {
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'setNavigateToAnchor') {
    callback = node.arguments[0].getText(ast)
  }
  ts.forEachChild(node, visit)
}
visit(ast)
assert.ok(callback, 'the document must install its reference callback')
const compiled = ts.transpileModule(`const navigate = ${callback}`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText

function navigateWith(match) {
  const updates = []
  const document = {
    targets: [{ name: 'appendix' }],
    pages: [{ shapeId: 'page:one', targetName: 'appendix' }, { shapeId: 'page:two', targetName: 'appendix' }],
  }
  const dependencies = {
    document,
    sourceMap: { resolveReference: () => match },
    anchorIndex: new Map([['loc426', { pageShapeId: 'page:one', viewBox: '-9 482.812 486 663.862' }]]),
    getSvgViewBox: () => ({ minY: -72, height: 792 }),
    PDF_HEIGHT: 792,
    anchorIdToLabel: title => ({ displayLabel: title }),
    updateReferenceDocviews: (_editor, reference) => updates.push(reference),
    editor: {},
  }
  const navigate = new Function(...Object.keys(dependencies), `${compiled}\nreturn navigate`)(...Object.values(dependencies))
  assert.equal(navigate('loc426', 'equation.7.1', 'appendix'), true)
  return updates[0]
}

test('a paper reference retains its resolved passage instead of an SVG navigation viewport', () => {
  assert.deepEqual(navigateWith({ label: 'eq:restriction', type: 'eq', number: 'S7.1', page: 2, yTop: 462.2, yBottom: 519.5 }), {
    label: 'eq:restriction', page: 2, yTop: 462.2, yBottom: 519.5, title: 'eq.S7.1',
  })
})

test('an unmapped SVG anchor still navigates through its rendered destination', () => {
  const reference = navigateWith(null)
  assert.equal(reference.page, 1)
  assert.equal(reference.label, 'loc426')
  assert.ok(Math.abs(reference.yTop - 554.812) < 0.001)
})

test('a source-map page outside the document does not suppress a rendered destination', () => {
  const reference = navigateWith({ label: 'eq:absent', type: 'eq', number: 'S7.1', page: 99 })
  assert.equal(reference.page, 1)
  assert.equal(reference.label, 'loc426')
})

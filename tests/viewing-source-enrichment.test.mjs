import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { hasSourceMapping } from '../shared/document-formats.mjs'

const file = new URL('../src/shapes/FleetChatShape.tsx', import.meta.url)
const source = readFileSync(file, 'utf8')
const ast = ts.createSourceFile(file.pathname, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
function productionFunction(name) {
  const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.ok(declaration, name)
  return declaration.getText(ast)
}

// Execute the production gather/enrich path. Only the canvas and source-anchor
// transport are boundaries; this is not a substitute for the preview check.
for (const format of ['html', 'qmd', 'slides', 'pdf', 'svg']) {
  test(`${format} viewing context only requests source lines when the document has source mapping`, async () => {
    const requests = []
    const exports = {}
    const editor = {
      getCamera: () => ({ x: 0, y: 0, z: 1 }),
      getViewportPageBounds: () => ({ minX: 0, maxX: 900, minY: 0, maxY: 700 }),
      getCurrentPageId: () => 'page:page',
      store: { get: () => ({ parentId: 'page:page' }) },
    }
    const doc = { name: 'document', format, pages: [{
      shapeId: 'shape:document', source: { file: format === 'svg' ? 'main.tex' : 'chapter.qmd' },
      bounds: { x: 0, y: 0, w: 1000, h: 2000 },
    }] }
    const code = productionFunction('gatherViewerContext') + '\n' + productionFunction('enrichContextWithSourceLines')
      + '\nexports.gather = gatherViewerContext; exports.enrich = enrichContextWithSourceLines;'
    runInNewContext(ts.transpileModule(code, { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    } }).outputText, {
      exports, window: {}, navigator: { userAgent: 'Chrome' }, hasSourceMapping,
      computeStaleness: () => null, sendViewingContext() {}, chatTargetsInView: () => [], getAgents: () => [],
      getSourceAnchor: async (...args) => { requests.push(args); return { file: 'main.tex', line: 10 } },
    })
    const context = exports.gather(editor, doc)
    assert.equal(context.page, 1)
    assert.equal(context.sourceFiles[0], doc.pages[0].source.file, 'existing scheduler source-file context is preserved')
    await exports.enrich(context)
    assert.equal(requests.length, format === 'svg' ? 2 : 0)
    assert.equal(context.sourceLine?.file, format === 'svg' ? 'main.tex' : undefined)
    assert.equal('_viewportEdges' in context, false, 'internal enrichment input does not reach the wire')
  })
}

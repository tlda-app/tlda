import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { parseDocPlace } from '../shared/doc-place.mjs'

const source = readFileSync(new URL('../src/shapes/InlineDocShape.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('InlineDocShape.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

function productionFunction(name) {
  let found = null
  const visit = node => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node.getText(ast)
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(found, `${name}: production function`)
  const out = {}
  const js = ts.transpileModule(`${found.replace(/^export /, '')}\nexports.run = ${name}`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText
  runInNewContext(js, { exports: out, parseDocPlace })
  return out.run
}

const cardSlidePlace = productionFunction('cardSlidePlace')
const deck = '/docs/course/decks/lecture.html'

test('a card on a deck shows the slide holding its line, or the first slide', () => {
  assert.deepEqual({ ...cardSlidePlace(deck, true, 1394) }, { kind: 'line', line: 1394 })
  assert.deepEqual({ ...cardSlidePlace(deck, true, 12, 'shared/code.qmd') }, { kind: 'line', line: 12, file: 'shared/code.qmd' })
  assert.deepEqual({ ...cardSlidePlace(deck, true) }, { kind: 'slide', slideId: '' })
})

test('a slide link keeps its slide; a card on an ordinary page shows no slide', () => {
  assert.deepEqual({ ...cardSlidePlace(`${deck}#their-peers:frame-2`, false) }, { kind: 'slide', slideId: 'their-peers', frame: 2 })
  assert.equal(cardSlidePlace('/docs/course/chapters/chapter.html', false, 420), null)
})

test('a card whose page is a deck on this canvas goes through the slide preview, not the page clip', () => {
  const component = source.slice(source.indexOf('function InlineDocComponent'), source.indexOf('/** A rendered page the server serves'))
  assert.match(component, /includes\('_tldaDeck=1'\)/, 'deck-ness is read from the page already on the canvas')
  assert.ok(component.indexOf('if (deckHere) return <InlineDocFrame shape={shape} deck />') < component.indexOf('return <DocCard'),
    'a deck is routed before the page clip')
})

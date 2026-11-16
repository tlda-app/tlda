import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { parseDocPlace } from '../shared/doc-place.mjs'

const warnings = []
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
  runInNewContext(js, { exports: out, parseDocPlace, log: { warn: (...args) => warnings.push(args) } })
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

const cardRoute = productionFunction('cardRoute')
const page = { slidePlace: false, renderedPage: true }

test('a deck on this canvas shows as a slide at once; a page on it as a clip', () => {
  assert.equal(cardRoute({ ...page, here: 'deck', servedDeck: null }), 'deck')
  assert.equal(cardRoute({ ...page, here: 'page', servedDeck: null }), 'page')
})

test('a page not on this canvas is resolved first, and a deck there shows as a slide', () => {
  assert.equal(cardRoute({ ...page, here: 'absent', servedDeck: null }), 'resolve')
  assert.equal(cardRoute({ ...page, here: 'absent', servedDeck: true }), 'deck', 'an off-canvas deck is not fitted as a page strip')
  assert.equal(cardRoute({ ...page, here: 'absent', servedDeck: false }), 'page')
})

test('slide links and shared files keep their own views', () => {
  assert.equal(cardRoute({ slidePlace: true, renderedPage: true, here: 'page', servedDeck: null }), 'slide')
  assert.equal(cardRoute({ slidePlace: false, renderedPage: false, here: 'absent', servedDeck: null }), 'frame')
})

test('the card component routes by cardRoute, resolving with the slide preview\'s own fetch', () => {
  const component = source.slice(source.indexOf('function InlineDocComponent'), source.indexOf('function cardRoute'))
  assert.match(component, /includes\('_tldaDeck=1'\)/, 'deck-ness on this canvas is read from the page already here')
  assert.match(component, /servedAsDeck\(url, resolveSlideFrame\)/, 'a page not here says itself whether it is a deck')
  assert.match(component, /route === 'deck'\) return <InlineDocFrame shape=\{shape\} deck \/>/)
  assert.match(component, /route === 'resolve'\) return <InlineDocFrame shape=\{shape\} resolving \/>/)
})

const servedAsDeck = productionFunction('servedAsDeck')

test('a page that cannot say whether it is a deck opens as a page, and the reason is logged', async () => {
  warnings.length = 0
  assert.equal(await servedAsDeck('/docs/course/decks/lecture.html', async () => { throw new Error('unparseable page') }), false)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0][2].error, /unparseable page/)
  assert.equal(await servedAsDeck('/docs/course/decks/lecture.html', async () => ({ deck: true, at: { indexh: 0, indexv: 0 } })), true)
  assert.equal(await servedAsDeck('/docs/course/chapter.html', async () => ({ deck: false, section: false, problem: 'HTTP 404' })), false)
})

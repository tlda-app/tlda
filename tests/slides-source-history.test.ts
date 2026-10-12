import assert from 'node:assert/strict'
import test from 'node:test'
import { createSlidesShapes } from '../src/loaders/createShapes'

const page = {
  shapeId: 'shape:deck', src: '/docs/deck.html?_tldaDeck=1&view=scroll',
  bounds: { x: 0, y: 0, w: 4000, h: 1000 }, source: { file: 'decks/lesson.qmd' },
}
const document = { pages: [page] } as any
function editorFor(initial: any[] = []) {
  const shapes = new Map(initial.map(shape => [shape.id, shape]))
  const put = (records: any[]) => records.forEach(record => shapes.set(record.id, record))
  const editor = {
    getCurrentPageShapes: () => [...shapes.values()],
    getShape: (id: string) => shapes.get(id),
    createShapes: put,
    run: (fn: () => void) => fn(),
    sendToBack() {},
    store: { put, remove: (ids: string[]) => ids.forEach(id => shapes.delete(id)) },
  } as any
  return { editor, shapes }
}

test('a newly opened deck exposes its real source to editing and HTML history comparison', () => {
  const { editor, shapes } = editorFor()
  createSlidesShapes(editor, document)
  assert.equal(shapes.get(page.shapeId).props.source, 'decks/lesson.qmd')
})

test('opening a saved deck repairs missing source even when its URL and geometry are current', () => {
  const { editor, shapes } = editorFor([{
    id: page.shapeId, type: 'html-page', x: 0, y: 0,
    props: { w: 4000, h: 1000, url: page.src + '&_tldaReload=42', source: '' },
  }])
  createSlidesShapes(editor, document)
  assert.equal(shapes.get(page.shapeId).props.source, 'decks/lesson.qmd')
  assert.match(shapes.get(page.shapeId).props.url, /_tldaReload=42/)
})

test('deck reconciliation retains managed history while removing obsolete presentation shapes', () => {
  const old = { id: 'shape:col-1-shadow-abc-p1', type: 'html-page', x: 0, y: 1120,
    props: { w: 2000, h: 1000, url: '/old.html?_tldaDeck=1', source: '' },
    meta: { managedKind: 'page-column' } }
  const obsolete = { ...old, id: 'shape:obsolete-slide', meta: {} }
  const { editor, shapes } = editorFor([old, obsolete])
  createSlidesShapes(editor, document)
  assert.equal(shapes.get(old.id), old)
  assert.equal(shapes.has(obsolete.id), false)
})

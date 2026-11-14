import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { Box } from 'tldraw'

import { layoutPageBounds, liveCameraBounds } from '../src/loaders/pageLayout.ts'
import { createHtmlShapes } from '../src/loaders/createShapes.ts'

test('horizontal slide pages remain top-aligned when their heights differ', () => {
  const bounds = layoutPageBounds([
    { width: 1000, height: 700 },
    { width: 1000, height: 900 },
    { width: 1000, height: 600 },
  ], 'horizontal', 500)

  assert.deepEqual(bounds.map(box => ({ x: box.x, y: box.y, w: box.w, h: box.h })), [
    { x: 0, y: 0, w: 1000, h: 700 },
    { x: 1500, y: 0, w: 1000, h: 900 },
    { x: 3000, y: 0, w: 1000, h: 600 },
  ])
})

test('vertical document pages remain horizontally centered', () => {
  const bounds = layoutPageBounds([
    { width: 800, height: 1000 },
    { width: 1000, height: 1200 },
  ], 'vertical', 32)

  assert.deepEqual(bounds.map(box => ({ x: box.x, y: box.y, w: box.w, h: box.h })), [
    { x: 100, y: 0, w: 800, h: 1000 },
    { x: 0, y: 1032, w: 1000, h: 1200 },
  ])
})

function makeHtmlEditor(initialShapes) {
  const defaultPageId = 'page:page'
  const pages = [{ id: defaultPageId, name: 'Page 1' }]
  const byId = new Map(
    initialShapes.map(s => [
      s.id,
      {
        typeName: 'shape',
        parentId: defaultPageId,
        isLocked: true,
        ...s,
        props: { ...s.props },
      },
    ]),
  )
  const puts = []
  const editor = {
    getCurrentPageId: () => defaultPageId,
    getPages: () => pages,
    renamePage: (id, name) => {
      const p = pages.find(page => page.id === id)
      if (p) p.name = name
    },
    createPage: ({ id, name }) => { pages.push({ id, name }) },
    deletePage: (id) => {
      const idx = pages.findIndex(page => page.id === id)
      if (idx >= 0) pages.splice(idx, 1)
    },
    getPageShapeIds: (pageId) => new Set(
      [...byId.values()].filter(s => s.parentId === pageId).map(s => s.id),
    ),
    getCurrentPageShapes: () => [...byId.values()].filter(s => s.parentId === defaultPageId),
    getShape: (id) => byId.get(id),
    getViewportPageBounds: () => new Box(0, 0, 1400, 900),
    createShapes: (news) => {
      for (const s of news) {
        byId.set(s.id, { typeName: 'shape', parentId: defaultPageId, ...s, props: { ...s.props } })
      }
    },
    deleteShapes: (ids) => {
      for (const id of ids) byId.delete(id)
    },
    run: (fn) => fn(),
    sendToBack: () => {},
    store: {
      allRecords: () => [...byId.values()],
      put: (recs) => {
        puts.push(recs)
        for (const r of recs) byId.set(r.id, r)
      },
    },
  }
  return { editor, byId, puts }
}

test('createHtmlShapes on rebuild preserves an already-widened Quarto page width with zero shape writes', () => {
  const shapeId = 'shape:homework-07-page-0'
  const src = '/docs/homework-07/homework/homework-07.html?_tldaShape=shape:homework-07-page-0'
  const { editor, byId, puts } = makeHtmlEditor([
    {
      id: shapeId,
      type: 'html-page',
      x: 0,
      y: 0,
      isLocked: true,
      props: {
        w: 1220,
        h: 6400,
        url: src,
        source: 'homework/homework-07.qmd',
      },
    },
  ])
  const doc = {
    name: 'homework-07',
    format: 'html',
    pages: [
      {
        shapeId,
        src,
        bounds: new Box(0, 0, 900, 1200),
        tldrawPageId: 'page:homework-07-map-0',
        tldrawPageName: 'Homework 7',
        source: { file: 'homework/homework-07.qmd' },
      },
    ],
  }

  const unchanged = createHtmlShapes(editor, doc)
  assert.equal(unchanged, true, 'no layout mutation should be reported when only measured width/height exceeds page-info bounds')
  assert.equal(puts.length, 0, 'must not write shape back to 900px before iframe reload')
  assert.equal(byId.get(shapeId).props.w, 1220)
  assert.equal(byId.get(shapeId).props.h, 6400)
})

test('createHtmlShapes preserves measured _tldaDeck=1 strip dimensions while keeping _tldaH= single-slide exact bounds', () => {
  const deckId = 'shape:book-page-0'
  const slideId = 'shape:book-page-1'
  const deckSrc = '/docs/book/decks/lec01.html?_tldaDeck=1&view=scroll'
  const slideSrc = '/docs/book/decks/lec01.html?_tldaH=2&_tldaV=0'
  const { editor, byId, puts } = makeHtmlEditor([
    {
      id: deckId,
      type: 'html-page',
      x: 0,
      y: 0,
      isLocked: true,
      props: { w: 28400, h: 1450, url: deckSrc, source: 'decks/lec01.qmd' },
    },
    {
      id: slideId,
      type: 'html-page',
      x: 0,
      y: 2000,
      isLocked: true,
      props: { w: 1280, h: 900, url: slideSrc, source: 'decks/lec01.qmd' },
    },
  ])
  const doc = {
    name: 'book',
    format: 'html',
    pages: [
      {
        shapeId: deckId,
        src: deckSrc,
        bounds: new Box(0, 0, 1280, 720),
        tldrawPageId: 'page:book-map-0',
        tldrawPageName: 'Lecture 1',
        source: { file: 'decks/lec01.qmd' },
      },
      {
        shapeId: slideId,
        src: slideSrc,
        bounds: new Box(0, 2000, 960, 540),
        tldrawPageId: 'page:book-map-0',
        tldrawPageName: 'Lecture 1',
        source: { file: 'decks/lec01.qmd' },
      },
    ],
  }

  createHtmlShapes(editor, doc)
  assert.equal(byId.get(deckId).props.w, 28400, 'book deck strip width is preserved')
  assert.equal(byId.get(deckId).props.h, 1450, 'book deck strip height is preserved')
  assert.equal(byId.get(slideId).props.w, 960, 'single slide width tracks page.bounds.w')
  assert.equal(byId.get(slideId).props.h, 540, 'single slide height tracks page.bounds.h')
  assert.equal(puts.length, 1, 'only the single-slide shape with changed bounds is written')
})

test('liveCameraBounds and refreshPageShapes use live measured shape geometry rather than snapping back to page.bounds', () => {
  const pages = [
    { shapeId: 'shape:homework-07-page-0', bounds: new Box(0, 0, 900, 1200) },
    { shapeId: 'shape:homework-07-page-1', bounds: new Box(0, 1300, 900, 1200) },
  ]
  const liveShapes = new Map([
    ['shape:homework-07-page-0', { x: 0, y: 0, props: { w: 1220, h: 6400 } }],
  ])
  const bounds = liveCameraBounds(pages, id => liveShapes.get(id))
  assert.equal(bounds.x, 0)
  assert.equal(bounds.y, 0)
  assert.equal(bounds.w, 1220, 'camera bounds keep measured 1220px width instead of snapping back to 900px')
  assert.equal(bounds.h, 6400, 'camera bounds keep measured 6400px height')

  const editorSetupSrc = fs.readFileSync(new URL('../src/editorSetup.ts', import.meta.url), 'utf8')
  assert.match(
    editorSetupSrc,
    /refreshPageShapes:\s*\(\)\s*=>\s*\{[\s\S]*?targetBounds\s*=\s*liveCameraBounds\(document\.pages,\s*id\s*=>\s*editor\.getShape\(id\)\)/,
    'refreshPageShapes computes targetBounds via liveCameraBounds',
  )
})

// TLDraw's own rule, which the fake above does not keep: deleteShapes drops
// locked ids unless run with ignoreShapeLock.
function withShapeLocks(editor, byId) {
  let ignoring = false
  editor.run = (fn, options = {}) => {
    const before = ignoring
    ignoring = before || options.ignoreShapeLock === true
    try { return fn() } finally { ignoring = before }
  }
  editor.deleteShapes = ids => { for (const id of ids) if (ignoring || !byId.get(id)?.isLocked) byId.delete(id) }
  return editor
}

test('a rebuild that drops a page removes its locked frame and the sub-page it stood on', () => {
  const kept = 'shape:homework-07-page-0'
  const stale = 'shape:homework-07-page-1'
  const { editor, byId } = makeHtmlEditor([
    { id: kept, type: 'html-page', x: 0, y: 0, isLocked: true, props: { w: 900, h: 1200, url: '/docs/homework-07/homework/homework-07-solutions.html', source: 'homework/homework-07.qmd' } },
    { id: stale, type: 'html-page', x: 0, y: 0, isLocked: true, parentId: 'page:homework-07-ch-1', props: { w: 900, h: 1200, url: '/docs/homework-07/proposals-hw7.html', source: 'proposals-hw7.md' } },
  ])
  const pages = editor.getPages()
  pages.push({ id: 'page:homework-07-ch-1', name: 'Proposal: Homework 7 passages' })
  withShapeLocks(editor, byId)
  createHtmlShapes(editor, {
    name: 'homework-07', format: 'html',
    pages: [{ shapeId: kept, src: '/docs/homework-07/homework/homework-07-solutions.html', bounds: new Box(0, 0, 900, 1200), tldrawPageId: 'page:homework-07-ch-0', tldrawPageName: 'Homework 7', source: { file: 'homework/homework-07.qmd' } }],
  })
  assert.equal(byId.has(stale), false, 'the locked frame of the dropped page is deleted')
  assert.deepEqual(editor.getPages().map(page => page.id), ['page:page'], 'and its now-empty sub-page with it')
  assert.equal(byId.has(kept), true)
})

/**
 * The edit bridge on a deck.
 *
 * A deck compares top to bottom: the old deck sits below the live one with its
 * slides aligned by id. The bridge used to assume side-by-side columns, which
 * moved a deck's old column 340 px sideways, losing the alignment, and put the
 * cards at the right end of the slide strip. For a deck the cards go in one row
 * in a gap between the two decks sized to hold them; a page keeps its column.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Editor } from 'tldraw'
import type { SvgDocument } from '../src/svgDocumentLoader'
import { EDIT_CARD_H, EDIT_CARD_W } from '../shared/edit-card-metrics.mjs'
import { CARD_GAP_X, CARD_GAP_Y, cardLayout, deckBridgeGapHeight, deckCardLayout, deckCardOrigin, deckGapHeightNeeded, placeBridgeCards, type BridgeBuild, type CardEditor } from '../src/hooks/editBridgeLayout'

const box = (x: number, y: number) => ({ left: x, top: y, right: x + EDIT_CARD_W, bottom: y + EDIT_CARD_H })
const overlap = (a: ReturnType<typeof box>, b: ReturnType<typeof box>) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

test('deck cards sit in one row, apart from each other, inside the gap between the decks', () => {
  const liveBottom = 1000
  const gap = deckBridgeGapHeight(4)
  const oldTop = liveBottom + gap
  const origin = deckCardOrigin(liveBottom, 5000)
  const cards = [0, 1, 2, 3].map(i => deckCardLayout(i, origin.x, origin.y))
  assert.deepEqual(origin, { x: 5000 + CARD_GAP_X, y: liveBottom + CARD_GAP_Y }, 'the row starts under the live deck, at the reader\'s left edge')
  for (const [i, a] of cards.entries()) {
    assert.equal(a.y, cards[0].y, 'one row')
    assert.ok(a.y >= liveBottom && a.y + EDIT_CARD_H <= oldTop, 'between the two decks')
    for (const b of cards.slice(i + 1)) assert.ok(!overlap(box(a.x, a.y), box(b.x, b.y)), 'cards do not overlap')
  }
  assert.equal(cards[1].x - cards[0].x, EDIT_CARD_W + CARD_GAP_X, 'neighbours are one card and a gap apart')
  assert.equal(deckBridgeGapHeight(0), 0, 'no builds, no gap')
})

test('a page bridge keeps its column of cards', () => {
  assert.deepEqual(cardLayout(0, 400, -100), { x: 400, y: -100 })
  assert.deepEqual(cardLayout(2, 400, -100), { x: 400, y: -100 + 2 * (EDIT_CARD_H + CARD_GAP_Y) })
})

test('the deck gap stays open while any edit card exists, with the bridge open or closed', () => {
  assert.equal(deckGapHeightNeeded(true, 0), deckBridgeGapHeight(1), 'open with builds')
  assert.equal(deckGapHeightNeeded(false, 1), deckBridgeGapHeight(1), 'closed, but a card from an earlier session is in the room')
  assert.equal(deckGapHeightNeeded(false, 0), 0, 'closed and no card: the ordinary gap')
})

test('cards from earlier sessions are moved into the row with their notes, and nothing is deleted', () => {
  const builds: BridgeBuild[] = ['a1', 'b2', 'c3'].map((hash, i) => ({ hash, timestamp: i, message: '', files: ['x.qmd'], editors: [], change: null }))
  // `b2` is a card from an earlier session with a note; `a1` was made by an agent at the origin.
  const shapes = new Map<string, { x: number; y: number; props: { note?: string; noteAuthor?: string } }>([
    ['shape:edit-card-a1', { x: 0, y: 0, props: { note: '', noteAuthor: '' } }],
    ['shape:edit-card-b2', { x: 9000, y: 9000, props: { note: 'keep this', noteAuthor: 'Skip' } }],
  ])
  const calls: string[] = []
  const editor: CardEditor = {
    getShape: id => shapes.get(id),
    updateShape: partial => { calls.push('update ' + String(partial.id)); shapes.set(String(partial.id), { x: Number(partial.x), y: Number(partial.y), props: partial.props as { note?: string; noteAuthor?: string } }) },
    createShape: shape => { calls.push('create ' + String(shape.id)); shapes.set(String(shape.id), { x: Number(shape.x), y: Number(shape.y), props: shape.props as { note?: string; noteAuthor?: string } }) },
  }
  const origin = deckCardOrigin(1690, 5000)
  const { placed, created } = placeBridgeCards(editor, builds, hash => `shape:edit-card-${hash}`, index => deckCardLayout(index, origin.x, origin.y))
  assert.deepEqual([...created], ['shape:edit-card-c3'], 'only the card it made is reported as created; the adopted ones are not')
  assert.deepEqual([...placed], ['shape:edit-card-a1', 'shape:edit-card-b2', 'shape:edit-card-c3'])
  assert.deepEqual(calls, ['update shape:edit-card-a1', 'update shape:edit-card-b2', 'create shape:edit-card-c3'], 'existing cards are moved, the missing one is made')
  for (const [i, id] of [...placed].entries()) {
    const shape = shapes.get(id)!
    assert.deepEqual({ x: shape.x, y: shape.y }, deckCardLayout(i, origin.x, origin.y), `${id} sits in the row`)
  }
  assert.equal(shapes.get('shape:edit-card-b2')!.props.note, 'keep this', 'the note survives')
  assert.equal(shapes.get('shape:edit-card-b2')!.props.noteAuthor, 'Skip', 'and so does its author')
  assert.equal(shapes.size, 3, 'no card is deleted')
})

/** Render hooks in jsdom, as SvgDocument does, and stop what they start. */
async function harness() {
  const { JSDOM } = await import('jsdom')
  const handlesBeforeMount = new Set(process._getActiveHandles())
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true, url: 'https://tlda.test/' })
  Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'store', basePath: '/' } })
  const started: NodeJS.Timeout[] = []
  const realSetTimeout = globalThis.setTimeout
  const realSetInterval = globalThis.setInterval
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => { const t = realSetTimeout(...args); started.push(t); return t }) as typeof setTimeout
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => { const t = realSetInterval(...args); started.push(t); return t }) as typeof setInterval
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, location: dom.window.location,
    localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
    Event: dom.window.Event, MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true } })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(dom.window.document.getElementById('root')!)
  return {
    act, createElement, render: (element: React.ReactElement) => act(async () => { root.render(element) }),
    async finish() {
      await act(async () => { root.unmount() })
      dom.window.close()
      globalThis.setTimeout = realSetTimeout
      globalThis.setInterval = realSetInterval
      for (const t of started) clearTimeout(t)
      await new Promise(resolve => realSetTimeout(resolve, 50))
      for (const handle of process._getActiveHandles()) {
        if (!handlesBeforeMount.has(handle) && handle.constructor.name === 'MessagePort') (handle as { close(): void }).close()
      }
    },
  }
}

/** An editor that knows one live shape and answers everything else with nothing. */
function fakeEditor(deckShapeId: string, deckHeight: { get(): number }) {
  const target: Record<PropertyKey, unknown> = {
    getShape: (id: string) => (id === deckShapeId ? { id, props: { h: deckHeight.get(), w: 57405 } } : undefined),
    getShapePageBounds: (id: string) => (id === deckShapeId ? { x: 0, y: 0, w: 57405, h: deckHeight.get(), maxY: deckHeight.get() } : undefined),
    getCurrentPageShapes: () => [],
    getViewportPageBounds: () => ({ x: 5000, y: 0, w: 1000, h: 800 }),
    getShapeUtil: () => ({}),
    store: { listen: () => () => {}, query: { records: () => ({ get: () => [] }) } },
  }
  const editor = new Proxy(target, { get: (t, key) => (key in t ? t[key] : () => undefined) }) as unknown as Editor
  return { editor }
}

const deckPages = (h: number) => [{ shapeId: 'shape:live-deck', src: '/docs/p/x.html?_tldaDeck=1', bounds: { x: 0, y: 0, width: 57405, height: h }, source: { file: 'x.qmd' } }]
const pagePages = [{ shapeId: 'shape:page-1', src: '/docs/p/x.pdf.png', bounds: { x: 0, y: 0, width: 800, height: 1000 }, source: { file: 'x.tex' } }]

test('a deck keeps its x alignment and gains vertical room while the bridge is open; a page moves sideways', async () => {
  const h = await harness()
  const { useShadowOverlay } = await import('../src/hooks/useShadowOverlay')
  const version = { hash: '39a2b9e29801cd4cdfb10c51983a76a91a7e9da6', timestamp: 1 }
  const ids = { set: { current: new Set() }, arr: { current: [] }, cam: { current: null } }
  let latest: ReturnType<typeof useShadowOverlay> | null = null
  const editorRef: { current: Editor | null } = { current: null }
  function Probe(props: { pages: unknown[]; xOffset: number; gapY: number }) {
    latest = useShadowOverlay(editorRef, { name: 'd', format: 'slides', pages: props.pages } as unknown as SvgDocument, 'd', ids.set, ids.arr, ids.cam, props.xOffset, 1, props.gapY)
    return null
  }
  const { atom } = await import('tldraw')
  const deckHeight = atom('live deck height', 1000)
  const deck = fakeEditor('shape:live-deck', deckHeight)
  editorRef.current = deck.editor
  await h.render(h.createElement(Probe, { pages: deckPages(1000), xOffset: 0, gapY: 0 }))
  await h.act(async () => { latest!.handleShadowScrubVersion(version) })
  const closed = { x: latest!.shadowColumnX, y: latest!.shadowYOffset }
  assert.equal(closed.y, 1000 + 120, 'the old deck sits 120 below the live one')
  // The bridge is open: SvgDocument passes the card-gap width as the column offset for a page, 0 for a deck, and the gap for a deck.
  await h.render(h.createElement(Probe, { pages: deckPages(1000), xOffset: 340, gapY: deckBridgeGapHeight(3) }))
  assert.equal(latest!.shadowColumnX, closed.x, 'a deck keeps its slide-by-slide x alignment')
  assert.equal(latest!.shadowYOffset, 1000 + deckBridgeGapHeight(3), 'the gap between the decks is sized to hold the cards')
  await h.render(h.createElement(Probe, { pages: deckPages(1000), xOffset: 0, gapY: 0 }))
  assert.equal(latest!.shadowYOffset, closed.y, 'closing the bridge puts the old deck back')
  // The live deck grows as its slides lay out, after the version was committed: the old deck follows.
  await h.act(async () => { deckHeight.set(1690) })
  assert.equal(latest!.shadowYOffset, 1690 + 120, 'the old deck stays 120 below the live deck as it grows')
  await h.act(async () => { deckHeight.set(1000) })
  assert.equal(latest!.shadowYOffset, 1000 + 120, 'and it follows a shrink back')
  await h.render(h.createElement(Probe, { pages: pagePages, xOffset: 340, gapY: deckBridgeGapHeight(3) }))
  assert.equal(latest!.shadowColumnX, 800 + 48 + 340, 'a page still moves its column out by the offset')
  await h.finish()
})

test('closing the bridge takes down only the cards it made; a card it adopted stays', async () => {
  const h = await harness()
  const builds: BridgeBuild[] = ['aaaaaaa1', 'bbbbbbb2'].map((hash, i) => ({ hash, timestamp: i, message: '', files: ['x.qmd'], editors: [], change: null }))
  globalThis.fetch = (async () => new Response(JSON.stringify({ builds }), { status: 200 })) as typeof fetch
  const { useEditBridge } = await import('../src/hooks/useEditBridge')
  // The room already holds an empty card for the first build, left by an earlier session or made by an agent at the origin.
  type Row = { id: string; type: string; x: number; y: number; props: { note?: string; noteAuthor?: string } }
  const rows = new Map<string, Row>([['shape:edit-card-aaaaaaa', { id: 'shape:edit-card-aaaaaaa', type: 'edit-card', x: 0, y: 0, props: { note: '', noteAuthor: '' } }]])
  const target: Record<PropertyKey, unknown> = {
    getShape: (id: string) => rows.get(id) ?? (id === 'shape:live-deck' ? { id, props: { h: 1000 } } : undefined),
    getShapePageBounds: (id: string) => (id === 'shape:live-deck' ? { x: 0, y: 0, w: 57405, h: 1000, maxY: 1000 } : undefined),
    getCurrentPageShapes: () => [...rows.values()],
    getViewportPageBounds: () => ({ x: 5000, y: 0, w: 1000, h: 800 }),
    createShape: (shape: Row) => { rows.set(shape.id, { ...shape }) },
    updateShape: (shape: Row) => { rows.set(shape.id, { ...rows.get(shape.id)!, ...shape }) },
    deleteShapes: (ids: string[]) => { for (const id of ids) rows.delete(id) },
  }
  const editor = new Proxy(target, { get: (t, key) => (key in t ? t[key] : () => undefined) }) as unknown as Editor
  const editorRef: { current: Editor | null } = { current: editor }
  let latest: ReturnType<typeof useEditBridge> | null = null
  function Probe() {
    latest = useEditBridge(editorRef, 'd', 'a'.padEnd(40, '0'), 'b'.padEnd(40, '0'), 848, 'shape:live-deck')
    return null
  }
  await h.render(h.createElement(Probe))
  await h.act(async () => { latest!.toggleEditBridge() })
  await h.act(async () => { await new Promise(resolve => setImmediate(resolve)) })
  const row = deckCardOrigin(1000, 5000)
  assert.deepEqual(rows.get('shape:edit-card-aaaaaaa') && { x: rows.get('shape:edit-card-aaaaaaa')!.x, y: rows.get('shape:edit-card-aaaaaaa')!.y }, deckCardLayout(0, row.x, row.y), 'the card that was already there is moved into the row')
  assert.ok(rows.has('shape:edit-card-bbbbbbb'), 'the missing card is made')
  await h.act(async () => { latest!.toggleEditBridge() })
  await h.act(async () => { await new Promise(resolve => setImmediate(resolve)) })
  assert.ok(rows.has('shape:edit-card-aaaaaaa'), 'a card the bridge adopted is still there after it closes')
  assert.ok(!rows.has('shape:edit-card-bbbbbbb'), 'the empty card the bridge made is taken down')
  await h.finish()
})

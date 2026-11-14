import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  load(url, context, next) {
    if (url.endsWith('/bundledKatexCss.ts')) {
      return { format: 'module', shortCircuit: true, source: 'export const bundledKatex = { css: "", fonts: {} }' }
    }
    if (/\.css(?:\?raw)?$/.test(url)) {
      return { format: 'module', shortCircuit: true, source: 'export default ""' }
    }
    return next(url, context)
  },
})

test('published slides deck takes declared page-info size, restores a shrunk persisted shape, ignores tlda-resize, and yields to ClassroomDeckNavigator strip sizing', async t => {
  const getActiveHandles = () => (process as unknown as { _getActiveHandles: () => object[] })._getActiveHandles()
  const handlesBefore = new Set(getActiveHandles())
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'https://reader.example.test/course/app.html?course=qtm285&location=slides/lecture-01.html#/2',
    pretendToBeVisual: true,
  })
  const previousFetch = globalThis.fetch
  const previousSetInterval = globalThis.setInterval
  globalThis.setInterval = dom.window.setInterval.bind(dom.window) as typeof globalThis.setInterval
  const pageInfo = [
    { file: 'slides/lecture-01.html', variant: 'slides', width: 1290, height: 1000 },
    { file: 'chapters/intro.html', variant: 'book', width: 1290, height: 1000 },
    { file: 'homework/hw-solutions.html', variant: 'solutions', width: 1290, height: 1000, source: { file: 'homework/hw.qmd' } },
  ]
  Object.assign(dom.window, {
    __TLDA_CONFIG__: {
      name: 'publication',
      pages: 'files',
      basePath: '/course/',
      publicationUrl: 'https://reader.example.test/course/',
      database: { http: 'https://api.example.test', ws: 'wss://api.example.test' },
      store: { http: 'https://api.example.test', ws: 'wss://api.example.test' },
      licenseKey: '',
    },
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    history: dom.window.history,
    sessionStorage: dom.window.sessionStorage,
    localStorage: dom.window.localStorage,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    MessageEvent: dom.window.MessageEvent,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: RequestInfo | URL) => {
      const url = new URL(String(input), dom.window.location.href).pathname
      if (url === '/course/manifest.json') return Response.json({ documents: { qtm285: {} } })
      if (url === '/course/page-info.json') return Response.json(pageInfo)
      return new Response('', { status: 404 })
    },
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })

  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { EditorContext, createShapeId } = await import('tldraw')
  const { openClassroomPage } = await import('../src/classroom/ClassroomApp')
  const { ClassroomNavigation } = await import('../src/classroom/ClassroomNavigation')
  const { ClassroomPageShapeUtil } = await import('../src/classroom/ClassroomPageShape')
  const { ClassroomDeckNavigator } = await import('../src/classroom/ClassroomDeck')
  const { isDeckNavActive, setDeckNavActive } = await import('../src/deckNavHandshake')

  // (a) Opening a slides location reads declared width/height and sets fixedSize: true;
  // opening a non-slides location keeps default width 1041 without fixedSize.
  const deckPage = await openClassroomPage()
  assert.deepEqual(deckPage, {
    documentKey: 'qtm285',
    file: 'slides/lecture-01.html',
    sourceUrl: 'https://reader.example.test/course/slides/lecture-01.html',
    width: 1290,
    height: 1000,
    fixedSize: true,
    anchor: '/2',
  })

  dom.window.history.replaceState(null, '', '/course/app.html?course=qtm285&location=chapters/intro.html')
  const chapterPage = await openClassroomPage()
  assert.deepEqual(chapterPage, {
    documentKey: 'qtm285',
    file: 'chapters/intro.html',
    sourceUrl: 'https://reader.example.test/course/chapters/intro.html',
    width: 1041,
    anchor: '',
  })
  assert.equal(chapterPage?.fixedSize, undefined)

  // A posted solution keeps its declaration, which is what pairs it with the
  // student's own hand-in (handedInBeside).
  dom.window.history.replaceState(null, '', '/course/app.html?course=qtm285&location=homework/hw-solutions.html')
  assert.deepEqual(await openClassroomPage(), {
    documentKey: 'qtm285',
    file: 'homework/hw-solutions.html',
    sourceUrl: 'https://reader.example.test/course/homework/hw-solutions.html',
    width: 1041,
    anchor: '',
    variant: 'solutions',
    source: { file: 'homework/hw.qmd' },
  })

  // (b) & (c) Persisted shape restoration, tlda-resize suppression on fixedSize decks,
  // and ClassroomDeckNavigator multi-slide strip sizing without being clobbered back to 1000.
  const shapeId = createShapeId('classroom-slides%2Flecture-01.html')
  let record = {
    id: shapeId,
    type: 'html-page' as const,
    typeName: 'shape' as const,
    x: 16,
    y: 16,
    rotation: 0,
    index: 'a1',
    parentId: 'page:page',
    isLocked: true,
    opacity: 1,
    meta: {},
    props: {
      w: 1041,
      h: 200,
      url: 'https://reader.example.test/course/slides/lecture-01.html',
    },
  }
  const editor = {
    getCurrentToolId: () => 'select',
    user: { getIsDarkMode: () => false },
    getShape: (id: string) => (id === shapeId ? record : undefined),
    getViewportScreenBounds: () => ({ x: 0, y: 0, w: 1440, h: 900 }),
    getViewportPageBounds: () => ({ x: 0, y: 0, w: 1440, h: 900 }),
    setCamera: () => {},
    centerOnPoint: () => {},
    store: {
      put: (records: Array<typeof record>) => {
        for (const next of records) {
          if (next.id === shapeId) record = next
        }
      },
    },
  }

  const util = new ClassroomPageShapeUtil(editor as unknown as import('tldraw').Editor)
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => {
    setDeckNavActive(shapeId, false)
    await act(async () => root.unmount())
    dom.window.close()
    globalThis.setInterval = previousSetInterval
    globalThis.fetch = previousFetch
    for (const handle of getActiveHandles()) {
      if (!handlesBefore.has(handle) && handle.constructor?.name === 'MessagePort' && 'close' in handle) {
        ;(handle as { close: () => void }).close()
      }
    }
  })

  const renderShape = async (fixedSize: { w: number; h: number } | undefined) => {
    await act(async () => {
      root.render(
        createElement(
          EditorContext.Provider,
          { value: editor as unknown as import('tldraw').Editor },
          createElement(
            ClassroomNavigation.Provider,
            { value: { anchor: deckPage?.anchor, fixedSize, open: () => {} } },
            createElement(
              'div',
              { 'data-shape-id': shapeId },
              util.component(record as never),
              createElement(ClassroomDeckNavigator, {
                editor: editor as unknown as import('tldraw').Editor,
                shapeId,
                anchor: deckPage?.anchor,
                documentKey: 'qtm285',
              }),
            ),
          ),
        ),
      )
    })
  }

  // Mount with persisted shrunk dimensions { w: 1041, h: 200 } and declared fixedSize { w: 1290, h: 1000 }.
  const fixedSize = deckPage?.fixedSize && deckPage.width && deckPage.height
    ? { w: deckPage.width, h: deckPage.height }
    : undefined
  await renderShape(fixedSize)
  assert.deepEqual(
    { w: record.props.w, h: record.props.h },
    { w: 1290, h: 1000 },
    'persisted 200px deck shape is restored to declared 1290x1000 on mount',
  )

  // Commit the iframe so frame.current is active and listening for postMessage.
  await renderShape(fixedSize)
  const frame = document.querySelector<HTMLIFrameElement>('iframe')!
  assert.ok(frame)
  await act(async () => {
    frame.dispatchEvent(new dom.window.Event('load'))
  })

  // (c) Dispatch a shrinking tlda-resize message (height: 200) from the deck iframe:
  // fixedSize prevents the deck shape from shrinking back to 200px.
  await act(async () => {
    dom.window.dispatchEvent(
      new dom.window.MessageEvent('message', {
        origin: 'https://reader.example.test',
        source: frame.contentWindow,
        data: { type: 'tlda-resize', shapeId, height: 200 },
      }),
    )
  })
  assert.deepEqual(
    { w: record.props.w, h: record.props.h },
    { w: 1290, h: 1000 },
    'tlda-resize does not shrink a fixedSize deck shape',
  )

  // Verify that when ClassroomDeckNavigator receives tlda-deck-extent for a 3-slide deck,
  // it activates deck nav and sizes the shape to the full slide strip without ClassroomPageShape
  // overwriting the strip dimensions back to 1290x1000 on re-render.
  await act(async () => {
    dom.window.dispatchEvent(
      new dom.window.MessageEvent('message', {
        origin: 'https://reader.example.test',
        source: frame.contentWindow,
        data: {
          type: 'tlda-deck-extent',
          shapeId,
          width: 1290,
          height: 1000,
          slides: [
            { indexh: 0, indexv: 0, id: 'title' },
            { indexh: 1, indexv: 0, id: 'methods', measuredHeight: 1600 },
            { indexh: 2, indexv: 0, id: 'results' },
          ],
        },
      }),
    )
  })
  assert.equal(isDeckNavActive(shapeId), true)
  const stripSize = { w: record.props.w, h: record.props.h }
  assert.deepEqual(stripSize, { w: 5160, h: 1600 })
  await renderShape(fixedSize)
  assert.deepEqual(
    { w: record.props.w, h: record.props.h },
    stripSize,
    'ClassroomPageShape does not clobber ClassroomDeckNavigator strip size back to declared single-slide size',
  )

  // Finally, verify an ordinary non-fixedSize page still follows tlda-resize height reports.
  setDeckNavActive(shapeId, false)
  record = { ...record, props: { ...record.props, w: 1041, h: 1100 } }
  await renderShape(undefined)
  await act(async () => {
    dom.window.dispatchEvent(
      new dom.window.MessageEvent('message', {
        origin: 'https://reader.example.test',
        source: frame.contentWindow,
        data: { type: 'tlda-resize', shapeId, height: 640 },
      }),
    )
  })
  assert.equal(record.props.h, 640, 'ordinary HTML page without fixedSize still follows tlda-resize')
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

// Hovering a fragment line steps the deck there and puts it back on close,
// unless the reader moved it meanwhile. A step never crosses a build: when the
// deck shape starts preparing a rebuilt frame, the hover puts the deck back
// and lets go. Deck frames here are put on the page by the app's own frame
// controller (src/htmlFrameUpdate.ts), in its real order: a replacement is
// loaded hidden, settled where the old frame is by the controller's own
// commands, registered as the shape's frame only at commit, and the reports it
// sent while hidden are replayed once, latest of each kind, after commit; its
// onStaging is wired to the hover as HtmlPageShape wires it.
//
// A deck with a vertical stack, so a slide's place in the strip (its page
// index) and its own address (h/v) differ: the hovered slide is page 2 of the
// strip and slide h3 v1. The reader's place before the hover is slide "before".
const slideHtml = (slides: Array<{ id: string; fragments: number; v?: number }>) => {
  let h = 1
  return slides.map((s, i) => {
    if (i > 0 && !s.v) h += 1
    const fragments = Array.from({ length: s.fragments }, (_, k) => `<p class="fragment" data-fragment-index="${k}">${s.id} ${k}</p>`).join('')
    return `<section id="${s.id}" data-index-h="${h}" data-index-v="${s.v || 0}">${fragments}</section>`
  }).join('')
}
const DECK = slideHtml([{ id: 'title', fragments: 0 }, { id: 'before', fragments: 1 }, { id: 'stack-top', fragments: 0 }, { id: 'their-peers', fragments: 2, v: 1 }])

const dom = new JSDOM('<body><div id="host"></div></body>', { url: 'https://tlda.invalid/?project=p' })
Object.assign(dom.window, { __TLDA_CONFIG__: { store: { http: 'https://store.invalid' }, database: { http: 'https://database.invalid' } } })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })

// The main canvas editor: its camera, and listeners on it.
const listeners: Array<() => void> = []
const mainEditor = {
  camera: { x: 0, y: 0, z: 1 },
  getCamera() { return this.camera },
  getCurrentPageShapes: () => [{ id: 'deck', type: 'html-page' }],
  setCamera(camera: { x: number; y: number; z: number }) { this.camera = camera; listeners.forEach(fn => fn()) },
  store: { listen: (fn: () => void) => { listeners.push(fn); return () => { listeners.splice(listeners.indexOf(fn), 1) } } },
}
;(dom.window as unknown as { __tldraw_editor__: unknown }).__tldraw_editor__ = mainEditor

const { htmlIframeElements } = await import('../src/htmlIframeRegistry')
const { createHtmlFrameController } = await import('../src/htmlFrameUpdate')
const hover = await import('../src/sourceSlideHover')
const place = await import('../src/deckFramePlace')
const { setCameraForApp, cameraIsAppMade, cameraKeyOf } = await import('../src/appCameraMoves')

// A deck frame that behaves like the bridge (server/lib/html-injector.mjs) on
// the points that matter here:
// - commands arrive asynchronously, in order (postMessage);
// - Reveal fires its slide and fragment events synchronously inside the call
//   that causes them, and each reports the deck's state naming the running
//   command as its cause (none for the reader's own steps);
// - slide-goto and fragment-goto each also reply 50 ms later, tagged;
// - reports address the slide by its own h/v; argumentless getIndices is the
//   strip position, as in Reveal's scroll view;
// - the first report is the load marker, on a timer after loading;
// - every report is a snapshot taken when it is posted, delivered later.
const sent: Array<Record<string, unknown>> = []
type Fake = ReturnType<typeof fakeFrame>
// The bridge the next frame carries: 'current' carries out the hover's step
// (answering with the place reached) and its conditional return; 'mute'
// carries out the step but never answers a return; 'causes' names causes but
// knows neither command (a69b3b119); 'old' has none of these.
type Bridge = 'current' | 'mute' | 'causes' | 'old'
let nextBridge: Bridge = 'current'
function fakeFrame(html: string, loadMarkerMs: number, latencyMs = 0) {
  const bridge = nextBridge
  const doc = new JSDOM(`<body>${html}</body>`).window.document
  const pages = () => Array.from(doc.querySelectorAll('section'))
  const address = (section: Element) => ({ h: Number(section.getAttribute('data-index-h')), v: Number(section.getAttribute('data-index-v')) })
  const state = { current: pages()[0], command: null as string | null, hold: false, held: [] as Array<() => void>, reached: null as null | { requestId: string; at: { indexh: number; indexv: number; current: number } } }
  const shown = () => state.current.querySelectorAll('.fragment.visible').length
  const contentWindow = {
    document: doc,
    Reveal: {
      getCurrentSlide: () => state.current,
      getIndices: (slide?: Element) => slide ? address(slide) : { h: pages().indexOf(state.current), v: 0 },
    },
    postMessage(message: Record<string, unknown>) {
      sent.push(message)
      setTimeout(() => {
        // latencyMs: a busy frame carries a command out a little later.
        state.command = typeof message.requestId === 'string' ? message.requestId : null
        try { carryOut(message) } finally { state.command = null }
      }, latencyMs)
    },
  }
  const post = (requestId: string | null, cause: string | null = requestId) => {
    const at = address(state.current)
    const data: Record<string, unknown> = { type: 'tlda-fragment-state', shapeId: 'deck', requestId, indexh: at.h, indexv: at.v, current: shown() }
    if (bridge !== 'old') data.cause = cause
    send(data)
  }
  // Every message to the page is a snapshot posted now and delivered later.
  const send = (data: Record<string, unknown>) => {
    const deliver = () => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data, source: contentWindow as unknown as Window }))
    // Held: a report still in flight.
    if (state.hold) state.held.push(deliver)
    else setTimeout(deliver, 0)
  }
  const placeNow = () => ({ indexh: address(state.current).h, indexv: address(state.current).v, current: shown() })
  const revealEvent = () => post(null, state.command)
  const stepTo = (count: number) => {
    const fragments = Array.from(state.current.querySelectorAll('.fragment'))
    count = Math.min(count, fragments.length)
    while (shown() < count) { fragments[shown()].classList.add('visible'); revealEvent() }
    while (shown() > count) { fragments[shown() - 1].classList.remove('visible'); revealEvent() }
  }
  function carryOut(message: Record<string, unknown>) {
    const id = state.command
    if (message.type === 'tlda-slide-goto') {
      const target = pages().find(section => address(section).h === message.indexh && address(section).v === message.indexv)
      if (target && target !== state.current) { state.current = target; revealEvent() }
      setTimeout(() => post(id), 50)
    }
    if (message.type === 'tlda-fragment-goto') {
      stepTo(Number(message.current))
      setTimeout(() => post(id), 50)
    }
    if (message.type === 'tlda-fragment-next') {
      stepTo(shown() + 1)
      setTimeout(() => post(id), 50)
    }
    // The hover's step: to the slide and as many fragments as it has, then
    // the place reached.
    if (message.type === 'tlda-hover-step' && (bridge === 'current' || bridge === 'mute')) {
      carryOut({ type: 'tlda-slide-goto', indexh: message.indexh, indexv: message.indexv })
      carryOut({ type: 'tlda-fragment-goto', indexh: message.indexh, indexv: message.indexv, current: message.current })
      state.reached = { requestId: String(id), at: placeNow() }
      send({ type: 'tlda-hover-step-result', shapeId: 'deck', requestId: id, reached: placeNow() })
    }
    // The conditional return, decided against the live deck as it is carried
    // out, and only for a step this document took.
    if (message.type === 'tlda-hover-return' && bridge === 'current') {
      const expect = state.reached?.requestId === message.step ? state.reached.at : null
      const to = message.to as { indexh: number; indexv: number; current: number }
      const now = placeNow()
      const returned = !!expect && now.indexh === expect.indexh && now.indexv === expect.indexv && now.current === expect.current
      state.reached = null
      if (returned) {
        carryOut({ type: 'tlda-slide-goto', indexh: to.indexh, indexv: to.indexv })
        carryOut({ type: 'tlda-fragment-goto', indexh: to.indexh, indexv: to.indexv, current: to.current })
      }
      send({ type: 'tlda-hover-return-result', shapeId: 'deck', requestId: id, returned })
    }
  }
  return {
    contentWindow, doc,
    loaded() { setTimeout(() => post(null, 'tlda-frame-load'), loadMarkerMs) },
    // The reader stepping inside the frame: Reveal's events, under no command.
    readerSteps: (count: number) => stepTo(count),
    holdReports: () => { state.hold = true },
    releaseReports: () => { state.hold = false; for (const deliver of state.held.splice(0)) setTimeout(deliver, 0) },
    at: () => ({ id: state.current.id, ...address(state.current), current: shown() }),
  }
}

// The deck shape, wired as HtmlPageShape is: the canvas frame's controller
// registers its frame at commit (noteHtmlIframeLoaded), reads the place for a
// reload from the visible frame (deckReloadAddress), notes each load
// (noteDeckFrameLoaded) and tells the hover (onStaging, deckFrameCommitted);
// the fragment handler notes every report of the registered frame.
dom.window.addEventListener('message', (event: MessageEvent) => {
  const data = event.data
  const frame = htmlIframeElements.get('deck')
  if (data?.type !== 'tlda-fragment-state' || !frame || event.source !== frame.contentWindow) return
  const cause = !('cause' in data) ? undefined : typeof data.cause === 'string' ? data.cause : null
  const back = place.noteDeckFragmentReport('deck', event.source as unknown as Window, { indexh: data.indexh, indexv: data.indexv, current: data.current }, true, cause)
  if (back) frame.contentWindow?.postMessage({ type: 'tlda-fragment-goto', ...back, requestId: 'fragment-restore:deck' }, '*')
})
const host = dom.window.document.getElementById('host')!
let controller = createHtmlFrameController(host, { onCommit: () => {}, onError: () => {}, isFailed: () => false })
let live: Fake
// The frame being committed: the controller's onCommit makes it the live one.
let committing: Fake | null = null
let urlSeq = 0
function newController() {
  controller.dispose()
  controller = createHtmlFrameController(host, {
    onCommit: (frame, swapped) => {
      htmlIframeElements.set('deck', frame)
      live = committing!
      place.noteDeckFrameLoaded('deck', frame.contentWindow, frame.getAttribute('src') || '', swapped, true)
      hover.deckFrameCommitted('deck', frame)
    },
    onStaging: (preparing, outgoing) => (preparing ? hover.deckRebuildStarting : hover.deckRebuildEnded)('deck', outgoing),
    beforeTarget: hover.deckFrameSettled,
    onError: () => {},
    isFailed: () => false,
    address: url => hover.deckPlaceForSwap(htmlIframeElements.get('deck') ?? null, place.deckReloadAddress('deck', htmlIframeElements.get('deck') ?? null, url)),
    addressWaitMs: 2000,
  })
}
// Load a deck through the controller, as a build does: the first load is
// revealed at once; a reload is staged hidden, settled, then committed.
async function load(html = DECK, loadMarkerMs = 200, loadMs = 300, latencyMs = 0) {
  const fake = fakeFrame(html, loadMarkerMs, latencyMs)
  committing = fake
  const done = controller.setUrl(`https://tlda.invalid/docs/p/deck.html?_tldaDeck=1&_tldaReload=${++urlSeq}`)
  const iframe = host.lastElementChild as HTMLIFrameElement
  Object.defineProperty(iframe, 'contentWindow', { value: fake.contentWindow, configurable: true })
  Object.defineProperty(iframe, 'contentDocument', { value: fake.doc, configurable: true })
  // Loading takes time; the old frame stays visible and usable meanwhile.
  await settle(loadMs)
  iframe.dispatchEvent(new dom.window.Event('load'))
  fake.loaded()
  await done
  return fake
}
// Start a rebuild and stop while its replacement is still loading.
function startRebuild(html = DECK) {
  let finish!: () => Promise<Fake>
  const begun = new Promise<void>(resolve => {
    const fake = fakeFrame(html, 200)
    committing = fake
    const done = controller.setUrl(`https://tlda.invalid/docs/p/deck.html?_tldaDeck=1&_tldaReload=${++urlSeq}`)
    const iframe = host.lastElementChild as HTMLIFrameElement
    Object.defineProperty(iframe, 'contentWindow', { value: fake.contentWindow, configurable: true })
    Object.defineProperty(iframe, 'contentDocument', { value: fake.doc, configurable: true })
    finish = async () => { iframe.dispatchEvent(new dom.window.Event('load')); fake.loaded(); await done; return fake }
    resolve()
  })
  return begun.then(() => finish)
}
const rebuild = load

const settle = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms))
const found = { box: { shapeId: 'deck', x: 0, y: 0, w: 1290, h: 1000, indexh: 3, indexv: 1, id: 'their-peers', title: 'Their Peers?' }, step: 2 }
// The hover's last return: where it would send the deck back to.
const lastReturn = () => sent.filter(m => m.type === 'tlda-hover-return').at(-1)?.to as Record<string, unknown> | undefined

// A fresh deck, the reader on slide "before" (h2) with its one fragment shown.
async function reset(latencyMs = 0) {
  hover.hideSlide()
  await settle()
  newController()
  await load(DECK, 200, 300, latencyMs)
  await settle(300)
  live.contentWindow.postMessage({ type: 'tlda-slide-goto', indexh: 2, indexv: 0 })
  await settle()
  live.readerSteps(1)
  await settle()
  sent.length = 0
}

test('an untouched hover held open past every report returns the deck, by its slide, on close', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 2 }, 'stepped to the hovered fragment of h3 v1')
  assert.equal(hover.deckFragmentsAreHovers('deck'), true, 'following reads the step as the hover\'s')
  hover.hideSlide()
  await settle()
  const back = lastReturn()
  assert.deepEqual({ h: back?.indexh, v: back?.indexv, current: back?.current }, { h: 2, v: 0, current: 1 })
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 })
  assert.equal(hover.deckFragmentsAreHovers('deck'), true, 'the return is the hover\'s too')
})

test('the reader stepping inside the reply interval keeps their navigation, and the late tagged reply is not the hover\'s', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle(10)
  live.readerSteps(1)
  await settle()
  assert.equal(hover.deckFragmentsAreHovers('deck'), false)
  hover.hideSlide()
  await settle()
  assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 1 }, 'the return found the deck moved and left it: the reader\'s navigation stands')
})

test('the stated limitation: a reader who moves away and ends on exactly the hover\'s step sees the deck go back', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  live.readerSteps(1)
  live.readerSteps(2)
  await settle()
  assert.equal(hover.deckFragmentsAreHovers('deck'), false, 'the following reads their steps as theirs')
  hover.hideSlide()
  await settle()
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 }, 'the frame cannot tell their step from the hover\'s')
})

test('a reader step just after the hover closes is the reader\'s', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  hover.hideSlide()
  await settle(10)
  live.readerSteps(0)
  await settle()
  assert.equal(hover.deckFragmentsAreHovers('deck'), false)
})

test('a reader camera move during the hover cancels the return; the app\'s own camera move does not', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  mainEditor.setCamera({ x: 0, y: -50, z: 1 })
  let before = sent.length
  hover.hideSlide()
  await settle()
  assert.equal(sent.length, before, 'reader pan: no return')

  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  setCameraForApp(mainEditor, { x: 0, y: -63, z: 1 })
  hover.hideSlide()
  await settle()
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 }, 'a held camera is not the reader: the deck returns')
})

test('the app sets A, the reader goes to B and back to exactly A: the return to A is the reader\'s', async () => {
  await reset()
  setCameraForApp(mainEditor, { x: 0, y: -100, z: 1 })
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  mainEditor.setCamera({ x: 0, y: -140, z: 1 })
  mainEditor.setCamera({ x: 0, y: -100, z: 1 })
  assert.equal(cameraIsAppMade(mainEditor, mainEditor.getCamera()), false)
  const before = sent.length
  hover.hideSlide()
  await settle()
  assert.equal(sent.length, before, 'the hover\'s return is cancelled')
})

test('a build while the hover is open: the deck goes back when it starts, the new frame comes up where the reader was, and closing sends nothing', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 2 })
  const finish = await startRebuild()
  await settle()
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 }, 'put back on the frame still showing, as the build starts')
  await finish()
  await settle(400)
  assert.equal(htmlIframeElements.get('deck')?.contentWindow, live.contentWindow, 'the replacement is the shape\'s frame')
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 }, 'the controller brought the new frame to the reader\'s place')
  const before = sent.length
  hover.hideSlide()
  await settle()
  assert.equal(sent.length, before, 'nothing left to put back')
})

test('closing the hover while the build is being prepared: the new frame still comes up where the reader was', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  const finish = await startRebuild()
  hover.hideSlide()
  await settle()
  await finish()
  await settle(400)
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 })
})

test('no step is taken while a build is being prepared', async () => {
  await reset()
  const finish = await startRebuild()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 }, 'the visible frame was not stepped')
  assert.equal(sent.filter(m => String(m.requestId).startsWith('slide-hover:')).length, 0)
  await finish()
  await settle(400)
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 })
})

test('after a build, a reader step stands, and a new hover steps and returns on the new frame', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  await rebuild()
  await settle(400)
  live.readerSteps(0)
  await settle()
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 0 }, 'the reader\'s step')
  assert.equal(hover.deckFragmentsAreHovers('deck'), false, 'and it is the reader\'s to following')
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 2 }, 'a fresh step on the new frame')
  hover.hideSlide()
  await settle()
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 0 }, 'and back to the reader\'s place on it')
})

test('a build that renumbers the slides: no hover state crosses it, and no return follows it', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  await rebuild(slideHtml([{ id: 'title', fragments: 0 }, { id: 'inserted', fragments: 0 }, { id: 'before', fragments: 1 }, { id: 'stack-top', fragments: 0 }, { id: 'their-peers', fragments: 1, v: 1 }]))
  await settle(400)
  assert.equal(hover.deckFragmentsAreHovers('deck'), false, 'no remembered hover state describes the new frame')
  const before = sent.length
  hover.hideSlide()
  await settle()
  assert.equal(sent.length, before)
})

// A document view of the same deck: its own frame controller, its frame not
// the registered one, wired to the hover as every HtmlPageShape copy is.
function documentView() {
  const viewHost = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(viewHost)
  let failNext = false
  let viewFake: Fake | null = null
  const view = createHtmlFrameController(viewHost, {
    onCommit: frame => hover.deckFrameCommitted('deck', frame),
    onStaging: (preparing, outgoing) => (preparing ? hover.deckRebuildStarting : hover.deckRebuildEnded)('deck', outgoing),
    beforeTarget: hover.deckFrameSettled,
    onError: () => {},
    isFailed: () => failNext,
  })
  const begin = () => {
    const fake = fakeFrame(DECK, 200)
    viewFake = fake
    const done = view.setUrl(`https://tlda.invalid/docs/p/deck.html?_tldaDeck=1&_tldaReload=${++urlSeq}&view=1`)
    const iframe = viewHost.lastElementChild as HTMLIFrameElement
    Object.defineProperty(iframe, 'contentWindow', { value: fake.contentWindow, configurable: true })
    Object.defineProperty(iframe, 'contentDocument', { value: fake.doc, configurable: true })
    return async (fail = false) => { failNext = fail; iframe.dispatchEvent(new dom.window.Event('load')); fake.loaded(); await done }
  }
  return { begin, close: () => view.dispose(), frame: () => view.getFrame(), fake: () => viewFake! }
}
const hoverSteps = () => sent.filter(m => String(m.requestId).startsWith('slide-hover:')).length

for (const [name, endView] of [
  ['finishes', (f: (fail?: boolean) => Promise<void>) => f()],
  ['fails', (f: (fail?: boolean) => Promise<void>) => f(true)],
] as const) {
  test(`two views of one deck: the document view's build ${name} first, the canvas frame is still being prepared, and no step is taken on it`, async () => {
    await reset()
    const view = documentView()
    await view.begin()()
    const viewBuild = view.begin()
    const finishCanvas = await startRebuild()
    await endView(viewBuild)
    await settle()
    hover.stepDeckToFragment(found.box, found.step)
    await settle()
    assert.equal(hoverSteps(), 0, 'the canvas frame is still being replaced')
    await finishCanvas()
    await settle(400)
    hover.stepDeckToFragment(found.box, found.step)
    await settle()
    assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 2 }, 'once it is committed the hover steps the new frame')
    view.close()
  })
}

test('two views of one deck: the canvas build finishes first while the document view prepares, and the hover steps the canvas', async () => {
  await reset()
  const view = documentView()
  await view.begin()()
  const viewBuild = view.begin()
  await rebuild()
  await settle(400)
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 2 })
  await viewBuild()
  view.close()
})

test('two views of one deck: the document view closes while the canvas is being prepared, and no step is taken until the canvas commits', async () => {
  await reset()
  const view = documentView()
  await view.begin()()
  view.begin()
  const finishCanvas = await startRebuild()
  view.close()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  assert.equal(hoverSteps(), 0)
  await finishCanvas()
  await settle(400)
})

test('a new document loaded in the frame the hover stepped: nothing the hover held carries over, and closing sends nothing into it', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  // A navigation inside the visible frame: the controller commits it with no preparation.
  htmlIframeElements.get('deck')!.dispatchEvent(new dom.window.Event('load'))
  await settle()
  const before = hoverSteps()
  hover.hideSlide()
  await settle()
  assert.equal(hoverSteps(), before, 'no return is sent into the new document')
  assert.equal(hover.deckFragmentsAreHovers('deck'), false)
})

test('the hover\'s return still on its way when the controller reads the place: the new frame comes up at the returned place', async () => {
  // A busy visible frame: it carries the hover's return out 120 ms after it is sent.
  await reset(120)
  hover.stepDeckToFragment(found.box, found.step)
  await settle(400)
  assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 2 })
  const old = live
  // The build loads at once, before the old frame has carried out the return.
  const finish = await startRebuild()
  await finish()
  await settle(600)
  assert.notEqual(live, old)
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 })
})

test('a build starting before the hover\'s step has been carried out, the replacement loading after it: the new frame comes up where the reader was', async () => {
  // A busy visible frame: each command is carried out 100 ms after it is sent.
  await reset(100)
  hover.stepDeckToFragment(found.box, found.step)
  // The build starts at once: the return is posted behind the step.
  const finish = await startRebuild()
  await settle(250)
  // The replacement loads after both have been carried out.
  await finish()
  await settle(600)
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 })
})

test('a reader\'s step still in flight when the build starts: their step stands, and no return is sent over it', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  const old = live
  old.holdReports()
  old.readerSteps(1)
  const before = hoverSteps()
  const finish = await startRebuild()
  await settle()
  void before
  await finish()
  old.releaseReports()
  await settle(600)
  assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 1 })
})

test('the shape\'s frame changes to an already-loaded second frame during a hover: no return into it, a new hover there starts afresh, and its build puts it back', async () => {
  await reset()
  const view = documentView()
  await view.begin()()
  await settle(300)
  const second = view.fake()
  second.readerSteps(0)
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 2 })
  // The document view's frame takes over the shape's layout: registered with no load.
  const secondPlace = second.at()
  htmlIframeElements.set('deck', view.frame()!)
  hover.hideSlide()
  await settle()
  assert.deepEqual(second.at(), secondPlace, 'the first frame\'s saved place is not sent into the second')
  // A new hover steps the second frame and records its own place.
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  assert.deepEqual(second.at(), { id: 'their-peers', h: 3, v: 1, current: 2 })
  // A build of the second frame puts it back to its own place first.
  view.begin()
  await settle()
  assert.deepEqual(second.at(), secondPlace)
  view.close()
})

test('(a) a build starting inside the hover\'s 50 ms reply interval, the reader\'s step report pending: the replacement is at the reader\'s step', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  // The step has been carried out; its tagged reply is still 50 ms away.
  await settle(10)
  const old = live
  old.holdReports()
  old.readerSteps(1)
  const finish = await startRebuild()
  await settle()
  await finish()
  old.releaseReports()
  await settle(600)
  assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 1 })
})

test('(b) the navigator re-asserting its address with no request id during a hover does not stop the return', async () => {
  await reset()
  // The reader on the hovered slide itself, at step 1.
  live.contentWindow.postMessage({ type: 'tlda-slide-goto', indexh: 3, indexv: 1 })
  await settle()
  live.readerSteps(1)
  await settle()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  // A late height change: the navigator posts its address again, untagged.
  live.contentWindow.postMessage({ type: 'tlda-slide-goto', indexh: 3, indexv: 1 })
  live.contentWindow.postMessage({ type: 'tlda-fragment-goto', indexh: 3, indexv: 1, current: 2 })
  await settle()
  hover.hideSlide()
  await settle()
  assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 1 }, 'back at the reader\'s step')
})

test('(c) a return never answered, the frame still at the hover\'s step after 2 s: the replacement is at the place before the hover, at every read', async () => {
  nextBridge = 'mute'
  try { await reset() } finally { nextBridge = 'current' }
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 2 })
  const finish = await startRebuild()
  await finish()
  await settle(600)
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 })
})

for (const [kind, name] of [['old', 'with no cause field'], ['causes', 'with causes but no hover step command (a69b3b119)']] as const) {
  test(`(d) a bridge ${name}: the step is never answered, the deck does not move, and nothing is left stepped`, async () => {
    nextBridge = kind
    try { await reset() } finally { nextBridge = 'current' }
    hover.stepDeckToFragment(found.box, found.step)
    await settle()
    assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 })
    assert.equal(hover.deckFragmentsAreHovers('deck'), false)
    hover.hideSlide()
    await settle()
    assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 })
  })
}

test('a link asking for more steps than the slide has: the deck stops at its last, the hover expects that, and the deck goes back', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, 4)
  await settle()
  assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 2 }, 'two steps is all the slide has')
  assert.equal(hover.deckFragmentsAreHovers('deck'), true)
  hover.hideSlide()
  await settle()
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 })
})

test('a link asking for more steps than the slide has, the return never answered: the replacement is at the place before the hover', async () => {
  nextBridge = 'mute'
  try { await reset() } finally { nextBridge = 'current' }
  hover.stepDeckToFragment(found.box, 4)
  await settle()
  const finish = await startRebuild()
  await finish()
  await settle(600)
  assert.deepEqual(live.at(), { id: 'before', h: 2, v: 0, current: 1 })
})

test('the frame\'s document replaced between the step and its answer, with no load: the answer is not taken, and no return is sent into the new document', async () => {
  await reset()
  const old = live
  old.holdReports()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  // The step is carried out; its answer is in flight. The frame navigates.
  const replacement = fakeFrame(DECK, 200)
  const frame = htmlIframeElements.get('deck')!
  Object.defineProperty(frame, 'contentWindow', { value: replacement.contentWindow, configurable: true })
  Object.defineProperty(frame, 'contentDocument', { value: replacement.doc, configurable: true })
  old.releaseReports()
  await settle()
  assert.equal(hover.deckFragmentsAreHovers('deck'), false)
  hover.hideSlide()
  await settle()
  assert.equal(sent.filter(m => m.type === 'tlda-hover-return').length, 0, 'no return into a document that took no step')
  assert.deepEqual(replacement.at(), { id: 'title', h: 1, v: 0, current: 0 })
})

// The editor's own tracking (FleetSourceEditorShape's `track`, with the two
// helpers it reads the deck through), run against the hover above: whether
// it takes a change of fragments for the reader moving.
const editorSource = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
function excerpt(start: string, end: string) {
  const from = editorSource.indexOf(start)
  const to = editorSource.indexOf(end, from)
  assert.ok(from >= 0 && to > from, `excerpt ${start}`)
  return ts.transpileModule(editorSource.slice(from, to), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
}
const trackSource = excerpt('function deckFragmentsByShape(', '\nfunction centerDocumentOnSourceLine(')
  + excerpt('    const track = () => {', '    const scheduler = createSourceCameraTrackScheduler({')
function editorTracking(motion: 'elastic' | 'follow') {
  const offers: unknown[] = [], anchors: unknown[] = []
  const bindings: Record<string, unknown> = {
    window: dom.window, editor: mainEditor, cancelled: false, motionRef: { current: motion }, htmlIframeElements,
    deckFragmentsKey: hover.deckFragmentsKey, deckFragmentsAreHovers: hover.deckFragmentsAreHovers, cameraKeyOf, cameraIsAppMade,
    lastReaderKeyRef: { current: null }, lastReaderPartsRef: { current: null },
    htmlSourceAnchorForViewport: () => ({ anchored: true, file: 'deck.qmd', line: 10, source: 'html-page', shapeId: 'deck', page: 1 }),
    sourceAnchorForViewport: () => null, lookup: null, normalizeFile: (f: string) => f,
    setDeckAnchor: (at: unknown) => offers.push(at), setTrackedAnchor: (fn: unknown) => anchors.push(fn), setSourceSplit: () => {},
    cmViewRef: { current: { hasFocus: false } }, statusRef: { current: 'ready' }, sourceScrollUntilRef: { current: 0 }, sourceDrivenPositionRef: { current: null },
    sourceSplitForAnchor: () => null, SOURCE_TRACK_LINE_THRESHOLD: 3, shouldReuseTrackedSourceAnchor: () => false,
  }
  const track = new Function(...Object.keys(bindings), `${trackSource}; return track`)(...Object.values(bindings)) as () => void
  return { track, offers, anchors }
}

for (const motion of ['elastic', 'follow'] as const) {
  test(`${motion}: the navigator re-asserting the hover's step with no id, then the hover closing, is not the reader moving`, async () => {
    await reset()
    // The reader on the hovered slide at step 1.
    live.contentWindow.postMessage({ type: 'tlda-slide-goto', indexh: 3, indexv: 1 })
    await settle()
    live.readerSteps(1)
    await settle()
    const editor = editorTracking(motion)
    editor.track()
    const offers = editor.offers.length, anchors = editor.anchors.length
    hover.stepDeckToFragment(found.box, found.step)
    await settle()
    editor.track()
    // A late height change: the navigator posts its address again, untagged.
    live.contentWindow.postMessage({ type: 'tlda-slide-goto', indexh: 3, indexv: 1 })
    live.contentWindow.postMessage({ type: 'tlda-fragment-goto', indexh: 3, indexv: 1, current: 2 })
    await settle()
    editor.track()
    hover.hideSlide()
    await settle()
    assert.deepEqual(live.at(), { id: 'their-peers', h: 3, v: 1, current: 1 }, 'back at the reader\'s step')
    assert.equal(hover.deckFragmentsAreHovers('deck'), true, 'the return is the hover\'s')
    editor.track()
    assert.equal(editor.offers.length, offers, 'no Elastic offer update')
    assert.equal(editor.anchors.length, anchors, 'no Follow move of the editor')
  })
}

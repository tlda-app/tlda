import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// A deck with a vertical stack, so a slide's place in the strip (its page
// index) and its own address (h/v) differ: the hovered slide is page 2 of the
// strip and slide h3 v1.
const DECK = `
  <section id="before" data-index-h="2" data-index-v="0"><p class="fragment" data-fragment-index="0">x</p></section>
  <section id="stack-top" data-index-h="3" data-index-v="0"><p>top</p></section>
  <section id="their-peers" data-index-h="3" data-index-v="1"><p class="fragment" data-fragment-index="0">a</p><p class="fragment" data-fragment-index="1">b</p></section>`
const dom = new JSDOM(`<body>${DECK}</body>`, { url: 'https://tlda.invalid/?project=p' })
Object.assign(dom.window, { __TLDA_CONFIG__: { store: { http: 'https://store.invalid' }, database: { http: 'https://database.invalid' } } })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })

// The main canvas editor: its camera, and listeners on it.
const listeners: Array<() => void> = []
const mainEditor = {
  camera: { x: 0, y: 0, z: 1 },
  getCamera() { return this.camera },
  setCamera(camera: { x: number; y: number; z: number }) { this.camera = camera; listeners.forEach(fn => fn()) },
  store: { listen: (fn: () => void) => { listeners.push(fn); return () => { listeners.splice(listeners.indexOf(fn), 1) } } },
}
;(dom.window as unknown as { __tldraw_editor__: unknown }).__tldraw_editor__ = mainEditor

const { htmlIframeElements } = await import('../src/htmlIframeRegistry')
const hover = await import('../src/sourceSlideHover')
const { setCameraForApp, cameraIsAppMade } = await import('../src/appCameraMoves')

// A deck frame that behaves like the bridge in server/lib/html-injector.mjs on
// the points that matter here:
// - commands arrive asynchronously, in order (postMessage);
// - Reveal fires its slide and fragment events synchronously inside the call
//   that causes them, and each reports the deck's state naming the command
//   being carried out as its cause (none for the reader's own steps);
// - slide-goto and fragment-goto each also reply 50 ms later, tagged, with the
//   deck's state at that time;
// - reports address the slide by its own h/v; argumentless getIndices is the
//   strip position, as in Reveal's scroll view;
// - a new frame reports its first state as a load (cause tlda-frame-load);
// - every report is a snapshot taken when it is posted, delivered later.
const sent: Array<Record<string, unknown>> = []
type Frame = ReturnType<typeof makeFrame>
let frame: Frame
function makeFrame(html: string) {
  const doc = new JSDOM(`<body>${html}</body>`).window.document
  const pages = () => Array.from(doc.querySelectorAll('section'))
  const address = (section: Element) => ({ h: Number(section.getAttribute('data-index-h')), v: Number(section.getAttribute('data-index-v')) })
  const state = { current: pages()[0], command: null as string | null }
  const shown = () => state.current.querySelectorAll('.fragment.visible').length
  const contentWindow = {
    Reveal: {
      getCurrentSlide: () => state.current,
      getIndices: (slide?: Element) => slide ? address(slide) : { h: pages().indexOf(state.current), v: 0 },
    },
    postMessage(message: Record<string, unknown>) {
      sent.push(message)
      setTimeout(() => {
        state.command = typeof message.requestId === 'string' ? message.requestId : null
        try { carryOut(message) } finally { state.command = null }
      }, 0)
    },
  }
  const post = (requestId: string | null, cause: string | null = requestId) => {
    const at = address(state.current)
    const data = { type: 'tlda-fragment-state', shapeId: 'deck', requestId, cause, indexh: at.h, indexv: at.v, current: shown() }
    setTimeout(() => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data, source: contentWindow as unknown as Window })), 0)
  }
  // Reveal's event listener: report under whatever command is running.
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
  }
  htmlIframeElements.set('deck', { contentWindow, contentDocument: doc } as unknown as HTMLIFrameElement)
  return {
    contentWindow, post,
    // The reader stepping inside the frame: Reveal's events, under no command.
    readerSteps: (count: number) => stepTo(count),
    goToSlide: (h: number, v: number) => {
      const target = pages().find(s => address(s).h === h && address(s).v === v)
      if (target) state.current = target
    },
    at: () => ({ ...address(state.current), current: shown() }),
  }
}

const settle = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms))
const found = { box: { shapeId: 'deck', x: 0, y: 0, w: 1290, h: 1000, indexh: 3, indexv: 1, id: 'their-peers', title: 'Their Peers?' }, step: 2 }
const lastFragmentGoto = () => sent.filter(m => m.type === 'tlda-fragment-goto').at(-1)

// The reader's own place: slide h2, its one fragment shown.
async function reset() {
  hover.hideSlide()
  await settle()
  frame = makeFrame(DECK)
  sent.length = 0
  frame.readerSteps(1)
  await settle()
}

// A build replaces the frame while the hover is open: the new frame loads on
// the slide the old one showed with nothing shown, Reveal fires an event while
// it settles, the frame reports its load, and the app replays the fragments
// the old frame showed, as HtmlPageShape does.
async function rebuild(html = DECK) {
  const old = frame.at()
  frame = makeFrame(html)
  frame.goToSlide(old.h, old.v)
  frame.post(null, null)
  await settle(20)
  frame.post(null, 'tlda-frame-load')
  await settle(20)
  for (let i = 0; i < old.current; i++) frame.contentWindow.postMessage({ type: 'tlda-fragment-next', requestId: `fragment-restore:deck:${i + 1}` })
  await settle()
}

test('an untouched hover held open past every report returns the deck, by its slide address, on close', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  assert.deepEqual(frame.at(), { h: 3, v: 1, current: 2 }, 'stepped to the hovered fragment of h3 v1')
  assert.equal(hover.deckFragmentsAreHovers('deck'), true, 'following reads the step as the hover\'s')
  hover.hideSlide()
  await settle()
  const back = lastFragmentGoto()
  assert.deepEqual({ h: back?.indexh, v: back?.indexv, current: back?.current }, { h: 2, v: 0, current: 1 }, 'returned to the slide address and count the reader had')
  assert.deepEqual(frame.at(), { h: 2, v: 0, current: 1 })
  assert.equal(hover.deckFragmentsAreHovers('deck'), true, 'the return is the hover\'s too')
})

test('the reader stepping inside the reply interval keeps their navigation, and the late tagged reply is not the hover\'s', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle(10)
  // The commands have run; their 50 ms replies are still to come.
  frame.readerSteps(1)
  await settle()
  assert.equal(hover.deckFragmentsAreHovers('deck'), false, 'the state the late reply describes is the reader\'s')
  const before = sent.length
  hover.hideSlide()
  await settle()
  assert.equal(sent.length, before, 'no return: the reader\'s navigation stands')
  assert.deepEqual(frame.at(), { h: 3, v: 1, current: 1 })
})

test('away and back counts as navigation: no return, and the state is the reader\'s', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  frame.readerSteps(1)
  frame.readerSteps(2)
  await settle()
  assert.equal(hover.deckFragmentsAreHovers('deck'), false)
  const before = sent.length
  hover.hideSlide()
  await settle()
  assert.equal(sent.length, before)
})

test('a reader step just after the hover closes is the reader\'s', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  hover.hideSlide()
  await settle(10)
  // The return has run; its replies are still to come.
  frame.readerSteps(0)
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
  before = sent.length
  hover.hideSlide()
  await settle()
  assert.ok(sent.length > before, 'a held camera is not the reader: the deck returns')
  assert.deepEqual(frame.at(), { h: 2, v: 0, current: 1 })
})

test('the app sets A, the reader goes to B and back to exactly A: the return to A is the reader\'s', async () => {
  await reset()
  setCameraForApp(mainEditor, { x: 0, y: -100, z: 1 })
  assert.equal(cameraIsAppMade(mainEditor, mainEditor.getCamera()), true)
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  mainEditor.setCamera({ x: 0, y: -140, z: 1 })
  mainEditor.setCamera({ x: 0, y: -100, z: 1 })
  assert.equal(cameraIsAppMade(mainEditor, mainEditor.getCamera()), false, 'following and the recording read A as the reader\'s')
  const before = sent.length
  hover.hideSlide()
  await settle()
  assert.equal(sent.length, before, 'the hover\'s return is cancelled')
})

test('a build while the hover is open is not the reader: on close the rebuilt deck returns to the place before the hover', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  await rebuild()
  assert.deepEqual(frame.at(), { h: 3, v: 1, current: 2 }, 'the app replayed the hover\'s step into the new frame')
  hover.hideSlide()
  await settle()
  assert.deepEqual(frame.at(), { h: 2, v: 0, current: 1 }, 'the new frame went back to the pre-hover slide and count')
})

test('after a build, the reader stepping in the new frame keeps their navigation', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  await rebuild()
  frame.readerSteps(1)
  await settle()
  const before = sent.length
  hover.hideSlide()
  await settle()
  assert.equal(sent.length, before, 'no return')
  assert.deepEqual(frame.at(), { h: 3, v: 1, current: 1 })
})

test('a build that removed the pre-hover slide leaves the deck where it is on close', async () => {
  await reset()
  hover.stepDeckToFragment(found.box, found.step)
  await settle()
  await rebuild(DECK.replace(/<section id="before"[^]*?<\/section>/, ''))
  const before = sent.length
  hover.hideSlide()
  await settle()
  assert.equal(sent.length, before, 'nothing to go back to')
  assert.deepEqual(frame.at(), { h: 3, v: 1, current: 2 })
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// A rebuilt deck comes up where the reader is, with one writer putting it
// there. Decks go through the app's own frame controller
// (src/htmlFrameUpdate.ts) with the deck shape's place handling
// (src/deckFramePlace.ts), wired as each HtmlPageShape copy wires it: the
// canvas copy owns the shape's place (its frame is the registered one), a
// document view's copy does not; each copy's controller reads the place from
// its visible frame, its commit notes the load (swapped or not), and its
// fragment handler hears only its own frame and may send it the remembered
// place once.

const dom = new JSDOM('<body></body>', { url: 'https://tlda.invalid/' })
Object.assign(globalThis, { window: dom.window, document: dom.window.document })

const { createHtmlFrameController } = await import('../src/htmlFrameUpdate')
const place = await import('../src/deckFramePlace')

const SHAPE = 'deck'
const deck = (peersFragments: number, withPeers = true) => `
  <section id="title" data-index-h="0" data-index-v="0"></section>
  ${withPeers ? `<section id="their-peers" data-index-h="1" data-index-v="0">${
    Array.from({ length: peersFragments }, (_, i) => `<p class="fragment" data-fragment-index="${i}">${i}</p>`).join('')
  }</section>` : ''}
  <section id="other" data-index-h="2" data-index-v="0"><p class="fragment" data-fragment-index="0">o</p></section>`
const DECK = deck(3)
const sent: Array<{ to: number; message: Record<string, unknown> }> = []
let frameSeq = 0

// A deck frame that behaves like the bridge: commands arrive asynchronously
// (after `latencyMs`), Reveal's fragment events report synchronously, gotos
// also reply 50 ms later, the start-up report (cause tlda-frame-load) goes
// out shortly after loading while the frame already listens for the reader,
// and reports can be held back to model one in flight.
// `oldBridge`: a bridge from before causes (a published page), whose reports have no cause key.
function fakeFrame(html = DECK, latencyMs = 0, oldBridge = false) {
  const id = ++frameSeq
  const doc = new JSDOM(`<body>${html}</body>`).window.document
  const sections = () => Array.from(doc.querySelectorAll('section'))
  const state = { current: sections()[0], hold: false, held: [] as Array<() => void> }
  const address = (s: Element) => ({ h: Number(s.getAttribute('data-index-h')), v: Number(s.getAttribute('data-index-v')) })
  const shown = () => state.current.querySelectorAll('.fragment.visible').length
  const contentWindow = {
    Reveal: { getCurrentSlide: () => state.current, getIndices: (s?: Element) => address(s || state.current) },
    postMessage(message: Record<string, unknown>) {
      sent.push({ to: id, message })
      setTimeout(() => carryOut(message), latencyMs)
    },
  }
  const report = (cause: string | null = null) => {
    const at = address(state.current)
    const data: Record<string, unknown> = { type: 'tlda-fragment-state', shapeId: SHAPE, indexh: at.h, indexv: at.v, current: shown() }
    if (!oldBridge) data.cause = cause
    const deliver = () => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data, source: contentWindow as unknown as Window }))
    if (state.hold) state.held.push(deliver)
    else setTimeout(deliver, 0)
  }
  const stepTo = (count: number) => {
    const fragments = Array.from(state.current.querySelectorAll('.fragment'))
    count = Math.min(count, fragments.length)
    while (shown() < count) { fragments[shown()].classList.add('visible'); report() }
    while (shown() > count) { fragments[shown() - 1].classList.remove('visible'); report() }
  }
  function carryOut(m: Record<string, unknown>) {
    const target = sections().find(s => address(s).h === m.indexh && address(s).v === m.indexv)
    if (m.type === 'tlda-slide-goto') {
      if (target && target !== state.current) { state.current = target; report() }
      setTimeout(report, 50)
    }
    // A fragment goto addresses its slide first, as the bridge's does.
    if (m.type === 'tlda-fragment-goto') {
      if (target) state.current = target
      stepTo(Number(m.current))
      setTimeout(report, 50)
    }
  }
  return {
    id, contentWindow, doc,
    loaded: () => setTimeout(() => report('tlda-frame-load'), 30),
    goToSlide: (h: number) => { state.current = sections().find(s => address(s).h === h)!; report() },
    readerSteps: (count: number) => stepTo(count),
    holdReports: () => { state.hold = true },
    releaseReports: () => { state.hold = false; for (const deliver of state.held.splice(0)) setTimeout(deliver, 0) },
    at: () => ({ h: address(state.current).h, current: shown() }),
  }
}
type Fake = ReturnType<typeof fakeFrame>

const settle = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms))
let urlSeq = 0

// One HtmlPageShape copy: its controller, its frames, its fragment handler.
function shapeCopy(owns: boolean, addressWaitMs = 2000) {
  const host = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(host)
  const copy = {
    live: null as Fake | null,
    committing: null as Fake | null,
    visible: null as HTMLIFrameElement | null,
    shapeGotos: [] as Array<{ to: number; current: number }>,
    controller: null as unknown as ReturnType<typeof createHtmlFrameController>,
  }
  const listener = (e: MessageEvent) => {
    const d = e.data
    if (d?.type !== 'tlda-fragment-state' || d.shapeId !== SHAPE) return
    if (!copy.visible || e.source !== copy.visible.contentWindow) return
    const cause = !('cause' in d) ? undefined : typeof d.cause === 'string' ? d.cause : null
    const back = place.noteDeckFragmentReport(SHAPE, e.source as unknown as Window, { indexh: Number(d.indexh) || 0, indexv: Number(d.indexv) || 0, current: Number(d.current) || 0 }, owns, cause)
    if (back) {
      copy.shapeGotos.push({ to: copy.live!.id, current: back.current })
      copy.visible.contentWindow?.postMessage({ type: 'tlda-fragment-goto', ...back }, '*')
    }
  }
  dom.window.addEventListener('message', listener)
  const mount = () => {
    copy.controller?.dispose()
    copy.controller = createHtmlFrameController(host, {
      onCommit: (frame, swapped) => {
        copy.visible = frame
        copy.live = copy.committing
        place.noteDeckFrameLoaded(SHAPE, frame.contentWindow, frame.getAttribute('src') || '', swapped, owns)
      },
      onError: () => {},
      isFailed: () => false,
      address: url => place.deckReloadAddress(SHAPE, copy.visible, url),
      addressWaitMs,
    })
  }
  mount()
  // Start loading the next build; returns the frame and the function that lets it load.
  const start = (html = DECK, latencyMs = 0, oldBridge = false) => {
    const fake = fakeFrame(html, latencyMs, oldBridge)
    copy.committing = fake
    const done = copy.controller.setUrl(`https://tlda.invalid/docs/p/deck.html?_tldaDeck=1&_tldaReload=${++urlSeq}`)
    const iframe = host.lastElementChild as HTMLIFrameElement
    Object.defineProperty(iframe, 'contentWindow', { value: fake.contentWindow })
    Object.defineProperty(iframe, 'contentDocument', { value: fake.doc })
    return { fake, finish: async () => { iframe.dispatchEvent(new dom.window.Event('load')); fake.loaded(); await done } }
  }
  const load = async (html = DECK, latencyMs = 0, oldBridge = false) => { const { fake, finish } = start(html, latencyMs, oldBridge); await finish(); return fake }
  // The shape torn down off screen and mounted again: a fresh controller.
  const remount = () => { copy.visible = null; mount() }
  const close = () => { copy.controller.dispose(); dom.window.removeEventListener('message', listener) }
  return Object.assign(copy, { start, load, remount, close })
}

// The canvas copy with its deck on "Their Peers?" at `step`.
async function canvasAt(step: number) {
  sent.length = 0
  const canvas = shapeCopy(true)
  await canvas.load()
  await settle()
  canvas.live!.goToSlide(1)
  canvas.live!.readerSteps(step)
  await settle()
  canvas.shapeGotos.length = 0
  return canvas
}
const settleGotosTo = (frame: Fake) => sent.filter(s => s.to === frame.id && s.message.type === 'tlda-fragment-goto').map(s => Number(s.message.current))
async function until(check: () => boolean, ms = 5000) {
  const t0 = Date.now()
  while (!check()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await settle(5) }
}

test('four reader moves, each made once the controller has begun its next settle attempt: the deck comes up at the last', async () => {
  const canvas = await canvasAt(0)
  const old = canvas.live!
  // A replacement that takes 80 ms to carry out each command, as a busy deck does.
  const { fake: next, finish } = canvas.start(DECK, 80)
  const loaded = finish()
  const attempts = () => settleGotosTo(next).filter((c, i, all) => i === 0 || all[i - 1] !== c)
  await until(() => attempts().length === 1)
  for (const [n, move] of [[2, 1], [3, 2], [4, 3], [5, 1]] as const) {
    old.readerSteps(move)
    await until(() => attempts().length === n)
  }
  await loaded
  await settle(300)
  assert.deepEqual(attempts(), [0, 1, 2, 3, 1], 'one settle attempt per place the reader was at')
  assert.equal(canvas.live, next)
  assert.deepEqual(next.at(), { h: 1, current: 1 }, 'at the reader\'s last place')
  assert.deepEqual(canvas.shapeGotos, [], 'nothing replayed into the controller\'s load')
  canvas.close()
})

test('a reader step whose report is still in flight at the commit is where the deck comes up, and the shape replays nothing', async () => {
  const canvas = await canvasAt(2)
  const old = canvas.live!
  const { fake: next, finish } = canvas.start()
  old.holdReports()
  old.readerSteps(1)
  await finish()
  old.releaseReports()
  await settle(300)
  assert.deepEqual(next.at(), { h: 1, current: 1 })
  assert.deepEqual(canvas.shapeGotos, [], 'the remembered 2 is not sent into the controller\'s load')
  canvas.close()
})

test('zero survives a fresh remount: the remounted frame is left at zero and sent nothing', async () => {
  const canvas = await canvasAt(2)
  canvas.live!.readerSteps(0)
  await settle()
  canvas.remount()
  const fresh = await canvas.load()
  fresh.goToSlide(1)
  await settle(400)
  assert.deepEqual(fresh.at(), { h: 1, current: 0 })
  assert.deepEqual(canvas.shapeGotos, [])
  canvas.close()
})

test('a remounted frame is sent the remembered place once, at its start-up report; the reader leaving and coming back afterwards stands', async () => {
  const canvas = await canvasAt(2)
  canvas.remount()
  const fresh = await canvas.load()
  await settle(300)
  assert.deepEqual(fresh.at(), { h: 1, current: 2 }, 'sent back to the remembered place, not past it')
  assert.equal(canvas.shapeGotos.length, 1, 'once')
  fresh.goToSlide(2)
  await settle()
  fresh.goToSlide(1)
  fresh.readerSteps(0)
  await settle(300)
  assert.deepEqual(fresh.at(), { h: 1, current: 0 }, 'the reader\'s return stands')
  assert.equal(canvas.shapeGotos.length, 1, 'nothing more was sent')
  canvas.close()
})

test('the reader stepping a remounted frame before its start-up report: nothing is sent, and the reader\'s step stands', async () => {
  const canvas = await canvasAt(2)
  canvas.remount()
  const fresh = await canvas.load()
  // The bridge already listens; its start-up report is still to come.
  fresh.goToSlide(1)
  fresh.readerSteps(1)
  await settle(400)
  assert.deepEqual(canvas.shapeGotos, [], 'the remembered 2 is not sent over the reader')
  assert.deepEqual(fresh.at(), { h: 1, current: 1 })
  canvas.close()
})

test('a remounted frame with a bridge from before causes (a published page) is sent the remembered place once, when it reports the remembered slide', async () => {
  const canvas = await canvasAt(2)
  canvas.remount()
  const fresh = await canvas.load(DECK, 0, true)
  // Its untagged start-up report, on the first slide, is not the trigger.
  await settle(200)
  assert.deepEqual(canvas.shapeGotos, [])
  fresh.goToSlide(1)
  await settle(300)
  assert.deepEqual(fresh.at(), { h: 1, current: 2 }, 'back at the remembered step, as on main')
  assert.equal(canvas.shapeGotos.length, 1, 'once')
  canvas.close()
})

for (const order of ['document view first', 'canvas first'] as const) {
  test(`two copies of the deck finishing in opposite orders (${order}): the document view is sent nothing, and the canvas reader's step stands`, async () => {
    const canvas = await canvasAt(2)
    const view = shapeCopy(false)
    const { fake: canvasNext, finish: finishCanvas } = canvas.start()
    // The document view mounts afresh while the canvas replacement is prepared.
    const { fake: viewFrame, finish: finishView } = view.start()
    if (order === 'document view first') { await finishView(); await settle(200) }
    canvas.live!.readerSteps(1)
    await settle(200)
    await finishCanvas()
    if (order === 'canvas first') { await settle(200); await finishView() }
    await settle(400)
    assert.deepEqual(canvasNext.at(), { h: 1, current: 1 }, 'the canvas comes up at the reader\'s step')
    assert.deepEqual(canvas.shapeGotos, [], 'and nothing is replayed into the canvas')
    assert.deepEqual(view.shapeGotos, [], 'the document view\'s frame is not the shape\'s own, and is sent nothing')
    assert.ok(viewFrame)
    view.close()
    canvas.close()
  })
}

for (const [name, html, expected] of [
  ['a fragment removed', deck(1), { h: 1, current: 1 }],
  ['the slide removed', deck(0, false), { h: 0, current: 0 }],
] as const) {
  test(`a rebuild with ${name}: revealed once settling runs out, and the shape replays nothing`, async () => {
    sent.length = 0
    const canvas = shapeCopy(true, 300)
    await canvas.load()
    await settle()
    canvas.live!.goToSlide(1)
    canvas.live!.readerSteps(2)
    await settle()
    canvas.shapeGotos.length = 0
    const next = await canvas.load(html)
    await settle(400)
    assert.equal(canvas.live, next, 'revealed')
    assert.deepEqual(next.at(), expected)
    assert.deepEqual(canvas.shapeGotos, [])
    canvas.close()
  })
}

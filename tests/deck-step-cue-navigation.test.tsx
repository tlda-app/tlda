import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { createElement, act } from 'react'
import { createRoot } from 'react-dom/client'
import { useDeckKeys } from '../src/deckProtocol'
import { installDeckStepCues } from '../server/lib/deck-step-cue.mjs'

test('cue interception follows the current control frame, callback and reloaded document', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://example.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root')!)
  let nativeSteps = 0
  const addFrame = (shapeId: string, viewport = false) => {
    const holder = document.createElement('div')
    holder.dataset.shapeId = shapeId
    if (viewport) holder.dataset.viewportId = 'preview'
    const frame = document.createElement('iframe')
    holder.append(frame)
    document.body.append(holder)
    frame.contentDocument!.body.innerHTML = '<section><span class="step-cue">Next</span><div class="fragment">Answer</div></section>'
    installDeckStepCues(frame.contentDocument, { next: () => { nativeSteps++ } })
    return { holder, frame, label: frame.contentDocument!.querySelector<HTMLElement>('.step-cue-label')! }
  }
  const preview = addFrame('shape:deck', true)
  const primary = addFrame('shape:deck')
  const writing = addFrame('shape:writing')
  const calls: string[] = []
  function Navigator({ shapeId, generation, action }: { shapeId: string | null; generation: number; action: string }) {
    useDeckKeys({ advance: () => calls.push(action), retreat: () => {} }, () => shapeId, `${shapeId}:${generation}`)
    return null
  }
  const render = async (shapeId: string | null, generation: number, action: string) => {
    await act(async () => root.render(createElement(Navigator, { shapeId, generation, action })))
  }
  try {
    await render('shape:deck', 0, 'primary')
    await act(async () => primary.label.click())
    assert.deepEqual(calls, ['primary'])
    assert.equal(nativeSteps, 0)
    await act(async () => preview.label.click())
    assert.deepEqual(calls, ['primary'], 'a clip-panel copy cannot drive the canvas')
    assert.equal(nativeSteps, 1)
    await render('shape:deck', 0, 'updated')
    await act(async () => primary.label.click())
    assert.deepEqual(calls, ['primary', 'updated'], 'same frame calls current navigation state')
    await render('shape:writing', 0, 'writing')
    await act(async () => writing.label.click())
    assert.equal(calls.at(-1), 'writing')
    const before = calls.length
    await act(async () => primary.label.click())
    assert.equal(calls.length, before, 'departed frame loses interception')
    assert.equal(nativeSteps, 2)
    writing.holder.remove()
    const replacement = addFrame('shape:writing')
    await render('shape:writing', 1, 'reloaded')
    await act(async () => replacement.label.click())
    assert.equal(calls.at(-1), 'reloaded', 'new document inherits the app action')
    await render(null, 2, 'inactive')
    await act(async () => replacement.label.click())
    assert.equal(calls.at(-1), 'reloaded')
    assert.equal(nativeSteps, 3, 'no navigator leaves native navigation intact')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

// Slide 7 of the Dec 1 deck, in shape: a figure whose three states are
// fragments (an r-stack), and under it a list whose three cues name those
// states. Clicked in order the cues read as steps 1, 2, 3; clicked out of
// order each used to advance one step from wherever the deck was.
const SLIDE_SEVEN = `<section id="internal-fails">
  <div class="r-stack">
    <div class="fragment fade-out" data-fragment-index="0">base</div>
    <div class="fragment current-visible" data-fragment-index="0">sample</div>
    <div class="fragment current-visible" data-fragment-index="1">coins</div>
    <div class="fragment fade-in" data-fragment-index="2">arrows</div>
  </div>
  <ul>
    <li>The sample looks like the population. <span class="step-cue">Sample</span></li>
    <li>Older people are more likely to smoke. <span class="step-cue">Flip coins</span></li>
    <li>This happens at the randomization stage. <span class="step-cue">Line up the arrows</span></li>
  </ul>
</section>`

function deckDocument(body: string) {
  const dom = new JSDOM(`<div class="reveal"><div class="slides">${body}</div></div>`, { url: 'https://example.test/deck.html' })
  const moves: string[] = []
  const reveal = {
    next: () => { moves.push('next') },
    slide: (h: number, v: number, f: number) => { moves.push(`slide ${h},${v},${f}`) },
    getIndices: () => ({ h: 6, v: 0 }),
  }
  installDeckStepCues(dom.window.document, reveal)
  const cues = [...dom.window.document.querySelectorAll<HTMLElement>('.step-cue-label')]
  return { dom, moves, cues }
}

test('a step cue clicked out of order goes to its own fragment step, in the published deck', () => {
  const { dom, moves, cues } = deckDocument(SLIDE_SEVEN)
  try {
    cues[2].click()
    cues[0].click()
    cues[1].click()
    assert.deepEqual(moves, ['slide 6,0,2', 'slide 6,0,0', 'slide 6,0,1'])
    const steps = [...dom.window.document.querySelectorAll('.step-cue')].map(cue => cue.getAttribute('data-cue-step'))
    assert.deepEqual(steps, ['1', '2', '3'])
  } finally {
    dom.window.close()
  }
})

test('a cue written before its fragment takes that fragment\'s step; a slide with no fragments still advances', () => {
  const before = deckDocument(`<section>
    <p>Question <span class="step-cue">Show</span></p>
    <div class="fragment" data-fragment-index="0">first</div>
    <p>Then <span class="step-cue">More</span></p>
    <div class="fragment" data-fragment-index="1">second</div>
  </section>`)
  const none = deckDocument('<section><p>No steps here <span class="step-cue">Next</span></p></section>')
  try {
    before.cues[1].click()
    assert.deepEqual(before.moves, ['slide 6,0,1'])
    none.cues[0].click()
    assert.deepEqual(none.moves, ['next'])
  } finally {
    before.dom.window.close()
    none.dom.window.close()
  }
})

test('on the canvas, a step cue asks the navigator for its own place, not the next step', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://example.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root')!)
  const holder = document.createElement('div')
  holder.dataset.shapeId = 'shape:deck'
  const frame = document.createElement('iframe')
  holder.append(frame)
  document.body.append(holder)
  frame.contentDocument!.body.innerHTML = `<div class="reveal"><div class="slides">${SLIDE_SEVEN}</div></div>`
  installDeckStepCues(frame.contentDocument, { next: () => {}, slide: () => {}, getIndices: () => ({ h: 6, v: 0 }) })
  const calls: string[] = []
  function Navigator() {
    useDeckKeys({
      advance: () => calls.push('advance'),
      retreat: () => {},
      cue: (at, step) => calls.push(`cue ${at.indexh},${at.indexv} step ${step}`),
    }, () => 'shape:deck', 'shape:deck:0')
    return null
  }
  try {
    await act(async () => root.render(createElement(Navigator)))
    const cues = [...frame.contentDocument!.querySelectorAll<HTMLElement>('.step-cue-label')]
    await act(async () => cues[2].click())
    await act(async () => cues[0].click())
    assert.deepEqual(calls, ['cue 6,0 step 3', 'cue 6,0 step 1'])
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('on the canvas, hovering a cue on a hover viewer asks the navigator for its place, as a click does', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://example.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root')!)
  const holder = document.createElement('div')
  holder.dataset.shapeId = 'shape:deck'
  const frame = document.createElement('iframe')
  holder.append(frame)
  document.body.append(holder)
  const doc = frame.contentDocument!
  doc.body.innerHTML = '<div class="reveal"><div class="slides"><section><p>We <span class="step-cue" data-label="sample">take</span> some.</p><div class="fragment">one</div><div class="fragment">two</div></section></div></div>'
  const moved: number[] = []
  installDeckStepCues(doc, { next: () => {}, slide: (_h: number, _v: number, f: number) => { moved.push(f) }, getIndices: () => ({ h: 2, v: 0 }) })
  const calls: string[] = []
  function Navigator() {
    useDeckKeys({
      advance: () => calls.push('advance'),
      retreat: () => {},
      cue: (at, step) => calls.push(`cue ${at.indexh},${at.indexv} step ${step}`),
    }, () => 'shape:deck', 'shape:deck:0')
    return null
  }
  try {
    await act(async () => root.render(createElement(Navigator)))
    const words = doc.querySelector<HTMLElement>('.step-cue')!
    const enter = () => words.dispatchEvent(new dom.window.PointerEvent('pointerenter', { pointerType: 'mouse' }))
    await act(async () => enter())
    assert.deepEqual(calls, [], 'a click viewer steps nothing on hover')
    doc.documentElement.setAttribute('data-cue-trigger', 'hover')
    await act(async () => enter())
    assert.deepEqual(calls, ['cue 2,0 step 1'])
    assert.deepEqual(moved, [], 'the navigator moves the deck, not the page')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

// The Dec 1 spaghetti slide, in shape: six figure states as fragments --
// sample, sample, sample + mean, then flip, flip, flip + mean -- and two cues
// that each run through three of them (Skip: "sample sample sample+add mean;
// with last sample randomize randomize randomize+add mean").
const SPAGHETTI = `<section id="good-evidence">
  <div class="r-stack">
    <div class="fragment fade-out" data-fragment-index="0">population</div>
    <div class="fragment current-visible" data-fragment-index="0">sample1</div>
    <div class="fragment current-visible" data-fragment-index="1">sample2</div>
    <div class="fragment current-visible" data-fragment-index="2">sample3</div>
    <div class="fragment current-visible" data-fragment-index="3">flip1</div>
    <div class="fragment current-visible" data-fragment-index="4">flip2</div>
    <div class="fragment fade-in" data-fragment-index="5">flip3</div>
  </div>
  <ul>
    <li>Everyone is equally likely to be sampled. <span class="step-cue" data-steps="0-2">Sample</span></li>
    <li>Everyone sampled flips the same fair coin. <span class="step-cue" data-steps="3-5">Flip coins</span></li>
  </ul>
</section>`

// A Reveal that does what Reveal does to fragments: shows every index up to f,
// and tells its listeners.
function cyclingDeck() {
  const dom = new JSDOM(`<div class="reveal"><div class="slides">${SPAGHETTI}</div></div>`, { url: 'https://example.test/deck.html' })
  const document = dom.window.document
  const listeners = new Map<string, Array<() => void>>()
  const moves: number[] = []
  const show = (f: number) => {
    for (const frag of document.querySelectorAll<HTMLElement>('.fragment')) {
      frag.classList.toggle('visible', Number(frag.dataset.fragmentIndex) <= f)
    }
    for (const fn of listeners.get('fragmentshown') || []) fn()
  }
  const reveal = {
    next: () => { throw new Error('a cycling cue never just advances') },
    slide: (_h: number, _v: number, f: number) => { moves.push(f); show(f) },
    getIndices: () => ({ h: 1, v: 0 }),
    on: (event: string, fn: () => void) => { listeners.set(event, [...(listeners.get(event) || []), fn]) },
  }
  installDeckStepCues(document, reveal)
  const cue = (n: number) => document.querySelectorAll<HTMLElement>('.step-cue-label')[n]
  const position = (n: number) => document.querySelectorAll('.step-cue')[n].querySelector('.step-cue-position')?.textContent ?? null
  return { dom, moves, show, cue, position }
}

test('a cycling cue runs through its own steps, one per click, and wraps to its first', () => {
  const deck = cyclingDeck()
  try {
    assert.equal(deck.position(0), '', 'no position before its run starts')
    for (let i = 0; i < 4; i++) deck.cue(0).click()
    assert.deepEqual(deck.moves, [0, 1, 2, 0], 'steps 0, 1, 2, then back to 0')
    assert.equal(deck.position(0), '1/3')
    deck.moves.length = 0
    for (let i = 0; i < 4; i++) deck.cue(1).click()
    assert.deepEqual(deck.moves, [3, 4, 5, 3], 'the second cue runs steps 3, 4, 5 and wraps to 3')
    assert.equal(deck.position(1), '1/3')
    assert.equal(deck.position(0), '3/3', 'the first cue is past its run')
    deck.moves.length = 0
    deck.cue(0).click()
    assert.deepEqual(deck.moves, [0], 'a cue whose run is behind the slide starts it again')
    assert.equal(deck.dom.window.document.querySelectorAll('[data-cue-satisfied="true"]').length, 0, 'cycling cues stay clickable')
  } finally {
    deck.dom.window.close()
  }
})

test('going back leaves each cycling cue where the slide is', () => {
  const deck = cyclingDeck()
  try {
    deck.show(4)
    assert.equal(deck.position(0), '3/3')
    assert.equal(deck.position(1), '2/3')
    deck.show(0)
    assert.equal(deck.position(0), '1/3', 'Back to the first sample')
    assert.equal(deck.position(1), '')
    deck.cue(0).click()
    assert.deepEqual(deck.moves, [1], 'the next click goes to the second sample, not past it')
    deck.cue(1).click()
    assert.deepEqual(deck.moves, [1, 3], 'the other cue starts its own run')
  } finally {
    deck.dom.window.close()
  }
})

test('on the canvas, a cycling cue asks the navigator for its next step each click', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://example.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root')!)
  const holder = document.createElement('div')
  holder.dataset.shapeId = 'shape:deck'
  const frame = document.createElement('iframe')
  holder.append(frame)
  document.body.append(holder)
  const deckDoc = frame.contentDocument!
  deckDoc.body.innerHTML = `<div class="reveal"><div class="slides">${SPAGHETTI}</div></div>`
  installDeckStepCues(deckDoc, { next: () => {}, slide: () => {}, getIndices: () => ({ h: 1, v: 0 }) })
  const calls: number[] = []
  function Navigator() {
    useDeckKeys({
      advance: () => calls.push(-1),
      retreat: () => {},
      // The navigator's jump, as the deck shows it.
      cue: (_at, step) => {
        calls.push(step)
        for (const frag of deckDoc.querySelectorAll<HTMLElement>('.fragment')) frag.classList.toggle('visible', Number(frag.dataset.fragmentIndex) < step)
      },
    }, () => 'shape:deck', 'shape:deck:0')
    return null
  }
  try {
    await act(async () => root.render(createElement(Navigator)))
    const label = () => deckDoc.querySelectorAll<HTMLElement>('.step-cue-label')[0]
    for (let i = 0; i < 4; i++) await act(async () => label().click())
    assert.deepEqual(calls, [1, 2, 3, 1])
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

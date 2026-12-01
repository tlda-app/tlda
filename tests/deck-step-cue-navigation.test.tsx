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

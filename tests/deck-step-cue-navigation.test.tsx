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

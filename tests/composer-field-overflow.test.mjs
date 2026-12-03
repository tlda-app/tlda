import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import React from 'react'
import { JSDOM } from 'jsdom'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const source = readFileSync(new URL('../src/shapes/ComposerField.tsx', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

const drafts = new Map()
const exports = {}
vm.runInNewContext(compiled, {
  exports,
  Event: function (...args) {
    return new globalThis.window.Event(...args)
  },
  require(name) {
    if (name === 'tldraw') return { stopEventPropagation: e => e.stopPropagation() }
    // The real mark helper: what a send strips is part of what is tested.
    if (name === '../voice-pending-mark.mjs') return require('../src/voice-pending-mark.mjs')
    if (name === '../voice.mjs') return {
      isRecording: () => false,
      onRecordingChange: () => () => {},
      setVoiceTarget() {},
      clearVoiceTarget() {},
      completeMessageSend() {},
      submitWhenVoiceFinal: () => false,
    }
    if (name === '../stores/composerDraftStore') return {
      getComposerDraft: key => drafts.get(key) || '',
      saveComposerDraft: (key, val) => { drafts.set(key, val) },
      flushComposerDraft: (key, val) => { drafts.set(key, val) },
      clearComposerDraft: key => { drafts.delete(key) },
    }
    return require(name)
  },
})

test('ComposerField keeps overflowY hidden below maxHeight (including subpixel rounding) and switches to auto only above maxHeight', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>')
  let resizeCallback = null
  class MockResizeObserver {
    constructor(cb) { resizeCallback = cb }
    observe() {}
    disconnect() {}
  }
  dom.window.ResizeObserver = MockResizeObserver
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    ResizeObserver: MockResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))

  try {
    await React.act(async () => {
      root.render(React.createElement(exports.ComposerField, {
        keyPolicy: 'chat',
        sendTargets: ['recipient'],
        agentNames: {},
        onSend: () => true,
        className: 'custom-composer',
        style: {
          fontSize: 11,
          lineHeight: 1.4,
          padding: '4px 8px',
          fieldSizing: 'content',
          maxHeight: 200,
        },
      }))
    })

    const ta = document.querySelector('textarea')
    assert.ok(ta)
    assert.equal(ta.classList.contains('tlda-composer-field'), true)
    assert.equal(ta.classList.contains('custom-composer'), true)
    assert.equal(ta.style.overflowY, 'hidden', 'initial mount defaults to overflowY hidden')

    let metrics = { clientHeight: 23, offsetHeight: 25, scrollHeight: 23 }
    Object.defineProperty(ta, 'clientHeight', { configurable: true, get: () => metrics.clientHeight })
    Object.defineProperty(ta, 'offsetHeight', { configurable: true, get: () => metrics.offsetHeight })
    Object.defineProperty(ta, 'scrollHeight', { configurable: true, get: () => metrics.scrollHeight })

    // 1. Single line
    ta.value = 'One line of text'
    await React.act(async () => {
      ta.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    assert.equal(ta.style.overflowY, 'hidden', '1-line content stays overflowY hidden')

    // 2. Multi-line subpixel rounding (scrollHeight === clientHeight + 1 well below maxHeight: 200)
    ta.value = 'Line 1\nLine 2\nLine 3'
    metrics = { clientHeight: 54, offsetHeight: 56, scrollHeight: 55 }
    await React.act(async () => {
      ta.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    assert.equal(ta.scrollHeight, ta.clientHeight + 1)
    assert.equal(ta.style.overflowY, 'hidden', 'multi-line subpixel rounding below maxHeight stays overflowY hidden')

    // 3. 30-line overflow (scrollHeight > 202)
    ta.value = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`).join('\n')
    metrics = { clientHeight: 198, offsetHeight: 200, scrollHeight: 465 }
    await React.act(async () => {
      ta.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    assert.equal(ta.style.overflowY, 'auto', '30-line content exceeding maxHeight switches to overflowY auto')

    // 4. Clearing back to empty via Escape resets overflowY to hidden
    metrics = { clientHeight: 23, offsetHeight: 25, scrollHeight: 23 }
    await React.act(async () => {
      ta.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(ta.value, '')
    assert.equal(ta.style.overflowY, 'hidden', 'clearing back to empty resets overflowY to hidden')

    // 5. 30-line overflow followed by Enter submit and history walk
    ta.value = Array.from({ length: 30 }, (_, i) => `Sent line ${i + 1}`).join('\n')
    metrics = { clientHeight: 198, offsetHeight: 200, scrollHeight: 465 }
    resizeCallback?.()
    assert.equal(ta.style.overflowY, 'auto', 'ResizeObserver synchronizes overflowY to auto at 30 lines')

    metrics = { clientHeight: 23, offsetHeight: 25, scrollHeight: 23 }
    await React.act(async () => {
      ta.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(ta.value, '')
    assert.equal(ta.style.overflowY, 'hidden', 'submitting resets overflowY to hidden')

    // Walk up into the 30-line sent history entry, then down back to empty
    metrics = { clientHeight: 198, offsetHeight: 200, scrollHeight: 465 }
    await React.act(async () => {
      ta.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    })
    assert.equal(ta.style.overflowY, 'auto', 'walking history to 30-line message switches to auto')

    metrics = { clientHeight: 23, offsetHeight: 25, scrollHeight: 23 }
    await React.act(async () => {
      ta.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    assert.equal(ta.value, '')
    assert.equal(ta.style.overflowY, 'hidden', 'walking history back to empty switches to hidden')
  } finally {
    await React.act(async () => root.unmount())
    dom.window.close()
  }
})

test('fleet-chat.css styles .tlda-composer-field with subtle thin dark-mode scrollbar', () => {
  const css = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')
  assert.match(css, /\.tlda-composer-field\s*\{[\s\S]*?scrollbar-width:\s*thin;[\s\S]*?scrollbar-color:\s*rgba\(128,\s*128,\s*128,\s*0\.25\)\s+transparent;/)
})

test('ComposerField avoids forced layout reads when empty and measures at most once per input event', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>')
  let resizeCallback = null
  class MockResizeObserver {
    constructor(cb) { resizeCallback = cb }
    observe() {}
    disconnect() {}
  }
  dom.window.ResizeObserver = MockResizeObserver
  let layoutReads = 0
  Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, 'offsetHeight', {
    configurable: true,
    get() { layoutReads++; return 25 },
  })
  Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, 'scrollHeight', {
    configurable: true,
    get() { layoutReads++; return 23 },
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    ResizeObserver: MockResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  try {
    await React.act(async () => {
      root.render(React.createElement(exports.ComposerField, {
        keyPolicy: 'chat',
        sendTargets: ['recipient'],
        agentNames: {},
        onSend: () => true,
        style: { maxHeight: 200 },
      }))
    })
    assert.equal(layoutReads, 0, 'empty mount must not force layout reads')
    resizeCallback?.([])
    assert.equal(layoutReads, 0, 'ResizeObserver on an empty composer must not force layout reads')

    const ta = document.querySelector('textarea')
    ta.value = 'Hello world'
    await React.act(async () => {
      ta.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    assert.equal(layoutReads, 1, 'a single input event below maxHeight must read layout only once (not 3x)')

    layoutReads = 0
    resizeCallback?.([{ borderBoxSize: [{ blockSize: 25 }] }])
    assert.equal(layoutReads, 0, 'ResizeObserver with borderBoxSize below maxHeight needs zero extra layout reads')
  } finally {
    await React.act(async () => root.unmount())
    dom.window.close()
  }
})

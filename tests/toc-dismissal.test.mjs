import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import ts from 'typescript'

const source = readFileSync(new URL('../src/DocumentPanel.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('DocumentPanel.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const fn = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'DocumentPanel')
const compiled = ts.transpileModule(fn.getText(ast), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React } }).outputText

test('outside pointer and frame clicks dismiss a drag-open TOC; a stopped drag also closes it', async () => {
  const dom = new JSDOM('<div id="root"></div><div id="canvas"></div><iframe></iframe>', { url: 'https://example.test/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const states = []
  window.addEventListener('toc-open-change', event => states.push(event.detail.open))
  const exports = {}
  runInNewContext(compiled, { exports, React, ...React, window, document,
    CustomEvent: window.CustomEvent, setTimeout, clearTimeout,
    HTML_PAGE_FORMATS: new Set(), ProjectContext: React.createContext(null),
    subscribePref: () => () => {}, getPref: () => true,
    stopEventPropagation: event => event.stopPropagation(), PanelSearch: () => null,
  })
  const root = createRoot(document.getElementById('root'))
  const isOpen = () => document.querySelector('.doc-panel').classList.contains('doc-panel-open')
  const hover = () => window.dispatchEvent(new window.CustomEvent('toc-drop-hover', { detail: { active: true } }))
  await act(async () => root.render(React.createElement(exports.DocumentPanel, { documentTab: () => null, prefsTab: () => null })))
  try {
    await act(async () => hover())
    assert.equal(isOpen(), true)
    await act(async () => document.getElementById('canvas').dispatchEvent(new window.Event('pointerdown', { bubbles: true })))
    assert.equal(isOpen(), false)
    assert.equal(states.at(-1), false)
    await act(async () => hover())
    await act(async () => window.dispatchEvent(new window.MessageEvent('message', {
      data: { type: 'tlda-pointerdown' }, source: document.querySelector('iframe').contentWindow,
    })))
    assert.equal(isOpen(), false)
    const drag = new window.Event('dragover')
    Object.defineProperty(drag, 'dataTransfer', { value: { types: ['text/plain'] } })
    await act(async () => window.dispatchEvent(drag))
    assert.equal(isOpen(), true)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 550)) })
    assert.equal(isOpen(), false, 'opening must not cancel the drag-end timer')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

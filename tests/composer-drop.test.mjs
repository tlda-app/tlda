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
const exports = {}
vm.runInNewContext(compiled, {
  exports,
  require(name) {
    if (name === 'tldraw') return { stopEventPropagation: e => e.stopPropagation() }
    // The real mark helper: what a send strips is part of what is tested.
    if (name === '../voice-pending-mark.mjs') return require('../src/voice-pending-mark.mjs')
    if (name === '../voice.mjs') return {
      isRecording: () => false, onRecordingChange: () => () => {},
      setVoiceTarget() {}, clearVoiceTarget() {},
    }
    if (name === '../stores/composerDraftStore') return {}
    return require(name)
  },
})

test('a composer drop is claimed before the native canvas listener can redirect it', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>')
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  const received = []
  let canvasDrops = 0
  try {
    await React.act(async () => root.render(React.createElement('div', { 'data-canvas': true },
      React.createElement(exports.ComposerField, {
        keyPolicy: 'chat', sendTargets: ['recipient'], agentNames: {}, onSend() {},
        onDrop(e) { e.preventDefault(); e.stopPropagation(); received.push(e.dataTransfer.getData('text/plain')) },
      }))))
    document.querySelector('[data-canvas]').addEventListener('drop', e => {
      canvasDrops++
      e.preventDefault()
      e.stopPropagation()
    })
    const event = new dom.window.Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: { getData: () => 'https://example.test/image.png' } })
    await React.act(async () => document.querySelector('textarea').dispatchEvent(event))
    assert.deepEqual(received, ['https://example.test/image.png'])
    assert.equal(canvasDrops, 0)
    assert.equal(event.defaultPrevented, true)
    const ta = document.querySelector('textarea')
    ta.value = 'a selected word'
    ta.setSelectionRange(2, 10)
    await React.act(async () => ta.dispatchEvent(new dom.window.Event('dragstart', { bubbles: true })))
    const internalDrop = new dom.window.Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(internalDrop, 'dataTransfer', { value: { getData: () => 'selected' } })
    await React.act(async () => ta.dispatchEvent(internalDrop))
    assert.equal(ta.value, 'a selected word')
    assert.equal(received.length, 1, 'same-field drag never reaches the inserting handler')
    assert.equal(canvasDrops, 0)
    assert.equal(internalDrop.defaultPrevented, true)
    await React.act(async () => ta.dispatchEvent(new dom.window.Event('dragend', { bubbles: true })))
    await React.act(async () => ta.dispatchEvent(event))
    assert.equal(received.length, 2, 'an external drop still works after an internal drag')
  } finally {
    await React.act(async () => root.unmount())
    dom.window.close()
  }
})

const chatSource = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('FleetChatShape.tsx', chatSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
function loadCallback(name, context = {}) {
  let callback
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(parsed) === name) callback = node.initializer
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) callback = node
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  assert.ok(callback, `${name} is present`)
  const js = ts.transpileModule(`const loaded = ${callback.getText(parsed)}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
  return vm.runInNewContext(`${js}; loaded`, { URL, Error, useCallback: fn => fn, ...context })
}

test('Chrome image drags without text/plain attach the image, while ordinary text stays text', async () => {
  const dom = new JSDOM('')
  const readContent = loadCallback('composerDropContent', { DOMParser: dom.window.DOMParser })
  const drop = loadCallback('composerDrop', {
    dragClearTimerRef: { current: null }, setDragLozenges() {},
    composerDropContent: readContent,
    dataTransferHasFiles: loadCallback('dataTransferHasFiles'),
    insertIntoTextarea: (ta, text) => { ta.value += text },
    insertAttachmentIntoTextarea: (ta, text) => { ta.value += text },
  })
  try {
    for (const [payload, expected] of [
      [{ 'text/uri-list': 'https://example.test/image.png', 'text/html': '<img src="https://example.test/image.png">' }, '![Image](<https://example.test/image.png>)'],
      [{ 'text/plain': 'A passage' }, 'A passage'],
      [{ 'text/plain': 'A passage with an image', 'text/html': '<p>A passage with <img src="https://example.test/image.png"></p>' }, 'A passage with an image'],
      [{ 'text/uri-list': '# a comment\r\nhttps://example.test/page' }, 'https://example.test/page'],
    ]) {
      const ta = { value: '' }
      await drop({ currentTarget: ta, preventDefault() {}, stopPropagation() {}, dataTransfer: { getData: type => payload[type] || '' } })
      assert.equal(ta.value, expected)
    }
  } finally { dom.window.close() }
})

test('image drops on composer controls attach before canvas handling without claiming unrelated drops', async () => {
  let effect
  const findEffect = node => {
    if (ts.isCallExpression(node) && node.expression.getText(parsed) === 'useEffect'
      && node.arguments[0]?.getText(parsed).includes("el.addEventListener('drop', onDrop, true)")) effect = node.arguments[0]
    ts.forEachChild(node, findEffect)
  }
  findEffect(parsed)
  assert.ok(effect)
  const js = ts.transpileModule(`const install = ${effect.getText(parsed)}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
  const dom = new JSDOM('<div id="canvas"><div id="chat"><div id="input"><button>Image</button><textarea></textarea></div></div></div>')
  const doc = dom.window.document
  const ta = doc.querySelector('textarea')
  const area = doc.getElementById('input')
  area.getBoundingClientRect = () => ({ left: 0, top: 0, right: 100, bottom: 100 })
  const uploads = []
  const install = vm.runInNewContext(`${js}; install`, {
    window: dom.window,
    shapeContainerRef: { current: doc.getElementById('chat') }, inputAreaRef: { current: area }, inputRef: { current: ta },
    dragClearTimerRef: { current: null }, setDragLozenges() {},
    dataTransferHasFiles: loadCallback('dataTransferHasFiles'),
    composerDropContent: loadCallback('composerDropContent', { DOMParser: dom.window.DOMParser }),
    dataImageEntries: loadCallback('dataImageEntries', { fetch, File }),
    dataTransferEntries: loadCallback('dataTransferEntries'),
    uploadComposerEntries(source, label) { uploads.push({ source, label }); return source },
    insertAttachmentIntoTextarea: loadCallback('insertAttachmentIntoTextarea', {
      insertIntoTextarea: loadCallback('insertIntoTextarea', { Event: dom.window.Event }),
    }),
  })
  const cleanup = install()
  let canvasDrops = 0
  doc.getElementById('canvas').addEventListener('drop', () => canvasDrops++)
  const dispatch = (type, payload, inside = true, files = []) => {
    const event = new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: inside ? 10 : 200, clientY: 10 })
    Object.defineProperty(event, 'dataTransfer', { value: {
      types: files.length ? ['Files'] : Object.keys(payload), files, items: [],
      getData: format => { assert.equal(type, 'drop', 'dragover must not read protected payload text'); return payload[format] || '' },
    } })
    doc.querySelector('button').dispatchEvent(event)
    return event
  }
  try {
    const image = { 'text/html': '<img src="https://example.test/image.png">', 'text/uri-list': 'https://example.test/image.png' }
    assert.equal(dispatch('dragover', image).defaultPrevented, true)
    ta.value = 'see this'
    ta.setSelectionRange(8, 8)
    assert.equal(dispatch('drop', image).defaultPrevented, true)
    assert.equal(ta.value, 'see this\n![Image](<https://example.test/image.png>)')
    assert.equal(doc.activeElement, ta)
    assert.equal(canvasDrops, 0)

    const dataUrl = 'data:image/png;base64,aW1hZ2U='
    assert.equal(dispatch('drop', { 'text/uri-list': dataUrl }).defaultPrevented, true)
    const dataImage = await uploads[0].source
    assert.equal(dataImage.entries[0].file.type, 'image/png')
    assert.equal(await dataImage.entries[0].file.text(), 'image')
    assert.equal(ta.value.includes('base64'), false)

    assert.equal(dispatch('drop', { 'text/uri-list': 'https://example.test/page' }).defaultPrevented, false)
    assert.equal(dispatch('dragover', image, false).defaultPrevented, false)
    assert.equal(dispatch('drop', image, false).defaultPrevented, false)
    assert.equal(canvasDrops, 2, 'ordinary URLs and images outside the composer keep their canvas path')

    const file = new File(['png'], 'file.png', { type: 'image/png' })
    assert.equal(dispatch('drop', {}, true, [file]).defaultPrevented, true)
    assert.equal((await uploads[1].source).entries[0].file, file)
    assert.equal(dispatch('drop', {}, false, [file]).defaultPrevented, true)
    assert.equal(uploads.length, 2, 'a file outside the composer remains swallowed without uploading')
    assert.equal(canvasDrops, 2)
  } finally { cleanup(); dom.window.close() }
})

test('file drops snapshot virtual files and later items before directory traversal yields', async () => {
  let readable = true, releaseDirectory
  const first = { name: 'thumbnail.png', type: 'image/png' }
  const second = { name: 'second.png', type: 'image/png' }
  const directory = { isDirectory: true }
  const readEntries = loadCallback('dataTransferEntries', {
    traverseDirectory: () => new Promise(resolve => { releaseDirectory = resolve }),
  })
  const item = (file, entry = null) => ({ kind: 'file', getAsFile: () => readable ? file : null, webkitGetAsEntry: () => readable ? entry : null })
  const pending = readEntries({ items: [item(first), item(null, directory), item(second)], files: [first, second] })
  readable = false
  releaseDirectory([{ file: { name: 'inside.png' }, path: 'folder/inside.png' }])
  const result = await pending
  assert.equal(result.isFlat, false)
  assert.deepEqual(Array.from(result.entries, entry => entry.path), ['thumbnail.png', 'folder/inside.png', 'second.png'])
})

test('the composer acknowledges concurrent uploads before completion and reports failure without a fake attachment', async () => {
  let uploads = [], resolveUpload, rejectUpload
  const ta = { value: '' }
  const pendingUpload = new Promise(resolve => { resolveUpload = resolve })
  const failedUpload = new Promise((_, reject) => { rejectUpload = reject })
  const upload = loadCallback('uploadComposerEntries', {
    filterKey: '[]', filterRef: { current: [] },
    composerUploadId: { current: 0 }, inputRef: { current: ta },
    setComposerUploads: update => { uploads = update(uploads) },
    uploadEntriesAsChatLinks: entries => entries[0].file.name === 'good.png' ? pendingUpload : failedUpload,
    insertAttachmentIntoTextarea: (ta, text) => { ta.value += text },
  })
  const source = name => Promise.resolve({ entries: [{ file: { name }, path: name }], isFlat: true })
  const first = upload(source('good.png'), 'good.png')
  const second = upload(source('bad.png'), 'bad.png')
  assert.deepEqual(Array.from(uploads, item => item.label), ['good.png', 'bad.png'])
  assert.equal(ta.value, '')
  resolveUpload('![good](https://example.test/good.png)'.split('\n'))
  await first
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].label, 'bad.png')
  rejectUpload(new Error('upload failed: 503'))
  await second
  assert.equal(uploads[0].error, 'upload failed: 503')
  assert.equal(ta.value, '![good](https://example.test/good.png)')
  await upload(source('bad-again.png'), 'bad-again.png')
  assert.equal(uploads.length, 1, 'only one failure remains')
  assert.equal(uploads[0].label, 'bad-again.png')
  const clearFailures = loadCallback('clearComposerUploadFailures', {
    setComposerUploads: update => { uploads = update(uploads) },
  })
  uploads.push({ id: 100, label: 'still-uploading.png' })
  clearFailures()
  assert.deepEqual(Array.from(uploads, item => item.label), ['still-uploading.png'])
})

test('attachments occupy their own line at the start, middle or end and focus the composer', () => {
  const dom = new JSDOM('<textarea></textarea>')
  const insert = loadCallback('insertAttachmentIntoTextarea', {
    insertIntoTextarea: loadCallback('insertIntoTextarea', { Event: dom.window.Event }),
  })
  const ta = dom.window.document.querySelector('textarea')
  let inputs = 0
  ta.addEventListener('input', () => inputs++)
  try {
    for (const [value, position, expected] of [
      ['see this', 8, 'see this\n![x](url)'],
      ['see this', 0, '![x](url)\nsee this'],
      ['beforeafter', 6, 'before\n![x](url)\nafter'],
      ['before\nafter', 7, 'before\n![x](url)\nafter'],
    ]) {
      ta.blur()
      ta.value = value
      ta.setSelectionRange(position, position)
      insert(ta, '![x](url)')
      assert.equal(ta.value, expected)
      assert.equal(dom.window.document.activeElement, ta)
    }
    assert.equal(inputs, 4, 'each inserted attachment updates the draft')
  } finally { dom.window.close() }
})

test('data images become uploaded files instead of base64 in the draft', async () => {
  const dom = new JSDOM('')
  const ta = { value: '' }
  let uploaded
  const dataUrl = 'data:image/png;base64,aW1hZ2U='
  const drop = loadCallback('composerDrop', {
    dragClearTimerRef: { current: null }, setDragLozenges() {},
    composerDropContent: loadCallback('composerDropContent', { DOMParser: dom.window.DOMParser }),
    dataTransferHasFiles: loadCallback('dataTransferHasFiles'),
    dataImageEntries: loadCallback('dataImageEntries', { fetch, File }),
    uploadComposerEntries: async source => { uploaded = await source; ta.value = '![image](https://example.test/upload.png)' },
    insertIntoTextarea() { assert.fail('base64 must not be inserted') },
    insertAttachmentIntoTextarea() { assert.fail('data images must be uploaded first') },
  })
  try {
    for (const payload of [{ 'text/html': `<img src="${dataUrl}">` }, { 'text/uri-list': dataUrl }]) {
      await drop({ currentTarget: ta, preventDefault() {}, stopPropagation() {}, dataTransfer: { getData: type => payload[type] || '' } })
      assert.equal(uploaded.entries[0].file.type, 'image/png')
      assert.equal(await uploaded.entries[0].file.text(), 'image')
      assert.equal(ta.value.includes('base64'), false)
    }
  } finally { dom.window.close() }
})

test('the rendered failure Dismiss button handles finger, stylus and keyboard activation', async () => {
  let button
  const findButton = node => {
    if (ts.isJsxElement(node) && node.openingElement.attributes.properties.some(attribute =>
      ts.isJsxAttribute(attribute) && attribute.name.text === 'className'
      && attribute.initializer?.text === 'fleet-composer-upload-dismiss')) button = node
    ts.forEachChild(node, findButton)
  }
  findButton(parsed)
  assert.ok(button)
  const js = ts.transpileModule(`const loaded = (${button.getText(parsed)})`, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const dom = new JSDOM('<!doctype html><div id="root"></div>')
  Object.assign(globalThis, { window: dom.window, document: dom.window.document })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  const upload = { id: 1, label: 'image.png', error: '503' }
  let uploads = [upload]
  const element = vm.runInNewContext(`${js}; loaded`, {
    require, exports: {}, upload,
    stopEventPropagation: event => event.stopPropagation(),
    setComposerUploads: update => { uploads = update(uploads) },
  })
  try {
    await React.act(async () => root.render(element))
    for (const pointerType of ['touch', 'pen', 'mouse']) {
      uploads = [upload]
      const event = new dom.window.Event('pointerup', { bubbles: true })
      Object.defineProperty(event, 'pointerType', { value: pointerType })
      await React.act(async () => document.querySelector('button').dispatchEvent(event))
      assert.equal(uploads.length, 0, `${pointerType} dismisses the failure`)
    }
    uploads = [upload]
    await React.act(async () => document.querySelector('button').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 0 })))
    assert.equal(uploads.length, 0, 'keyboard activation dismisses the failure')
  } finally {
    await React.act(async () => root.unmount())
    dom.window.close()
  }
})

test('failure feedback clears on a thread switch and on message dispatch', async () => {
  // Exercise the production hook block with React, without mounting the canvas.
  const start = chatSource.indexOf('  const [composerUploads,')
  const end = chatSource.indexOf('  const [shapeDropActive', start)
  assert.ok(start >= 0 && end > start)
  const js = ts.transpileModule(`function Probe({ filterKey }) {
    const filterRef = useRef([])
    filterRef.current = JSON.parse(filterKey)
    ${chatSource.slice(start, end)}
    expose({ composerUploads, uploadComposerEntries, clearComposerUploadFailures })
    return null
  }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  let state
  const Probe = vm.runInNewContext(`${js}; Probe`, {
    ...React, Error, inputRef: { current: null },
    expose: next => { state = next },
    uploadEntriesAsChatLinks: async () => { throw new Error('503') },
  })
  const dom = new JSDOM('<!doctype html><div id="root"></div>')
  Object.assign(globalThis, { window: dom.window, document: dom.window.document })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  const failUpload = () => state.uploadComposerEntries(Promise.resolve({ entries: [{ file: { name: 'image.png' }, path: 'image.png' }], isFlat: true }), 'image.png')
  try {
    await React.act(async () => root.render(React.createElement(Probe, { filterKey: '["first"]' })))
    await React.act(failUpload)
    assert.equal(state.composerUploads[0].error, '503')
    await React.act(async () => root.render(React.createElement(Probe, { filterKey: '["second"]' })))
    assert.equal(state.composerUploads.length, 0)
    await React.act(failUpload)
    assert.equal(state.composerUploads.length, 1)
    const send = loadCallback('composerSend', {
      clearComposerUploadFailures: state.clearComposerUploadFailures,
      expireClearedComposerDraft() {}, injectOptimisticEvent() {}, getHumanId: () => 'sender',
      chatEventBufferKey: 'chat', agents: [], gatherViewerContext: () => null,
      editor: null, doc: null, shape: { id: 'chat' }, currentDocVersion: () => null, panel: null,
      consumeBulletContexts: () => [], buildRefAttachments: () => [], sendWithFailedRetry: async () => true,
    })
    await React.act(async () => { await send('message', ['recipient']).settlement })
    assert.equal(state.composerUploads.length, 0)
  } finally {
    await React.act(async () => root.unmount())
    dom.window.close()
  }
})

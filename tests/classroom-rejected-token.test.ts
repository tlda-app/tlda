import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import * as React from 'react'
import { createRoot } from 'react-dom/client'

// Credential/connection state only; this does not certify the browser's Storage
// Access gesture or a usable marking surface.
async function reader(check: typeof fetch, search = '?course=course&classroomLogin=instructor') {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://reader.example.test/course/app.html' + search })
  const previousFetch = globalThis.fetch
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document,
    Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true, fetch: check })
  Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'publication', pages: 'files', basePath: '/course/',
    publicationUrl: 'https://reader.example.test/course/', database: { http: 'https://api.example.test', ws: 'wss://api.example.test' },
    store: { http: 'https://api.example.test', ws: 'wss://api.example.test' }, licenseKey: '' } })
  window.localStorage.setItem('tlda-classroom-token:course', 'saved-example')
  window.localStorage.setItem('tlda-classroom-token:other', 'other-example')
  const { ClassroomReaderConnection } = await import('../src/classroom/ClassroomReaderConnection')
  const root = createRoot(document.getElementById('root')!)
  return {
    dom,
    render: async () => { await act(async () => { root.render(createElement(ClassroomReaderConnection, null, 'Public solution')) }) },
    close: async () => { await act(() => root.unmount()); dom.window.close(); globalThis.fetch = previousFetch },
  }
}

test('a rejected remembered identity stops blocking the existing grading connection', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = []
  const view = await reader(async (url, init) => {
    requests.push({ url: String(url), init })
    return new Response('{"error":"Unauthorized"}', { status: 401 })
  })
  try {
    let ready = 0
    window.addEventListener('tlda-classroom-session-ready', () => { ready++ })
    await view.render()
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://api.example.test/api/classroom/me?course=course')
    assert.equal(new Headers(requests[0].init?.headers).get('x-tlda-student-token'), 'saved-example')
    assert.equal(requests[0].init?.credentials, 'include')
    assert.equal(window.localStorage.getItem('tlda-classroom-token:course'), null)
    assert.equal(window.localStorage.getItem('tlda-classroom-token:other'), 'other-example')
    const frame = document.querySelector<HTMLIFrameElement>('iframe[title="Connect grading"]')!
    assert.ok(frame)
    assert.equal(ready, 0, 'discarding a rejected credential does not assert a signed-in session')
    await act(() => { window.dispatchEvent(new view.dom.window.MessageEvent('message', {
      origin: 'https://api.example.test', source: frame.contentWindow,
      data: { type: 'tlda-classroom-storage-ready', course: 'course' },
    })) })
    assert.equal(ready, 1)
  } finally { await view.close() }
})

for (const status of [200, 403, 500]) test(`HTTP ${status} preserves a remembered credential`, async () => {
  const view = await reader(async () => new Response('{}', { status }))
  try {
    await view.render()
    assert.equal(window.localStorage.getItem('tlda-classroom-token:course'), 'saved-example')
    assert.equal(document.querySelector('iframe'), null)
  } finally { await view.close() }
})

test('a failed identity read preserves the saved credential', async t => {
  const warning = t.mock.method(console, 'warn', () => {})
  const view = await reader(async () => { throw new Error('Network unavailable') })
  try {
    await view.render()
    assert.equal(window.localStorage.getItem('tlda-classroom-token:course'), 'saved-example')
    assert.equal(document.querySelector('iframe'), null)
    assert.equal(warning.mock.calls.length, 1)
  } finally { await view.close() }
})

test('an explicit URL identity is neither probed nor replaced', async () => {
  let calls = 0
  const view = await reader(async () => { calls++; return new Response('{}', { status: 401 }) },
    '?course=course&classroomLogin=instructor&classroomToken=explicit-example')
  try {
    await view.render()
    assert.equal(calls, 0)
    assert.equal(window.localStorage.getItem('tlda-classroom-token:course'), 'saved-example')
    assert.equal(document.querySelector('iframe'), null)
  } finally { await view.close() }
})

test('an old refusal cannot discard a replacement credential', async () => {
  let respond!: (response: Response) => void
  const view = await reader(() => new Promise(resolve => { respond = resolve }))
  try {
    await view.render()
    assert.equal(typeof respond, 'function')
    window.localStorage.setItem('tlda-classroom-token:course', 'replacement-example')
    await act(async () => { respond(new Response('{}', { status: 401 })) })
    assert.equal(window.localStorage.getItem('tlda-classroom-token:course'), 'replacement-example')
    assert.equal(document.querySelector('iframe'), null)
  } finally { await view.close() }
})

test('an old refusal cannot clear storage after an explicit identity or different course is opened', async () => {
  for (const search of ['?course=course&classroomToken=saved-example', '?course=other&classroomLogin=instructor']) {
    let respond!: (response: Response) => void
    const view = await reader(() => new Promise(resolve => { respond = resolve }))
    try {
      await view.render()
      window.history.replaceState(null, '', search)
      await act(async () => { respond(new Response('{}', { status: 401 })) })
      assert.equal(window.localStorage.getItem('tlda-classroom-token:course'), 'saved-example')
      assert.equal(document.querySelector('iframe'), null)
    } finally { await view.close() }
  }
})

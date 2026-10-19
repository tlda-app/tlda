import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import * as React from 'react'
import { createRoot } from 'react-dom/client'

test('grading connection preserves stored student identity and requires instructor/course context', async () => {
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('{}', { status: 200 })
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://reader.example.test/course/app.html?course=course&workspace=classroom-gradebook' })
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true })
  Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'publication', pages: 'files', basePath: '/course/',
    publicationUrl: 'https://reader.example.test/course/', database: { http: 'https://api.example.test', ws: 'wss://api.example.test' },
    store: { http: 'https://api.example.test', ws: 'wss://api.example.test' }, licenseKey: '' } })
  const { ClassroomReaderConnection } = await import('../src/classroom/ClassroomReaderConnection.tsx')
  const root = createRoot(document.getElementById('root')!)
  const render = () => root.render(createElement(ClassroomReaderConnection, null, createElement('p', null, 'Public solution')))
  try {
    window.localStorage.setItem('tlda-classroom-token:course', 'student-example')
    await act(render)
    assert.equal(document.querySelector('iframe'), null)
    assert.equal(window.localStorage.getItem('tlda-classroom-token:course'), 'student-example')
    window.localStorage.removeItem('tlda-classroom-token:course')
    window.history.replaceState(null, '', '?course=course')
    await act(render)
    assert.equal(document.querySelector('iframe'), null)
    window.history.replaceState(null, '', '?course=course&classroomLogin=instructor')
    await act(render)
    const frame = document.querySelector('iframe')!
    assert.equal(new URL(frame.src).searchParams.get('course'), 'course')
    let ready = 0
    window.addEventListener('tlda-classroom-session-ready', () => { ready++ })
    const send = (origin: string, course: string, source = frame.contentWindow) => window.dispatchEvent(new dom.window.MessageEvent('message',
      { origin, source, data: { type: 'tlda-classroom-storage-ready', course } }))
    await act(() => { send('https://attacker.example.test', 'course'); send('https://api.example.test', 'other'); send('https://api.example.test', 'course', window) })
    assert.equal(ready, 0)
    window.localStorage.setItem('tlda-classroom-token:course', 'student-example')
    await act(() => { send('https://api.example.test', 'course') })
    assert.equal(window.localStorage.getItem('tlda-classroom-token:course'), 'student-example')
    assert.equal(ready, 1)
  } finally { await act(() => root.unmount()); dom.window.close(); globalThis.fetch = previousFetch }
})

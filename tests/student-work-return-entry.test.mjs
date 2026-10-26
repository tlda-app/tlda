import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import ts from 'typescript'
import { returnedHomeworkHref } from '../src/classroom/returnedHomeworkLink.ts'
import * as publicationPage from '../shared/classroom-publication-page.mjs'

// Execute the real TOC component and metadata hook. The canvas TOC itself is a
// boundary: this test proves entry/link wiring, not rendered canvas navigation.
function load(relative, imports) {
  const source = readFileSync(new URL(relative, import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText
  const module = { exports: {} }
  new Function('require', 'module', 'exports', js)(name => {
    assert.ok(name in imports, `unmocked import ${name}`)
    return imports[name]
  }, module, module.exports)
  return module.exports
}

async function checkStudentWorkDestination(context) {
  const dom = new JSDOM('<div id="root"></div>', { url: `${context.entry}?workspace=classroom-work&assignment=hw&course=course` })
  const saved = Object.fromEntries(['window', 'document', 'IS_REACT_ACT_ENVIRONMENT', 'fetch'].map(key => [key, globalThis[key]]))
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const requests = []
  globalThis.fetch = async url => { requests.push(url); return new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }) }
  const jsx = await import('react/jsx-runtime')
  const { usePublicationPageInfo } = load('../src/classroom/usePublicationPageInfo.ts', {
    react: React, '../pageSource': { FILES_BASE: '/' },
    '../../shared/classroom-publication-page.mjs': publicationPage,
  })
  const { ClassroomTocTab } = load('../src/classroom/ClassroomTocTab.tsx', {
    react: React, 'react/jsx-runtime': jsx,
    '../PanelContext': { ProjectContext: React.createContext({ projectName: 'submission-a' }) },
    '../panels/TocTab': { TocTab: () => React.createElement('div', null, 'Document outline') },
    '../activeConfig': { PAGES_FROM: context.pages, STORE_HTTP: 'https://store.example.test' },
    '../pageSource': { FILES_BASE: '/' },
    './api': { classroomApi: { assignments: () => { throw new Error('StudentWork already has the assignment') } } },
    './classroomSurface': { isClassroomSurface: () => true },
    './returnedHomeworkLink': { returnedHomeworkHref },
    './assignmentMatch': { publishedSolutionForAssignment: () => null },
    './usePublicationPageInfo': { usePublicationPageInfo },
    './privateTransport': { CLASSROOM_SESSION_READY: 'session-ready' },
  })
  const root = createRoot(document.getElementById('root'))
  const assignment = { id: 'hw', courseId: 'course', solutionsDocKey: 'solutions', bookPageFile: '_book/homework.html', submission: { gradingStatus: 'returned' } }
  try {
    await React.act(() => root.render(React.createElement(ClassroomTocTab, { studentWorkAssignment: assignment })))
    assert.deepEqual(requests, [])
    const link = document.querySelector('a[aria-label="Open your returned homework"]')
    assert.ok(link)
    const url = new URL(link.href)
    assert.equal(url.origin, context.origin)
    assert.equal(url.pathname, context.pathname)
    assert.equal(url.searchParams.get('privateProject'), context.pages === 'files' ? assignment.solutionsDocKey : null)
    assert.equal(url.searchParams.get('location'), context.pages === 'files' ? assignment.bookPageFile : null)
    assert.equal(url.searchParams.get('course'), 'course')
    assert.equal(url.searchParams.has('workspace'), false)
    assert.equal(url.searchParams.has('student'), false)
    window.history.replaceState(null, '', '?workspace=classroom-work&assignment=hw&course=course&student=B')
    await React.act(() => root.render(React.createElement(ClassroomTocTab, { studentWorkAssignment: assignment })))
    assert.equal(!!document.querySelector('a'), false, 'publicStudentId must not link B’s returned work to viewer A’s layer')
    assert.doesNotMatch(document.body.textContent, /No solution page is recorded/)
    assert.deepEqual(requests, [], 'public submission mode still avoids root publication metadata')
    window.history.replaceState(null, '', '?workspace=classroom-work&assignment=hw&course=course')
    await React.act(() => root.render(React.createElement(ClassroomTocTab, { studentWorkAssignment: assignment })))
    assert.ok(document.querySelector('a'), 'own-submission mode restores its own return link')
    await React.act(() => root.render(React.createElement(ClassroomTocTab, { studentWorkAssignment: { ...assignment, submission: { gradingStatus: 'draft' } } })))
    assert.equal(document.querySelector('a'), null)
    await React.act(() => root.render(React.createElement(ClassroomTocTab, { studentWorkAssignment: { ...assignment, bookPageFile: undefined } })))
    assert.match(document.body.textContent, /No solution page is recorded/)
  } finally {
    await React.act(() => root.unmount())
    dom.window.close()
    Object.assign(globalThis, saved)
  }
}

for (const context of [
  { name: 'file frontend', pages: 'files', entry: 'https://preview.example.test/site/app.html', origin: 'https://preview.example.test', pathname: '/site/app.html' },
  { name: 'store frontend', pages: 'store', entry: 'https://preview.example.test/', origin: 'https://store.example.test', pathname: '/docs/solutions/app/homework.html' },
]) test(`StudentWork TOC keeps the ${context.name} destination without root publication metadata`, () => checkStudentWorkDestination(context))

test('root shell selects store metadata only for StudentWork; publication and permissions stay unchanged', () => {
  const source = readFileSync(new URL('../server/unified-server.mjs', import.meta.url), 'utf8')
  const start = source.indexOf('    const cfg = configForRequest(req)\n    // StudentWork')
  assert.ok(start > 0)
  const end = source.indexOf('    const cfgScript =', start)
  const configure = new Function('req', 'configForRequest', 'classroomStore', `${source.slice(start, end)}\nreturn cfg`)
  const config = () => ({ pages: 'files', basePath: '/' })
  const store = { listAssignments: () => [{ handoutDocKey: 'handout' }] }
  assert.equal(configure({ query: { workspace: 'classroom-work', assignment: 'hw' } }, config, store).pages, 'store')
  assert.equal(configure({ query: { workspace: 'classroom-work', assignment: 'hw', student: 'B' } }, config, store).pages, 'store')
  assert.equal(configure({ query: {} }, config, store).pages, 'files')
  assert.equal(configure({ query: { course: 'course', project: 'handout' } }, config, store).pages, 'store')
  assert.equal(configure({ query: { workspace: 'classroom-gradebook' } }, config, store).pages, 'files')
  const oldConfigure = new Function('req', 'configForRequest', 'classroomStore', `${source.slice(start, end).replace("if (req.query?.workspace === 'classroom-work') cfg.pages = 'store'", '')}\nreturn cfg`)
  assert.equal(oldConfigure({ query: { workspace: 'classroom-work' } }, config, store).pages, 'files', 'counterfactual reproduces wrong root metadata mode')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { JSDOM } from 'jsdom'
import React, { act, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { runInNewContext } from 'node:vm'

const read = file => readFileSync(new URL('../src/' + file, import.meta.url), 'utf8')
const transpile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText
const policy = {}
runInNewContext(transpile(read('workshopEffects.ts')), { exports: policy, require: () => React })

// Mount the exact production effect bodies, isolating surrounding canvas/store
// dependencies. This proves subscription activation/cleanup, not full browser UI.
function callback(file, hook, marker) {
  const source = read(file), ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let found
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === hook && node.arguments[0]?.getText(ast).includes(marker)) {
      assert.equal(found, undefined, 'effect selector must be unique: ' + marker)
      found = node.arguments[0].getText(ast)
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(found, marker)
  return transpile('const selected = ' + found + '; exports.selected = selected;')
}
const effects = [
  ['hooks/useDocAutoOpen.ts', 'useEffect', '/api/projects/events/stream'],
  ['hooks/useSyncedPlayback.ts', 'useEffect', '/api/playback/stream'],
  ['hooks/useSyncedPlayback.ts', 'useEffect', "new BroadcastChannel('fleet-playback')"],
  ['overlays/SpatialWorldMap.tsx', 'useEffect', '/document-associations'],
  ['panels/TocTab.tsx', 'useEffect', '/toc-marks'],
  ['pills/BuildProgressPill.tsx', 'useEffect', '// Mount seed:'],
  ['hooks/useShadowOverlay.ts', 'useCallback', 'await fetchShadowTimeBounds'],
]

test('mounted workshop effects stay inert for student/pending identity; default and instructor retain subscriptions with cleanup', async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://reader.example/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root'))
  t.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  for (const [file, hook, marker] of effects) {
    const calls = [], channels = [], timers = new Map()
    const env = {
      window: dom.window, AbortController, projectName: 'submitted-fixture', document: { name: 'submitted-fixture' },
      STORE_HTTP: 'https://store.example.test', DATABASE_HTTP: 'https://database.example.test', privateCredentials: () => 'include',
      documentRefs: [], markProjectsKey: 'submitted-fixture', tocProjectName: 'submitted-fixture',
      setAssociations() {}, setMarksByProject() {}, setQueue() {}, setTimeBounds() {},
      handleDocArrived() {}, handlePlaybackMessage() {}, restoreLive() {}, appendToken: x => x,
      fetch: async (url, init) => { calls.push({ url, init }); return { ok: true, json: async () => null } },
      fetchShadowTimeBounds: async project => { calls.push({ url: 'bounds:' + project }); return null },
      onBuildQueueSignal: () => { const entry = { kind: 'queue', closed: false }; channels.push(entry); return () => { entry.closed = true } },
      getSignalReplayMs: () => 0,
      EventSource: class { constructor(url) { this.url = url; this.closed = false; channels.push(this) } close() { this.closed = true } },
      BroadcastChannel: class { constructor(name) { this.name = name; this.closed = false; channels.push(this) } close() { this.closed = true } },
      setTimeout: (fn, ms) => { const id = timers.size + 1; timers.set(id, { fn, ms }); return id },
      clearTimeout: id => timers.delete(id),
    }
    function Probe() {
      const workshopEffects = policy.useWorkshopEffects()
      const out = {}
      runInNewContext(callback(file, hook, marker), { ...env, workshopEffects, exports: out })
      useEffect(() => {
        const result = out.selected()
        return typeof result === 'function' ? result : undefined
      }, [workshopEffects])
      return null
    }
    const render = async enabled => act(async () => root.render(enabled === undefined
      ? React.createElement(Probe)
      : React.createElement(policy.WorkshopEffectsContext.Provider, { value: enabled }, React.createElement(Probe))))
    await render(false)
    assert.equal(calls.length + channels.length + timers.size, 0, 'student/pending: ' + marker)
    await render(true)
    assert.ok(calls.length + channels.length > 0, 'instructor: ' + marker)
    // A failed fleet stream can schedule a reconnect; deactivation must cancel it.
    for (const channel of channels) channel.onerror?.()
    await render(false)
    assert.equal(timers.size, 0, 'no retry survives deactivation: ' + marker)
    assert.ok(channels.every(channel => channel.closed), 'all subscriptions closed: ' + marker)
    const count = calls.length + channels.length
    await render(undefined)
    assert.ok(calls.length + channels.length > count, 'ordinary default: ' + marker)
    await act(async () => root.render(null))
  }
})

test('classroom boundaries supply role-based activation; classroom recording controls remain', () => {
  const student = read('classroom/StudentWork.tsx')
  assert.match(student, /classroomApi\.me\(\)/)
  assert.match(student, /useState<ClassroomIdentity\['role'\] \| null>\(null\)/)
  assert.match(student, /WorkshopEffectsContext.Provider value=\{classroomRole === 'instructor'\}/)
  assert.match(student, /<WorkshopEffectsContext.Provider[^>]*>[\s\S]*?<ApplicationDocumentEditor[\s\S]*?<\/WorkshopEffectsContext.Provider>/)
  assert.match(read('panels/TocTab.tsx'), /\{workshopEffects && <JoinVoiceVideoToggle \/>\}/)
  for (const file of new Set(effects.map(([file]) => file))) assert.match(read(file), /const workshopEffects = useWorkshopEffects\(\)/, file)
  const classroom = read('classroom/ClassroomDocumentControls.tsx')
  assert.match(classroom, /<ClassroomPlaybackPill/)
  assert.match(classroom, /<ClassroomDocViewPlayback/)
  assert.doesNotMatch(classroom, /workshopEffects/)
})

test('mounted StudentWork keeps activation off while identity resolves and preserves verified instructors', async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://reader.example/?workspace=classroom-work&assignment=fixture&course=fixture' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root'))
  t.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  for (const role of ['student', 'instructor', 'failure']) {
    let resolveIdentity, rejectIdentity
    const identity = new Promise((resolve, reject) => { resolveIdentity = resolve; rejectIdentity = reject })
    const api = { me: () => identity, assignment: async () => ({ id: 'fixture', title: 'Fixture' }),
      mySubmission: async () => ({ contentRef: 'fixture', feedback: [], submittedAt: '2026-01-01', gradingStatus: 'returned' }) }
    function EditorProbe() { return React.createElement('output', { id: 'activation' }, String(policy.useWorkshopEffects())) }
    const out = {}
    runInNewContext(transpile(read('classroom/StudentWork.tsx')), { exports: out, React, window: dom.window, URLSearchParams,
      fetch: async () => ({ ok: true, json: async () => [{ file: 'fixture.html' }] }),
      require: name => {
        if (name === 'react') return React
        if (name.endsWith('workshopEffects')) return policy
        if (name.endsWith('ApplicationDocumentEditor')) return { ApplicationDocumentEditor: EditorProbe }
        if (name.endsWith('/api')) return { classroomApi: api }
        if (name.endsWith('useContentAnchoredMarks')) return { useContentAnchoredMarks() {} }
        if (name.endsWith('svgDocumentLoader')) return { createHtmlDocumentFromPageInfo: () => ({ name: 'fixture', pages: [] }) }
        if (name.endsWith('classroomToken')) return { readClassroomToken: () => null }
        if (name.endsWith('activeConfig')) return { STORE_HTTP: 'https://private.example' }
        if (name.endsWith('markingLabels')) return { submissionLabel: x => x }
        if (name.endsWith('ExportArchiveButton')) return { ExportArchiveButton: () => React.createElement('button', null, 'Archive') }
        if (name.endsWith('OwnAssignmentPdfButton')) return { OwnAssignmentPdfButton: () => React.createElement('button', null, 'PDF') }
        if (name.endsWith('.css')) return {}
        throw new Error('Unexpected dependency: ' + name)
      },
    })
    await act(async () => root.render(React.createElement(out.StudentWork)))
    assert.equal(document.getElementById('activation')?.textContent, 'false', 'pending identity')
    await act(async () => { if (role === 'failure') rejectIdentity(new Error('refused')); else resolveIdentity({ role }) })
    assert.equal(document.getElementById('activation')?.textContent, String(role === 'instructor'), role)
    assert.match(document.body.textContent, /Returned|returned/)
    assert.match(document.body.textContent, /PDF/)
    await act(async () => root.render(null))
  }
})

test('returned DocumentApp boundaries start no workshop effects for students and retain instructor effects', async t => {
  const source = read('App.tsx')
  const ast = ts.createSourceFile('App.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const boundaries = []
  const visit = node => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(ast) === 'WorkshopEffectsContext.Provider') {
      // Keep the production provider, its exact value expression, and the
      // document it encloses. Substitute only the heavy canvas child.
      const child = node.children.find(child => ts.isJsxSelfClosingElement(child))
      assert.ok(child)
      boundaries.push({ name: child.tagName.getText(ast), jsx: node.openingElement.getText(ast) + '<Probe />' + node.closingElement.getText(ast) })
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.deepEqual(boundaries.map(x => x.name).sort(), ['BookViewer', 'DocumentWithLayers'])
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://reader.example/app.html?course=course&privateProject=returned&location=homework.html' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root'))
  t.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  for (const boundary of boundaries) {
    const calls = []
    const env = {
      window: dom.window, AbortController, STORE_HTTP: 'https://store.example.test', DATABASE_HTTP: 'https://database.example.test',
      privateCredentials: () => 'include', projectName: 'returned', document: { name: 'returned' }, documentRefs: [],
      markProjectsKey: 'returned', tocProjectName: 'returned', setAssociations() {}, setMarksByProject() {}, setQueue() {}, setTimeBounds() {},
      handleDocArrived() {}, handlePlaybackMessage() {}, restoreLive() {}, appendToken: x => x,
      fetch: async url => { calls.push(url); return { ok: true, json: async () => null } },
      fetchShadowTimeBounds: async () => { calls.push('bounds'); return null },
      onBuildQueueSignal: () => { calls.push('queue'); return () => {} }, getSignalReplayMs: () => 0,
      EventSource: class { constructor(url) { calls.push(url) } close() {} },
      BroadcastChannel: class { constructor(name) { calls.push(name) } close() {} },
      setTimeout: () => 1, clearTimeout() {},
    }
    function Probe() {
      const workshopEffects = policy.useWorkshopEffects()
      for (const [file, hook, marker] of effects) {
        const out = {}
        runInNewContext(callback(file, hook, marker), { ...env, workshopEffects, exports: out })
        useEffect(() => {
          const cleanup = out.selected()
          return typeof cleanup === 'function' ? cleanup : undefined
        }, [workshopEffects])
      }
      return null
    }
    const out = {}
    let classroom = true
    runInNewContext(transpile(`exports.Boundary = ({ classroomRole }) => ${boundary.jsx}`), {
      exports: out, React, WorkshopEffectsContext: policy.WorkshopEffectsContext, Probe,
      isClassroomSurface: () => classroom,
    })
    for (const role of [null, 'student']) {
      await act(async () => root.render(React.createElement(out.Boundary, { classroomRole: role })))
      assert.deepEqual(calls, [], `${boundary.name}: ${role ?? 'pending'}`)
    }
    await act(async () => root.render(React.createElement(out.Boundary, { classroomRole: 'instructor' })))
    assert.ok(calls.some(url => url.includes('/api/projects/events/stream')), boundary.name)
    assert.ok(calls.some(url => url.includes('/api/playback/stream')), boundary.name)
    assert.ok(calls.includes('bounds'), boundary.name)
    await act(async () => root.render(null))
    calls.length = 0
    classroom = false
    await act(async () => root.render(React.createElement(out.Boundary, { classroomRole: null })))
    assert.ok(calls.some(url => url.includes('/api/projects/events/stream')), `${boundary.name}: ordinary editor`)
    await act(async () => root.render(null))
  }
})

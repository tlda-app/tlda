import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { registerHooks } from 'node:module'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { STRUCTURED_PAPER, BOUND_SPAN } from '../server/lib/outline/structured-paper.fixture.mjs'

// "Extract to outline" from a source-editor selection: a real CodeMirror view
// holding the structured paper's \input section, a selection over its prose
// and align, and the same extract action the highlight card uses, against the
// real outline routes. The outline it creates is bound to a model of exactly
// the selected bytes. Mounting the whole editor shape needs the real app; the
// shape's wiring to this path is checked from its source.
registerHooks({ load(url, context, next) {
  return url.endsWith('.css') ? { format: 'module', shortCircuit: true, source: '' } : next(url, context)
} })
after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })
for (const [k, v] of Object.entries({ GIT_AUTHOR_NAME: 'outline-test', GIT_AUTHOR_EMAIL: 'outline-test@example.invalid', GIT_COMMITTER_NAME: 'outline-test', GIT_COMMITTER_EMAIL: 'outline-test@example.invalid' })) process.env[k] ??= v

test('a selection in the source editor extracts exactly that passage to an outline shape', async (t) => {
  const { default: express } = await import('express')
  const { default: projectRoutes } = await import('../server/routes/projects.mjs')
  const { closeProjectStore, initProjectStore, sourceLifecycleStore, sourceDir } = await import('../server/lib/project-store.mjs')
  const root = mkdtempSync(join(tmpdir(), 'tlda-editor-extract-'))
  const app = express()
  app.use(express.json())
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  await initProjectStore(join(root, 'projects'))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const base = `http://127.0.0.1:${(server.address() as any).port}`
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  assert.equal((await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'paper', documentRoots: [{ path: 'main.tex', format: 'svg' }] }) })).status, 201)
  const git = await (await sourceLifecycleStore('paper')).gitRepository()
  await git.advanceHead('paper', await git.acceptRevision({ project: 'paper', files: Object.entries(STRUCTURED_PAPER).map(([path, content]) => ({ path, content })) }), null)
  for (const [path, content] of Object.entries(STRUCTURED_PAPER)) {
    mkdirSync(dirname(join(sourceDir('paper'), path)), { recursive: true })
    writeFileSync(join(sourceDir('paper'), path), content)
  }

  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="cm"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  Object.assign(dom.window, { __TLDA_CONFIG__: {
    name: 'test', database: { http: base, ws: 'ws://unused.test' }, store: { http: base, ws: 'ws://unused.test' },
    licenseKey: '', pages: 'store', basePath: '/',
  } })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, location: dom.window.location, Window: dom.window.Window, MutationObserver: dom.window.MutationObserver,
    Event: dom.window.Event, HTMLElement: dom.window.HTMLElement, Blob: dom.window.Blob,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window), localStorage: dom.window.localStorage,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
  t.after(() => dom.window.close())
  const { EditorState, EditorSelection } = await import('@codemirror/state')
  const { EditorView } = await import('@codemirror/view')
  const { selectionOutlineSpan, outlineSpanLines } = await import('../src/shapes/source-editor-extract-outline')
  const { extractToOutline } = await import('../src/highlighterSnap')

  const file = BOUND_SPAN.file
  const text = STRUCTURED_PAPER[file]
  const view = new EditorView({ parent: document.getElementById('cm')!, state: EditorState.create({ doc: text }) })
  assert.equal(selectionOutlineSpan(view.state, file), null, 'no selection, no action')
  const from = text.indexOf('We now bound')
  const to = text.indexOf('{eq:err}.') + '{eq:err}.'.length
  view.dispatch({ selection: EditorSelection.single(from, to) })
  assert.equal(selectionOutlineSpan(view.state, 'notes.md'), null, 'only TeX sources offer the action')
  const span = selectionOutlineSpan(view.state, file)!
  assert.deepEqual(span, { startLine: 3, startCol: 0, endLine: 10, endCol: BOUND_SPAN.endCol })

  const created: any[] = []
  const fakeEditor = { createShape: (s: any) => { created.push(s) } }
  const id = await extractToOutline(fakeEditor as any, 'paper', file, outlineSpanLines(span), { minX: 0, minY: 0, maxX: 100, maxY: 100 })
  assert.ok(id, 'an outline shape was created')
  assert.equal(created.length, 1)
  assert.equal(created[0].type, 'outline')
  assert.equal(created[0].props.doc, 'paper')
  const model = await (await fetch(`${base}/api/projects/paper/outline-model?slug=${created[0].props.slug}`)).json()
  assert.equal(model.file, file)
  assert.equal(model.regionStart, from, 'the outline starts exactly at the selection')
  assert.deepEqual(model.displays[0].rows.map((r: any) => r.label?.key ?? null), ['eq:err', 'eq:mid', null])

  view.destroy()

  // The editor shape offers this action for its own selection.
  const shapeSource = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
  for (const [what, needle] of [
    ['tracks the editor selection as an outline span', 'setOutlineSelection(selectionOutlineSpan(view.state, fileRef.current))'],
    ['extracts the selection through the card\'s action', 'extractToOutline(editor, doc.projectName, fileRef.current, outlineSpanLines(outlineSelection), bounds, status)'],
    ['shows an "Extract to outline" button', '>Extract to outline</button>'],
  ]) assert.ok(shapeSource.includes(needle), `the source editor shape ${what} (looked for ${JSON.stringify(needle)})`)
})

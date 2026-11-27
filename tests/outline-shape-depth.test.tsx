import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { registerHooks } from 'node:module'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The outline shape's chosen-depth controls, driven through the DOM against
// the real outline routes (real project store and Git revision store;
// submitFiles recorded with the same revision pin the real one checks).
// Pointer and layout behaviour on the canvas needs the real app; this checks
// what the panel shows and what reaches the source.
registerHooks({ load(url, context, next) {
  return url.endsWith('.css') ? { format: 'module', shortCircuit: true, source: '' } : next(url, context)
} })
// The tldraw import and the project store keep handles open; end once the test is done.
after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })
for (const [k, v] of Object.entries({ GIT_AUTHOR_NAME: 'outline-test', GIT_AUTHOR_EMAIL: 'outline-test@example.invalid', GIT_COMMITTER_NAME: 'outline-test', GIT_COMMITTER_EMAIL: 'outline-test@example.invalid' })) process.env[k] ??= v

const TEX = [
  '\\documentclass{article}',
  '\\usepackage{amsmath}',
  '\\begin{document}',
  'We now bound the error term. % keep this comment',
  'By convexity,',
  '\\begin{align}',
  '  f(x) &= \\frac{a=b}{2} \\label{eq:first} \\\\',
  '       &\\le g(x) % loose',
  '\\end{align}',
  'and the claim follows.',
  '\\end{document}',
  '',
].join('\n')

test('a person opens one right-hand side, previews, applies byte-exactly, and undoes; the label and the attachment point are shown', async (t) => {
  const { default: express } = await import('express')
  const { default: projectRoutes } = await import('../server/routes/projects.mjs')
  const { closeProjectStore, initProjectStore, sourceLifecycleStore, sourceDir } = await import('../server/lib/project-store.mjs')
  const root = mkdtempSync(join(tmpdir(), 'tlda-outline-shape-'))
  const app = express()
  app.use(express.json())
  app.locals.sourceRoomDaemon = {
    async submitFiles(project: string, payload: any) {
      const git = await (await sourceLifecycleStore(project)).gitRepository()
      const head = await git.head(project)
      if (payload.expectedRevision !== head) return { status: 409, body: { ok: false, error: `stale base: caller pinned ${payload.expectedRevision}, accepted head is ${head}` } }
      const next = await git.acceptRevision({ project, parent: head, files: payload.files.map((f: any) => ({ path: f.path, content: f.content })) })
      await git.advanceHead(project, next, head)
      return { status: 202, body: { ok: true, status: 'submitted', revision: next } }
    },
  }
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  await initProjectStore(join(root, 'projects'))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const base = `http://127.0.0.1:${(server.address() as any).port}`
  const realFetch = globalThis.fetch
  t.after(async () => {
    globalThis.fetch = realFetch
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  assert.equal((await realFetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'paper', mainFile: 'main.tex', format: 'svg' }) })).status, 201)
  const git = await (await sourceLifecycleStore('paper')).gitRepository()
  const first = await git.acceptRevision({ project: 'paper', files: [{ path: 'main.tex', content: TEX }] })
  await git.advanceHead('paper', first, null)
  mkdirSync(sourceDir('paper'), { recursive: true })
  writeFileSync(join(sourceDir('paper'), 'main.tex'), TEX)
  const accepted = async () => (await git.readRevisionFiles(await git.head('paper'), ['main.tex'])).get('main.tex').toString('utf8')
  // What "Extract to outline" asks for: the card's exact span.
  const extracted = await (await realFetch(`${base}/api/projects/paper/outline?startLine=4&startCol=0&endLine=10&endCol=22&file=main.tex`)).json()
  assert.ok(extracted.slug, JSON.stringify(extracted))

  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  Object.assign(dom.window, { __TLDA_CONFIG__: {
    name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'store', basePath: '/',
  } })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, location: dom.window.location,
    Event: dom.window.Event, Blob: dom.window.Blob, MutationObserver: dom.window.MutationObserver,
    localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: clearTimeout, IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
  // The component fetches same-origin /api paths; send them to the test server.
  globalThis.fetch = ((input: any, init?: any) => realFetch(String(input).startsWith('/') ? `${base}${input}` : input, init)) as typeof fetch
  t.after(() => dom.window.close())

  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { OutlineComponent } = await import('../src/shapes/OutlineShape')
  const rootEl = createRoot(document.getElementById('root')!)
  t.after(async () => { await act(async () => rootEl.unmount()) })
  const settle = async (pred: () => boolean, what: string) => {
    for (let i = 0; i < 200 && !pred(); i++) await act(async () => { await new Promise(r => setTimeout(r, 25)) })
    assert.ok(pred(), `timed out waiting for ${what}; panel text: ${document.body.textContent}`)
  }
  const press = async (el: Element) => act(async () => { el.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true })) })

  await act(async () => rootEl.render(createElement('div', { style: { width: 460, height: 520 } },
    createElement(OutlineComponent, { shape: { id: 'shape:o', type: 'outline', props: { doc: 'paper', slug: extracted.slug, w: 460, h: 520 } } }))))
  await settle(() => document.querySelectorAll('.ol-eq-row').length === 2, 'the display\'s two rows')

  const labels = [...document.querySelectorAll('.ol-label')].map(el => el.textContent)
  assert.deepEqual(labels, ['\\label{eq:first}', '＋label'], 'row 1 shows its label; row 2 shows where a label can attach')

  await press(document.querySelectorAll('.ol-open-rhs')[1])
  const textarea = () => document.querySelector('.ol-opened-text') as HTMLTextAreaElement
  assert.equal(textarea().value, 'g(x)', 'only the right-hand side is opened')
  assert.match(document.querySelector('.ol-opened')!.textContent!, /right-hand side of row 2/)
  assert.match(document.querySelector('.ol-opened-label')!.textContent!, /no label/)

  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(textarea(), 'g(x) + \\varepsilon')
    textarea().dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  await press(document.querySelector('.ol-preview')!)
  await settle(() => Boolean(document.querySelector('.ol-opened-diff')), 'the preview')
  assert.match(document.querySelector('.ol-opened-diff')!.textContent!, /− g\(x\)\+ g\(x\) \+ \\varepsilon/)
  assert.equal(await accepted(), TEX, 'preview writes nothing')

  await press(document.querySelector('.ol-apply')!)
  await settle(() => Boolean(document.querySelector('.ol-opened-applied')), 'the apply')
  const after = await accepted()
  const at = TEX.indexOf('g(x) % loose')
  assert.equal(after, TEX.slice(0, at) + 'g(x) + \\varepsilon' + TEX.slice(at + 'g(x)'.length), 'only the opened bytes changed')

  await press(document.querySelector('.ol-undo')!)
  await settle(() => /undone/.test(document.querySelector('.ol-opened-applied')?.textContent || ''), 'the undo')
  assert.equal(await accepted(), TEX, 'undo restores the exact original bytes')
})

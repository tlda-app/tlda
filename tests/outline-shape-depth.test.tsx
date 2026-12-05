import assert from 'node:assert/strict'
import test, { after, type TestContext } from 'node:test'
import { registerHooks } from 'node:module'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { STRUCTURED_PAPER, BOUND_SPAN } from '../server/lib/outline/structured-paper.fixture.mjs'
import { CHOSEN_DEPTH_PAPER, PASSAGE_SPAN, CHAIN } from '../server/lib/outline/chosen-depth-paper.fixture.mjs'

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

type Scenario = {
  files: Record<string, string>; span: { file: string; startLine: number; startCol: number; endLine: number; endCol: number }
  labels: string[]; row: number; original: string; edited: string
}

async function mount(t: TestContext, files: Record<string, string>, sp: Scenario['span']) {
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
      // The real room submits its whole working tree; files the request does not name are carried over.
      const carried = new Map(await git.readRevisionFiles(head, (await git.readManifest(head)).map((e: any) => e.path)))
      for (const f of payload.files) carried.set(f.path, Buffer.from(f.content))
      const next = await git.acceptRevision({ project, parent: head, files: [...carried].map(([path, content]) => ({ path, content })) })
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
  assert.equal((await realFetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'paper', documentRoots: [{ path: 'main.tex', format: 'svg' }] }) })).status, 201)
  const git = await (await sourceLifecycleStore('paper')).gitRepository()
  const first = await git.acceptRevision({ project: 'paper', files: Object.entries(files).map(([path, content]) => ({ path, content })) })
  await git.advanceHead('paper', first, null)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(sourceDir('paper'), path)), { recursive: true })
    writeFileSync(join(sourceDir('paper'), path), content)
  }
  const accepted = async (path = sp.file) => (await git.readRevisionFiles(await git.head('paper'), [path])).get(path)?.toString('utf8')
  // What "Extract to outline" asks for: the card's exact span.
  const extracted = await (await realFetch(`${base}/api/projects/paper/outline?startLine=${sp.startLine}&startCol=${sp.startCol}&endLine=${sp.endLine}&endCol=${sp.endCol}&file=${encodeURIComponent(sp.file)}`)).json()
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
  const textarea = () => document.querySelector('.ol-opened-text') as HTMLTextAreaElement
  const type = async (value: string) => act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(textarea(), value)
    textarea().dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  return { accepted, settle, press, textarea, type, first }
}

async function runScenario(t: TestContext, sc: Scenario) {
  const sp = sc.span
  const { accepted, settle, press, textarea, type } = await mount(t, sc.files, sp)
  await settle(() => document.querySelectorAll('.ol-eq-row').length === sc.labels.length, `the display's ${sc.labels.length} rows`)

  const labels = [...document.querySelectorAll('.ol-label')].map(el => el.textContent)
  assert.deepEqual(labels, sc.labels, 'each row shows its label, or where a label can attach')

  await press(document.querySelectorAll('.ol-open-rhs')[sc.row])
  assert.equal(textarea().value, sc.original, 'only the right-hand side is opened')
  assert.match(document.querySelector('.ol-opened')!.textContent!, new RegExp(`right-hand side of row ${sc.row + 1}`))
  assert.equal(document.querySelector('.ol-opened-label')!.textContent!, sc.labels[sc.row].startsWith('\\label') ? sc.labels[sc.row] : 'no label — a label can attach after this row')

  await type(sc.edited)
  await press(document.querySelector('.ol-preview')!)
  await settle(() => Boolean(document.querySelector('.ol-opened-diff')), 'the preview')
  assert.ok(document.querySelector('.ol-opened-diff')!.textContent!.startsWith(`− ${sc.original}+ ${sc.edited}`))
  for (const [path, content] of Object.entries(sc.files)) assert.equal(await accepted(path), content, `preview writes nothing (${path})`)

  await press(document.querySelector('.ol-apply')!)
  await settle(() => Boolean(document.querySelector('.ol-opened-applied')), 'the apply')
  const src = sc.files[sp.file]
  const at = src.indexOf(sc.original, src.indexOf('\\begin{align}'))
  assert.equal(await accepted(), src.slice(0, at) + sc.edited + src.slice(at + sc.original.length), 'only the opened bytes changed')
  for (const [path, content] of Object.entries(sc.files)) if (path !== sp.file) assert.equal(await accepted(path), content, `${path} is untouched`)

  await press(document.querySelector('.ol-undo')!)
  await settle(() => /undone/.test(document.querySelector('.ol-opened-applied')?.textContent || ''), 'the undo')
  for (const [path, content] of Object.entries(sc.files)) assert.equal(await accepted(path), content, `undo restores ${path} exactly`)
}

test('a person opens one right-hand side, previews, applies byte-exactly, and undoes; the label and the attachment point are shown', async (t) => {
  await runScenario(t, {
    files: { 'main.tex': TEX }, span: { file: 'main.tex', startLine: 4, startCol: 0, endLine: 10, endCol: 22 },
    labels: ['\\label{eq:first}', '＋label'], row: 1, original: 'g(x)', edited: 'g(x) + \\varepsilon',
  })
})

test('a structured paper: the opened right-hand side sits in an \\input section; the main file and the other section stay byte-identical', async (t) => {
  await runScenario(t, {
    files: STRUCTURED_PAPER, span: BOUND_SPAN,
    labels: ['\\label{eq:err}', '\\label{eq:mid}', '＋label'], row: 1, original: "\\tfrac{1}{2}\\, y\\, f'(y)", edited: "y\\, f'(y)",
  })
})

test('the depth view: the chain shows A = ⋯ = E, expands to its links and one link\'s terms; opening one term applies only it and undoes; the label stays', async (t) => {
  const { accepted, settle, press, textarea, type } = await mount(t, CHOSEN_DEPTH_PAPER, PASSAGE_SPAN)
  const src = CHOSEN_DEPTH_PAPER['main.tex']
  await settle(() => document.querySelectorAll('.ol-eq-row').length === 1, 'the outline view')
  // Control: until the reader chooses the depth view, the outline view is what it was.
  assert.equal(document.querySelector('.ol-depth'), null, 'the depth view is opt-in')
  assert.ok(document.querySelector('.ol-tab.active')!.textContent === 'outline')

  await press(document.querySelector('.ol-tab-depth')!)
  await settle(() => Boolean(document.querySelector('.ol-depth-glance')), 'the depth view')
  assert.deepEqual([...document.querySelectorAll('.ol-depth-paragraph')].length, 2, 'two paragraphs, collapsed')
  assert.equal(document.querySelector('.ol-depth-glance')!.textContent, `${CHAIN[0]} = ⋯ = ${CHAIN[4]}`, 'the chain at a glance')
  assert.equal(document.querySelector('.ol-depth-row .ol-label')!.textContent, '\\label{eq:bias}')

  await press(document.querySelector('.ol-depth-row .ol-depth-caret')!)
  await settle(() => document.querySelectorAll('.ol-depth-link').length === 5, 'the five links')
  await press(document.querySelectorAll('.ol-depth-link .ol-depth-caret')[2])
  await settle(() => document.querySelectorAll('.ol-depth-summand').length === 3, 'link 3\'s three terms')

  const term = "\\tfrac{h^2}{2} f''(x)\\int u^2K(u)\\,du"
  await press(document.querySelectorAll('.ol-open-summand')[1])
  assert.equal(textarea().value, term, 'only that term is opened')
  assert.match(document.querySelector('.ol-opened')!.textContent!, /term 2 of link 3/)
  await type("\\tfrac{h^2}{2}\\mu_2(K) f''(x)")
  await press(document.querySelector('.ol-preview')!)
  await settle(() => Boolean(document.querySelector('.ol-opened-diff')), 'the preview')
  assert.equal(await accepted(), src, 'preview writes nothing')
  await press(document.querySelector('.ol-apply')!)
  await settle(() => Boolean(document.querySelector('.ol-opened-applied')), 'the apply')
  const at = src.indexOf(term)
  assert.equal(await accepted(), src.slice(0, at) + "\\tfrac{h^2}{2}\\mu_2(K) f''(x)" + src.slice(at + term.length), 'only the term changed; the label, relations and full stop did not')
  await press(document.querySelector('.ol-undo')!)
  await settle(() => /undone/.test(document.querySelector('.ol-opened-applied')?.textContent || ''), 'the undo')
  assert.equal(await accepted(), src, 'undo restores the exact bytes')
})

test('the depth view: a paragraph expands to sentences and a sentence to clauses; opening one sentence applies only it', async (t) => {
  const { accepted, settle, press, textarea, type } = await mount(t, CHOSEN_DEPTH_PAPER, PASSAGE_SPAN)
  const src = CHOSEN_DEPTH_PAPER['main.tex']
  await settle(() => document.querySelectorAll('.ol-eq-row').length === 1, 'the outline view')
  await press(document.querySelector('.ol-tab-depth')!)
  await settle(() => document.querySelectorAll('.ol-depth-paragraph').length === 2, 'the paragraphs')
  await press(document.querySelector('.ol-depth-paragraph .ol-depth-caret')!)
  await settle(() => document.querySelectorAll('.ol-depth-sentence').length === 2, 'paragraph 1\'s two sentences')
  await press(document.querySelectorAll('.ol-depth-sentence .ol-depth-caret')[1])
  await settle(() => document.querySelectorAll('.ol-depth-clause').length > 1, 'sentence 2\'s clauses')

  const sentence = 'We bound the bias of the local estimator before turning to its variance.'
  await press(document.querySelectorAll('.ol-open-sentence')[0])
  assert.equal(textarea().value, sentence)
  await type('We bound the bias first.')
  await press(document.querySelector('.ol-preview')!)
  await settle(() => Boolean(document.querySelector('.ol-opened-diff')), 'the preview')
  await press(document.querySelector('.ol-apply')!)
  await settle(() => Boolean(document.querySelector('.ol-opened-applied')), 'the apply')
  assert.equal(await accepted(), src.replace(sentence, 'We bound the bias first.'))
  await press(document.querySelector('.ol-undo')!)
  await settle(() => /undone/.test(document.querySelector('.ol-opened-applied')?.textContent || ''), 'the undo')
  assert.equal(await accepted(), src)
})

test('a person inserts a label at an unlabelled row through ＋label: preview, apply only that insertion, undo; a used key is refused', async (t) => {
  const { accepted, settle, press, textarea, type } = await mount(t, { 'main.tex': TEX }, { file: 'main.tex', startLine: 4, startCol: 0, endLine: 10, endCol: 22 })
  await settle(() => document.querySelectorAll('.ol-eq-row').length === 2, 'the display\'s two rows')
  assert.equal(document.querySelectorAll('.ol-add-label').length, 1, 'only the unlabelled row offers ＋label')

  await press(document.querySelector('.ol-add-label')!)
  assert.equal(textarea().value, '\\label{}', 'the opened text is a label to fill in')
  assert.match(document.querySelector('.ol-opened')!.textContent!, /new label for row 2/)

  await type('\\label{eq:first}')
  await press(document.querySelector('.ol-preview')!)
  await settle(() => Boolean(document.querySelector('.ol-opened-error')), 'the refusal')
  assert.match(document.querySelector('.ol-opened-error')!.textContent!, /eq:first\} is already used at main\.tex:7/)
  assert.equal(await accepted(), TEX, 'a refused key writes nothing')

  await type('\\label{eq:second}')
  await press(document.querySelector('.ol-preview')!)
  await settle(() => Boolean(document.querySelector('.ol-opened-diff')), 'the preview')
  assert.equal(await accepted(), TEX, 'preview writes nothing')
  await press(document.querySelector('.ol-apply')!)
  await settle(() => Boolean(document.querySelector('.ol-opened-applied')), 'the apply')
  assert.equal(await accepted(), TEX.replace('&\\le g(x) % loose', '&\\le g(x)\\label{eq:second} % loose'), 'only the label was inserted')
  await press(document.querySelector('.ol-undo')!)
  await settle(() => /undone/.test(document.querySelector('.ol-opened-applied')?.textContent || ''), 'the undo')
  assert.equal(await accepted(), TEX, 'undo restores the exact bytes')
})

// After an apply, the next edit in the same outline is pinned to the head the
// apply wrote and opens offsets that are true there. The outline used to keep
// the revision it was opened at, so every edit after the first, even after an
// undo, was refused as a stale base.
async function openTerm(press: (el: Element) => Promise<void>, settle: (pred: () => boolean, what: string) => Promise<void>) {
  if (!document.querySelector('.ol-depth-glance')) {
    await press(document.querySelector('.ol-tab-depth')!)
    await settle(() => Boolean(document.querySelector('.ol-depth-glance')), 'the depth view')
  }
  if (document.querySelectorAll('.ol-depth-link').length !== 5) {
    await press(document.querySelector('.ol-depth-row .ol-depth-caret')!)
    await settle(() => document.querySelectorAll('.ol-depth-link').length === 5, 'the five links')
  }
  if (document.querySelectorAll('.ol-depth-summand').length !== 3) {
    await press(document.querySelectorAll('.ol-depth-link .ol-depth-caret')[2])
    await settle(() => document.querySelectorAll('.ol-depth-summand').length === 3, 'link 3\'s three terms')
  }
  await press(document.querySelectorAll('.ol-open-summand')[1])
}

async function applyOpened(press: (el: Element) => Promise<void>, settle: (pred: () => boolean, what: string) => Promise<void>) {
  await press(document.querySelector('.ol-preview')!)
  await settle(() => Boolean(document.querySelector('.ol-opened-diff') || document.querySelector('.ol-opened-error')), 'the preview')
  assert.equal(document.querySelector('.ol-opened-error')?.textContent ?? null, null, 'the preview is answered')
  await press(document.querySelector('.ol-apply')!)
  await settle(() => Boolean(document.querySelector('.ol-opened-applied') || document.querySelector('.ol-opened-error')), 'the apply')
  assert.equal(document.querySelector('.ol-opened-error')?.textContent ?? null, null, 'the apply is accepted')
  // What the person sees until the model re-derived at the new head arrives:
  // the outline says it is being read again, and nothing in it opens.
  await settle(() => !document.querySelector('.ol-refreshing'), 'the outline read at the revision just written')
}

const closeOpened = (press: (el: Element) => Promise<void>) => press(document.querySelector('.ol-opened [title="Close"]')!)

test('the same outline takes a second edit after apply and undo: apply → undo → apply is accepted', async (t) => {
  const { accepted, settle, press, textarea, type } = await mount(t, CHOSEN_DEPTH_PAPER, PASSAGE_SPAN)
  const src = CHOSEN_DEPTH_PAPER['main.tex']
  const term = "\\tfrac{h^2}{2} f''(x)\\int u^2K(u)\\,du"
  const edited = "\\tfrac{h^2}{2}\\mu_2(K) f''(x)"
  await settle(() => document.querySelectorAll('.ol-eq-row').length === 1, 'the outline view')

  await openTerm(press, settle)
  await type(edited)
  await applyOpened(press, settle)
  await press(document.querySelector('.ol-undo')!)
  await settle(() => /undone/.test(document.querySelector('.ol-opened-applied')?.textContent || ''), 'the undo')
  assert.equal(await accepted(), src)
  await closeOpened(press)

  await openTerm(press, settle)
  assert.equal(textarea().value, term, 'the reopened term is read at the new head')
  await type(edited)
  await applyOpened(press, settle)
  const at = src.indexOf(term)
  assert.equal(await accepted(), src.slice(0, at) + edited + src.slice(at + term.length))
})

test('the same outline takes the next edit after an apply: a sentence, then a term past it, both accepted and both kept', async (t) => {
  const { accepted, settle, press, textarea, type } = await mount(t, CHOSEN_DEPTH_PAPER, PASSAGE_SPAN)
  // A loaded server: every outline reload after the first takes a while to
  // arrive. A term opened before the reload pinned the revision before the
  // sentence's apply, and its preview was refused with "reopen the span".
  const served = globalThis.fetch
  let modelReads = 0
  globalThis.fetch = (async (input: any, init?: any) => {
    if (String(input).includes('/outline-model?') && ++modelReads > 1) await new Promise(r => setTimeout(r, 400))
    return served(input, init)
  }) as typeof fetch
  const src = CHOSEN_DEPTH_PAPER['main.tex']
  const term = "\\tfrac{h^2}{2} f''(x)\\int u^2K(u)\\,du"
  const edited = "\\tfrac{h^2}{2}\\mu_2(K) f''(x)"
  const sentence = 'We bound the bias of the local estimator before turning to its variance.'
  await settle(() => document.querySelectorAll('.ol-eq-row').length === 1, 'the outline view')
  await press(document.querySelector('.ol-tab-depth')!)
  await settle(() => document.querySelectorAll('.ol-depth-paragraph').length === 2, 'the paragraphs')
  await press(document.querySelector('.ol-depth-paragraph .ol-depth-caret')!)
  await settle(() => document.querySelectorAll('.ol-depth-sentence').length === 2, 'paragraph 1\'s two sentences')
  await press(document.querySelectorAll('.ol-open-sentence')[0])
  assert.equal(textarea().value, sentence)
  // Shorter than the sentence it replaces: everything after it moves.
  await type('We bound the bias first.')
  await applyOpened(press, settle)
  await closeOpened(press)

  await openTerm(press, settle)
  assert.equal(textarea().value, term, 'the term is read at offsets true at the new head, past the shortened sentence')
  await type(edited)
  await applyOpened(press, settle)
  assert.equal(await accepted(), src.replace(sentence, 'We bound the bias first.').replace(term, edited))
})

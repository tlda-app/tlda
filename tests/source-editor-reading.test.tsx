import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'

registerHooks({ load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
  if (url.endsWith('/src/SlidePicture.tsx')) return { format: 'module', shortCircuit: true,
    source: `import {createElement} from 'react'; export const SlidePicture = ({slideId,onClick}) => createElement('button', {'data-picture':slideId,onClick},slideId)` }
  return next(url, context)
} })
const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true, url: 'https://example.test/' })
Object.assign(dom.window, { __TLDA_CONFIG__: {
  name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' },
  store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'store', basePath: '/',
} })
// JSDOM does not lay out text; these checks cover the actual fold/decorations
// and source transactions, while browser acceptance covers geometry.
dom.window.Range.prototype.getClientRects = () => [] as unknown as DOMRectList
dom.window.Range.prototype.getBoundingClientRect = () => new dom.window.DOMRect()
Object.assign(globalThis, { window: dom.window, DOMParser: dom.window.DOMParser, location: dom.window.location, localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage, Window: dom.window.Window, document: dom.window.document, MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })
const {EditorState, EditorSelection, Compartment} = await import('@codemirror/state')
const {EditorView} = await import('@codemirror/view')
const {deleteCharBackward, history, undo, redo} = await import('@codemirror/commands')
const {markdown} = await import('@codemirror/lang-markdown')
const {codeFolding, foldedRanges, foldEffect, unfoldEffect} = await import('@codemirror/language')
const {outlineReading} = await import('../src/shapes/source-editor-reading')
const {chooseTrackFocus} = await import('../src/shapes/source-editor-tracks')
const {quartoLockExtension} = await import('../src/shapes/source-editor-lock')
const {foldToDepth, quartoCodeFolding, structuralFolds} = await import('../src/shapes/source-editor-fold')


const options = (more: Partial<Parameters<typeof outlineReading>[0]> = {}) =>
  ({ project: '', file: 'deck.qmd', pictures: false, macros: {}, jump: () => {}, ...more })
const open = (doc: string, extensions: unknown[] = []) => new EditorView({ parent: document.body,
  state: EditorState.create({ doc, extensions: [markdown(), history(), codeFolding(), ...(extensions as never[]), outlineReading(options())] }) })
const lineEl = (view: InstanceType<typeof EditorView>, text: string) =>
  [...view.contentDOM.querySelectorAll('.cm-line')].find(el => el.textContent?.replace('▾', '-').replace('▸', '-').includes(text)) as HTMLElement | undefined

const deck = ['---', 'title: Deck', '---', '', '# Section', '', '## Slide {#first}', '', '- Main beat', '  - Child beat',
  '', '```{r}', '#| label: plot', '# a comment, not a heading', 'plot(1)', '```', '', '::: {.notes}', 'Speaker note', ':::',
  '', '## Second', '', 'Text with $x$ and **bold**.'].join('\n')

test('Outline is the file: headings styled, markers dimmed, attrs tucked into tooltips, math rendered', () => {
  const view = open(deck)
  try {
    const text = view.contentDOM.textContent || ''
    for (const part of ['title: Deck', '# Section', '## Slide', 'Speaker note'])
      assert.ok(text.includes(part), `${part} is shown`)
    assert.ok(!text.includes('{#first}'), 'heading attribute block is hidden from outline text')
    assert.equal(lineEl(view, '## Slide')!.title, '{#first}', 'heading attribute stays inspectable on hover')
    assert.ok(view.contentDOM.querySelector('.cm-outline-math-inline .katex'), 'inline math renders with KaTeX')
    assert.ok(lineEl(view, '# Section')!.classList.contains('cm-outline-h1'))
    assert.ok(lineEl(view, '## Second')!.classList.contains('cm-outline-h2'))
    assert.equal(lineEl(view, '## Slide')!.querySelector('.cm-outline-marker')?.textContent, '## ')
    // R chunk without a built figure collapses to a chip and refolds in one click; when expanded, # comments are not headings
    const rChip = [...view.contentDOM.querySelectorAll('.cm-outline-collapsed-block button')].find(b => b.textContent?.startsWith('R · plot'))!
    assert.ok(rChip, 'code-only R chunk collapses to a labeled chip')
    rChip.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.ok(!lineEl(view, '# a comment')!.classList.contains('cm-outline-heading'), 'a comment in a chunk is not a heading')
    const hideR = [...view.contentDOM.querySelectorAll('.cm-outline-fence-badge--raw')].find(b => b.textContent === 'hide R')!
    assert.ok(hideR, 'expanded R chunk carries a one-click refold toggle')
    hideR.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.doesNotMatch(view.contentDOM.textContent || '', /plot\(1\)/, 'one-click hide R refolds the chunk')
    assert.ok(!lineEl(view, 'title: Deck')!.classList.contains('cm-outline-heading'))
    assert.equal(view.state.doc.toString(), deck)
  } finally { view.destroy() }
})

test('indentation is display only: # at the left, ## one step in, a slide body one further, plus the file\'s own spaces', () => {
  const view = open(deck)
  try {
    const pad = (text: string) => lineEl(view, text)!.style.paddingLeft
    assert.equal(pad('# Section'), '0em')
    assert.equal(pad('## Slide'), '1.5em')
    assert.equal(pad('Main beat'), '3em')
    assert.equal(pad('Child beat'), '3em')
    assert.ok(lineEl(view, 'Child beat')!.textContent!.startsWith('  '), 'the file\'s own leading spaces stay')
    assert.equal(view.state.doc.toString(), deck, 'the source has no indentation added')
  } finally { view.destroy() }
})

test('the caret moving through every row changes nothing on screen', () => {
  const view = open(deck)
  try {
    const before = view.contentDOM.innerHTML
    for (let n = 1; n <= view.state.doc.lines; n++) {
      view.dispatch({ selection: { anchor: view.state.doc.line(n).from } })
      view.dispatch({ selection: { anchor: view.state.doc.line(n).to } })
      assert.equal(view.contentDOM.innerHTML, before, `caret on line ${n}`)
    }
    view.dispatch({ selection: EditorSelection.range(0, view.state.doc.length) })
    assert.equal(view.contentDOM.innerHTML, before, 'a selection over everything')
  } finally { view.destroy() }
})

test('typing a heading styles it on the same keystroke, and undo restores the file', () => {
  const view = open('# Section\n\nplain\n')
  try {
    const at = view.state.doc.line(3).from
    view.dispatch({ changes: { from: at, insert: '#' }, userEvent: 'input.type' })
    view.dispatch({ changes: { from: at + 1, insert: '# ' }, userEvent: 'input.type' })
    const line = lineEl(view, '## plain')!
    assert.ok(line.classList.contains('cm-outline-h2'), 'styled in the transaction that made it a heading')
    assert.equal(line.style.paddingLeft, '1.5em')
    undo(view)
    assert.equal(view.state.doc.toString(), '# Section\n\nplain\n')
    assert.ok(!lineEl(view, 'plain')!.classList.contains('cm-outline-heading'))
  } finally { view.destroy() }
})

test('a bullet with children is its own fold arrow; the dash stays in the text', () => {
  const view = open(deck)
  try {
    const arrow = lineEl(view, 'Main beat')!.querySelector('.cm-outline-bullet-arrow')!
    assert.equal(arrow.textContent, '▾')
    assert.equal(lineEl(view, 'Child beat')!.querySelector('.cm-outline-bullet-arrow'), null, 'a leaf bullet stays a dash')
    arrow.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.doesNotMatch(view.contentDOM.textContent || '', /Child beat/)
    assert.equal(lineEl(view, 'Main beat')!.querySelector('.cm-outline-bullet-arrow')!.textContent, '▸')
    lineEl(view, 'Main beat')!.querySelector('.cm-outline-bullet-arrow')!.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.match(view.contentDOM.textContent || '', /Child beat/)
    assert.equal(view.state.doc.toString(), deck)
  } finally { view.destroy() }
})

test('a Markdown image is shown after the line that names it, through the source route; its text stays', () => {
  const source = '# S\n\n## Slide\n\n![A plot](figs/plot.png)\n'
  const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: source,
    extensions: [markdown(), outlineReading(options({ project: 'p', file: 'decks/deck.md' }))] }) })
  try {
    const img = view.contentDOM.querySelector('.cm-outline-image img') as HTMLImageElement
    assert.equal(img?.getAttribute('src'), 'https://example.test/api/projects/p/source/decks%2Ffigs%2Fplot.png')
    assert.ok(view.contentDOM.textContent?.includes('![A plot](figs/plot.png)'))
    const before = view.contentDOM.innerHTML
    view.dispatch({ selection: { anchor: view.state.doc.line(5).from + 3 } })
    assert.equal(view.contentDOM.innerHTML, before)
  } finally { view.destroy() }
})

test('an R chunk with a built figure shows the figure over its folded code; the toggle flips to the code and back', async () => {
  const source = '# S\n\n## Slide\n\n```{r}\n#| label: lhs-lines\nplot(1)\n```\n\n```{r}\nx <- 1\n```\n'
  const built = '<div class="cell" data-source-line="5" data-source-end-line="8"><img data-src="deck_files/figure-revealjs/lhs-lines-1.svg"></div>'
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: string) => ({ ok: true, text: async () => String(url).includes('/source/') ? source : built })) as typeof fetch
  const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: source,
    extensions: [markdown(), codeFolding(), quartoCodeFolding(), outlineReading(options({ project: 'p' }))] }) })
  try {
    for (let i = 0; i < 20 && !view.contentDOM.querySelector('.cm-outline-image'); i++) await new Promise(r => setTimeout(r, 10))
    const { foldRChunks } = await import('../src/shapes/source-editor-quarto')
    foldRChunks(view)
    const figure = view.contentDOM.querySelector('.cm-outline-image') as HTMLElement
    assert.ok(figure, 'the built figure is shown')
    assert.equal(view.contentDOM.querySelectorAll('.cm-outline-image').length, 1, 'a chunk with no figure shows no image')
    assert.equal(figure.title, 'lhs-lines', 'the label is a tooltip only')
    assert.doesNotMatch((view.contentDOM.textContent || '').replace('#| label: lhs-lines', ''), /lhs-lines/, 'and never a line of its own')
    assert.doesNotMatch(view.contentDOM.textContent || '', /```\{r\}/, 'no dangling ```{r} fence left under the figure card')
    assert.match(figure.querySelector('img')!.getAttribute('src')!, /\/docs\/p\/deck_files\/figure-revealjs\/lhs-lines-1\.svg$/)
    assert.doesNotMatch(view.contentDOM.textContent || '', /plot\(1\)/, 'its code is folded beneath it')
    figure.querySelector('button')!.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.equal(view.contentDOM.querySelector('.cm-outline-image'), null)
    assert.match(view.contentDOM.textContent || '', /plot\(1\)/, 'the toggle shows the code')
    const back = [...view.contentDOM.querySelectorAll('.cm-outline-image-toggle')].find(b => b.textContent === 'figure')!
    back.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.ok(view.contentDOM.querySelector('.cm-outline-image'))
    assert.doesNotMatch(view.contentDOM.textContent || '', /plot\(1\)/)
    assert.equal(view.state.doc.toString(), source)
  } finally { view.destroy(); globalThis.fetch = realFetch }
})

test('an edit on a formatted locked heading lands; a lock never refuses a keystroke', () => {
  const source = '# Section\n\n## Protected {#a .locked}\n\n- Do not alter\n'
  const notices: string[] = []
  const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: source,
    extensions: [markdown(), quartoLockExtension({ onLockedRefusal: message => notices.push(message) }), outlineReading(options())] }) })
  try {
    const line = view.state.doc.line(3)
    view.dispatch({ changes: { from: line.to, insert: ' changed' }, userEvent: 'input.type' })
    assert.equal(view.state.doc.line(3).text, line.text + ' changed')
    assert.deepEqual(notices, [])
  } finally { view.destroy() }
})

test('Pictures shows a slide\'s picture after its heading and releases it when the aids are switched off', async () => {
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act } = React
  const presentation = new Compartment(), jumps: number[] = []
  let view: InstanceType<typeof EditorView>
  await act(async () => {
    view = new EditorView({ parent: document.body, state: EditorState.create({ doc: '# Section\n\n## First {#first}\n\n- Text\n',
      extensions: [markdown(), codeFolding(), presentation.of(outlineReading(options({ pictures: true, jump: line => jumps.push(line) })))] }) })
  })
  try {
    const picture = view!.dom.querySelector('[data-picture="first"]')
    assert.ok(picture)
    picture.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    assert.deepEqual(jumps, [3])
    await act(async () => view!.dispatch({ effects: presentation.reconfigure([]) }))
    assert.equal(view!.dom.querySelector('.cm-outline-reading-picture'), null)
    assert.equal(view!.dom.querySelector('.cm-outline-heading'), null, 'Raw is the same editor without the aids')
    assert.equal(view!.state.doc.line(3).text, '## First {#first}')
  } finally { await act(async () => view!.destroy()) }
})

test('Depth folds the same text to a level and its unfold controls still open it', () => {
  const presentation = new Compartment()
  const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: deck,
    extensions: [presentation.of(outlineReading(options())), markdown(), quartoCodeFolding(), structuralFolds] }) })
  try {
    assert.ok(foldToDepth(view, 2, { separateNotes: true, showNotes: false }))
    assert.doesNotMatch(view.contentDOM.textContent || '', /Main beat/)
    const slideEnd = deck.indexOf('## Slide {#first}') + '## Slide {#first}'.length
    const control = [...view.contentDOM.querySelectorAll('.cm-foldPlaceholder')].find(el => view.posAtDOM(el) === slideEnd)
    assert.ok(control, 'the slide body keeps its unfold control')
    control.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    assert.match(view.contentDOM.textContent || '', /Main beat/)
    assert.equal(view.state.doc.toString(), deck)
  } finally { view.destroy() }
})

test('a blockquote stays the file\'s own lines, each styled as a quote', () => {
  const source = '## Cornfield\n\n> First line of the quote,\n> second line,\n> third.\n\nAfter.\n'
  const view = open(source)
  try {
    const quoted = [...view.contentDOM.querySelectorAll('.cm-line.cm-outline-quote')].map(el => el.textContent)
    assert.deepEqual(quoted, ['> First line of the quote,', '> second line,', '> third.'])
    assert.equal(view.state.doc.toString(), source)
  } finally { view.destroy() }
})

test('display math renders with KaTeX, toggles to raw TeX where + or - lines are not bullets, and keeps source intact', () => {
  const source = '## Slide\n\n$$\n  a\n  + b\n  - c\n$$\n\n- real\n  - child\n'
  const view = open(source)
  try {
    assert.equal(view.contentDOM.querySelectorAll('.cm-outline-bullet-arrow').length, 1, 'only the real bullet with a child')
    const mathBlock = view.contentDOM.querySelector('.cm-outline-math-block') as HTMLElement
    assert.ok(mathBlock?.querySelector('.katex'), 'display math renders with KaTeX')
    // Click tex toggle to reveal raw TeX lines
    mathBlock.querySelector('.cm-outline-math-toggle')!.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.equal(view.contentDOM.querySelector('.cm-outline-math-block'), null)
    assert.equal(view.contentDOM.querySelectorAll('.cm-outline-bullet-arrow').length, 1, 'raw + or - lines inside $$ are still not bullets')
    assert.ok(lineEl(view, '+ b')!.textContent!.includes('+ b'))
    // Click math button to render again
    const back = [...view.contentDOM.querySelectorAll('.cm-outline-fence-badge--raw')].find(b => b.textContent === 'math')!
    back.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.ok(view.contentDOM.querySelector('.cm-outline-math-block .katex'))
    assert.equal(view.state.doc.toString(), source)
  } finally { view.destroy() }
})

test('an r-stack is one row: a thumbnail per fragment step in fragment order, one code toggle, and its text intact', async () => {
  const source = ['## Cornfield', '', '::: {.r-stack}', '::: {.fragment .answer data-fragment-index="2"}', '```{r}', '#| label: second', 'plot(2)', '```', ':::',
    '::: {.fragment fragment-index="1"}', '```{r}', '#| label: first', 'plot(1)', '```', ':::', ':::', '', 'After the stack.', ''].join('\n')
  const built = '<div class="cell" data-source-line="5"><img data-src="d_files/second.svg"></div><div class="cell" data-source-line="11"><img data-src="d_files/first.svg"></div>'
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: string) => ({ ok: true, text: async () => String(url).includes('/source/') ? source : built })) as typeof fetch
  const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: source,
    extensions: [markdown(), history(), codeFolding(), quartoCodeFolding(), outlineReading(options({ project: 'p' }))] }) })
  try {
    for (let i = 0; i < 20 && !view.contentDOM.querySelector('.cm-outline-stack'); i++) await new Promise(r => setTimeout(r, 10))
    const strip = view.contentDOM.querySelector('.cm-outline-stack') as HTMLElement
    assert.ok(strip, 'the block is one strip')
    assert.equal(strip.querySelector('.cm-outline-solution-step span')?.textContent, 'Solution · step 2')
    assert.deepEqual([...strip.querySelectorAll('img')].map(i => i.getAttribute('src')!.split('/').pop()), ['first.svg', 'second.svg'], 'in fragment order')
    assert.deepEqual([...strip.querySelectorAll('img')].map(i => i.title), ['first', 'second'], 'labels as tooltips')
    assert.equal(view.contentDOM.querySelectorAll('.cm-outline-image').length, 0, 'no per-chunk figures inside the block')
    const text = view.contentDOM.textContent || ''
    assert.doesNotMatch(text, /r-stack|fragment-index|plot\(/, 'the fences and chunks are behind the row')
    assert.match(text, /After the stack\./)
    // The caret steps over the row and nothing changes form.
    const before = view.contentDOM.innerHTML
    view.dispatch({ selection: { anchor: view.state.doc.line(2).from } })
    view.dispatch({ selection: { anchor: view.state.doc.line(18).from } })
    assert.equal(view.contentDOM.innerHTML, before)
    strip.querySelector('button')!.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.equal(view.contentDOM.querySelector('.cm-outline-stack'), null)
    assert.match(view.contentDOM.textContent || '', /::: \{\.r-stack\}[\s\S]*plot\(2\)[\s\S]*plot\(1\)/, 'the whole source, to edit')
    view.dispatch({ changes: { from: view.state.doc.line(7).to, insert: ' # edited' }, userEvent: 'input.type' })
    ;[...view.contentDOM.querySelectorAll('.cm-outline-image-toggle')].find(b => b.textContent === 'figure')!
      .dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.ok(view.contentDOM.querySelector('.cm-outline-stack'), 'and back to the strip')
    assert.equal(view.state.doc.toString(), source.replace('plot(2)', 'plot(2) # edited'), 'only the typed edit reached the file')
  } finally { view.destroy(); globalThis.fetch = realFetch }
})

test('each thumbnail is its own chunk\'s output: an asis HTML chunk is an "HTML figure", never its neighbour\'s image', async () => {
  // As Quarto builds it: the asis chunk's SVG sits inline in the first fragment,
  // and the NEXT fragment div is tagged with the asis chunk's lines.
  const source = ['## Cornfield', '', '::: {.r-stack}', '::: {.fragment fragment-index="1"}', '```{r}', '#| label: hormone-x-sorts', '#| output: asis',
    'cat("<svg></svg>")', '```', ':::', '::: {.fragment fragment-index="1"}', '```{r}', '#| label: cornfield-intervals', 'plot(1)', '```', ':::', ':::', ''].join('\n')
  const built = '<div class="r-stack"><div class="fragment"><svg></svg></div><div class="fragment" data-source-line="5" data-source-end-line="9">'
    + '<div class="cell" data-source-line="12"><img data-src="d_files/cornfield-intervals-1.svg"></div></div></div>'
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: string) => ({ ok: true, text: async () => String(url).includes('/source/') ? source : built })) as typeof fetch
  const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: source,
    extensions: [markdown(), codeFolding(), outlineReading(options({ project: 'p' }))] }) })
  try {
    for (let i = 0; i < 20 && !view.contentDOM.querySelector('.cm-outline-stack'); i++) await new Promise(r => setTimeout(r, 10))
    const strip = view.contentDOM.querySelector('.cm-outline-stack') as HTMLElement
    assert.ok(strip)
    assert.deepEqual([...strip.querySelectorAll('img')].map(i => [i.title, i.getAttribute('src')!.split('/').pop()]), [['cornfield-intervals', 'cornfield-intervals-1.svg']], 'the intervals image appears once, as its own chunk')
    const html = strip.querySelector('.cm-outline-stack-html') as HTMLElement
    assert.equal(html?.title, 'hormone-x-sorts')
    assert.ok(html.compareDocumentPosition(strip.querySelector('img')!) & 4, 'in fragment order')
  } finally { view.destroy(); globalThis.fetch = realFetch }
})

test('fenced divs collapse into quiet annotations on text, toggle raw on click, and keep source bytes intact', () => {
  const source = [
    '## Slide',
    '',
    '::: {style="text-align: center;"}',
    'This happens at the sampling stage.',
    ':::',
    '',
    '::: {.draft}',
    '- First beat',
    '- Second beat',
    ':::',
    '',
    '::: {.columns}',
    '::: {.column width="50%"}',
    '- Left column',
    ':::',
    '::: {.column width="50%"}',
    '- Right column',
    ':::',
    ':::',
    '',
    '::: {.fragment .fade-in fragment-index="2" style="width:100%; transition:none"}',
    'Appears on step two.',
    ':::',
    '',
    '::: {.notes}',
    'Speaker note.',
    ':::',
    '',
  ].join('\n')
  const view = open(source)
  try {
    const text = view.contentDOM.textContent || ''
    assert.doesNotMatch(text, /:::/, 'raw ::: fence delimiters are hidden')
    assert.doesNotMatch(text, /text-align|transition:none|width="50%"/, 'raw fence attributes do not clutter the outline')
    for (const kept of ['This happens at the sampling stage.', '- First beat', '- Left column', '- Right column', 'Appears on step two.', 'Speaker note.']) {
      assert.ok(text.includes(kept), `${kept} stays visible as plain text`)
    }
    const badges = [...view.contentDOM.querySelectorAll('.cm-outline-fence-badge')] as HTMLButtonElement[]
    assert.deepEqual(badges.map(b => b.textContent), ['center', 'draft', 'columns', 'col 50%', 'col 50%', 'step 2', 'notes'])
    assert.ok(badges[0].title.includes('text-align: center'), 'full raw fence stays inspectable on hover')
    assert.ok(lineEl(view, 'This happens at the sampling stage.')!.querySelector('.cm-outline-fence-badge')?.textContent === 'center')

    // Caret moving through every line changes nothing on screen.
    const before = view.contentDOM.innerHTML
    for (let n = 1; n <= view.state.doc.lines; n++) {
      view.dispatch({ selection: { anchor: view.state.doc.line(n).from } })
      assert.equal(view.contentDOM.innerHTML, before, `caret on line ${n}`)
    }

    // Clicking a badge reveals that div's raw fence lines, and clicking hide collapses them back.
    badges[0].dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.match(view.contentDOM.textContent || '', /::: \{style="text-align: center;"\}/)
    const hideBtn = [...view.contentDOM.querySelectorAll('.cm-outline-fence-badge--raw')][0] as HTMLButtonElement
    assert.equal(hideBtn?.textContent, 'hide fence')
    hideBtn.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.doesNotMatch(view.contentDOM.textContent || '', /::: \{style="text-align: center;"\}/)

    // Editing text inside a centered div edits only the text, keeping the surrounding fences intact.
    const textLine = view.state.doc.line(4)
    view.dispatch({ changes: { from: textLine.to, insert: ' Always.' }, userEvent: 'input.type' })
    assert.equal(view.state.doc.toString(), source.replace('sampling stage.', 'sampling stage. Always.'))
  } finally { view.destroy() }
})

test('unclosed ::: fences stay visible as plain text while typing', () => {
  const source = '## Slide\n\n::: {.center}\nStill typing...\n'
  const view = open(source)
  try {
    assert.match(view.contentDOM.textContent || '', /::: \{\.center\}/)
    assert.equal(view.contentDOM.querySelectorAll('.cm-outline-fence-badge').length, 0)
  } finally { view.destroy() }
})

test('entering Outline from Raw installs the track controls on the current chapter', () => {
  const face = new Compartment()
  const source = ['# Chapter', '::: {.prose}', 'Chapter text', ':::'].join('\n')
  const view = new EditorView({ parent: document.body, state: EditorState.create({
    doc: source, extensions: [markdown(), codeFolding(), face.of([])],
  }) })
  const focus: (string | null)[] = []
  const enter = () => view.dispatch({ effects: face.reconfigure(outlineReading(options({ onTrackFocus: value => focus.push(value) }))) })
  try {
    enter()
    chooseTrackFocus(view, 'slides')
    assert.doesNotMatch(view.contentDOM.textContent || '', /Chapter text/)
    view.dispatch({ effects: face.reconfigure([]) })
    assert.match(view.contentDOM.textContent || '', /::: \{\.prose\}/)
    enter()
    assert.match(view.contentDOM.textContent || '', /Chapter text/)
    assert.deepEqual(focus, ['both', 'slides', 'both'])
    assert.equal(view.state.doc.toString(), source)
  } finally { view.destroy() }
})

test('paired tracks share one divider, peek independently, and preserve source and manual folds', () => {
  const source = [
    '## Figure comparison', ':::: {.columns}', '::: {.column}', '::: {.outline}',
    'Slide caption', ':::', ':::', '::::', 'Shared figure description', '```{r}', 'plot(1)', '```', '',
    '::: {.outline}', '- Slide bullets', ':::', '', '::: {.prose}',
    'We draw a [random sample]{.step-cue data-steps="0,1,2" data-label="draw"}.', ':::', '',
    '::: {.fragment .answer data-fragment-index="1"}', 'Shared answer', ':::',
    '## Appendix', 'Manual fold',
  ].join('\n')
  const view = open(source)
  const text = () => view.contentDOM.textContent || ''
  const bars = () => [...view.contentDOM.querySelectorAll<HTMLElement>('.cm-track-seam')]
  const appendix = view.state.doc.lineAt(source.indexOf('## Appendix'))
  const chunk = view.state.doc.lineAt(source.indexOf('```{r}'))
  try {
    view.dispatch({ effects: [
      foldEffect.of({ from: chunk.to, to: view.state.doc.line(chunk.number + 2).to }),
      foldEffect.of({ from: appendix.to, to: view.state.doc.length }),
    ] })
    assert.deepEqual(bars().map(bar => bar.children.length), [1, 2])
    assert.match(text(), /Slide bullets.*Chapter prose.*random sample/s)
    chooseTrackFocus(view, 'prose')
    assert.doesNotMatch(text(), /Slide caption|Slide bullets/)
    assert.match(text(), /random sample/)
    assert.match(text(), /Shared figure description/)
    assert.match(text(), /Shared answer/)
    assert.equal(view.contentDOM.querySelector<HTMLElement>('.cm-outline-prose-cue')?.title, 'draw · Steps 0, 1, 2')
    bars()[1].querySelector<HTMLButtonElement>('button[data-track=slides]')!.click()
    assert.match(text(), /Slide bullets/)
    assert.doesNotMatch(text(), /Slide caption/)
    const prefix = 'Introduction\n'
    view.dispatch({ changes: { from: 0, insert: prefix } })
    assert.match(text(), /Slide bullets/, 'a peek follows its opener after edits above it')
    chooseTrackFocus(view, 'slides')
    assert.match(text(), /Slide caption/)
    assert.doesNotMatch(text(), /random sample/)
    const caret = view.state.doc.toString().indexOf('random sample')
    view.dispatch({ selection: { anchor: caret } })
    assert.match(text(), /random sample/, 'a source jump opens the side containing its target')
    chooseTrackFocus(view, 'slides')
    assert.equal(view.state.selection.main.head, caret)
    assert.match(text(), /random sample/, 'choosing a focus preserves the active passage')
    chooseTrackFocus(view, 'both')
    assert.equal(foldedRanges(view.state).size, 2)
    assert.doesNotMatch(text(), /Manual fold/)
    assert.equal(view.state.doc.toString(), prefix + source)

    // Backspacing into a folded side edits one character, not a section's worth of words.
    const current = view.state.doc.toString()
    const end = current.indexOf('\n:::', current.indexOf('random sample')) + 4
    view.dispatch({selection: {anchor: end}})
    chooseTrackFocus(view, 'slides')
    assert.doesNotMatch(text(), /random sample/)
    assert.ok(deleteCharBackward(view))
    assert.equal(view.state.doc.toString(), current.slice(0, end - 1) + current.slice(end))
  } finally { view.destroy() }
})

test('chapter wording stays directly editable beside the slide title, with role, panel and solution labels', () => {
  const source = [
    '## Two views {#exercise chapter-heading="Quick exercise" .sample}',
    '[The survey]{.panel-label}', '[How we’re drawing this.]{.role-label}',
    '::: {.fragment .answer data-fragment-index="1"}', 'First answer', ':::',
    '::: {.chapter-frosted data-reveal-label="Show follow-up"}', 'Follow-up text', ':::',
    '::: {.fragment data-fragment-index="1"}', 'Ordinary step', ':::',
    '~~~', '::: {.prose}', 'Example only', ':::', '~~~',
  ].join('\n')
  const view = open(source)
  try {
    const value = view.contentDOM.querySelector<HTMLElement>('.cm-outline-chapter-heading')!
    assert.equal(value.textContent, 'Quick exercise')
    assert.equal(view.contentDOM.querySelector('.cm-outline-span-panel-label')?.textContent, 'The survey')
    assert.equal(view.contentDOM.querySelector('.cm-outline-span-role-label')?.textContent, 'How we’re drawing this.')
    assert.deepEqual([...view.contentDOM.querySelectorAll('.cm-outline-fence-badge')].map(b => b.textContent), ['Solution · step 1', 'Show follow-up', 'step 1'])
    assert.equal(view.contentDOM.querySelector('.cm-track-seam'), null)
    const from = view.posAtDOM(value.firstChild!, 0)
    view.dispatch({changes: {from, to: from + value.textContent!.length, insert: 'Exercise'}})
    assert.equal(view.state.doc.toString(), source.replace('Quick exercise', 'Exercise'))
  } finally { view.destroy() }
})

test('Pandoc bracketed spans render as styled editable text without raw brackets or attribute clutter', () => {
  const source = [
    '## Slide {#intro .constitutional-story}',
    '',
    '- Back to the [population effect]{.bg style="--col: #7df97d;"}. [Draw a sample]{.step-cue}',
    '- Compare [nonsmoking]{.groupa} [$10\\%$]{.groupa} to [smoking]{.groupb} [$20\\%$]{.groupb}.',
    '- The [rate difference]{.shadedpurple} stays plain text.',
    '',
  ].join('\n')
  const view = open(source)
  try {
    const text = view.contentDOM.textContent || ''
    assert.doesNotMatch(text, /style="--col:|step-cue|groupa|groupb|shadedpurple|#intro|constitutional-story/)
    assert.ok(text.includes('population effect'))
    assert.ok(text.includes('Draw a sample'))
    assert.ok(text.includes('nonsmoking'))
    assert.ok(text.includes('rate difference'))

    const bgSpan = view.contentDOM.querySelector('.cm-outline-span-bg') as HTMLElement
    assert.ok(bgSpan, 'bg span styled')
    assert.equal(bgSpan.textContent, 'population effect')
    assert.equal(bgSpan.title, '{.bg style="--col: #7df97d;"}')
    assert.ok(view.contentDOM.querySelector('.cm-outline-span-step-cue')?.textContent === 'Draw a sample')
    assert.ok(view.contentDOM.querySelector('.cm-outline-span-groupa .katex'), 'inline math inside a styled span renders with KaTeX')

    // Caret moving across all lines changes nothing on screen
    const before = view.contentDOM.innerHTML
    for (let n = 1; n <= view.state.doc.lines; n++) {
      view.dispatch({ selection: { anchor: view.state.doc.line(n).from } })
      view.dispatch({ selection: { anchor: view.state.doc.line(n).to } })
      assert.equal(view.contentDOM.innerHTML, before, `caret on line ${n}`)
    }

    // Editing inside the span edits only the plain text while preserving its attributes in the file
    const at = source.indexOf('population effect')
    view.dispatch({ changes: { from: at, to: at + 'population'.length, insert: 'true population' }, userEvent: 'input.type' })
    assert.equal(view.state.doc.toString(), source.replace('[population effect]', '[true population effect]'))
  } finally { view.destroy() }
})

test('{=html} style blocks and ::: {.hidden} setup blocks collapse into quiet expandable chips', () => {
  const source = [
    '::: {.hidden}',
    '{{< include shared/shared-code.qmd >}}',
    '```{r}',
    'x <- 1',
    '```',
    ':::',
    '',
    '## How Did They Explain It? {#paper-constitutional .constitutional-story}',
    '',
    '```{=html}',
    '<style>',
    '.hormone-figure { padding-top: 1em; }',
    '.hormone-story { display: inline; }',
    '</style>',
    '```',
    '',
    '- Visible beat.',
    '',
  ].join('\n')
  const view = open(source)
  try {
    const text = view.contentDOM.textContent || ''
    assert.doesNotMatch(text, /hormone-figure|shared-code\.qmd|x <- 1/)
    assert.ok(text.includes('Visible beat.'))
    const chips = [...view.contentDOM.querySelectorAll('.cm-outline-collapsed-block button')] as HTMLButtonElement[]
    assert.deepEqual(chips.map(c => c.textContent), ['hidden (6 lines)', 'style (6 lines)'])

    // Click style chip to inspect raw CSS, then collapse back
    chips[1].dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.match(view.contentDOM.textContent || '', /\.hormone-figure/)
    const hideBtn = [...view.contentDOM.querySelectorAll('.cm-outline-fence-badge--raw')].find(b => b.textContent === 'hide style')!
    hideBtn.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.doesNotMatch(view.contentDOM.textContent || '', /\.hormone-figure/)
    assert.equal(view.state.doc.toString(), source)
  } finally { view.destroy() }
})

test('inline math click toggles raw TeX on that line and toggles back to KaTeX', () => {
  const source = '## Slide\n\n- Rate is $p_1 - p_0$ while knitr $`r n`$ stays raw.\n'
  const view = open(source)
  try {
    const inlineMath = view.contentDOM.querySelectorAll('.cm-outline-math-inline')
    assert.equal(inlineMath.length, 1, 'only pure TeX renders; knitr inline R stays raw')
    assert.ok((view.contentDOM.textContent || '').includes('`r n`'))
    inlineMath[0].dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.equal(view.contentDOM.querySelectorAll('.cm-outline-math-inline').length, 0)
    assert.ok((view.contentDOM.textContent || '').includes('$p_1 - p_0$'))
    const mathBtn = [...view.contentDOM.querySelectorAll('.cm-outline-fence-badge--raw')].find(b => b.textContent === 'math')!
    mathBtn.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.equal(view.contentDOM.querySelectorAll('.cm-outline-math-inline').length, 1)
    assert.equal(view.state.doc.toString(), source)
  } finally { view.destroy() }
})

test('lengthy YAML frontmatter collapses to a titled chip and expands/refolds cleanly', () => {
  const source = [
    '---',
    'title: "Randomization: Precision and Power"',
    'format:',
    '  tlda-labs/tlda-revealjs:',
    '    output-file: nsw-precision-nov05.html',
    '    html-math-method: katex',
    '---',
    '',
    '# Revisiting the NSW Study',
    '',
  ].join('\n')
  const view = open(source)
  try {
    const chip = view.contentDOM.querySelector('.cm-outline-collapsed-block button') as HTMLButtonElement
    assert.equal(chip?.textContent, 'frontmatter · Randomization: Precision and Power (7 lines)')
    assert.doesNotMatch(view.contentDOM.textContent || '', /html-math-method/)
    chip.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.match(view.contentDOM.textContent || '', /html-math-method/)
    const hideBtn = [...view.contentDOM.querySelectorAll('.cm-outline-fence-badge--raw')].find(b => b.textContent === 'hide frontmatter')!
    hideBtn.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    assert.doesNotMatch(view.contentDOM.textContent || '', /html-math-method/)
    assert.equal(view.state.doc.toString(), source)
  } finally { view.destroy() }
})

test('Markdown links hide raw URLs into tooltips while staying directly editable, and dim trailing hard breaks', () => {
  const source = [
    '## Slide',
    '',
    '- [The last time we talked about this](/docs/bias/app/decks/bias.html#people):\\',
    '  Compare [mean income]{.bg style="--col: #0f0"} and ![plot](figs/p.png).',
    '{{< include shared/macros.qmd >}}',
    '',
  ].join('\n')
  const view = open(source)
  try {
    const text = view.contentDOM.textContent || ''
    assert.ok(text.includes('The last time we talked about this'))
    assert.doesNotMatch(text, /\/docs\/bias\/app/)
    assert.ok(text.includes('![plot](figs/p.png)'), 'Markdown image syntax is not mistaken for a link')
    const link = view.contentDOM.querySelector('.cm-outline-link') as HTMLElement
    assert.equal(link?.textContent, 'The last time we talked about this')
    assert.equal(link?.title, '/docs/bias/app/decks/bias.html#people')
    const sc = view.contentDOM.querySelector('.cm-outline-shortcode') as HTMLElement
    assert.equal(sc?.textContent, '{{< include shared/macros.qmd >}}')
    // Caret moves without shifting DOM
    const before = view.contentDOM.innerHTML
    for (let n = 1; n <= view.state.doc.lines; n++) {
      view.dispatch({ selection: { anchor: view.state.doc.line(n).from } })
      assert.equal(view.contentDOM.innerHTML, before)
    }
    // Editing the link label updates the source cleanly
    const at = source.indexOf('talked')
    view.dispatch({ changes: { from: at, to: at + 'talked'.length, insert: 'spoke' }, userEvent: 'input.type' })
    assert.equal(view.state.doc.toString(), source.replace('talked', 'spoke'))
  } finally { view.destroy() }
})

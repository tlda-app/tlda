import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

// Skip, homework-07 at 9dec1ab4 (chat#10485752): "your garbage app is folding
// my fucking text and not folding my fucking R code". The fixture is the real
// history: the window of homework/homework-07.qmd from line 1150 as it stood
// at 2cdc22b1 (08:50), and the exact changes the server applied to the room's
// Y.Text for each settled edit cluster through 9dec1ab4 (09:11) --
// `@codemirror/merge`'s diff, applied last change first, as `replaceYText`
// does. Window line 115 is file line 1264; window lines are file lines - 1149.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/homework-07-9dec1ab4-chunk-folds.json', import.meta.url), 'utf8')) as {
  base: string
  steps: Array<Array<{ from: number; to: number; insert: string }>>
}

async function jsdomGlobals() {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="host"></div>', { url: 'https://example.com/', pretendToBeVisual: true })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver,
    Window: dom.window.Window, localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
    location: dom.window.location,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })
  ;(dom.window as any).__TLDA_CONFIG__ = { name: 'test', database: { http: '', ws: '' }, store: { http: '', ws: '' }, licenseKey: '', pages: 'files', basePath: '/' }
  if (!dom.window.Range.prototype.getClientRects) dom.window.Range.prototype.getClientRects = function () { return [new dom.window.DOMRect(0, 0, 0, 0)] }
  return dom
}

/** A reader's editor and the server's copy of the room, joined as the source room joins them. */
async function room(text: string, { withFix = true, extra = [] as import('@codemirror/state').Extension[] } = {}) {
  await jsdomGlobals()
  const { EditorState } = await import('@codemirror/state')
  const { EditorView } = await import('@codemirror/view')
  const { yCollab } = await import('y-codemirror.next')
  const Y = await import('yjs')
  const { quartoEditing, foldRChunks } = await import('../src/shapes/source-editor-quarto')
  const { deferredStructuralFolds } = await import('../src/shapes/source-editor-fold')
  const server = new Y.Doc()
  server.getText('source').insert(0, text)
  const client = new Y.Doc()
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server))
  const ytext = client.getText('source')
  const editing = (quartoEditing() as import('@codemirror/state').Extension[]).filter(e => withFix || e !== deferredStructuralFolds)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const view = new EditorView({ state: EditorState.create({ doc: ytext.toString(), extensions: [yCollab(ytext, null), editing, ...extra] }), parent: host })
  foldRChunks(view)
  /** Another editor's edit, through the server, as the room sends it. */
  const remote = (changes: Array<{ from: number; to: number; insert: string }>) => {
    const shared = server.getText('source')
    const vector = Y.encodeStateVector(client)
    server.transact(() => {
      for (let i = changes.length - 1; i >= 0; i--) {
        const c = changes[i]
        if (c.to > c.from) shared.delete(c.from, c.to - c.from)
        if (c.insert) shared.insert(c.from, c.insert)
      }
    })
    Y.applyUpdate(client, Y.encodeStateAsUpdate(server, vector))
  }
  return { view, remote }
}

// The editor repairs folds after a structural edit once edits pause, never
// inside the keystroke; read folds after that pause.
const settle = () => new Promise(resolve => setTimeout(resolve, 260))

async function folds(view: import('@codemirror/view').EditorView) {
  await settle()
  const { foldedRanges } = await import('@codemirror/language')
  const doc = view.state.doc
  const out: Array<{ from: number; to: number; fromLine: number; fromCol: number; toLine: number; toCol: number }> = []
  foldedRanges(view.state).between(0, doc.length, (from, to) => {
    const a = doc.lineAt(from), b = doc.lineAt(to)
    out.push({ from, to, fromLine: a.number, fromCol: from - a.from, toLine: b.number, toCol: to - b.from })
  })
  return out
}

const PROSE_LINE = 115 // file line 1264: "Suppose again that we know the standard error. ..."

test('counterfactual: without the structural folds the real 09:11 sync folds prose and leaves R chunks open', async () => {
  const { view, remote } = await room(fixture.base, { withFix: false })
  for (const step of fixture.steps) remote(step)
  assert.match(view.state.doc.line(PROSE_LINE).text, /^Suppose again that we know the standard error/)
  const now = await folds(view)
  // Skip's screen: "Suppose agai … * pv.se", from column 12 of 1264 to the end of 1281.
  assert.ok(now.some(f => f.fromLine === PROSE_LINE && f.fromCol === 12 && f.toLine === 132 && view.state.doc.line(132).text.endsWith('* pv.se')),
    `the drifted fold is reproduced: ${JSON.stringify(now.map(f => [f.fromLine, f.fromCol, f.toLine, f.toCol]))}`)
  assert.ok(!now.some(f => f.fromLine === 152), 'p-value-intervals (file line 1301) is left open')
  view.destroy()
})

test('after the real 09:11 sync, no fold touches the prose and every R chunk is folded whole', async () => {
  const { rChunkRanges } = await import('../src/shapes/source-editor-chunks')
  const { view, remote } = await room(fixture.base)
  for (const step of fixture.steps) remote(step)
  const now = await folds(view)
  const prose = view.state.doc.line(PROSE_LINE)
  assert.ok(!now.some(f => f.from <= prose.to && f.to >= prose.from), `nothing folds file line 1264: ${JSON.stringify(now.map(f => [f.fromLine, f.toLine]))}`)
  const chunks = rChunkRanges(view.state)
  for (const chunk of chunks) {
    assert.ok(now.some(f => f.from === chunk.from && f.to === chunk.to),
      `the chunk opening on window line ${view.state.doc.lineAt(chunk.from).number} is folded whole`)
  }
  // The four the brief names: p-value-example, p-value-picture-helper, p-value-intervals, p-value-intervals-t.
  for (const [open, close] of [[107, 113], [117, 150], [152, 161], [167, 176]]) {
    assert.ok(now.some(f => f.fromLine === open && f.fromCol === view.state.doc.line(open).length && f.toLine === close && f.toCol === view.state.doc.line(close).length),
      `file lines ${open + 1149}-${close + 1149} folded from the opening line's end to the closing fence's end`)
  }
  assert.equal(now.length, chunks.length, 'and nothing else is folded')
  view.destroy()
})

const SMALL = ['# Top', '', '```{r}', 'setup()', '```', '', 'Prose.', '', '```{r}', 'plot(1)', '```', ''].join('\n')

test('a remote edit can add an earlier chunk while splitting a later folded chunk', async () => {
  const { rChunkRanges } = await import('../src/shapes/source-editor-chunks')
  const { view, remote } = await room(SMALL)
  const changes = [
    { from: SMALL.indexOf('Prose.') + 6, to: SMALL.indexOf('Prose.') + 6, insert: '\n\n```{r}\nhist(x)\n```' },
    { from: SMALL.indexOf('plot(1)'), to: SMALL.indexOf('plot(1)'), insert: 'mean(x)\n```\n\n```{r}\n' },
  ]
  let expected = SMALL
  for (const c of [...changes].reverse()) expected = expected.slice(0, c.from) + c.insert + expected.slice(c.to)
  try {
    // Repairing the later mapped fold and adding the earlier new chunk happen
    // in one Yjs transaction. CodeMirror must receive all fold additions sorted.
    assert.doesNotThrow(() => remote(changes))
    assert.equal(view.state.doc.toString(), expected, 'the shared update reaches the editor byte for byte')
    const actual = (await folds(view)).map(({ from, to }) => ({ from, to }))
    assert.deepEqual(actual, rChunkRanges(view.state), 'all four chunks fold at their actual fences')
    assert.equal(actual.length, 4)
  } finally { view.destroy() }
})

test('a chunk the reader opened stays open when another editor writes elsewhere', async () => {
  const { unfoldEffect } = await import('@codemirror/language')
  const { view, remote } = await room(SMALL)
  const first = (await folds(view))[0]
  view.dispatch({ effects: unfoldEffect.of({ from: first.from, to: first.to }) })
  const prose = view.state.doc.toString().indexOf('Prose.')
  remote([{ from: prose, to: prose, insert: 'More prose. ' }])
  const now = await folds(view)
  assert.ok(!now.some(f => f.fromLine === 3), 'the opened chunk is still open')
  assert.ok(now.some(f => f.fromLine === 9), 'the other chunk is still folded')
  view.destroy()
})

test('a chunk holding the cursor stays open; a chunk arriving elsewhere folds', async () => {
  const { unfoldEffect } = await import('@codemirror/language')
  const { view, remote } = await room(SMALL)
  const second = (await folds(view))[1]
  view.dispatch({ effects: unfoldEffect.of({ from: second.from, to: second.to }) })
  view.dispatch({ selection: { anchor: view.state.doc.line(10).from + 2 } })
  // The other editor edits inside the open chunk and adds a new chunk after the prose.
  const plot = view.state.doc.toString().indexOf('plot(1)')
  const prose = view.state.doc.toString().indexOf('Prose.') + 'Prose.'.length
  remote([{ from: prose, to: prose, insert: '\n\n```{r}\nhist(x)\n```' }, { from: plot + 'plot('.length, to: plot + 'plot(1'.length, insert: '2' }])
  const now = await folds(view)
  const cursorLine = view.state.doc.lineAt(view.state.selection.main.head)
  assert.equal(cursorLine.text, 'plot(2)')
  assert.ok(!now.some(f => f.from < view.state.selection.main.head && f.to >= view.state.selection.main.head), 'the chunk with the cursor stays open')
  const hist = view.state.doc.lineAt(view.state.doc.toString().indexOf('hist(x)'))
  assert.ok(now.some(f => f.fromLine === hist.number - 1), 'the arriving chunk is folded')
  view.destroy()
})

test('the reader typing a new chunk does not fold it; folds the reader made survive edits', async () => {
  const { view } = await room(SMALL)
  const before = await folds(view)
  const end = view.state.doc.length
  view.dispatch({ changes: { from: end, insert: '```{r}\nsummary(x)\n```\n' }, selection: { anchor: end + 7 }, userEvent: 'input.type' })
  const after = await folds(view)
  assert.equal(after.length, before.length, 'nothing new folds under the reader\'s own typing')
  assert.ok(after.every(f => view.state.doc.lineAt(f.from).text.startsWith('```{r}')), 'the existing folds are still on chunk openers')
  view.destroy()
})

test('a fold that no longer stands on its opener is opened, not left on prose', async () => {
  const { view } = await room(SMALL)
  // The first chunk's opening fence is rewritten into prose in place, short of
  // the line's end: the mapped fold still starts there, now on a prose line.
  const open = view.state.doc.line(3)
  view.dispatch({ changes: { from: open.from, to: open.to - 1, insert: 'Words' }, userEvent: 'input.type' })
  assert.equal(view.state.doc.line(3).text, 'Words}')
  const now = await folds(view)
  assert.ok(!now.some(f => f.fromLine === 3), `the fold on the rewritten line is opened: ${JSON.stringify(now.map(f => [f.fromLine, f.fromCol]))}`)
  assert.ok(now.every(f => view.state.doc.lineAt(f.from).text.startsWith('```{r}') && f.from === view.state.doc.lineAt(f.from).to),
    'every remaining fold starts at the end of a chunk opener')
  view.destroy()
})

test('a structural keystroke carries no fold work; the repair follows once typing pauses', async () => {
  const { foldEffect, unfoldEffect } = await import('@codemirror/language')
  const { view } = await room(SMALL)
  const open = view.state.doc.line(3)
  // Built as the keystroke is built: every transaction extender runs here.
  const tr = view.state.update({ changes: { from: open.from, to: open.to - 1, insert: 'Words' }, userEvent: 'input.type' })
  assert.deepEqual(tr.effects.filter(e => e.is(foldEffect) || e.is(unfoldEffect)), [], 'nothing about folds rides on the keystroke')
  view.dispatch(tr)
  const now = await folds(view)
  assert.ok(!now.some(f => f.fromLine === 3), 'after the pause the fold on the rewritten line is opened')
  view.destroy()
})

test('folds made for the reader by another editor\'s edit pause Follow, as every fold does', async () => {
  const { foldStillness } = await import('../src/shapes/source-editor-fold')
  let paused = 0
  const { view, remote } = await room(SMALL, { extra: [foldStillness(() => { paused += 1 })] })
  paused = 0
  const prose = view.state.doc.toString().indexOf('Prose.') + 'Prose.'.length
  remote([{ from: prose, to: prose, insert: ' Still prose.' }])
  await settle()
  assert.equal(paused, 0, 'an edit that changes no fold leaves Follow alone')
  remote([{ from: prose, to: prose, insert: '\n\n```{r}\nhist(x)\n```' }])
  await settle()
  assert.ok(paused > 0, 'an edit that folds a new chunk moves the layout, so it pauses Follow')
  view.destroy()
})

test('past the parsed part of a long file, a fold on a prose line is opened and one on a heading is kept', async () => {
  const { foldEffect, syntaxTreeAvailable } = await import('@codemirror/language')
  const filler = Array.from({ length: 60000 }, (_, i) => `Paragraph line ${i} with some words in it.`).join('\n')
  const tail = ['', 'A prose line far down.', 'More prose.', 'Still more.', '', '## A heading far down', '', 'Its body.', 'More body.', ''].join('\n')
  const { view } = await room(`${filler}\n${tail}`)
  const doc = () => view.state.doc
  const lineOf = (text: string) => doc().lineAt(doc().toString().indexOf(text))
  const prose = lineOf('A prose line far down.')
  const heading = lineOf('## A heading far down')
  view.dispatch({ effects: [
    foldEffect.of({ from: prose.to, to: doc().line(prose.number + 2).to }),
    foldEffect.of({ from: heading.to, to: doc().line(heading.number + 3).to }),
  ] })
  assert.equal((await folds(view)).length, 2)
  assert.equal(syntaxTreeAvailable(view.state, prose.to), false, 'precondition: the parse has not reached the far folds')
  view.dispatch({ changes: { from: 0, insert: 'x' }, userEvent: 'input.type' })
  const now = await folds(view)
  assert.ok(!now.some(f => doc().lineAt(f.from).text.startsWith('A prose line')), 'the fold on the prose line is opened')
  assert.ok(now.some(f => doc().lineAt(f.from).text.startsWith('## A heading far down')), 'the fold on the heading is kept')
  view.destroy()
})

test('the reader\'s own voice dictation is typed input, not another editor\'s edit', () => {
  const component = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
  const voice = component.slice(component.indexOf('voiceApplyingRef.current = true'), component.indexOf('voiceApplyingRef.current = false'))
  assert.match(voice, /view\.dispatch\(\{[^\n]*userEvent: 'input\.type'/)
})

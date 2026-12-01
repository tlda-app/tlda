import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'

after(() => {
  setImmediate(() => process.exit(process.exitCode || 0))
})

const rawSetInterval = globalThis.setInterval
const rawSetTimeout = globalThis.setTimeout
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
  const handle = rawSetInterval(...args)
  ;(handle as unknown as { unref?: () => void })?.unref?.()
  return handle
}) as typeof setInterval
globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
  const handle = rawSetTimeout(...args)
  ;(handle as unknown as { unref?: () => void })?.unref?.()
  return handle
}) as typeof setTimeout

registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
    return next(url, context)
  },
})

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:5176/' })
Object.assign(dom.window, {
  __TLDA_CONFIG__: {
    name: 'test',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
    licenseKey: '',
    pages: 'store',
    basePath: '/',
  },
})
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  localStorage: dom.window.localStorage,
})

const { EditorState } = await import('@codemirror/state')
const { markdown, markdownLanguage } = await import('@codemirror/lang-markdown')
const {
  anchorLineForOutlineDepth,
  depthFoldRanges,
  scanNotesDivsInRange,
} = await import('../src/shapes/source-editor-fold')
const { quartoEditing } = await import('../src/shapes/source-editor-quarto')
const {
  quartoLockExtension,
  scanHeadingLocks,
  getHeadingLocks,
  toggleHeadingLockLine,
  allowLockToggleAnnotation,
} = await import('../src/shapes/source-editor-lock')
const { DEFAULT_LASER_ALPHA, readLaserAlpha, writeLaserAlpha } = await import('../src/shapes/source-editor-laser-alpha')

test('toggleHeadingLockLine adds and removes .locked cleanly while preserving #id, .library, and provenance', () => {
  assert.deepEqual(
    toggleHeadingLockLine('## Intro Slide'),
    { nextLine: '## Intro Slide {.locked}', locked: true },
  )
  assert.deepEqual(
    toggleHeadingLockLine('## Intro Slide {.locked}'),
    { nextLine: '## Intro Slide', locked: false },
  )
  assert.deepEqual(
    toggleHeadingLockLine('## Parked {#s-park .library from=boot@a1b2c3d}'),
    { nextLine: '## Parked {#s-park .library from=boot@a1b2c3d .locked}', locked: true },
  )
  assert.deepEqual(
    toggleHeadingLockLine('## Parked {#s-park .library .locked from=boot@a1b2c3d}'),
    { nextLine: '## Parked {#s-park .library from=boot@a1b2c3d}', locked: false },
  )
  assert.equal(toggleHeadingLockLine('### Subheading'), null)
})

test('mapped locks agree with a full scan after body edits and structural boundaries', () => {
  let state=EditorState.create({doc:'# Open\n## Editable\n- body\n## Protected {.locked}\n- keep\n',extensions:[quartoLockExtension({isRemoteSync:()=>true})]})
  const change=(from:number,to:number,insert:string)=>{
    state=state.update({changes:{from,to,insert}}).state
    assert.deepEqual(getHeadingLocks(state),scanHeadingLocks(state))
  }
  for(let n=0;n<40;n++)change(state.doc.line(3).to,state.doc.line(3).to,'x')
  change(state.doc.line(3).from,state.doc.line(3).from+2,'')
  change(state.doc.line(3).from,state.doc.line(3).from,'## ')
  change(0,0,'---\ntitle: Demo\n...\n')
  change(state.doc.line(3).from,state.doc.line(3).to,'closed')
  change(state.doc.line(3).from,state.doc.line(3).to,'...')
  change(state.doc.length,state.doc.length,'```\n## Not a heading\n```\n')
  change(state.doc.length,state.doc.length,'## New {.locked}\n')
})

test('locks mark # sections and ## slides but never refuse a keystroke, Enter included; the gutter toggle still unlocks', () => {
  const doc = [
    '---',
    'title: "Test Deck"',
    '---',
    '',
    '# Locked Section {.locked}',
    '',
    '## Inherited Slide {#s-inh}',
    '- inherited bullet',
    '',
    '# Open Section',
    '',
    '## Locked Slide {#s-lock .locked}',
    '- protected bullet',
    '',
    '## Open Slide {#s-open}',
    '- editable bullet',
  ].join('\n')

  const notices: string[] = []
  let state = EditorState.create({
    doc,
    extensions: [
      quartoEditing(),
      quartoLockExtension({ onLockedRefusal: msg => notices.push(msg) }),
    ],
  })

  const locks = scanHeadingLocks(state)
  const byTitle = Object.fromEntries(locks.map(l => [l.title, l]))
  assert.equal(byTitle['Locked Section'].ownLocked, true)
  assert.equal(byTitle['Inherited Slide'].ownLocked, false)
  assert.equal(byTitle['Inherited Slide'].inheritedLocked, true)
  assert.equal(byTitle['Inherited Slide'].locked, true)
  assert.equal(byTitle['Locked Slide'].ownLocked, true)
  assert.equal(byTitle['Open Slide'].locked, false)

  // 1. A local edit inside an inherited-locked slide lands, and nothing is refused.
  const inhBulletLine = state.doc.line(8)
  const inherited = state.update({
    changes: { from: inhBulletLine.from, to: inhBulletLine.to, insert: '- tampered' },
  })
  assert.equal(inherited.docChanged, true)
  assert.equal(inherited.state.doc.line(8).text, '- tampered')

  // 2. Enter at the end of a bullet in an own-locked slide inserts the newline
  //    (Skip, 2026-11-30: Enter in a locked slide did nothing).
  const lockedBulletLine = state.doc.line(13)
  const enter = state.update({
    changes: { from: lockedBulletLine.to, insert: '\n' },
    selection: { anchor: lockedBulletLine.to + 1 },
    userEvent: 'input',
  })
  assert.equal(enter.docChanged, true)
  assert.equal(enter.state.doc.lines, state.doc.lines + 1)
  assert.deepEqual(notices, [], 'no lock notice: nothing was refused')

  // 3. Local edit inside open slide succeeds.
  const openBulletLine = state.doc.line(16)
  const allowedOpen = state.update({
    changes: { from: openBulletLine.from, to: openBulletLine.to, insert: '- updated cleanly' },
  })
  assert.equal(allowedOpen.docChanged, true)
  state = allowedOpen.state

  // 4. Explicit gutter lock-toggle annotation unlocks cleanly, after which edits succeed.
  const heading12 = state.doc.line(12)
  const toggled = toggleHeadingLockLine(heading12.text)!
  const unlockTr = state.update({
    changes: { from: heading12.from, to: heading12.to, insert: toggled.nextLine },
    annotations: allowLockToggleAnnotation.of(true),
  })
  assert.equal(unlockTr.docChanged, true)
  state = unlockTr.state
  assert.equal(state.doc.line(12).text, '## Locked Slide {#s-lock}')

  const afterUnlock = state.update({
    changes: { from: state.doc.line(13).from, to: state.doc.line(13).to, insert: '- now editable' },
  })
  assert.equal(afterUnlock.docChanged, true)
})

test('separateNotes folds slide body separately from ::: {.notes} and place-keeps across depths', () => {
  const deck = [
    '# Section 1',
    '',
    '## Slide With Notes {#s-notes}',
    '',
    '- body bullet 1',
    '- body bullet 2',
    '',
    '::: {.notes}',
    '::: {.discussion version="v2"}',
    'First speaker point.',
    ':::',
    '',
    'Second speaker point.',
    ':::',
    '',
    '## Next Slide',
    '- next bullet',
  ].join('\n')

  const state = EditorState.create({
    doc: deck,
    extensions: [markdown({ base: markdownLanguage }), quartoEditing()],
  })

  const notesBlocks = scanNotesDivsInRange(state.doc)
  assert.equal(notesBlocks.length, 1)
  assert.equal(notesBlocks[0].openLine, 8)
  assert.equal(notesBlocks[0].closeLine, 14)
  assert.equal(notesBlocks[0].blockCount, 2)
  assert.deepEqual(notesBlocks[0].versions, ['v2'])

  const separate = depthFoldRanges(state, 2, { separateNotes: true })
  const linePairs = separate.ranges.map(r => [
    state.doc.lineAt(r.from).number,
    state.doc.lineAt(r.to).number,
  ])
  // "# Section 1" has only a blank line before its first slide, so there is no
  // intro to fold and the heading carries no unfold control.
  assert.ok(!linePairs.some(([from]) => from === 1), 'a blank-only section intro is not folded')
  assert.deepEqual(linePairs, [
    [3, 7],
    [8, 14],
    [16, 17],
  ])

  assert.equal(anchorLineForOutlineDepth(state, 10, 1), 1)
  assert.equal(anchorLineForOutlineDepth(state, 10, 2), 3)
  assert.equal(anchorLineForOutlineDepth(state, 10, 3), 8)
  assert.equal(anchorLineForOutlineDepth(state, 6, 3), 6)
})

test('at slide depth a section intro with a real beat folds up to its first slide', () => {
  const state = EditorState.create({
    doc: ['# Section 1', '', 'An introductory beat.', '', '## First Slide', '- bullet'].join('\n'),
    extensions: [markdown({ base: markdownLanguage }), quartoEditing()],
  })
  const linePairs = depthFoldRanges(state, 2, { separateNotes: true }).ranges.map(r => [
    state.doc.lineAt(r.from).number,
    state.doc.lineAt(r.to).number,
  ])
  assert.deepEqual(linePairs[0], [1, 4])
})

test('Source Editor Highlight alpha defaults to 0.85, persists to storage, and allows 0 to suppress laser', () => {
  const mem = new Map<string, string>()
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v)
    },
  }
  assert.equal(DEFAULT_LASER_ALPHA, 0.85)
  assert.equal(readLaserAlpha(storage), 0.85)

  writeLaserAlpha(0.35, storage)
  assert.equal(readLaserAlpha(storage), 0.35)

  writeLaserAlpha(0, storage)
  assert.equal(readLaserAlpha(storage), 0)

  writeLaserAlpha(1.5, storage)
  assert.equal(readLaserAlpha(storage), 1)
  dom.window.close()
})

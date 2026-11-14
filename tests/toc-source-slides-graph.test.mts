import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  computeSourceDocumentAccounting,
  parseExternalCardTarget,
  recognizeExplicitSourcePages,
} from '../src/panels/tocSourceGraph.ts'
import { readQuartoRootRole } from '../server/lib/build-quarto-project.mjs'
import { retainArtifact } from '../server/lib/build-artifacts.mjs'
import { linkBook } from '../server/lib/book-link.mjs'

// tldraw opens an internal MessagePort when its runtime is imported. Capture
// only the handles introduced by this test's dynamic import, then close them so
// the Node test worker can finish naturally instead of timing out.
const handlesBeforeTldraw = new Set(process._getActiveHandles())
const { createSlidesDocumentFromPageInfo } = await import('../src/loaders/slidesLoader.ts')
const {
  customShapeSchemas,
  isLockedSourceCardOverwrite,
  isLockedSourceCardRetarget,
  lockedSourceCardDiagnostic,
} = await import('../shared/document-shape-schemas.mjs')
const tldrawHandles = process._getActiveHandles().filter(handle => !handlesBeforeTldraw.has(handle))
after(() => {
  for (const handle of tldrawHandles) {
    if (handle.constructor?.name === 'MessagePort' && 'close' in handle) {
      ;(handle as { close: () => void }).close()
    }
  }
})

test('never uses path/directory heuristics to classify companion documents as source', () => {
  const pages = [
    { file: 'deck.html', source: { file: 'decks/lecture.qmd' } },
    { file: 'homework/problem-set.html', source: { file: 'homework/problem-set.qmd' } },
    { file: 'sources/chapter-notes.html', source: { file: 'sources/chapter-notes.qmd' } },
    { file: 'lectures/prior-lecture.html', source: { file: 'lectures/prior-lecture.qmd' } },
  ]
  // Counterfactual: without tldaRole: 'source' or an inline-doc edge to page 1,
  // even paths under sources/ or lectures/ are NOT source documents.
  const recognized = recognizeExplicitSourcePages({
    docFormat: 'slides',
    pages,
    pageInfos: pages,
    cardEndpoints: [],
  })
  assert.deepEqual([...recognized], [])
})

test('recognizes a companion document as source when tlda-role: source is declared or when connected to the deck by an inline-doc card', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tlda-role-test-'))
  try {
    writeFileSync(
      join(tmp, 'chapter-source.qmd'),
      '---\ntitle: "Source Chapter"\ntlda-role: source\n---\n\n## Section 1\n',
    )
    writeFileSync(
      join(tmp, 'homework.qmd'),
      '---\ntitle: "Problem Set"\n---\n\n## Problem 1\n',
    )
    assert.equal(readQuartoRootRole(tmp, 'chapter-source.qmd'), 'source')
    assert.equal(readQuartoRootRole(tmp, 'homework.qmd'), undefined)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  const doc = createSlidesDocumentFromPageInfo('demo-deck', '/docs/demo-deck/', [
    {
      file: 'deck.html',
      width: 1290,
      height: 1000,
      variant: 'slides',
      slides: [{ index: 0, h: 0, v: 0, id: 's1', title: 'Intro', sourceLine: 10 }],
      source: { file: 'deck.qmd' },
    },
    {
      file: 'chapter-source.html',
      width: 1041,
      height: 1000,
      title: 'Source Chapter',
      tldaRole: 'source',
      source: { file: 'chapter-source.qmd', role: 'source' },
    },
    {
      file: 'homework.html',
      width: 1041,
      height: 1000,
      title: 'Problem Set',
      source: { file: 'homework.qmd' },
    },
    {
      file: 'connected-notes.html',
      width: 1041,
      height: 1000,
      title: 'Connected Notes',
      source: { file: 'connected-notes.qmd' },
    },
  ])

  const recognized = recognizeExplicitSourcePages({
    docFormat: doc.format,
    pages: doc.pages,
    cardEndpoints: [
      { pageA: 4, rowA: 7, pageB: 1, rowB: 0 },
    ],
  })
  assert.deepEqual([...recognized].sort(), [2, 4])
  assert.equal(recognized.has(3), false)
})

test('computes used, disused, unused, and K/M summary counts ONLY on recognized source documents', () => {
  const items = [
    // Page 1: Target slide deck
    { level: 'chapter' as const, canvasPage: 1 },
    { level: 'section' as const, canvasPage: 1 },
    // Page 2: Recognized source document (3 sections: 1 used, 1 disused, 1 unused)
    { level: 'chapter' as const, canvasPage: 2 },
    { level: 'section' as const, canvasPage: 2 }, // row 3: used
    { level: 'section' as const, canvasPage: 2 }, // row 4: disused (has note, no slide edge)
    { level: 'section' as const, canvasPage: 2 }, // row 5: unused (no edge, no note)
    // Page 3: Non-source companion document (e.g. homework with a note on row 7)
    { level: 'chapter' as const, canvasPage: 3 },
    { level: 'section' as const, canvasPage: 3 }, // row 7: has note, must NOT be marked disused
    { level: 'section' as const, canvasPage: 3 }, // row 8: no note, must NOT be marked unused
  ]

  const rowsByIndex = new Map<number, { neighbors: Array<{ key: string }>; notes: Array<{ id: string }> }>([
    [3, { neighbors: [{ key: 'slide-1' }], notes: [] }],
    [4, { neighbors: [], notes: [{ id: 'note-disused-1' }] }],
    [7, { neighbors: [], notes: [{ id: 'note-hw-1' }] }],
  ])

  const { sectionStateByRow, summaryByPage } = computeSourceDocumentAccounting({
    items,
    sourcePages: new Set([2]),
    rowsByIndex,
  })

  assert.equal(sectionStateByRow.get(2), undefined)
  assert.equal(sectionStateByRow.get(3), 'used')
  assert.equal(sectionStateByRow.get(4), 'disused')
  assert.equal(sectionStateByRow.get(5), 'unused')
  assert.deepEqual(summaryByPage.get(2), { accounted: 2, total: 3 })

  assert.equal(sectionStateByRow.has(6), false)
  assert.equal(sectionStateByRow.has(7), false)
  assert.equal(sectionStateByRow.has(8), false)
  assert.equal(summaryByPage.has(3), false)
})

test('formats cross-project external inline-doc cards as <project> · L<line>', () => {
  assert.deepEqual(parseExternalCardTarget('/docs/future-lecture-nov19/deck.html?_tldaDeck=1', 84), {
    project: 'future-lecture-nov19',
    shortLabel: 'future-lecture-nov19 · L84',
    badge: 'future-lecture-nov19 · L84',
  })
  assert.deepEqual(parseExternalCardTarget('/docs/future-lecture-nov19/deck.html'), {
    project: 'future-lecture-nov19',
    shortLabel: 'future-lecture-nov19',
    badge: 'future-lecture-nov19',
  })
})

test('validates locked on inline-doc schema and refuses agent deletion or retargeting while allowing fold and layout updates', () => {
  assert.ok(customShapeSchemas['inline-doc'].props.locked)

  const lockedCard = {
    id: 'shape:card-locked-1',
    type: 'inline-doc',
    typeName: 'shape',
    x: 120,
    y: 340,
    props: {
      w: 520,
      h: 420,
      url: '/docs/demo/deck.html',
      title: 'Slide 2: Sampling frame',
      line: 45,
      file: 'deck.qmd',
      collapsed: false,
      locked: true,
    },
    meta: {
      sourceAnchor: {
        file: 'chapter-source.qmd',
        line: 112,
        shapeId: 'shape:source-page',
      },
    },
  }

  assert.equal(
    lockedSourceCardDiagnostic(lockedCard, 'delete'),
    'Refusing to delete locked source card shape:card-locked-1 (chapter-source.qmd:L112 <-> Slide 2: Sampling frame); only a human reader can unlock a locked edge',
  )

  assert.equal(isLockedSourceCardRetarget(lockedCard, { props: { line: 99 } }), true)
  assert.equal(isLockedSourceCardRetarget(lockedCard, { props: { url: '/docs/other/deck.html' } }), true)
  assert.equal(isLockedSourceCardRetarget(lockedCard, { props: { file: 'other.qmd' } }), true)
  assert.equal(isLockedSourceCardRetarget(lockedCard, { props: { locked: false } }), true)
  assert.equal(
    isLockedSourceCardRetarget(lockedCard, {
      meta: { sourceAnchor: { file: 'chapter-source.qmd', line: 200, shapeId: 'shape:source-page' } },
    }),
    true,
  )

  assert.equal(isLockedSourceCardRetarget(lockedCard, { type: 'geo' }), true)

  // A whole-record write must keep the card a locked inline-doc on the same target.
  assert.equal(isLockedSourceCardOverwrite(lockedCard, { ...lockedCard, type: 'geo' }), true)
  assert.equal(isLockedSourceCardOverwrite(lockedCard, { ...lockedCard, props: { ...lockedCard.props, locked: false } }), true)
  assert.equal(isLockedSourceCardOverwrite(lockedCard, { ...lockedCard, props: { ...lockedCard.props, url: '/docs/x.html' } }), true)
  assert.equal(isLockedSourceCardOverwrite(lockedCard, { ...lockedCard, meta: {} }), true)
  assert.equal(isLockedSourceCardOverwrite(lockedCard, { ...lockedCard, x: 999, props: { ...lockedCard.props, collapsed: true } }), false)
  assert.equal(isLockedSourceCardOverwrite(null, { ...lockedCard, props: { ...lockedCard.props, locked: false } }), false)

  // Counterfactual: folding/unfolding (collapsed) or moving/resizing (x, y, w, h) is allowed
  assert.equal(
    isLockedSourceCardRetarget(lockedCard, { x: 200, y: 400, props: { collapsed: true, w: 600, h: 480 } }),
    false,
  )

  // Counterfactual: unlocked card allows retargeting
  const unlockedCard = { ...lockedCard, props: { ...lockedCard.props, locked: false } }
  assert.equal(isLockedSourceCardRetarget(unlockedCard, { props: { line: 99 } }), false)
})

test('linkBook and retainArtifact propagate tldaRole: source onto page-info.json entries', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tlda-linkbook-role-'))
  try {
    const stagedSource = join(tmp, 'staged-source')
    const stagedHw = join(tmp, 'staged-hw')
    const storeRoot = join(tmp, 'store')
    const outDir = join(tmp, 'out')
    writeFileSync(join(tmp, 'dummy'), '')
    const { mkdirSync, readFileSync } = await import('node:fs')
    mkdirSync(stagedSource, { recursive: true })
    mkdirSync(stagedHw, { recursive: true })
    writeFileSync(join(stagedSource, 'chapter.html'), '<html><body><h1>Source Chapter</h1><h2>Sec 1</h2></body></html>')
    writeFileSync(join(stagedHw, 'hw.html'), '<html><body><h1>Homework</h1><h2>Prob 1</h2></body></html>')

    await retainArtifact({
      project: 'demo-proj',
      root: 'chapter.qmd',
      branch: 'main',
      fromDir: stagedSource,
      sourceRevision: 'rev1',
      tldaRole: 'source',
      storeRoot,
    })
    await retainArtifact({
      project: 'demo-proj',
      root: 'hw.qmd',
      branch: 'main',
      fromDir: stagedHw,
      sourceRevision: 'rev1',
      storeRoot,
    })

    const report = linkBook({
      project: 'demo-proj',
      branch: 'main',
      declaredRoots: ['chapter.qmd', 'hw.qmd'],
      into: outDir,
      storeRoot,
      log: () => {},
    })

    assert.equal(report.pages.length, 2)
    assert.equal(report.pages[0].tldaRole, 'source')
    assert.equal(report.pages[0].source?.role, 'source')
    assert.equal(report.pages[1].tldaRole, undefined)
    assert.equal(report.pages[1].source?.role, undefined)

    const pageInfo = JSON.parse(readFileSync(join(outDir, 'page-info.json'), 'utf8'))
    assert.equal(pageInfo[0].tldaRole, 'source')
    assert.equal(pageInfo[1].tldaRole, undefined)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('tlda-role main and an absent role are not source-accounted; only source is', () => {
  const pages = [
    { file: 'deck.html', tldaRole: 'main', source: { file: 'decks/lecture.qmd' } },
    { file: 'homework/old.html', tldaRole: 'source', source: { file: 'homework/old.qmd' } },
    { file: 'homework/new.html', tldaRole: 'main', source: { file: 'homework/new.qmd' } },
    { file: 'decks/notes.html', source: { file: 'decks/notes.qmd' } },
  ]
  const recognized = recognizeExplicitSourcePages({ docFormat: 'slides', pages, pageInfos: pages, cardEndpoints: [] })
  assert.deepEqual([...recognized], [2])

  const dir = mkdtempSync(join(tmpdir(), 'tlda-role-states-'))
  try {
    writeFileSync(join(dir, 'main.qmd'), '---\ntitle: Deck\ntlda-role: main\n---\n')
    writeFileSync(join(dir, 'source.qmd'), '---\ntlda:\n  role: source\n---\n')
    writeFileSync(join(dir, 'notes.qmd'), '---\ntitle: notes\n---\n')
    assert.equal(readQuartoRootRole(dir, 'main.qmd'), 'main')
    assert.equal(readQuartoRootRole(dir, 'source.qmd'), 'source')
    assert.equal(readQuartoRootRole(dir, 'notes.qmd'), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

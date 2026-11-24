import test from 'node:test'
import assert from 'node:assert/strict'
import {
  projectTargets, targetPageCount, pageOffsetFor, resolveLineAcrossRoots,
  parseLookupKey, scanLinesOnGlobalPage, resolveLabelAcrossRoots, describeLookups,
} from './root-lookup.mjs'

// A two-root paper: a 3-page manuscript plus a 5-page supplementary appendix.
// Appendix pages are global pages 4-8; appendix_e.tex lines live only in the
// supplementary lookup, as served evidence showed for the live project.
const manuscript = {
  lines: {
    12: { page: 1, x: 10, y: 20, content: 'manuscript line 12' },
    'intro.tex:30': { page: 2, x: 5, y: 6, content: 'intro line 30' },
  },
  meta: { texFile: 'manuscript.tex', inputFiles: ['intro.tex'] },
}
const supplementary = {
  lines: {
    7: { page: 1, x: 11, y: 21, content: 'appendix root line 7' },
    'appendix_e.tex:174': { page: 2, x: 99, y: 367.8, content: 'lemma step' },
  },
  meta: { texFile: 'supplementary_appendix.tex', inputFiles: ['appendix_e.tex'] },
}
const entries = [
  { texBase: 'manuscript', mainFile: 'manuscript.tex', pages: 3, lookup: manuscript },
  { texBase: 'supplementary_appendix', mainFile: 'supplementary_appendix.tex', pages: 5, lookup: supplementary },
]

test('a secondary-root file:line resolves with global page and root identity', () => {
  assert.deepEqual(resolveLineAcrossRoots(entries, 'appendix_e.tex', 174), {
    page: 5, localPage: 2, x: 99, y: 367.8, content: 'lemma step',
    texFile: 'supplementary_appendix.tex', texBase: 'supplementary_appendix',
    targetIndex: 1, matchedFile: 'appendix_e.tex', line: 174,
  })
})

test('a primary-root line resolves exactly as the bare lookup did', () => {
  assert.deepEqual(resolveLineAcrossRoots(entries, undefined, 12), {
    page: 1, localPage: 1, x: 10, y: 20, content: 'manuscript line 12',
    texFile: 'manuscript.tex', texBase: 'manuscript',
    targetIndex: 0, matchedFile: null, line: 12,
  })
  const input = resolveLineAcrossRoots(entries, 'chapters/intro.tex', 30)
  assert.equal(input.page, 2)
  assert.equal(input.matchedFile, 'intro.tex')
  assert.equal(input.texBase, 'manuscript')
})

test('a file naming a root resolves that root\'s bare line, never another file\'s', () => {
  const appendixRoot = resolveLineAcrossRoots(entries, 'supplementary_appendix.tex', 7)
  assert.equal(appendixRoot.page, 4)
  assert.equal(appendixRoot.texBase, 'supplementary_appendix')
  // The secondary main file's line 12 is unmapped there; the manuscript's
  // bare line 12 must not answer for it.
  assert.equal(resolveLineAcrossRoots(entries, 'supplementary_appendix.tex', 12), null)
})

test('an unknown file keeps the legacy primary bare-line fallback', () => {
  const fellBack = resolveLineAcrossRoots(entries, 'renamed.tex', 12)
  assert.equal(fellBack.page, 1)
  assert.equal(fellBack.matchedFile, null)
  assert.equal(resolveLineAcrossRoots(entries, 'renamed.tex', 13), null)
})

test('a bare line resolves in the first root that maps it', () => {
  assert.equal(resolveLineAcrossRoots(entries, undefined, 7).texBase, 'supplementary_appendix')
  assert.equal(resolveLineAcrossRoots(entries, undefined, 999), null)
})

test('a missing target lookup is skipped, not fatal', () => {
  const partial = [entries[0], { ...entries[1], lookup: null }]
  assert.equal(resolveLineAcrossRoots(partial, 'appendix_e.tex', 174), null)
  assert.equal(resolveLineAcrossRoots(partial, undefined, 12).page, 1)
  assert.equal(resolveLineAcrossRoots([], undefined, 12), null)
})

test('targets normalize from the project record; recorded pages win for offsets', () => {
  assert.deepEqual(projectTargets({ targets: [
    { texBase: 'manuscript', mainFile: 'manuscript.tex', pages: 3 },
    { texBase: '', mainFile: 'x.tex' },
    { texBase: 'supplementary_appendix', mainFile: 'supplementary_appendix.tex', pages: 5 },
  ] }), [
    { texBase: 'manuscript', mainFile: 'manuscript.tex', pages: 3 },
    { texBase: 'supplementary_appendix', mainFile: 'supplementary_appendix.tex', pages: 5 },
  ])
  assert.equal(projectTargets({}), null)
  assert.equal(projectTargets({ targets: [{ mainFile: 'x.tex' }] }), null)
  assert.equal(targetPageCount({ pages: 3 }, manuscript), 3)
  assert.equal(targetPageCount({}, manuscript), 2, 'unrecorded pages fall back to the highest mapped page')
  assert.equal(pageOffsetFor(entries, 0), 0)
  assert.equal(pageOffsetFor(entries, 1), 3)
})

test('reverse scan finds global-page lines in every root with their files', () => {
  assert.deepEqual(scanLinesOnGlobalPage(entries, 5), [{
    file: 'appendix_e.tex', line: 174, x: 99, y: 367.8, content: 'lemma step',
    texBase: 'supplementary_appendix', targetIndex: 1, globalPage: 5,
  }])
  assert.deepEqual(scanLinesOnGlobalPage(entries, 1).map(e => [e.file, e.line]), [['manuscript.tex', 12]])
  assert.deepEqual(scanLinesOnGlobalPage(entries, 99), [])
})

test('lookup keys parse to their file and line', () => {
  assert.deepEqual(parseLookupKey('appendix_e.tex:174', supplementary), { file: 'appendix_e.tex', line: 174 })
  assert.deepEqual(parseLookupKey('12', manuscript), { file: 'manuscript.tex', line: 12 })
})

test('labels resolve exact-before-fuzzy across roots in order', () => {
  const maps = [
    { texBase: 'manuscript', map: { labels: [{ label: 'thm:main', number: '1', page: 2 }] } },
    { texBase: 'supplementary_appendix', map: { labels: [{ label: 'lem:placebo', number: 'S7.1', page: 2 }] } },
  ]
  assert.deepEqual(resolveLabelAcrossRoots(maps, 'lem:placebo'), {
    entry: { label: 'lem:placebo', number: 'S7.1', page: 2 }, texBase: 'supplementary_appendix', targetIndex: 1,
  })
  assert.equal(resolveLabelAcrossRoots(maps, 'thm:main').targetIndex, 0)
  assert.equal(resolveLabelAcrossRoots(maps, 'placebo').entry.label, 'lem:placebo', 'fuzzy still finds the appendix label')
  assert.equal(resolveLabelAcrossRoots(maps, 'nope'), null)
})

test('failure messages name every lookup checked and what it held', () => {
  assert.equal(describeLookups(entries),
    'manuscript-lookup.json (2 lines); supplementary_appendix-lookup.json (2 lines)')
  assert.equal(describeLookups([{ texBase: 'manuscript', lookup: null }]), 'manuscript-lookup.json (missing)')
  assert.equal(describeLookups([{ texBase: 'manuscript', lookup: { pages: 1 } }]), 'manuscript-lookup.json (unreadable)')
})

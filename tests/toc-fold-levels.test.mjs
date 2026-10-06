import assert from 'node:assert/strict'
import test from 'node:test'
import { computeRealLevelFolded } from '../src/panels/tocFoldPolicy.ts'

// Skip, 2026-10-02: "2 real levels, starting from the first level that has
// more than one thing, open". Each fixture pins the initial folded-index set
// for one outline shape; the fold-bites cases are the ones the old
// fold-every-parent default gets wrong.
const rows = (...levels) => levels.map(level => ({ level }))
const folded = (...levels) => [...computeRealLevelFolded(rows(...levels))]

test('a lone top wrapper does not consume a real level (deck shape)', () => {
  // chapterx1 / sectionx2 / subsectionx4: R0=section, R1=subsection.
  assert.deepEqual(
    folded('chapter', 'section', 'subsection', 'subsection', 'section', 'subsection', 'subsection'),
    [],
  )
})

test('a tex paper opens sections and subsections, leaves visible', () => {
  // sectionx2 / subsectionx3 / subsubsectionx2: R0=section, R1=subsection.
  assert.deepEqual(
    folded('section', 'subsection', 'subsubsection', 'subsection', 'section', 'subsection', 'subsubsection'),
    [],
  )
})

test('parents below the second real level start folded', () => {
  // partx2 / chapterx3 / sectionx4 / subsectionx4: R0=part, R1=chapter, so
  // the four section parents fold and everything above stays open.
  assert.deepEqual(
    folded(
      'part', 'chapter', 'section', 'subsection', 'section', 'subsection',
      'chapter', 'section', 'subsection',
      'part', 'chapter', 'section', 'subsection',
    ),
    [2, 4, 7, 11],
  )
})

test('a lone middle level does not hide a real level below it', () => {
  // sectionx2 / subsectionx1 / subsubsectionx2: R0=section, R1=subsubsection;
  // the lone subsection is a wrapper, not a fold point.
  assert.deepEqual(
    folded('section', 'section', 'subsection', 'subsubsection', 'subsubsection'),
    [],
  )
})

test('a skipped rank resolves to the next populated real level', () => {
  // chapterx3 / subsectionx6, no sections: R0=chapter, R1=subsection.
  assert.deepEqual(
    folded(
      'chapter', 'subsection', 'subsection',
      'chapter', 'subsection', 'subsection',
      'chapter', 'subsection', 'subsection',
    ),
    [],
  )
})

test('a single chain with no multiplicity stays fully open', () => {
  assert.deepEqual(folded('chapter', 'section', 'subsection'), [])
})

test('one real level with a lone chain below stays fully open', () => {
  assert.deepEqual(folded('section', 'section', 'subsection', 'subsubsection'), [])
})

test('dividers neither count nor fold', () => {
  assert.deepEqual(folded('section', 'divider', 'section', 'subsection'), [])
})

test('unknown levels are ignored', () => {
  assert.deepEqual(folded('section', 'section', 'bogus'), [])
})

test('childless rows below the open region still never fold', () => {
  // R0=part, R1=chapter; the trailing childless chapter has no fold glyph.
  assert.deepEqual(folded('part', 'part', 'chapter', 'chapter'), [])
})

test('the book path opens one real level: chapters fold until opened', () => {
  // Same part/chapter/section shape as the parents-below-R1 case, with the
  // book budget of 1: R0=part stays open, so chapters AND sections with
  // children fold. Measured live 2026-10-06: 209 rows, 26 visible.
  const items = rows(
    'part', 'chapter', 'section', 'subsection', 'section', 'subsection',
    'chapter', 'section', 'subsection',
    'part', 'chapter', 'section', 'subsection',
  )
  assert.deepEqual([...computeRealLevelFolded(items, 1)], [1, 2, 4, 6, 7, 10, 11])
})

test('book aggregate rows fold by rank, ignoring member identity', () => {
  // Same part/chapter/section shape as the parents-below-R1 case, but with
  // the targetFile the aggregate writer puts on chapter rows: the uniform
  // rule overrides the old active-chapter reopen, so every section parent
  // folds regardless of which member is active.
  const items = [
    { level: 'part', title: 'One' },
    { level: 'chapter', title: 'A', targetFile: 'a' },
    { level: 'section', title: 'A1', targetFile: 'a' },
    { level: 'part', title: 'Two' },
    { level: 'chapter', title: 'B', targetFile: 'b' },
    { level: 'section', title: 'B1', targetFile: 'b' },
    { level: 'subsection', title: 'B1i', targetFile: 'b' },
  ]
  assert.deepEqual([...computeRealLevelFolded(items)], [5])
})

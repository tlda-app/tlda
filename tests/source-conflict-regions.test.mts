/**
 * A held source conflict is shown with where it is and what is on each side.
 * These cover the region and line extraction for the three ways the editor
 * holds a conflict, and the notice built from them.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const { conflictNotice, heldConflictRegions, markerConflictRegions, regionPreviews, sidePreview } = await import('../src/shapes/source-conflict-regions')

const MARKED = [
  'intro',
  '<<<<<<< live room for p:ch.qmd',
  'my sentence',
  '=======',
  'their sentence',
  'their second line',
  '>>>>>>> accepted server source for p:ch.qmd',
  'middle',
  '<<<<<<< live room for p:ch.qmd',
  '=======',
  'only theirs',
  '>>>>>>> accepted server source for p:ch.qmd',
  'end',
].join('\n')

test('markers in the editor: each block, at the line of its opening marker', () => {
  const regions = markerConflictRegions(MARKED)
  assert.equal(regions.length, 2)
  assert.deepEqual(regions.map(r => [r.line, r.endLine]), [[2, 7], [9, 12]])
  assert.deepEqual(regions[0].yours, ['my sentence'])
  assert.deepEqual(regions[0].theirs, ['their sentence', 'their second line'])
  assert.equal(regions[0].yoursLabel, 'live room for p:ch.qmd')
  assert.equal(regions[0].theirsLabel, 'accepted server source for p:ch.qmd')
  assert.deepEqual(regions[1].yours, [])
})

test('merge view: lines are those of the side the editor shows', () => {
  // ours: intro, my sentence, middle, end
  assert.deepEqual(markerConflictRegions(MARKED, 'ours').map(r => [r.line, r.endLine]), [[2, 2], [4, 4]])
  // theirs: intro, their sentence, their second line, middle, only theirs, end
  assert.deepEqual(markerConflictRegions(MARKED, 'theirs').map(r => [r.line, r.endLine]), [[2, 3], [5, 5]])
})

test('an unterminated marker is not a region', () => {
  assert.deepEqual(markerConflictRegions('a\n<<<<<<< x\nb\n=======\nc\n'), [])
})

test('held, marker-free: each place your text differs from the accepted text', () => {
  const regions = heldConflictRegions('a\nmine\nc\nd\ne', 'a\nTHEIRS\nc\nd\ne\nadded')
  assert.deepEqual(regions.map(r => [r.line, r.endLine]), [[2, 2], [5, 5]])
  assert.deepEqual(regions[0].yours, ['mine'])
  assert.deepEqual(regions[0].theirs, ['THEIRS'])
  assert.deepEqual(heldConflictRegions('same\n', 'same\n'), [])
  const deleted = heldConflictRegions('a\nb\nc', 'a\nc')
  assert.deepEqual(deleted.map(r => [r.line, r.yours, r.theirs]), [[2, ['b'], []]])
})

test('side previews say what the side holds in a few words', () => {
  assert.equal(sidePreview([]), 'deletes these lines')
  assert.equal(sidePreview(['  hello  ']), '“hello”')
  assert.equal(sidePreview(['one', 'two', 'three']), '“one” (+2 lines)')
  assert.match(sidePreview(['x'.repeat(80)]), /…”$/)
})

test('region previews start just before where the sides differ', () => {
  const shared = 'Let $q$ be an anchor with $s_q<(1-\\delta)r^2$.'
  // An edit at the end of a long line: the shared start is elided, the difference shown.
  assert.deepEqual(regionPreviews({ yours: [`${shared} EDITOR-A`], theirs: [`${shared} PEER-A`] }), {
    yours: '“…$s_q<(1-\\delta)r^2$. EDITOR-A”',
    theirs: '“…$s_q<(1-\\delta)r^2$. PEER-A”',
  })
  assert.deepEqual(regionPreviews({ yours: ['foo bar'], theirs: ['foo X bar'] }), { yours: '“foo bar”', theirs: '“foo X bar”' })
  assert.deepEqual(regionPreviews({ yours: ['a', 'b'], theirs: [] }), { yours: '“a” (+1 line)', theirs: 'deletes these lines' })
})

test('notice: file, count, line of each region, both sides named, whole-file choice', () => {
  const notice = conflictNotice({
    file: 'ch.qmd',
    mode: 'held',
    regions: heldConflictRegions('a\nmine\nc', 'a\ntheirs\nc'),
    acceptedRevision: 'abcdef0123456789abcdef0123456789abcdef01',
    serverRows: [
      { file: 'ch.qmd', status: 'conflict', source: 'overleaf', at: '2026-11-14T09:00:00Z', owner: { participant: 'overleaf-sync' } },
      { file: 'other.qmd', status: 'conflict', owner: { participant: 'nobody' } },
      { file: 'ch.qmd', status: 'refused', owner: { participant: 'the live editor' } },
    ],
  })
  assert.equal(notice.title, 'Conflict in ch.qmd')
  assert.equal(notice.regionsLine, '1 place where your text differs from the accepted version (abcdef0):')
  assert.deepEqual(notice.regions, [{ line: 2, label: 'L2', yours: '“mine”', theirs: '“theirs”' }])
  assert.equal(notice.yoursName, 'your edit')
  assert.equal(notice.theirsName, 'the accepted version (abcdef0)')
  assert.equal(notice.reported, 'Server reports a conflict on this file from overleaf-sync via overleaf at 2026-11-14T09:00:00Z')
  assert.match(notice.choice, /whole file/)
})

test('notice in marker mode: regions with ranges; the choice fills every region', () => {
  const notice = conflictNotice({ file: 'ch.qmd', mode: 'markers', regions: markerConflictRegions(MARKED) })
  assert.equal(notice.regionsLine, '2 conflicting regions:')
  assert.deepEqual(notice.regions.map(r => r.label), ['L2–7', 'L9–12'])
  assert.equal(notice.regions[1].yours, 'deletes these lines')
  assert.equal(notice.theirsName, 'the accepted version')
  assert.equal(notice.reported, null)
  assert.match(notice.choice, /every region of the file/)
})

test('notice while the other side is unknown says what is known', () => {
  assert.equal(conflictNotice({ file: 'f', mode: 'held', regions: null }).regionsLine, 'Where: reading the accepted version…')
  assert.equal(
    conflictNotice({ file: 'f', mode: 'held', regions: null, acceptedError: 'GET source/f answered 404: nope' }).regionsLine,
    'Where: unknown — the accepted version could not be read: GET source/f answered 404: nope',
  )
})

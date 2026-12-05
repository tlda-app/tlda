import assert from 'node:assert/strict'
import test from 'node:test'
import { injectBridge } from './html-injector.mjs'
import { unpostedDecks, withUnpostedDecks } from './unposted-decks.mjs'

const INDEX = '<html><body><main><h2>Schedule</h2><table><tr><td>T Nov 3</td>'
  + '<td><a href="decks/nsw-identification-nov03.html">slides</a></td></tr>'
  + '<tr><td>Th Nov 5</td><td>Why Randomization Works</td></tr></table></main></body></html>'
const PROJECTS = [
  { name: 'nsw-identification-nov03', documentRoots: [{ path: 'decks/nsw-identification-nov03.qmd', format: 'qmd' }], pickerParent: 'course', title: 'Identification' },
  { name: 'nsw-precision-nov05', documentRoots: [{ path: 'decks/nsw-precision-nov05.qmd', format: 'qmd' }], pickerParent: 'course', title: 'nsw-precision-nov05' },
  { name: 'other-course-deck', documentRoots: [{ path: 'decks/other.qmd', format: 'qmd' }], pickerParent: 'elsewhere', title: 'Other' },
  { name: 'old-deck-copy', documentRoots: [{ path: 'decks/old.qmd', format: 'qmd' }], pickerParent: 'course', title: 'Old', archived: true },
  { name: 'a-chapter', documentRoots: [{ path: 'chapters/a-chapter.qmd', format: 'qmd' }], pickerParent: 'course', title: 'A chapter' },
  { name: 'unbound-deck', documentRoots: [{ path: 'decks/unbound.qmd', format: 'qmd' }], title: 'Unbound' },
]
const titleOf = deck => deck.name === 'nsw-precision-nov05' ? 'Why Randomization Works, Part I' : deck.title

test('a deck project the schedule does not link appears in the served index, opening its project', () => {
  const decks = unpostedDecks(INDEX, PROJECTS, 'course')
  assert.deepEqual(decks.map(deck => deck.name), ['nsw-precision-nov05'])
  const served = withUnpostedDecks(INDEX, decks, titleOf)
  assert.match(served, /<section id="tlda-unposted-decks">[\s\S]*<a href="\/\?project=nsw-precision-nov05">Why Randomization Works, Part I<\/a> \(nsw-precision-nov05\), not yet posted[\s\S]*<\/section><\/main>/)
  assert.doesNotMatch(served, /project=nsw-identification-nov03|project=other-course-deck|project=old-deck-copy|project=a-chapter|project=unbound-deck/)
})

test('the publication render of the same index carries no such section', () => {
  assert.doesNotMatch(injectBridge(INDEX, '', '', { publication: true }), /tlda-unposted-decks|not yet posted/)
})

test('an index that links every deck is served unchanged', () => {
  const all = INDEX.replace('Why Randomization Works', '<a href="decks/nsw-precision-nov05.html">slides</a>')
  assert.equal(withUnpostedDecks(all, unpostedDecks(all, PROJECTS, 'course'), titleOf), all)
})

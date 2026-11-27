// A link whose target is missing says so on the surface, and a working link
// does not: in the block 3 presenter run a link to a missing slide did exactly
// what the two working cross-deck links did, which was nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { linkPlaceMissing, linkTargetNotFoundMessage } from '../src/html-page-navigation-helpers.ts'

test('a deck with no such slide, or a page with no such section, is a missing place', () => {
  assert.equal(linkPlaceMissing('no-such-slide', { deck: true, at: null }), true)
  assert.equal(linkPlaceMissing('plot-slide', { deck: true, at: { indexh: 1, indexv: 0 } }), false)
  assert.equal(linkPlaceMissing('nowhere', { deck: false, section: false }), true)
  assert.equal(linkPlaceMissing('intro', { deck: false, section: true }), false)
  assert.equal(linkPlaceMissing(null, { deck: true, at: null }), false, 'a link to a whole deck names no place')
  // A target that could not be read is not a missing place: the page says why.
  assert.equal(linkPlaceMissing('plot-slide', { deck: false }), false)
})

test('the message names the file, the place and why', () => {
  assert.equal(linkTargetNotFoundMessage('block3-plot.html', 'no-such-slide', 'No slide no-such-slide in /docs/block3-plot/decks/block3-plot.html as served now.'),
    'Link target not found: block3-plot.html#/no-such-slide (No slide no-such-slide in /docs/block3-plot/decks/block3-plot.html as served now).')
  assert.equal(linkTargetNotFoundMessage('notes.html', null, 'no open page or project document matches it'),
    'Link target not found: notes.html (no open page or project document matches it).')
  assert.equal(linkTargetNotFoundMessage(null, null), 'Link target not found: that link.')
})

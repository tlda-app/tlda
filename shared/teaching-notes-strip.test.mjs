import assert from 'node:assert/strict'
import test from 'node:test'

import { stripTeachingNotes } from './teaching-notes-strip.mjs'

test('presenter notes and .discussion blocks are cut out, nested ones with them, and nothing else changes', () => {
  const page = '<!doctype html><html><head><title>Deck</title></head><body>\n'
    + '<section id="s1"><h2>One</h2><p>Shown.</p><aside class="notes"><p>Say this aloud.</p><div class="discussion"><p>nested</p></div></aside></section>\n'
    + '<div class="callout discussion" id="d1"><div><p>Agent note</p></div></div>\n'
    + '<p class="discussions-are-fine">Kept: a different class.</p><aside class="footnotes">Kept.</aside>\n'
    + '</body></html>\n'
  const { html, removed } = stripTeachingNotes(page)
  assert.equal(removed, 2)
  assert.equal(html, '<!doctype html><html><head><title>Deck</title></head><body>\n'
    + '<section id="s1"><h2>One</h2><p>Shown.</p></section>\n'
    + '\n'
    + '<p class="discussions-are-fine">Kept: a different class.</p><aside class="footnotes">Kept.</aside>\n'
    + '</body></html>\n')
  assert.deepEqual(stripTeachingNotes(html), { html, removed: 0 }, 'stripping again changes nothing')
})

test('a chapter or homework page\'s notes are a div, and a note callout is not notes', () => {
  const page = '<main><p>Kept.</p><div class="notes"><p>NOTES-TEXT</p></div>'
    + '<div class="callout callout-style-simple callout-note"><p>A note callout, kept.</p></div></main>'
  const { html, removed } = stripTeachingNotes(page)
  assert.equal(removed, 1)
  assert.doesNotMatch(html, /NOTES-TEXT/)
  assert.match(html, /callout-note/)
})

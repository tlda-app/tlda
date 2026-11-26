import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { currentSpeakerNoteLine } from '../src/deckLibrarySpeakerNote'

function noteAt(content: string) {
  const slide = new JSDOM(`<section>${content}</section>`).window.document.querySelector('section')!
  return currentSpeakerNoteLine(slide, 'deck.qmd')
}
const note = (line: number) => `<aside class="notes"><p data-source-line="${line}">Note</p></aside>`

test('a fragment supplies its own note, or Reveal keeps the default', () => {
  assert.equal(noteAt(note(4) + `<div class="fragment current-fragment">${note(12)}</div>`), 12)
  assert.equal(noteAt(note(4) + '<div class="fragment current-fragment">First</div>'), 4)
  assert.equal(noteAt(note(4) + `<div class="fragment">${note(12)}</div>`), 4)
})

test('unmarked, foreign, text-only and ambiguous notes do not select a card', () => {
  assert.equal(noteAt(note(4) + note(9)), null)
  assert.equal(noteAt(note(4) + '<div class="fragment current-fragment" data-notes="Text only"></div>'), null)
  assert.equal(noteAt('<aside class="notes"><p>Unmarked</p></aside>'), null)
  assert.equal(noteAt(note(7).replace('<p ', '<p data-source-file="other.qmd" ')), null)
})

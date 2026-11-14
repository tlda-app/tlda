import assert from 'node:assert/strict'
import test from 'node:test'
import { parseDocPlace } from '../shared/doc-place.mjs'

test('a place link names a line, a range, a line in an include, or a slide at a frame', () => {
  assert.deepEqual(parseDocPlace('/docs/p/decks/d.html#L420').place, { kind: 'line', line: 420 })
  assert.deepEqual(parseDocPlace('/docs/p/t.html#L12-L40').place, { kind: 'line', line: 12, endLine: 40 })
  assert.deepEqual(parseDocPlace('/docs/p/t.html#L12-40').place, { kind: 'line', line: 12, endLine: 40 })
  assert.deepEqual(parseDocPlace('/docs/p/c.html#L12@shared/code.qmd').place, { kind: 'line', line: 12, file: 'shared/code.qmd' })
  assert.deepEqual(parseDocPlace('/docs/p/decks/d.html#their-peers').place, { kind: 'slide', slideId: 'their-peers' })
  assert.deepEqual(parseDocPlace('/docs/p/decks/d.html#/their-peers').place, { kind: 'slide', slideId: 'their-peers' })
  assert.deepEqual(parseDocPlace('/docs/p/decks/d.html#their-peers:frame-3').place, { kind: 'slide', slideId: 'their-peers', frame: 3 })
  assert.deepEqual(parseDocPlace('/docs/p/decks/d.html#/their-peers:frame-3').place, { kind: 'slide', slideId: 'their-peers', frame: 3 })
  const pinned = parseDocPlace('https://host.example/docs/p/history/shadow-abc1234/quarto/decks/d.html#to-an-extent')
  assert.equal(pinned.url, '/docs/p/history/shadow-abc1234/quarto/decks/d.html')
  assert.equal(pinned.version, 'abc1234')
  assert.equal(parseDocPlace('/docs/p/d.html').place, null)
  assert.equal(parseDocPlace('/docs/p/d.html#').place, null, 'an empty fragment is the page itself')
})

test('a Reveal slash-hash names the same slide', () => {
  assert.deepEqual(parseDocPlace('/docs/p/decks/d.html#/their-peers').place, { kind: 'slide', slideId: 'their-peers' })
  assert.deepEqual(parseDocPlace('/docs/p/decks/d.html#/their-peers:frame-2').place, { kind: 'slide', slideId: 'their-peers', frame: 2 })
  assert.equal(parseDocPlace('/docs/p/decks/d.html#/3'), null, 'a slide index is not a slide id')
})

test('anything else is not a place', () => {
  assert.equal(parseDocPlace('/docs/p/d.html#1bad'), null)
  assert.equal(parseDocPlace('/elsewhere/d.html#L3'), null)
  assert.equal(parseDocPlace('/docs/p/d.qmd#L3'), null)
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { leanPage } from '../src/classroom/paperLeanSource.tsx'

// Fixed-width measurement, as the card's code font is: 7.2 px a character.
const measure = text => Array.from(text).length * 7.2
const page = (text, names = {}) => leanPage({ text, path: 'checks/main/a.lean', start: 1, end: 1, name: null, part: '', status: 'matched', revision: 'c'.repeat(40), names, measure })
const rowWidth = 560 - 58 - 10 - 4

test('a long custom cleveref name wraps in linked pieces; one is the destination', () => {
  const long = 'An exceedingly long custom remark name that the paper chose for its cleveref type 3'
  const { references } = page('-- see \\Cref{rem:x} here\n', { 'rem:x': long })
  assert.ok(references.length >= 2, JSON.stringify(references))
  assert.ok(references.every(reference => reference.label === 'rem:x'))
  assert.deepEqual(references.map(reference => reference.piece), references.map((_, index) => index))
  assert.equal(references.map(reference => reference.text).join(''), long)
  for (const reference of references) assert.ok(measure(reference.before) + measure(reference.text) <= rowWidth, JSON.stringify(reference))
})

test('a reference that fits a row stays whole and unchanged', () => {
  const { references } = page('-- see \\ref{lem:x} here\n')
  assert.deepEqual(references.map(({ label, text, piece, before }) => ({ label, text, piece, before })), [{ label: 'lem:x', text: '\\ref{lem:x}', piece: undefined, before: '-- see ' }])
})

import assert from 'node:assert/strict'
import test from 'node:test'

import { formatNote } from './format-annotation.mjs'

test('plain note renders without choice lines', () => {
  const out = formatNote({ color: 'orange', sortLine: 5, text: 'hello' })
  assert.equal(out, '[note] orange L5\n  "hello"')
})

test('unselected choices list without a selected line', () => {
  const out = formatNote({
    color: 'orange', sortLine: 5, text: 'pick one',
    choices: ['alpha', 'beta'], selectedChoice: -1,
  })
  assert.equal(out, '[note] orange L5\n  "pick one"\n  choices: alpha | beta')
})

test('selected choice shows the chosen text', () => {
  const out = formatNote({
    color: 'orange', sortLine: 5, text: 'pick one',
    choices: ['alpha', 'beta'], selectedChoice: 1,
  })
  assert.equal(out, '[note] orange L5\n  "pick one"\n  choices: alpha | beta\n  selected: beta')
})

test('missing or out-of-range selection shows no selected line', () => {
  for (const selectedChoice of [undefined, null, -1, 2, 99, 0.5, '1', NaN]) {
    const out = formatNote({
      color: 'orange', sortLine: 5, text: 'pick one',
      choices: ['alpha', 'beta'], selectedChoice,
    })
    assert.equal(out, '[note] orange L5\n  "pick one"\n  choices: alpha | beta')
  }
})

test('reading choices preserves author text, document links, and the note object', () => {
  const text = 'Keep **these words**, $x^2$, and [the passage](/docs/reading/chapter.html#L42).\nSecond line.'
  const note = Object.freeze({
    color: 'orange', sortLine: 42, file: 'chapter.md', text,
    choices: Object.freeze(['Keep $x^2$', 'Read [the passage](/docs/reading/chapter.html#L42)']),
    selectedChoice: 0,
  })
  assert.equal(formatNote(note), `[note] orange L42 chapter.md\n  "${text}"\n  choices: Keep $x^2$ | Read [the passage](/docs/reading/chapter.html#L42)\n  selected: Keep $x^2$`)
  assert.equal(note.text, text)
  assert.equal(note.selectedChoice, 0)
})

test('empty choices leave existing page-only note output unchanged', () => {
  assert.equal(formatNote({ page: 2, text: 'unchanged', choices: [], selectedChoice: 0 }), '[note] yellow p2\n  "unchanged"')
})

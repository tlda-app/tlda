'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { strayAnswers } = require('../src/submission')
const { visualSave } = require('./visual-save')

const handout = fs.readFileSync(path.join(__dirname, '../../../tests/fixtures/week0-homework.handout.qmd'), 'utf8')

test('a visual-mode save of the untouched handout has no stray answers', () => {
  const saved = visualSave(handout)
  assert.notEqual(saved, handout, 'the save must actually re-serialise something')
  assert.deepEqual(strayAnswers(saved, handout), [])
})

test('a real answer under the box is still found after a visual-mode save', () => {
  const misplaced = handout.replace(
    /(::: \{#ans-exr-properties-1 \.callout-answer\}\n\n\*\(your answer here\)\*\n\n:::\n)/,
    '$1\nNo, because it is the square root of an average of squares.\n',
  )
  assert.notEqual(misplaced, handout)
  const found = strayAnswers(visualSave(misplaced), handout)
  assert.deepEqual(found.map(item => item.id), ['ans-exr-properties-1'])
  assert.match(found[0].firstLine, /^No, because it is the square root/)
})

test('a short unboxed answer typed under a box is caught', () => {
  const misplaced = handout.replace(
    /(::: \{#ans-exr-properties-1 \.callout-answer\}\n\n\*\(your answer here\)\*\n\n:::\n)/,
    '$1\n5\n',
  )
  assert.notEqual(misplaced, handout)
  for (const submitted of [misplaced, visualSave(misplaced)]) {
    assert.deepEqual(strayAnswers(submitted, handout).map(item => [item.id, item.firstLine]), [['ans-exr-properties-1', '5']])
  }
})

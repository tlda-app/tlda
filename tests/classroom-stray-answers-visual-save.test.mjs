import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { strayAnswers } from '../server/lib/classroom-submission.mjs'

// The server keeps its own copy of the extension's stray-answer rule. The same
// visual-mode save that the extension's test applies must not read the week 0
// handout's own narrative as a student's misplaced answer here either.
const { visualSave } = createRequire(import.meta.url)('../extensions/tlda-classroom-positron/test/visual-save.js')
const handout = fs.readFileSync(new URL('./fixtures/week0-homework.handout.qmd', import.meta.url), 'utf8')

test('the server rule accepts a visual-mode save of the untouched handout', () => {
  assert.deepEqual(strayAnswers(visualSave(handout), handout), [])
})

test('the server rule still finds a real answer under the box after a visual-mode save', () => {
  const misplaced = handout.replace(
    /(::: \{#ans-exr-properties-1 \.callout-answer\}\n\n\*\(your answer here\)\*\n\n:::\n)/,
    '$1\nNo, because it is the square root of an average of squares.\n',
  )
  assert.deepEqual(strayAnswers(visualSave(misplaced), handout).map(item => item.id), ['ans-exr-properties-1'])
})

test('the server rule catches a short unboxed answer typed under a box', () => {
  const misplaced = handout.replace(
    /(::: \{#ans-exr-properties-1 \.callout-answer\}\n\n\*\(your answer here\)\*\n\n:::\n)/,
    '$1\n5\n',
  )
  assert.notEqual(misplaced, handout)
  for (const submitted of [misplaced, visualSave(misplaced)]) {
    assert.deepEqual(strayAnswers(submitted, handout).map(item => [item.id, item.firstLine]), [['ans-exr-properties-1', '5']])
  }
})

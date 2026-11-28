import test from 'node:test'
import assert from 'node:assert/strict'
import { strayAnswers } from '../server/lib/classroom-submission.mjs'

/**
 * `strayAnswers` decides whether text under an unanswered answer box is the
 * student's or the document's own narrative, by asking whether the line appears
 * in the frozen template. Setup freezes the homework master QMD. A hand-in is
 * the handout: the master with each solution block replaced by an empty answer
 * box and everything else unchanged. Both are written out here as text; no
 * course generator runs.
 */
const master = [
  '---', 'title: Homework 1', '---', '',
  '::: {#exr-sum .callout-exercise}', 'Add the first ten positive integers.', ':::', '',
  '::: {.callout-solution}', 'Fifty-five, by pairing the ends.', ':::', '',
  'Pairing the ends is worth remembering; it generalizes to any arithmetic series.', '',
].join('\n')
const handout = [
  '---', 'title: Homework 1', '---', '',
  '::: {#exr-sum .callout-exercise}', 'Add the first ten positive integers.', ':::', '',
  '::: {#ans-sum .callout-answer}', '', ':::', '',
  'Pairing the ends is worth remembering; it generalizes to any arithmetic series.', '',
].join('\n')

test('the frozen master accepts a correct hand-in and still finds a typed answer under an empty box', () => {
  // A hand-in with its box still empty and the document's own narrative under it.
  const submission = handout
  assert.match(submission, /\{#ans-sum[^}]*\}\n\n:::/, 'the hand-in carries an empty answer box')
  assert.deepEqual(strayAnswers(submission, master), [], 'the master QMD accepts a correct hand-in')
  assert.deepEqual(strayAnswers(submission, handout), [], 'the handout QMD accepts it too')

  // Positive control: an answer typed under the empty box is found against the
  // master, so a green result is not an instrument that cannot fire.
  const misplaced = submission.replace(/(\{#ans-sum[^}]*\}\n\n:::\n)/, '$1\nThe sum is 5050.\n')
  assert.notEqual(misplaced, submission)
  const stray = strayAnswers(misplaced, master)
  assert.equal(stray.length, 1, 'a typed answer under the box is found')
  assert.equal(stray[0].id, 'ans-sum')
})

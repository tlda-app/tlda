import assert from 'node:assert/strict'
import test from 'node:test'

import { distinctErrors, splitErrorMessage } from '../src/pills/build-error-message.mjs'

// The message a failed render of a book chapter recorded (read from
// build/errors on 2026-10-10): the sentence promising output, a label, the
// cause, a stack. The pill kept line one and so showed none of the cause.
const render = '[quarto] exams/x.qmd: exited with status 1. Its last output was:\n' +
  'stderr:\nERROR: Unsupported project type tlda\n\nStack trace:\n    at projectType (file:///Applications/quarto/bin/quarto.js:1:1)'
const firstLineOnly = m => String(m).split('\n')[0]

test('the cause reads in the head, the stack follows in the rest', () => {
  const { head, rest } = splitErrorMessage(render)
  assert.match(head, /ERROR: Unsupported project type tlda/)
  assert.ok(rest.length > 0, 'something follows the cause')
})

test('the instrument sees the defect: the old first-line rule loses the cause', () => {
  assert.doesNotMatch(firstLineOnly(render), /Unsupported project type/)
})

test('terminal colour codes are not shown', () => {
  const { head } = splitErrorMessage('full stderr:\n\u001b[91mERROR: boom\u001b[39m')
  assert.equal(head, 'full stderr:\nERROR: boom')
})

test('the LaTeX prefix cleanup survives', () => {
  assert.equal(splitErrorMessage('! LaTeX Error: File `x.sty\' not found.').head, "File `x.sty' not found.")
  assert.equal(splitErrorMessage('! Undefined control sequence.').head, 'Undefined control sequence.')
})

test('a one-line message has no rest', () => {
  assert.deepEqual(splitErrorMessage('Missing $ inserted.'), { head: 'Missing $ inserted.', rest: '' })
})

test('identical entries collapse, distinct ones and different lines do not', () => {
  const a = { message: render }
  assert.equal(distinctErrors([a, { message: 'other' }, { ...a }]).length, 2)
  assert.equal(distinctErrors([{ message: 'm', line: 1 }, { message: 'm', line: 2 }]).length, 2)
})

test('frames inside Quarto are hidden and counted; the cause stays', () => {
  const { head, rest } = splitErrorMessage(render)
  assert.match(head, /ERROR: Unsupported project type tlda/)
  assert.doesNotMatch(rest, /quarto\.js/)
  assert.doesNotMatch(rest, /^Stack trace:/m)
  assert.match(rest, /\(1 stack frame inside Quarto hidden\)/)
})

test('frames in tlda\'s own code are kept', () => {
  const mixed = 'ERROR: boom\nStack trace:\n    at a (file:///Applications/quarto/bin/quarto.js:1:1)\n' +
    '    at b (file:///x/bin/build-worker.mjs:552:27)'
  const { rest } = splitErrorMessage(mixed)
  assert.match(rest, /build-worker\.mjs:552:27/)
  assert.match(rest, /^Stack trace:/m)
  assert.match(rest, /\(1 stack frame inside Quarto hidden\)/)
})

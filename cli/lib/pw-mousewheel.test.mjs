import test from 'node:test'
import assert from 'node:assert/strict'

import { rewriteMousewheel } from './pw.mjs'

// playwright-cli's argv parser reads a negative mousewheel delta as
// clustered short flags (-250 → "Unknown options: --0, --2, --5") and
// sends nothing. rewriteMousewheel inserts the `--` terminator before
// the first negative delta so `pw mousewheel -250 0` parses.

test('negative dx gets a -- terminator before it', () => {
  assert.deepEqual(rewriteMousewheel(['-250', '0']), ['--', '-250', '0'])
})

test('negative dy gets a -- terminator before it', () => {
  assert.deepEqual(rewriteMousewheel(['0', '-250']), ['0', '--', '-250'])
})

test('both deltas negative: one terminator before the first', () => {
  assert.deepEqual(rewriteMousewheel(['-10', '-20']), ['--', '-10', '-20'])
})

test('fractional negative delta counts as a number', () => {
  assert.deepEqual(rewriteMousewheel(['-0.5', '0']), ['--', '-0.5', '0'])
})

test('non-negative deltas pass through untouched', () => {
  assert.deepEqual(rewriteMousewheel(['250', '0']), ['250', '0'])
})

test('an existing -- is not doubled', () => {
  assert.deepEqual(rewriteMousewheel(['--', '-250', '0']), ['--', '-250', '0'])
})

test('empty args pass through untouched', () => {
  assert.deepEqual(rewriteMousewheel([]), [])
})

test('a dash-led non-number is left for playwright-cli to reject', () => {
  assert.deepEqual(rewriteMousewheel(['-x', '0']), ['-x', '0'])
})

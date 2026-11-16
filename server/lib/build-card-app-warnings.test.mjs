import assert from 'node:assert/strict'
import test from 'node:test'

import { appBuildWarnings } from './build-runner.mjs'

// The success card carries the app's own checks (`[qmd] <file>: WARN: ...`),
// not compiler noise: a canvas-marks figure that cannot calibrate reached
// /build/status and not the card (2026-11-16).
test('only the app\'s own WARN lines go on the success card, at most five', () => {
  const app = n => ({ message: `decks/d${n}.qmd: WARN: canvas-marks figure "g${n}": no <circle> elements`, file: `decks/d${n}.qmd`, line: null })
  const warnings = [
    app(1),
    { message: 'Overfull \\hbox (3.2pt too wide) in paragraph at lines 10--12', file: 'main.tex', line: 10 },
    { message: 'WARN: unattributed check', file: null, line: null },
    { message: 'unattributed (render): WARN: something', file: null, line: null },
    app(2), app(3), app(4), app(5),
  ]
  const kept = appBuildWarnings(warnings)
  assert.equal(kept.length, 5, 'capped like the failure card')
  assert.equal(kept.some(w => /Overfull/.test(w.message)), false, 'compiler warnings stay off the card')
  assert.deepEqual(kept.slice(0, 3).map(w => w.message), [warnings[0].message, warnings[2].message, warnings[3].message],
    'attributed, bare and unattributed app warnings all count')
  assert.deepEqual(appBuildWarnings(undefined), [])
})

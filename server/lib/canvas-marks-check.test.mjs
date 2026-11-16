import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { canvasMarksFigureWarnings } from './canvas-marks-check.mjs'

// The conditioning deck's declaration (11-13): ten guide points over a grid
// that draws a dodged pair of circles in every slot.
const declaration = figure => [
  '<section><div class="canvas-marks" data-ojs-name="taster_po" data-guides="1,0 2,0 3,0 4,0 5,0 6,1 7,1 8,1 9,1 10,1">',
  `<div class="cell"><img data-src="deck_files/figure-revealjs/${figure}"></div></div></section>`,
].join('')
const svglite = [0, 1].flatMap(y => Array.from({ length: 10 }, (_, i) => i + 1)
  .flatMap(j => [j - 0.14, j + 0.14].map(x => `<circle cx='${(50 * x + 10).toFixed(2)}' cy='${100 - 90 * y}' r='3'/>`)))
// What a `fig-format: svg` Cairo device writes instead: circles as paths.
const cairo = '<path d="M 10 10 C 11 9 12 9 13 10 Z"/><path d="M 0 0 L 5 5"/>'

test('a declared figure is checked against the SVG this render wrote', () => {
  const dir = mkdtempSync(join(tmpdir(), 'canvas-marks-check-'))
  try {
    mkdirSync(join(dir, 'deck_files/figure-revealjs'), { recursive: true })
    writeFileSync(join(dir, 'deck_files/figure-revealjs/grid-svglite.svg'), `<svg viewBox="0 0 600 120">${svglite.join('')}</svg>`)
    writeFileSync(join(dir, 'deck_files/figure-revealjs/grid-cairo.svg'), `<svg viewBox="0 0 600 120">${cairo}</svg>`)

    writeFileSync(join(dir, 'ok.html'), declaration('grid-svglite.svg'))
    assert.deepEqual(canvasMarksFigureWarnings(join(dir, 'ok.html')), [], 'ten guides over dodged circles calibrate')

    writeFileSync(join(dir, 'cairo.html'), declaration('grid-cairo.svg'))
    const [warning, ...rest] = canvasMarksFigureWarnings(join(dir, 'cairo.html'))
    assert.equal(rest.length, 0)
    assert.match(warning, /^canvas-marks figure "taster_po": the figure has no <circle> elements/)
    assert.match(warning, /svglite/, 'the warning names the device that works')

    writeFileSync(join(dir, 'none.html'), '<section><p>no figure</p></section>')
    assert.deepEqual(canvasMarksFigureWarnings(join(dir, 'none.html')), [], 'a page without a declaration says nothing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

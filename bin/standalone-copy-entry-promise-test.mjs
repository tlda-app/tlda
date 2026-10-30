/**
 * The standalone copy must not tell a reader to enter data below unless the
 * slide actually gives them somewhere to do it.
 *
 * pic-route-reviewer found the predicate counting the documented pattern's own
 * Drawing/Typed radio as data entry, so a slide carrying only that selector
 * still got the promise. These cases are the positive one it must keep and the
 * negative one it had been failing, exercised against a real DOM with the same
 * function the copied page receives.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

const { offersEntry } = await import('./standalone-copy.mjs')

/** A grid, inside a slide, with whatever controls the case is about. */
function slideWith(innerHtml) {
  const dom = new JSDOM(`<!doctype html><body><section>
    <div class="canvas-marks" data-ojs-name="georgia_sample"><img src="grid.svg"></div>
    ${innerHtml}
  </section></body>`)
  return dom.window.document.querySelector('.canvas-marks')
}

const SOURCE_RADIOS = `
  <form>
    <label>Data source</label>
    <label><input type="radio" name="src" value="0">Drawing</label>
    <label><input type="radio" name="src" value="1" checked>Typed</label>
  </form>`

test('a source selector alone is not somewhere to enter observations', () => {
  assert.equal(offersEntry(slideWith(SOURCE_RADIOS)), false)
})

test('a grid with no controls at all offers no entry', () => {
  assert.equal(offersEntry(slideWith('')), false)
})

test('a textarea beside the selector is entry', () => {
  assert.equal(offersEntry(slideWith(`${SOURCE_RADIOS}<textarea rows="4"></textarea>`)), true)
})

test('a webR editable cell is entry', () => {
  assert.equal(offersEntry(slideWith('<div class="exercise-editor"><div class="cm-content"></div></div>')), true)
})

test('a text input is entry and a checkbox or button is not', () => {
  assert.equal(offersEntry(slideWith('<input type="text">')), true)
  assert.equal(offersEntry(slideWith('<input>')), true, 'a typeless input defaults to text')
  assert.equal(offersEntry(slideWith('<input type="number">')), true)
  assert.equal(offersEntry(slideWith('<input type="checkbox">')), false)
  assert.equal(offersEntry(slideWith('<input type="button" value="Run">')), false)
  assert.equal(offersEntry(slideWith('<button>Use these</button>')), false)
  assert.equal(offersEntry(slideWith('<select><option>a</option></select>')), false)
})

test('disabled and hidden controls are not entry', () => {
  assert.equal(offersEntry(slideWith('<textarea disabled></textarea>')), false)
  assert.equal(offersEntry(slideWith('<input type="text" disabled>')), false)
  assert.equal(offersEntry(slideWith('<input type="hidden" value="x">')), false)
})

test('an author can name their own entry control', () => {
  assert.equal(offersEntry(slideWith('<div data-canvas-marks-entry></div>')), true)
})

test('another slide\'s textarea does not count as this slide\'s', () => {
  const dom = new JSDOM(`<!doctype html><body>
    <section><div class="canvas-marks" data-ojs-name="a"><img src="grid.svg"></div>${SOURCE_RADIOS}</section>
    <section><textarea></textarea></section>
  </body>`)
  assert.equal(offersEntry(dom.window.document.querySelector('.canvas-marks')), false)
})

test('a page with no section at all still answers from the body', () => {
  const dom = new JSDOM('<!doctype html><body><div class="canvas-marks" data-ojs-name="a"><img src="g.svg"></div><textarea></textarea></body>')
  assert.equal(offersEntry(dom.window.document.querySelector('.canvas-marks')), true)
})

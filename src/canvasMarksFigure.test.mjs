import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { findFigureImage } from './canvasMarksCore.ts'

function document(html) {
  return new JSDOM(html, { url: 'https://example.test/docs/deck/slides.html' }).window.document
}

test('later Reveal figures attach from data-src before slide navigation', () => {
  const doc = document('<img src="figures/candy-survey-grid-1.svg">' +
    '<img data-src="figures/candy-experiment-grid-1.svg">' +
    '<img data-src="figures/candy-potential-grid-1.svg">')
  for (const role of ['survey', 'experiment', 'potential']) {
    const selector = `candy-${role}-grid-1`
    const expected = `https://example.test/docs/deck/figures/${selector}.svg`
    const result = findFigureImage(doc, selector)
    assert.ok(result)
    assert.equal(result.source, expected)
    if (role !== 'survey') {
      // The old src-only probe cannot find these same deferred DOM nodes.
      assert.equal(doc.querySelector(`img[src*="${selector}"]`), null)
      assert.equal(result.image.getAttribute('src'), null)
      assert.equal(result.image.getAttribute('data-src'), `figures/${selector}.svg`)
    }
  }
})

test('legacy src selection and source URL are unchanged', () => {
  const doc = document('<img src="figures/candy-lab-grid-1.svg">')
  const image = doc.querySelector('img')
  const result = findFigureImage(doc, 'candy-lab-grid-1')
  assert.equal(result.image, image)
  assert.equal(result.source, image.src)
  assert.equal(findFigureImage(doc, 'not-this-page'), null)
})

test('a loaded image source wins over its deferred attribute', () => {
  const doc = document('<img src="figures/candy-survey-grid-1.svg?v=2" data-src="figures/candy-survey-grid-1.svg">')
  assert.equal(findFigureImage(doc, 'candy-survey-grid-1').source,
    'https://example.test/docs/deck/figures/candy-survey-grid-1.svg?v=2')
})

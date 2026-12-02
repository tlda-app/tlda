import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { PAGE_SVG } from '../src/pageSvg.ts'

test("a paper page's own SVG is found past the download button's icon", () => {
  const { document } = new JSDOM(`<div data-shape-id="shape:p1">
    <div class="document-download-host">
      <button class="document-download-button"><svg viewBox="0 0 24 24"><path d="M0 0"/></svg></button>
      <div><div class="svg-page-content"><svg viewBox="-72 -72 612 792"><text>Assumption 2.2</text></svg></div></div>
    </div></div>`).window
  const shape = document.querySelector('[data-shape-id="shape:p1"]')!
  // What the snap used to read: the icon, with no text to snap to.
  assert.equal(shape.querySelector('svg')!.getAttribute('viewBox'), '0 0 24 24')
  const page = shape.querySelector(PAGE_SVG)!
  assert.equal(page.getAttribute('viewBox'), '-72 -72 612 792')
  assert.equal(page.querySelectorAll('text').length, 1)
})

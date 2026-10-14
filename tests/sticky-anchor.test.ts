import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { JSDOM } from 'jsdom'
import { solutionCalloutFor } from '../src/classroom/stickyAnchor'

describe('the solution a marking sticky sits beside', () => {
  const dom = new JSDOM(`<main>
    <div class="callout callout-exercise" id="exr-one"><div class="callout-header">Exercise 1</div></div>
    <p>between</p>
    <div class="callout callout-solution"><div class="callout-header">Solution</div><div class="callout-collapse">body one</div></div>
    <div class="callout callout-exercise" id="exr-two"><div class="callout-header">Exercise 2</div></div>
    <div class="callout callout-solution"><div class="callout-header">Solution</div><div class="callout-collapse">body two</div></div>
    <div class="callout callout-exercise" id="exr-none"></div>
  </main>`)
  const doc = dom.window.document

  it('is the first solution callout after the exercise', () => {
    assert.equal(solutionCalloutFor(doc, 'exr-one')?.textContent?.trim(), 'Solutionbody one')
    assert.equal(solutionCalloutFor(doc, 'exr-two')?.textContent?.trim(), 'Solutionbody two')
  })

  it('is nothing for an exercise without one, or an unknown exercise', () => {
    assert.equal(solutionCalloutFor(doc, 'exr-none'), null)
    assert.equal(solutionCalloutFor(doc, 'exr-missing'), null)
  })
})

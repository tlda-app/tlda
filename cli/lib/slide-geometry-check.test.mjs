import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  checkSlideGeometry,
  formatGeometryCheckReport,
  parseSlideFilter,
} from './slide-geometry-check.mjs'

describe('slide-geometry-check', () => {
  let tmpDir
  let deckHtmlPath

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-slide-geometry-test-'))
    deckHtmlPath = path.join(tmpDir, 'test-deck.html')

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Geometry Counterfactual Test Deck</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 32px;
      line-height: 1.35;
      color: #131516;
      background: #edf2f5;
    }
    .reveal {
      width: 1050px;
      height: 700px;
      position: relative;
    }
    .reveal .slides {
      width: 1050px;
      height: 700px;
      position: relative;
    }
    .reveal .slides section {
      width: 1050px;
      height: 700px;
      padding: 24px 40px;
      position: relative;
      display: none;
    }
    .reveal .slides section.present {
      display: block;
    }
    h2 {
      font-size: 46px;
      font-weight: 400;
      margin: 0 0 24px 0;
      line-height: 1.2;
    }
    ul {
      margin: 0;
      padding-left: 36px;
    }
    li {
      margin-bottom: 16px;
    }
    .step-cue {
      display: inline-block;
      white-space: nowrap;
      margin-left: 16px;
      margin-right: -400px;
      opacity: 0.45;
      font-size: 0.8em;
    }
  </style>
</head>
<body>
  <div class="reveal">
    <div class="slides">
      <!-- Slide 1 (a): Wrapped h2 title (forbidden) -->
      <section id="slide-wrapped-title" class="slide present">
        <h2>Comparing Subsample Means Across Multiple Conditioning Variables in Observational Studies</h2>
        <ul>
          <li>Short clean bullet on one line.</li>
        </ul>
      </section>

      <!-- Slide 2 (b): Single-line h2 title + authored <br> break (passes with 0 issues) -->
      <section id="slide-clean-single-line" class="slide">
        <h2>Animals eat</h2>
        <ul>
          <li>First short bullet fits easily.</li>
          <li>Is this sample big enough?<br>No: only 42% of intervals lie below the threshold.</li>
        </ul>
      </section>

      <!-- Slide 3 (c): Single-line h2 title + wrapped bullet (discouraged) -->
      <section id="slide-wrapped-bullet" class="slide">
        <h2>Survey Design</h2>
        <ul>
          <li>Even allocation is nearly optimal when the two groups have similar variances and costs per observation across the entire population of interest.</li>
        </ul>
      </section>

      <!-- Slide 4 (d): Long line ending in [Simulation]{.step-cue} extending past right margin (passes with 0 wrap/overflow flags) -->
      <section id="slide-step-cue" class="slide">
        <h2>Calibrating Intervals</h2>
        <ul>
          <li>We calibrate the confidence interval using the worst-case bound <span class="step-cue">&gt; Simulation</span></li>
        </ul>
      </section>

      <!-- Slide 5 (e): Overlapping elements + vertical overflow + fragment defect (flagged) -->
      <section id="slide-overlap-overflow" class="slide">
        <h2>Detecting Overlap and Overflow</h2>
        <p style="margin: 0; height: 120px;">Primary explanation paragraph that occupies the upper region of the slide.</p>
        <aside class="aside" style="position: absolute; top: 95px; left: 40px; width: 700px; height: 90px; background: rgba(255,0,0,0.1);">
          Aside note positioned directly on top of the primary explanation paragraph.
        </aside>
        <div class="fragment" data-fragment-index="0" style="position: absolute; top: 640px; left: 40px; width: 600px; height: 180px;">
          <p>Fragment paragraph that overflows past the 700px bottom edge of the slide.</p>
          <p>See ?@fig-missing-plot for details.</p>
        </div>
      </section>

      <!-- Slide 6 (f): Broken image + 0x0 SVG + KaTeX error -->
      <section id="slide-broken-media-tex" class="slide">
        <h2>Media and TeX Diagnostics</h2>
        <p><img src="nonexistent-figure.png" alt="Missing figure"></p>
        <p><svg id="zero-svg" width="0" height="0"></svg></p>
        <p><span class="katex-error" title="ParseError: KaTeX parse error: Undefined control sequence: \\sb*">\\E\\sb*{W_j}</span></p>
      </section>
    </div>
  </div>
</body>
</html>`
    fs.writeFileSync(deckHtmlPath, html, 'utf8')
  })

  after(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('parses slide filter specifications cleanly', () => {
    assert.equal(parseSlideFilter(null), null)
    assert.deepEqual([...parseSlideFilter(2)], [2])
    assert.deepEqual([...parseSlideFilter('1,3-5')], [1, 3, 4, 5])
  })

  it('verifies counterfactual cases (a)-(e) on a real rendered HTML deck in Chromium', async () => {
    const result = await checkSlideGeometry(deckHtmlPath, {
      viewport: { width: 1050, height: 700 },
    })

    assert.equal(result.totalSlides, 6)
    assert.equal(result.ok, false, 'Deck with forbidden issues must report ok: false')

    // (a) Slide 1: wrapped <h2> title -> forbidden title-wrap, with exact "wordA ↵ wordB" break boundary
    const slide1 = result.slides.find(s => s.slideIndex === 1)
    assert.ok(slide1)
    const s1TitleWrap = slide1.issues.find(i => i.rule === 'title-wrap')
    assert.ok(s1TitleWrap, 'Slide 1 wrapped <h2> title must be flagged as title-wrap')
    assert.equal(s1TitleWrap.severity, 'forbidden')
    assert.match(s1TitleWrap.breakBoundary, /\S+\s+↵\s+\S+/)
    assert.ok(s1TitleWrap.lines.length >= 2)
    const s1BodyWrap = slide1.issues.find(i => i.rule === 'body-wrap')
    assert.equal(s1BodyWrap, undefined, 'Slide 1 short bullet must not be flagged as body-wrap')

    // (b) Slide 2: single-line <h2> "Animals eat" + explicit <br> break in bullet -> 0 issues
    const slide2 = result.slides.find(s => s.slideIndex === 2)
    assert.ok(slide2)
    assert.equal(slide2.heading, 'Animals eat')
    assert.equal(
      slide2.issues.length,
      0,
      `Slide 2 ("Animals eat" + authored <br>) must pass with 0 issues, got: ${JSON.stringify(slide2.issues)}`
    )

    // (c) Slide 3: single-line <h2> + wrapped bullet -> discouraged body-wrap
    const slide3 = result.slides.find(s => s.slideIndex === 3)
    assert.ok(slide3)
    assert.equal(slide3.issues.filter(i => i.rule === 'title-wrap').length, 0)
    const s3BodyWrap = slide3.issues.find(i => i.rule === 'body-wrap')
    assert.ok(s3BodyWrap, 'Slide 3 wrapped bullet must be flagged as body-wrap')
    assert.equal(s3BodyWrap.severity, 'discouraged')
    assert.match(s3BodyWrap.breakBoundary, /\S+\s+↵\s+\S+/)

    // (d) Slide 4: long line ending in [Simulation]{.step-cue} extending past right margin -> 0 wrap/overflow flags!
    const slide4 = result.slides.find(s => s.slideIndex === 4)
    assert.ok(slide4)
    assert.equal(
      slide4.issues.length,
      0,
      `Slide 4 with .step-cue extending past right margin must have 0 wrap/overflow flags, got: ${JSON.stringify(slide4.issues)}`
    )

    // (e) Slide 5: overlapping elements (aside overlapping p) + vertical overflow + ?@fig-... on fragment step
    const slide5 = result.slides.find(s => s.slideIndex === 5)
    assert.ok(slide5)
    assert.equal(slide5.totalFragments, 1)
    assert.equal(slide5.frames.length, 2, 'Slide 5 must measure fragment step 0 and fragment step 1')
    const s5Overlap = slide5.issues.find(i => i.rule === 'element-overlap')
    assert.ok(s5Overlap, 'Slide 5 overlapping aside/paragraph must be flagged as element-overlap')
    assert.equal(s5Overlap.severity, 'forbidden')

    const s5Overflow = slide5.issues.find(i => i.rule === 'vertical-overflow')
    assert.ok(s5Overflow, 'Slide 5 vertical overflow at fragment step 1 must be flagged as vertical-overflow')
    assert.equal(s5Overflow.severity, 'forbidden')
    assert.equal(s5Overflow.frame, 1)

    const s5Crossref = slide5.issues.find(i => i.rule === 'broken-crossref')
    assert.ok(s5Crossref, 'Slide 5 literal ?@fig-missing-plot must be flagged as broken-crossref')
    assert.equal(s5Crossref.severity, 'forbidden')

    // (f) Slide 6: broken media + unrendered TeX
    const slide6 = result.slides.find(s => s.slideIndex === 6)
    assert.ok(slide6)
    const s6BrokenMedia = slide6.issues.filter(i => i.rule === 'broken-media')
    assert.equal(s6BrokenMedia.length, 2, 'Slide 6 must flag both missing img and 0x0 svg')
    const s6Tex = slide6.issues.find(i => i.rule === 'unrendered-tex')
    assert.ok(s6Tex, 'Slide 6 must flag .katex-error as unrendered-tex')
    assert.equal(s6Tex.severity, 'forbidden')

    const reportText = formatGeometryCheckReport(result)
    assert.match(reportText, /Slide Geometry Check: FAIL/)
    assert.match(reportText, /title-wrap/)
    assert.match(reportText, /body-wrap/)
    assert.match(reportText, /element-overlap/)
    assert.match(reportText, /vertical-overflow/)
  })
})

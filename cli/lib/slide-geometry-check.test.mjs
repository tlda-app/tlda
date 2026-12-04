import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {
  analyzeSlideProgression,
  checkSlideGeometry,
  crossSlideProgressionIssues,
  extractWordsOnlyStripFromHtml,
  extractWordsOnlyStripFromQmd,
  formatGeometryCheckReport,
  formatProgressionTable,
  formatWordsOnlyStrip,
  parseSlideFilter,
  revealSequenceIssues,
} from './slide-geometry-check.mjs'
import { formatSlideCheckReport, parseSlideCheckArgs, runSlideCheck } from '../../bin/tlda-slide-check.mjs'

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

      <!-- Slide 5 (e): Overlapping elements + fragment defect (flagged), content past the nominal height (not flagged) -->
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

      <!-- Slide 7 (g): Title + Figure + Prose below figure (passes cleanly) -->
      <section id="slide-title-figure-clean" class="slide">
        <h2>Animals eat</h2>
        <svg id="clean-fig" width="400" height="200" style="display: block; margin-bottom: 20px;">
          <rect width="400" height="200" fill="#eee" />
        </svg>
        <p>Short prose below the figure.</p>
      </section>

      <!-- Slide 8 (h): Title + Prose above figure + Figure (forbidden text-above-figure) -->
      <section id="slide-text-above-figure" class="slide">
        <h2>Animals eat</h2>
        <p>Prose placed between the title and the figure.</p>
        <svg id="bad-fig" width="400" height="200" style="display: block; margin-top: 16px;">
          <rect width="400" height="200" fill="#eee" />
        </svg>
      </section>

      <!-- Slide 9 (i): Side-by-side columns with left prose and right figure (passes cleanly) -->
      <section id="slide-columns-side-by-side" class="slide">
        <h2>Animals eat</h2>
        <div class="columns" style="display: flex; gap: 40px; align-items: flex-start;">
          <div class="column" style="width: 45%;">
            <p>Short left column text.</p>
          </div>
          <div class="column" style="width: 45%;">
            <svg id="side-fig" width="360" height="220" style="display: block;">
              <rect width="360" height="220" fill="#eee" />
            </svg>
          </div>
        </div>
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

    assert.equal(result.totalSlides, 9)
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

    // (e) Slide 5: overlapping elements (aside overlapping p) + ?@fig-... on fragment step, and content past the nominal height
    const slide5 = result.slides.find(s => s.slideIndex === 5)
    assert.ok(slide5)
    assert.equal(slide5.totalFragments, 1)
    assert.equal(slide5.frames.length, 2, 'Slide 5 must measure fragment step 0 and fragment step 1')
    const s5Overlap = slide5.issues.find(i => i.rule === 'element-overlap')
    assert.ok(s5Overlap, 'Slide 5 overlapping aside/paragraph must be flagged as element-overlap')
    assert.equal(s5Overlap.severity, 'forbidden')

    // A slide's height is unbounded: content past its nominal bottom is not a finding.
    assert.equal(slide5.issues.some(i => i.rule === 'vertical-overflow'), false,
      'Slide 5 content below the nominal slide height must not be flagged')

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

    // (g) Slide 7: Title + Figure + Prose below figure -> 0 issues
    const slide7 = result.slides.find(s => s.slideIndex === 7)
    assert.ok(slide7)
    assert.equal(slide7.issues.length, 0, `Slide 7 (TITLE + FIGURE + P) must have 0 issues, got: ${JSON.stringify(slide7.issues)}`)

    // (h) Slide 8: Title + Prose above figure + Figure -> forbidden text-above-figure
    const slide8 = result.slides.find(s => s.slideIndex === 8)
    assert.ok(slide8)
    const s8TextAboveFig = slide8.issues.find(i => i.rule === 'text-above-figure')
    assert.ok(s8TextAboveFig, 'Slide 8 prose between title and figure must be flagged as text-above-figure')
    assert.equal(s8TextAboveFig.severity, 'forbidden')

    // (i) Slide 9: Side-by-side columns -> 0 issues
    const slide9 = result.slides.find(s => s.slideIndex === 9)
    assert.ok(slide9)
    assert.equal(slide9.issues.length, 0, `Slide 9 side-by-side columns must have 0 issues, got: ${JSON.stringify(slide9.issues)}`)

    const reportText = formatGeometryCheckReport(result)
    assert.match(reportText, /Slide Geometry Check: FAIL/)
    assert.match(reportText, /title-wrap/)
    assert.match(reportText, /body-wrap/)
    assert.match(reportText, /element-overlap/)
    assert.doesNotMatch(reportText, /vertical-overflow/)
  })

  it('survives hung external subresources via domcontentloaded, waits >1.5s for slow SVGs, and reports inline HTTP/load state on broken-media', async () => {
    const openSockets = new Set()
    const extServer = http.createServer((_req, _res) => {
      // Never responds — simulates hung external CDN font/stylesheet
    })
    extServer.on('connection', sock => {
      openSockets.add(sock)
      sock.on('close', () => openSockets.delete(sock))
    })
    await new Promise(resolve => extServer.listen(0, '127.0.0.1', resolve))
    const extPort = extServer.address().port

    const deckServer = http.createServer((req, res) => {
      if (req.url === '/deck.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <link rel="stylesheet" href="http://127.0.0.1:${extPort}/hung-fonts.css">
  <style>
    body, html { margin: 0; padding: 0; font-family: sans-serif; }
    .reveal, .reveal .slides, section.slide { width: 1050px; height: 700px; position: relative; }
    section.slide { display: none; padding: 24px 40px; box-sizing: border-box; }
    section.slide.present { display: block; }
  </style>
</head>
<body>
  <div class="reveal"><div class="slides">
    <section id="s-slow-ok" class="slide present">
      <h2>Slow Valid SVG</h2>
      <p><img src="/slow-valid.svg" width="320" height="160" alt="Slow valid"></p>
    </section>
    <section id="s-broken" class="slide">
      <h2>404 and Hung Images</h2>
      <p><img src="/missing-figure.svg" width="320" height="160" alt="404 fig"></p>
      <p><img src="/hung-figure.svg" width="320" height="160" alt="Hung fig"></p>
    </section>
  </div></div>
  <script>window.__quartoBodyScriptReady = true;</script>
</body>
</html>`)
        return
      }
      if (req.url === '/slow-valid.svg') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'image/svg+xml' })
          res.end('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160"><rect width="320" height="160" fill="#2a9d8f"/></svg>')
        }, 2000)
        return
      }
      if (req.url === '/missing-figure.svg') {
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end('Not Found')
        return
      }
      if (req.url === '/hung-figure.svg') {
        // Never finishes body
        return
      }
      res.writeHead(404)
      res.end()
    })
    deckServer.on('connection', sock => {
      openSockets.add(sock)
      sock.on('close', () => openSockets.delete(sock))
    })
    await new Promise(resolve => deckServer.listen(0, '127.0.0.1', resolve))
    const deckPort = deckServer.address().port

    try {
      // 1. Slow valid SVG (2000ms > 1500ms) with hung external stylesheet and tight 4000ms navigation timeout:
      const slowOk = await checkSlideGeometry(`http://127.0.0.1:${deckPort}/deck.html`, {
        slide: 1,
        timeoutMs: 4000,
        subresourceTimeoutMs: 300,
        imageTimeoutMs: 5000,
      })
      assert.equal(slowOk.ok, true, `2000ms SVG must not trigger false broken-media: ${JSON.stringify(slowOk.issues)}`)
      assert.equal(slowOk.issues.length, 0)

      // 2. Slide 2: HTTP 404 image + hung image exceeding imageTimeoutMs (400ms) report inline src, HTTP/load state, complete, and naturalWidth:
      const brokenRes = await checkSlideGeometry(`http://127.0.0.1:${deckPort}/deck.html`, {
        slide: 2,
        timeoutMs: 4000,
        subresourceTimeoutMs: 300,
        imageTimeoutMs: 400,
      })
      assert.equal(brokenRes.ok, false)
      const mediaIssues = brokenRes.issues.filter(i => i.rule === 'broken-media')
      assert.equal(mediaIssues.length, 2)

      const missingIssue = mediaIssues.find(i => i.text === '/missing-figure.svg')
      assert.ok(missingIssue)
      assert.match(missingIssue.message, /src="\/missing-figure\.svg"/)
      assert.match(missingIssue.message, /HTTP 404/)
      assert.match(missingIssue.message, /naturalWidth=0/)

      const hungIssue = mediaIssues.find(i => i.text === '/hung-figure.svg')
      assert.ok(hungIssue)
      assert.match(hungIssue.message, /src="\/hung-figure\.svg"/)
      assert.match(hungIssue.message, /timed out while loading/)
      assert.match(hungIssue.message, /complete=false/)
      assert.match(hungIssue.message, /naturalWidth=0/)
    } finally {
      for (const s of openSockets) s.destroy()
      await Promise.all([
        new Promise(resolve => extServer.close(resolve)),
        new Promise(resolve => deckServer.close(resolve)),
      ])
    }
  })
})

describe('slide-geometry-check fragment reveal rules', () => {
  let tmpDir
  let deckHtmlPath

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-slide-reveal-test-'))
    deckHtmlPath = path.join(tmpDir, 'reveal-deck.html')
    const figure = '<svg width="320" height="160"><rect width="320" height="160" fill="#ccc" /></svg>'
    fs.writeFileSync(deckHtmlPath, `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Reveal Rules Test Deck</title>
  <style>
    html, body { margin: 0; font-family: Helvetica, Arial, sans-serif; font-size: 28px; line-height: 1.3; }
    .reveal, .reveal .slides { width: 1050px; height: 700px; position: relative; }
    .reveal .slides section { width: 1050px; height: 700px; padding: 24px 40px; box-sizing: border-box; display: none; }
    .reveal .slides section.present { display: block; }
    h2 { font-size: 40px; margin: 0 0 20px 0; }
    /* Author CSS that collapses unrevealed fragments instead of reserving their space. */
    .collapse .fragment:not(.visible) { display: none !important; }
  </style>
</head>
<body>
  <div class="reveal">
    <div class="slides">
      <section id="reveal-displaces-figure" class="slide present collapse">
        <h2>Displaced figure</h2>
        <p class="fragment">Added text pushes the figure down.</p>
        ${figure}
      </section>

      <section id="reveal-reserved-space" class="slide">
        <h2>Reserved space</h2>
        ${figure}
        <p class="fragment">Added text appears in space already reserved.</p>
        <p>Text after the reveal stays put.</p>
      </section>

      <section id="reveal-trickle" class="slide">
        <h2>Trickle</h2>
        <ul>
          <li class="fragment">First line.</li>
          <li class="fragment">Second line.</li>
          <li class="fragment">Third line.</li>
          <li class="fragment">Fourth line.</li>
        </ul>
      </section>

      <section id="reveal-normal" class="slide">
        <h2>Normal reveals</h2>
        <p>The setup stays visible throughout.</p>
        <div class="fragment">
          <ul>
            <li>One point in the group.</li>
            <li>Another point in the group.</li>
          </ul>
        </div>
        <p class="fragment">A question for the room.</p>
      </section>
    </div>
  </div>
</body>
</html>`, 'utf8')
  })

  after(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('flags reveals that move content and line-by-line trickles, and passes reserved-space and grouped reveals', async () => {
    const result = await checkSlideGeometry(deckHtmlPath, { viewport: { width: 1050, height: 700 } })
    const slide = n => result.slides.find(s => s.slideIndex === n)
    const rules = n => slide(n).issues.map(i => i.rule)

    const displaced = slide(1).issues.find(i => i.rule === 'reveal-displacement')
    assert.ok(displaced, `Slide 1 reveal that pushes the figure down must be flagged, got: ${JSON.stringify(slide(1).issues)}`)
    assert.equal(displaced.severity, 'forbidden')
    assert.equal(displaced.frame, 1)
    assert.ok(displaced.details.moved.some(m => m.label === '<svg>' && m.dy > 0), JSON.stringify(displaced.details))
    assert.match(displaced.message, /reveal-displacement/)

    assert.ok(!rules(2).includes('reveal-displacement'),
      `Slide 2 reveal into reserved space must not be flagged, got: ${JSON.stringify(slide(2).issues)}`)
    assert.ok(!rules(2).includes('line-trickle'))

    const trickle = slide(3).issues.find(i => i.rule === 'line-trickle')
    assert.ok(trickle, `Slide 3 line-by-line reveals must be flagged, got: ${JSON.stringify(slide(3).issues)}`)
    assert.equal(trickle.severity, 'discouraged')
    assert.deepEqual(trickle.details.frames, [1, 2, 3, 4])
    assert.ok(!rules(3).includes('reveal-displacement'))

    assert.equal(slide(4).totalFragments, 2)
    assert.equal(slide(4).issues.length, 0,
      `Slide 4 grouped reveals must pass with 0 issues, got: ${JSON.stringify(slide(4).issues)}`)
  })
})

describe('words-only strip and per-click progression checks', () => {
  it('extractWordsOnlyStripFromHtml preserves inline math once, strips display math/figures/tables/notes/hidden, and tracks fragment clicks and cues', async () => {
    const html = `<!doctype html><html><body><div class="reveal"><div class="slides">
      <section id="sec-1" class="slide level1"><h1>Part I</h1></section>
      <section id="story" class="slide level2">
        <h2>Core Comparison</h2>
        <div class="hidden"><p>$$ \\newcommand{\\E}{\\operatorname{E}} $$</p></div>
        <p>We compare <span class="katex"><span class="katex-mathml"><math>Y(1) - Y(0)</math></span><span class="katex-html">Y(1) - Y(0)</span></span> across groups. <span class="step-cue">Draw sample</span></p>
        <div class="katex-display"><span class="katex-html">E[Y(1) - Y(0)] = 20</span></div>
        <figure><svg viewBox="0 0 100 100"><text>Axis Label</text></svg><figcaption>Hidden from words-only</figcaption></figure>
        <table><tr><td>Cell 1</td></tr></table>
        <div class="fragment" data-fragment-index="0"><img src="frame2.svg" alt="Figure only click"></div>
        <div class="fragment" data-fragment-index="1"><p>Now the difference settles at +20 points.</p></div>
        <aside class="notes"><p>SPEAKER NOTE NEVER SHOWN</p></aside>
      </section>
    </div></div></body></html>`

    const slides = await extractWordsOnlyStripFromHtml(html)
    assert.equal(slides.length, 2)
    const story = slides[1]
    assert.equal(story.section, 'Part I')
    assert.equal(story.heading, 'Core Comparison')
    assert.deepEqual(story.baseLines, ['We compare Y(1) - Y(0) across groups.'])
    assert.deepEqual(story.baseCues, ['Draw sample'])
    assert.equal(story.clicks.length, 2)
    assert.deepEqual(story.clicks[0].lines, [], 'figure-only fragment click has no new words')
    assert.deepEqual(story.clicks[1].lines, ['Now the difference settles at +20 points.'])

    const formatted = formatWordsOnlyStrip(slides)
    assert.ok(!formatted.includes('SPEAKER NOTE'), 'notes stripped')
    assert.ok(!formatted.includes('newcommand'), 'hidden macro block stripped')
    assert.ok(!formatted.includes('Cell 1'), 'table stripped')
    assert.ok(!formatted.includes('E[Y(1) - Y(0)] = 20'), 'display math stripped')
    assert.ok(!formatted.includes('Y(1) - Y(0)Y(1)'), 'inline math not doubled by katex-mathml')
    assert.match(formatted, /\[frame 1\] \(no new words\)/)
    assert.match(formatted, /\[frame 2\] \+ Now the difference settles at \+20 points\./)
  })

  it('extractWordsOnlyStripFromQmd strips YAML, style blocks, code chunks, display math, tables, images, and notes', () => {
    const qmd = [
      '---',
      'title: "Demo Deck"',
      '---',
      '',
      '<style>',
      '.foo { color: red; }',
      '</style>',
      '',
      '# Section A',
      '',
      '## Slide One {#s1}',
      '',
      '```{r}',
      'plot(1:10)',
      '```',
      '',
      'We observe $Y_i = 1$ directly. [Reveal plot]{.step-cue}',
      '',
      '$$',
      '\\bar{Y}_1 - \\bar{Y}_0',
      '$$',
      '',
      '![alt text](plot.png)',
      '| a | b |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      '::: {.fragment}',
      'The observed gap equals the causal effect.',
      ':::',
      '',
      '::: {.notes}',
      'PRIVATE SPEAKER NOTE',
      ':::',
    ].join('\n')

    const slides = extractWordsOnlyStripFromQmd(qmd)
    assert.equal(slides.length, 3)
    const s1 = slides[2]
    assert.equal(s1.section, 'Section A')
    assert.equal(s1.heading, 'Slide One')
    assert.deepEqual(s1.baseLines, ['We observe Y_i = 1 directly.'])
    assert.deepEqual(s1.baseCues, ['Reveal plot'])
    assert.deepEqual(s1.clicks[0].lines, ['The observed gap equals the causal effect.'])
    const text = formatWordsOnlyStrip(slides)
    assert.ok(!text.includes('PRIVATE SPEAKER NOTE'))
    assert.ok(!text.includes('.foo'))
    assert.ok(!text.includes('plot(1:10)'))
    assert.ok(!text.includes('\\bar{Y}_1'))
  })

  it('flags silent-visual-math-swap when Δpic and Δmath change without prose or cue, and clears when prose or cue activates', () => {
    const baseFrame = {
      heading: 'Silent Jump',
      slideId: 'silent-jump',
      blocks: [{ domKey: 'p0', tag: 'p', isTitle: false, isAsideOrCaption: false, isMathOnly: false, wordsText: 'Static intro.', text: 'Static intro.', rect: { left: 20, top: 100, width: 400, height: 30 } }],
      pictures: [{ domKey: 'img0', tag: 'img', label: '<img>', mediaSignature: 'img:a.png', layoutRect: { left: 20, top: 200, width: 600, height: 300 } }],
      displayMath: [{ domKey: 'm0', text: 'E[Y] = 1' }],
      stepCues: [],
    }
    const silentSwapFrame = {
      ...baseFrame,
      pictures: [{ domKey: 'img1', tag: 'img', label: '<img>', mediaSignature: 'img:b.png', layoutRect: { left: 20, top: 200, width: 600, height: 300 } }],
      displayMath: [{ domKey: 'm1', text: 'E[Y|X] = 2' }],
    }
    const cuedSwapFrame = {
      ...silentSwapFrame,
      pictures: [{ domKey: 'img2', tag: 'img', label: '<img>', mediaSignature: 'img:c.png', layoutRect: { left: 20, top: 200, width: 600, height: 300 } }],
      displayMath: [{ domKey: 'm2', text: 'E[Y|X,Z] = 3' }],
      stepCues: [{ domKey: 'cue1', text: 'Condition on Z', active: true }],
    }

    const prog = analyzeSlideProgression({ slideIndex: 3, slideId: 'silent-jump' }, [baseFrame, silentSwapFrame, cuedSwapFrame])
    assert.equal(prog.steps.length, 2)
    assert.equal(prog.steps[0].silentVisualMathSwap, true)
    assert.equal(prog.steps[1].silentVisualMathSwap, false)

    const issues = revealSequenceIssues({ slideIndex: 3, slideId: 'silent-jump' }, [baseFrame, silentSwapFrame, cuedSwapFrame])
    const swaps = issues.filter(i => i.rule === 'silent-visual-math-swap')
    assert.equal(swaps.length, 1)
    assert.equal(swaps[0].severity, 'discouraged')
    assert.equal(swaps[0].frame, 1)
    assert.match(formatProgressionTable([prog], issues), /silent-visual-math-swap/)
  })

  it('flags cross-slide-figure-redraw on consecutive same-slot figures and skips across H1 section breaks', () => {
    const slot = { left: 40, top: 120, width: 900, height: 420 }
    const mkSlide = (slideIndex, heading, headingTag, sig) => ({
      slideIndex,
      slideId: `s${slideIndex}`,
      heading,
      headingTag,
      frames: [{
        pictures: sig ? [{ tag: 'img', label: '<img>', mediaSignature: sig, layoutRect: slot }] : [],
      }],
    })
    const slides = [
      mkSlide(1, 'Step A', 'h2', 'img:step-a.png'),
      mkSlide(2, 'Step B', 'h2', 'img:step-b.png'),
      mkSlide(3, 'New Section', 'h1', null),
      mkSlide(4, 'Step C', 'h2', 'img:step-c.png'),
    ]
    const issues = crossSlideProgressionIssues(slides)
    assert.equal(issues.length, 1)
    assert.equal(issues[0].rule, 'cross-slide-figure-redraw')
    assert.equal(issues[0].severity, 'discouraged')
    assert.equal(issues[0].slideIndex, 2)
  })

  it('CLI parses --words-only / --story-strip / --progression and runs fast words-only strip without browser', async () => {
    const opts = parseSlideCheckArgs(['deck.html', '--story-strip', '--progression', '--json'])
    assert.equal(opts.wordsOnly, true)
    assert.equal(opts.progression, true)
    assert.equal(opts.json, true)

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-words-only-cli-'))
    try {
      const htmlPath = path.join(tmp, 'mini.html')
      fs.writeFileSync(htmlPath, `<!doctype html><html><body><div class="reveal"><div class="slides">
        <section id="s1" class="slide level2"><h2>Hello</h2><p>First sentence.</p><p class="fragment">Second sentence.</p></section>
      </div></div></body></html>`, 'utf8')
      const res = await runSlideCheck({ target: htmlPath, wordsOnly: true })
      assert.equal(res.ok, true)
      assert.equal(res.geometry, null, 'pure --words-only skips headless browser launch')
      assert.equal(res.wordsOnlySlides.length, 1)
      const txt = formatSlideCheckReport(res)
      assert.match(txt, /Slide 1: Hello/)
      assert.match(txt, /First sentence\./)
      assert.match(txt, /\[frame 1\] \+ Second sentence\./)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('measures zero-width served .step-cue spans and treats Frame-1 jump cues as cueing their target step in Chromium', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-zero-width-cue-'))
    try {
      const svgA = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="#2c5aa0"/></svg>')
      const svgB = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="#c0392b"/></svg>')
      const htmlPath = path.join(tmp, 'cued.html')
      fs.writeFileSync(htmlPath, `<!doctype html><html><head><style>
        html, body { margin: 0; padding: 0; background: #fff; font-family: system-ui, sans-serif; }
        .reveal { width: 1280px; height: 720px; position: relative; }
        .slides > section { width: 1280px; height: 720px; position: relative; display: none; padding: 24px; box-sizing: border-box; }
        .slides > section.present { display: block; }
        .r-stack { position: relative; height: 220px; }
        .r-stack > * { position: absolute; left: 0; top: 0; }
        .fragment { opacity: 0; visibility: hidden; }
        .fragment.visible { opacity: 1; visibility: visible; }
        .fragment.fade-out { opacity: 1; visibility: visible; }
        .fragment.fade-out.visible { opacity: 0; visibility: hidden; }
        .step-cue { display: inline-block; width: 0; max-width: 0; overflow: visible; white-space: nowrap; }
      </style></head><body>
      <div class="reveal"><div class="slides">
        <section id="cued-slide" class="slide level2 present">
          <h2>Cued Plot Swap</h2>
          <div class="r-stack">
            <img class="fragment fade-out" data-fragment-index="0" src="${svgA}" width="400" height="200">
            <img class="fragment" data-fragment-index="0" src="${svgB}" width="400" height="200">
          </div>
          <div class="fragment fade-out" data-fragment-index="0"><span class="math display">E[Y] = 1</span></div>
          <div class="fragment" data-fragment-index="0"><span class="math display">E[Y|X] = 2</span></div>
          <p>Static intro. <span class="step-cue" data-cue-step="1"><span class="step-cue-label">› Draw a sample</span></span></p>
        </section>
        <section id="uncued-slide" class="slide level2">
          <h2>Uncued Plot Swap</h2>
          <div class="r-stack">
            <img class="fragment fade-out" data-fragment-index="0" src="${svgA}" width="400" height="200">
            <img class="fragment" data-fragment-index="0" src="${svgB}" width="400" height="200">
          </div>
          <div class="fragment fade-out" data-fragment-index="0"><span class="math display">E[Y] = 1</span></div>
          <div class="fragment" data-fragment-index="0"><span class="math display">E[Y|X] = 2</span></div>
          <p>Static intro without any cue.</p>
        </section>
      </div></div>
      </body></html>`, 'utf8')

      const result = await checkSlideGeometry(htmlPath)
      const cuedProg = result.progression.find(p => p.slideId === 'cued-slide')
      const uncuedProg = result.progression.find(p => p.slideId === 'uncued-slide')
      assert.ok(cuedProg && uncuedProg)
      assert.equal(cuedProg.steps[0].deltaPic, true)
      assert.equal(cuedProg.steps[0].deltaMath, true)
      assert.equal(cuedProg.steps[0].deltaWords, true, 'zero-width Frame-1 .step-cue must count as cueing step 1')
      assert.deepEqual(cuedProg.steps[0].activatedCues, ['Draw a sample'])
      assert.equal(cuedProg.steps[0].silentVisualMathSwap, false)

      assert.equal(uncuedProg.steps[0].deltaPic, true)
      assert.equal(uncuedProg.steps[0].deltaMath, true)
      assert.equal(uncuedProg.steps[0].deltaWords, false)
      assert.equal(uncuedProg.steps[0].silentVisualMathSwap, true)
      const swapIssues = result.issues.filter(i => i.rule === 'silent-visual-math-swap')
      assert.equal(swapIssues.length, 1)
      assert.equal(swapIssues[0].slideId, 'uncued-slide')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

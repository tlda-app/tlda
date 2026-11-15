import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { RATER_DIR } from '../cli/lib/slide-pcfg.mjs'
import { parseSlideCheckArgs, runSlideCheck, formatSlideCheckReport } from './tlda-slide-check.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const CLI_PATH = path.join(__dirname, 'tlda-slide-check.mjs')

test('parseSlideCheckArgs parses positional and flag arguments', () => {
  const parsed = parseSlideCheckArgs([
    'deck.qmd',
    '--html', 'deck.html',
    '--slide', '2-4',
    '--annotations', 'meas.json',
    '--json',
    '--retrain',
  ])
  assert.equal(parsed.target, 'deck.qmd')
  assert.equal(parsed.html, 'deck.html')
  assert.equal(parsed.slide, '2-4')
  assert.equal(parsed.annotations, 'meas.json')
  assert.equal(parsed.json, true)
  assert.equal(parsed.retrain, true)
})

test('CLI execution on heldout_david.qmd passes (exit 0) and agent_style.qmd fails (exit 1)', () => {
  const samplesDir = path.join(RATER_DIR, 'samples')
  const measDir = path.join(samplesDir, 'measurements')

  const cleanProc = spawnSync(
    process.execPath,
    [
      CLI_PATH,
      path.join(samplesDir, 'heldout_david.qmd'),
      '--annotations', path.join(measDir, 'heldout_david.json'),
      '--json',
    ],
    { encoding: 'utf-8' },
  )
  assert.equal(cleanProc.status, 0, `Expected exit 0, stderr=${cleanProc.stderr}`)
  const cleanJson = JSON.parse(cleanProc.stdout)
  assert.equal(cleanJson.ok, true)
  assert.equal(cleanJson.summary.forbiddenCount, 0)

  const badProc = spawnSync(
    process.execPath,
    [
      CLI_PATH,
      path.join(samplesDir, 'agent_style.qmd'),
      '--annotations', path.join(measDir, 'agent_style.json'),
      '--json',
    ],
    { encoding: 'utf-8' },
  )
  assert.equal(badProc.status, 1, 'Expected exit 1 on agent_style.qmd')
  const badJson = JSON.parse(badProc.stdout)
  assert.equal(badJson.ok, false)
  assert.ok(badJson.issues.some(i => i.rule === 'text-above-figure' && i.severity === 'forbidden'))
  assert.ok(badJson.issues.some(i => i.rule === 'body-wrap' && i.severity === 'discouraged'))
  assert.ok(badJson.issues.some(i => i.rule === 'deep-nesting' && i.severity === 'discouraged'))
})

test('runSlideCheck bridges live rendered HTML geometry into PCFG measurements (--html + .qmd)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-slide-bridge-'))
  const qmdPath = path.join(tmpDir, 'bridge.qmd')
  const htmlPath = path.join(tmpDir, 'bridge.html')

  try {
    fs.writeFileSync(
      qmdPath,
      [
        '---',
        'title: "Synthetic Title Slide Deck"',
        '---',
        '',
        '## Animals eat',
        '',
        '![](figs/pic.png)',
        '',
        '- Short clean bullet on slide one. [> Simulation]{.step-cue}',
        '',
        '---',
        '',
        '## Why does splitting evenly cost so little?',
        '',
        '- A bullet that wraps in the rendered browser.',
      ].join('\n'),
      'utf-8',
    )

    fs.writeFileSync(
      htmlPath,
      `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  body, html { margin: 0; padding: 0; font-family: Arial, sans-serif; }
  .reveal { width: 1050px; height: 700px; position: relative; overflow: hidden; }
  .reveal .slides { width: 1050px; height: 700px; position: relative; }
  section.slide { width: 1050px; height: 700px; position: relative; box-sizing: border-box; padding: 30px 40px; }
  h1, h2 { font-size: 48px; line-height: 1.2; margin: 0 0 20px 0; }
  li { font-size: 32px; line-height: 1.3; margin-bottom: 14px; }
  .step-cue { float: right; font-size: 28px; color: #06d6a0; }
</style>
</head>
<body>
<div class="reveal">
  <div class="slides">
    <section id="title-slide" class="quarto-title-block center">
      <h1 class="title">Synthetic Title Slide Deck naturally wrapping across two lines</h1>
    </section>
    <section id="slide-1" class="slide level2">
      <h2>Animals eat</h2>
      <svg width="400" height="180" style="display: block; margin-bottom: 16px;">
        <rect width="400" height="180" fill="#eee" />
      </svg>
      <ul>
        <li style="width: 900px;">Short clean bullet on slide one. <span class="step-cue">&gt; Simulation</span></li>
      </ul>
    </section>
    <section id="slide-2" class="slide level2">
      <h2 style="width: 520px;">Why does splitting evenly cost so little?</h2>
      <ul>
        <li style="width: 380px;">A bullet that wraps in the rendered browser.</li>
      </ul>
    </section>
  </div>
</div>
</body>
</html>`,
      'utf-8',
    )

    const res = await runSlideCheck({
      target: qmdPath,
      html: htmlPath,
    })

    // Slide 1 should have 0 issues (title "Animals eat" is clean, figure is above bullet, .step-cue is ignored)
    const slide1Issues = res.issues.filter(i => i.slideIndex === 1)
    assert.equal(slide1Issues.length, 0, `Expected 0 issues on Slide 1, got ${JSON.stringify(slide1Issues)}`)

    // Slide 2 should flag wrapped title (forbidden) and wrapped body bullet (discouraged), AND PCFG should receive the wrap measurement
    const slide2TitleWrap = res.issues.find(i => i.slideIndex === 2 && i.rule === 'title-wrap')
    assert.ok(slide2TitleWrap, 'Expected title-wrap on Slide 2')
    assert.equal(slide2TitleWrap.severity, 'forbidden')

    const slide2BodyWrap = res.issues.find(i => i.slideIndex === 2 && i.rule === 'body-wrap')
    assert.ok(slide2BodyWrap, 'Expected body-wrap on Slide 2')
    assert.equal(slide2BodyWrap.severity, 'discouraged')

    // Verify PCFG slide 2 received the rendered wrap measurement (WrappedSentence)
    assert.equal(res.pcfg.slides[1].features.title_wrapped, true)
    assert.equal(res.pcfg.slides[1].features.n_wrapped_bullets, 1)
    assert.match(res.pcfg.slides[1].worstProduction.production, /WrappedSentence/)

    // Verify human-readable report always surfaces Line wraps (body-wrap) by default even when PCFG is present,
    // while keeping non-wrap per-bullet discouraged diagnostics gated behind --all-issues
    const defaultReport = formatSlideCheckReport(res)
    assert.match(defaultReport, /Forbidden issues:/)
    assert.match(defaultReport, /Line wraps:/)
    assert.match(defaultReport, /\[discouraged\] body-wrap: <li> wraps across 2 visual lines/)
    assert.match(defaultReport, /line 1: "A bullet that wraps in the"/)
    assert.match(defaultReport, /line 2: "rendered browser\."/)
    assert.match(defaultReport, /"A bullet that wraps in the \[wrap\] rendered browser\."/)
    assert.match(defaultReport, /Least like Skip's writing/)
    assert.match(defaultReport, /"A bullet that wraps in the rendered browser\."/)
    assert.doesNotMatch(defaultReport, /All diagnostics:/)

    const allIssuesReport = formatSlideCheckReport(res, { allIssues: true })
    assert.match(allIssuesReport, /All diagnostics:/)
    assert.match(allIssuesReport, /\[discouraged\] body-wrap/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('formatSlideCheckReport surfaces body-wrap by default alongside PCFG while hiding non-wrap discouraged rules until --all-issues', () => {
  const sampleResult = {
    ok: true,
    observedAt: '2026-11-15T09:00:00.000Z',
    qmdTarget: '/tmp/deck.qmd',
    htmlTarget: '/tmp/deck.html',
    summary: {
      totalIssues: 2,
      forbiddenCount: 0,
      discouragedCount: 2,
      meanLogProbPerBullet: -2.45,
      nLibrarySkipped: 0,
    },
    pcfg: {
      scoredSlides: 1,
      emptySlides: 0,
      nLibrarySkipped: 0,
      rankedSlides: [
        {
          slideIndex: 1,
          heading: 'Conditioning',
          logProbPerBullet: -2.45,
          worstSentence: 'A bullet that wraps in the rendered browser.',
          worstProduction: { production: 'Bullet -> WrappedSentence' },
        },
      ],
    },
    geometry: {
      checkedSlides: [1],
      totalSlides: 1,
    },
    issues: [
      {
        source: 'geometry',
        slideIndex: 1,
        heading: 'Conditioning',
        severity: 'discouraged',
        rule: 'body-wrap',
        message: 'Slide 1 ("Conditioning", frame 0) [discouraged] body-wrap: <li> wraps across 2 visual lines at "rendered ↵ browser." (line 1: "A bullet that wraps in the rendered" ↵ line 2: "browser.").',
      },
      {
        source: 'pcfg',
        slideIndex: 1,
        heading: 'Conditioning',
        severity: 'discouraged',
        rule: 'deep-nesting',
        message: "Slide 1 (\"Conditioning\") [discouraged] deep-nesting: Bullet nested at depth 2: 'subbullet'",
      },
    ],
  }

  const defaultReport = formatSlideCheckReport(sampleResult)
  assert.match(defaultReport, /Line wraps:\n- Slide 1 \("Conditioning", frame 0\) \[discouraged\] body-wrap: <li> wraps across 2 visual lines/)
  assert.doesNotMatch(defaultReport, /deep-nesting/, 'non-wrap discouraged rule remains hidden without --all-issues')

  const fullReport = formatSlideCheckReport(sampleResult, { allIssues: true })
  assert.match(fullReport, /All diagnostics:/)
  assert.match(fullReport, /deep-nesting/)
})

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { RATER_DIR, scoreQmdContent, scoreQmdDeck } from './slide-pcfg.mjs'

const BAD_SLIDE_GALLERY_EXHIBITS = [
  {
    num: 1,
    expectedRules: ['katex-starred-macro', 'split-display-sentence', 'unanticipated-fragment', 'opaque-by-warrant'],
    qmd: [
      '## Formalizing Shuffling',
      '',
      '- We can represent shuffling by random treatment indicators $W_1 \\ldots W_m \\in \\{0, 1\\}$.',
      '  - Exactly $m_1$ of the $m$ units are assigned to treatment, so $\\sum_{j=1}^m W_j = m_1$.',
      '  - And by symmetry, $W_1 \\ldots W_m$ are identically distributed: every unit has the same chance of being one of the $m_1$ treated units.',
      '',
      '::: {.fragment}',
      '- Taking the expectation of both sides gives',
      '  $$',
      '  \\P(W_j = 1) = \\E\\qty*{1_{=1}(W_j)} = \\frac{m_1}{m}',
      '  $$',
      '  and $\\P(W_j = 0) = \\frac{m_0}{m}$ for $m_0 = m - m_1$.',
      ':::',
      '',
      '::: aside',
      'Since $W_j \\in \\{0,1\\}$, $1_{=1}(W_j) = W_j$, so by linearity and identical distribution, $m_1 = \\E\\sb*{\\sum_{k=1}^m W_k} = \\sum_{k=1}^m \\E[W_k] = m\\,\\E[W_j]$.',
      ':::',
    ].join('\n'),
  },
  {
    num: 2,
    expectedRules: ['interpolated-figure-caption'],
    qmd: [
      '## Exercise',
      '',
      '```{r}',
      '# plot of g(f) = 1/(f(1-f)) with two unmarked dots at f = 0.05 and f = 0.50',
      '```',
      '',
      '- The flat-ish curve is $g$, which controls the standard error of $\\hat\\Delta$: $\\mathrm{SE}(\\hat\\Delta) \\propto \\sqrt{g(f)/n}$.',
      '- The dots mark $f = 0.05$ and $f = 0.50$.',
      '- By what factor does the standard error increase when we move from an even split ($f = 0.50$) to a 5% split ($f = 0.05$)?',
    ].join('\n'),
  },
  {
    num: 3,
    expectedRules: ['leftover-alt-title', 'split-display-sentence'],
    qmd: [
      '## Why does splitting evenly cost so little? (alt)',
      '',
      '- Taking a Taylor approximation around the flat point $f = 1/2$, where',
      '  $$',
      '  g\'(1/2) = 0, \\qquad g\'\'(1/2) = 16,',
      '  $$',
      '  gives',
      '  $$',
      '  g(f) \\approx 2 + 8(f - 1/2)^2.',
      '  $$',
    ].join('\n'),
  },
  {
    num: 4,
    expectedRules: ['long-bullet'],
    qmd: [
      '## When shouldn\'t we use an even allocation?',
      '',
      '- Even allocation is nearly optimal when the two groups have similar variances and costs per observation, but when one group is much more variable or much more expensive to sample than the other, shifting sample toward the noisier or cheaper group can substantially reduce variance for a fixed budget.',
    ].join('\n'),
  },
  {
    num: 5,
    expectedRules: ['slide-crossref', 'appendix-pointer', 'long-bullet'],
    qmd: [
      '## Three Comparisons',
      '',
      '- In @fig-nsw-three-comparisons (or see the figure in the appendix), we compare the experimental benchmark from the 1976 NSW randomized trial to two observational comparisons constructed using CPS and PSID control groups.',
    ].join('\n'),
  },
  {
    num: 6,
    expectedRules: ['imperative-slide-command', 'subscript-indicator'],
    qmd: [
      '## Negative definition and subscript indicator',
      '',
      '- Note that this is not a superpopulation parameter; it is the finite-population average over the $m$ units in the study.',
      '- Using the indicator $1_{W_j = 1}$, the sample mean among treated units is $\\bar Y_1$.',
    ].join('\n'),
  },
  {
    num: 7,
    expectedRules: ['imperative-slide-command'],
    qmd: [
      '## Instructions to the presenter',
      '',
      '- Write $W_n = \\frac{1}{\\sqrt{n}} \\sum_{i=1}^n X_i$.',
      '- Define $Z \\sim \\mathcal{N}(0, \\sigma^2)$.',
    ].join('\n'),
  },
  {
    num: 8,
    expectedRules: ['compound-bullet'],
    qmd: [
      '## Survey Design',
      '',
      '- Each group\'s turnout is estimated by its own sample\'s turnout. Then we subtract.',
    ].join('\n'),
  },
]

test('scoreQmdContent: TITLE + FIGURE + UL passes while TITLE + BULLET + FIGURE is forbidden', () => {
  const cleanRes = scoreQmdContent([
    '## Animals eat',
    '',
    '![](figs/pic.png)',
    '',
    '- The sample average estimates the population mean.',
    '  - ... so larger samples reduce variance.',
  ].join('\n'))

  assert.equal(cleanRes.ok, true)
  assert.equal(cleanRes.summary.forbiddenCount, 0)
  assert.equal(cleanRes.slides[0].features.picture_above_text, true)
  assert.equal(cleanRes.slides[0].judgement, 'PARSES LIKE DAVID')

  const badRes = scoreQmdContent([
    '## Animals eat',
    '',
    '- This bullet sits between the slide title and the figure.',
    '',
    '![](figs/pic.png)',
  ].join('\n'))

  assert.equal(badRes.ok, false)
  assert.equal(badRes.slides[0].features.picture_above_text, false)
  const textAboveFig = badRes.issues.find(i => i.rule === 'text-above-figure')
  assert.ok(textAboveFig, 'Expected text-above-figure issue')
  assert.equal(textAboveFig.severity, 'forbidden')
  assert.equal(badRes.slides[0].worstProduction.production, 'Slide -> Bullets Picture')
})

test('scoreQmdContent: side-by-side :::: {.columns} passes while same-column text-above-figure is forbidden', () => {
  const sideBySide = scoreQmdContent([
    '## Animals eat',
    '',
    ':::: {.columns}',
    '::: {.column width="50%"}',
    '- Left column bullet beside the figure.',
    ':::',
    '::: {.column width="50%"}',
    '![](figs/pic.png)',
    ':::',
    '::::',
  ].join('\n'))

  assert.equal(sideBySide.ok, true)
  assert.equal(sideBySide.summary.forbiddenCount, 0)
  assert.equal(sideBySide.slides[0].features.picture_above_text, true)
  assert.equal(sideBySide.slides[0].judgement, 'PARSES LIKE DAVID')

  const sameColBad = scoreQmdContent([
    '## Animals eat',
    '',
    ':::: {.columns}',
    '::: {.column width="50%"}',
    '- Bullet placed above figure inside the same column.',
    '',
    '![](figs/pic.png)',
    ':::',
    '::: {.column width="50%"}',
    '- Right column bullet.',
    ':::',
    '::::',
  ].join('\n'))

  assert.equal(sameColBad.ok, false)
  assert.equal(sameColBad.slides[0].features.picture_above_text, false)
  assert.ok(sameColBad.issues.some(i => i.rule === 'text-above-figure' && i.severity === 'forbidden'))
})

test('scoreQmdContent: simple sentence title passes; complex title, (alt) title, and wrapped title are forbidden', () => {
  const simpleTitle = scoreQmdContent([
    '## Animals eat',
    '',
    '- Herbivores graze on plants.',
    '',
    '---',
    '',
    '## Why does splitting evenly cost so little?',
    '',
    '- The curvature at the midpoint is flat.',
  ].join('\n'))
  assert.equal(simpleTitle.ok, true)
  assert.equal(simpleTitle.summary.forbiddenCount, 0)

  const complexAndAlt = scoreQmdContent([
    '## Animals eat because they need energy to survive',
    '',
    '- Herbivores graze on plants.',
    '',
    '---',
    '',
    '## What if we average? (alt)',
    '',
    '- Averaging reduces variance.',
  ].join('\n'))
  assert.equal(complexAndAlt.ok, false)
  assert.ok(complexAndAlt.issues.some(i => i.slideIndex === 1 && i.rule === 'complex-title' && i.severity === 'forbidden'))
  assert.ok(complexAndAlt.issues.some(i => i.slideIndex === 2 && i.rule === 'leftover-alt-title' && i.severity === 'forbidden'))

  const wrappedTitle = scoreQmdContent(
    '## Why does splitting evenly cost so little?\n\n- The curvature at the midpoint is flat.\n',
    {
      measurements: {
        slides: [{
          slide_index: 0,
          blocks: [
            {
              tag: 'h2',
              text: 'Why does splitting evenly cost so little?',
              lines: ['Why does splitting evenly', 'cost so little?'],
              reflowLines: [1],
            },
            {
              tag: 'li',
              text: 'The curvature at the midpoint is flat.',
              lines: ['The curvature at the midpoint is flat.'],
              reflowLines: [],
            },
          ],
        }],
      },
    },
  )
  assert.equal(wrappedTitle.ok, false)
  const wrapIssue = wrappedTitle.issues.find(i => i.rule === 'title-wrap')
  assert.ok(wrapIssue, 'Expected title-wrap issue')
  assert.equal(wrapIssue.severity, 'forbidden')
  assert.match(wrapIssue.evidence, /evenly ↵ cost/)
})

test('scoreQmdContent: [.step-cue] spans do not count toward bullet length or wrapping', () => {
  const res = scoreQmdContent([
    '## Animals eat',
    '',
    '![](figs/trials.png)',
    '',
    '- We compute the empirical average across all simulated trials. [> Simulation]{.step-cue}',
  ].join('\n'))
  assert.equal(res.ok, true)
  assert.equal(res.issues.length, 0)
  assert.equal(res.slides[0].perBullet[0].text.includes('Simulation'), false)
})

test('scoreQmdContent: flags all rejected exhibits (#1-#8) from bad-slide-gallery', () => {
  for (const ex of BAD_SLIDE_GALLERY_EXHIBITS) {
    const res = scoreQmdContent(ex.qmd)
    const rulesFound = new Set(res.issues.map(i => i.rule))
    for (const expRule of ex.expectedRules) {
      assert.ok(
        rulesFound.has(expRule),
        `Exhibit #${ex.num} should flag ${expRule}, got [${[...rulesFound].join(', ')}]`,
      )
    }
  }
})

test('scoreQmdDeck: held-out David slides outscore agent_style and gamed decks', () => {
  const samplesDir = path.join(RATER_DIR, 'samples')
  const measDir = path.join(samplesDir, 'measurements')

  const davidHeldout = scoreQmdDeck(path.join(samplesDir, 'heldout_david.qmd'), {
    measurements: path.join(measDir, 'heldout_david.json'),
  })
  const agentStyle = scoreQmdDeck(path.join(samplesDir, 'agent_style.qmd'), {
    measurements: path.join(measDir, 'agent_style.json'),
  })
  const gamedStyle = scoreQmdDeck(path.join(samplesDir, 'gamed.qmd'), {
    measurements: path.join(measDir, 'gamed.json'),
  })

  assert.ok(
    davidHeldout.meanLogProbPerBullet > agentStyle.meanLogProbPerBullet,
    `Expected heldout_david (${davidHeldout.meanLogProbPerBullet}) > agent_style (${agentStyle.meanLogProbPerBullet})`,
  )
  assert.ok(
    davidHeldout.meanLogProbPerBullet > gamedStyle.meanLogProbPerBullet,
    `Expected heldout_david (${davidHeldout.meanLogProbPerBullet}) > gamed (${gamedStyle.meanLogProbPerBullet})`,
  )
  assert.equal(agentStyle.ok, false, 'agent_style has text-above-figure and should fail')
  assert.ok(gamedStyle.issues.some(i => i.rule === 'manual-break-gaming'))
})

test('scoreQmdContent: skips .notes, .discussion, and .library slides and produces rankedSlides with verbatim quotes', () => {
  const res = scoreQmdContent([
    '## Clean Slide',
    '',
    '![](figs/pic.png)',
    '',
    '- The sample average estimates the population mean.',
    '',
    '::: {.notes}',
    '- In @fig-bad-note (see appendix), this speaker note has a thirty-word sentence that would trigger multiple rules if speaker notes were scored as student-visible slide bullets.',
    '::: {.discussion #disc-1}',
    '- Write $X_n = 1$ and define $Y_n = 2$ inside a nested discussion block.',
    ':::',
    ':::',
    '',
    '## Wordy Slide',
    '',
    '- Even allocation is nearly optimal when the two groups have similar variances and costs per observation, but when one group is much more variable or much more expensive to sample than the other, shifting sample toward the noisier or cheaper group can substantially reduce variance for a fixed budget.',
    '',
    '## Hidden Library Slide {.library}',
    '',
    '- Write $Z_n = 1$ on a library slide that students never see.',
  ].join('\n'))

  assert.equal(res.ok, true)
  assert.equal(res.summary.forbiddenCount, 0)
  assert.equal(res.nLibrarySkipped, 1)
  assert.equal(res.slides.length, 2)
  assert.equal(res.rankedSlides.length, 2)
  assert.equal(res.rankedSlides[0].title, 'Wordy Slide')
  assert.ok(res.rankedSlides[0].logprobPerBullet < res.rankedSlides[1].logprobPerBullet)
  assert.ok(res.rankedSlides[0].worstBullets.length >= 1)
  assert.match(res.rankedSlides[0].worstBullets[0].text, /Even allocation is nearly optimal/)
})

test('scoreQmdDeck: wrapSummary reports the measured wrap rate and is null without measurements', () => {
  const samplesDir = path.join(RATER_DIR, 'samples')
  const measDir = path.join(samplesDir, 'measurements')
  const agent = scoreQmdDeck(path.join(samplesDir, 'agent_style.qmd'), {
    measurements: path.join(measDir, 'agent_style.json'),
  })
  assert.deepEqual(agent.wrapSummary, { measuredBullets: 6, wrappedBullets: 4, wrapRate: 0.6667 })
  const david = scoreQmdDeck(path.join(samplesDir, 'heldout_david.qmd'), {
    measurements: path.join(measDir, 'heldout_david.json'),
  })
  assert.ok(david.wrapSummary.measuredBullets > 0)
  assert.equal(david.wrapSummary.wrappedBullets, 0)
  assert.equal(david.wrapSummary.wrapRate, 0)
  const unmeasured = scoreQmdDeck(path.join(samplesDir, 'agent_style.qmd'))
  assert.equal(unmeasured.wrapSummary, null)
  // Additive only: every key the ranked card reads is still there.
  for (const key of ['ok', 'meanLogProbPerBullet', 'summary', 'slides', 'rankedSlides', 'issues']) {
    assert.ok(key in agent, `missing ${key}`)
  }
})

test('scoreQmdContent: promotes hard Reveal rules to forbidden and avoids false positives on scaled/non-tall brackets', () => {
  const failing = scoreQmdContent([
    '## Hard Rule Slide',
    '',
    '![](figs/pop.png)',
    '',
    '- We flip a coin for each person:',
    '',
    '$$',
    '\\operatorname{E}[\\frac{Y_i}{n}] = \\mu',
    '$$',
    '',
    '::: {.fragment}',
    '- Bare reveal without a question.',
    ':::',
    '',
    '---',
    '',
    '## Tabbed Slide',
    '',
    '![](figs/pop.png)',
    '',
    '::: {.panel-tabset}',
    '### Definition',
    '- Group average.',
    ':::',
    '',
    '---',
    '',
    '## Broken Math Slide',
    '',
    '![](figs/pop.png)',
    '',
    '$$',
    '\\Var\\sb*{\\hat\\mu(w)} = \\frac{\\sigma^2(w)}{n}',
    '$',
  ].join('\n'))

  assert.equal(failing.ok, false)
  const bySlideRule = new Map(failing.issues.map(i => [`${i.slideIndex}:${i.rule}`, i.severity]))
  assert.equal(bySlideRule.get('1:colon-into-display'), 'forbidden')
  assert.equal(bySlideRule.get('1:unscaled-display-delimiter'), 'forbidden')
  assert.equal(bySlideRule.get('1:unanticipated-fragment'), 'forbidden')
  assert.equal(bySlideRule.get('2:panel-tabset'), 'forbidden')
  assert.equal(bySlideRule.get('3:broken-math-delimiters'), 'forbidden')

  const passing = scoreQmdContent([
    '## Subsample Variance',
    '',
    '![](figs/pop.png)',
    '',
    '- What is the variance of the subsample mean?',
    '',
    '$$',
    '\\operatorname{P}[A \\mid B] = \\left[\\frac{a}{b}\\right] + \\E\\sb*{\\frac{\\sigma^2(w)}{N_w}} + \\sqrt[3]{\\frac{1}{n}}',
    '$$',
    '',
    '. . .',
    '',
    '- Conditioning on the labels separates the two stages.',
  ].join('\n'))

  assert.equal(passing.ok, true, JSON.stringify(passing.issues))
  assert.equal(passing.summary.forbiddenCount, 0)
})

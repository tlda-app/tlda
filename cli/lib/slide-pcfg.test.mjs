import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { RATER_DIR, scoreQmdContent, scoreQmdDeck } from './slide-pcfg.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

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
    '- We compute the empirical average across all simulated trials. [> Simulation]{.step-cue}',
  ].join('\n'))
  assert.equal(res.ok, true)
  assert.equal(res.issues.length, 0)
  assert.equal(res.slides[0].perBullet[0].text.includes('Simulation'), false)
})

test('scoreQmdContent: flags all rejected exhibits (#1-#8) in bad-slide-gallery.md', () => {
  const galleryPath = '/Users/skip/work/dot-claude/reference/bad-slide-gallery.md'
  if (!fs.existsSync(galleryPath)) return
  const galleryMd = fs.readFileSync(galleryPath, 'utf-8')
  const sections = galleryMd.split(/(?=^## \d+\.)/m).filter(s => /^## [1-8]\./.test(s))
  assert.equal(sections.length, 8, 'Expected 8 source exhibits (#1-#8) in bad-slide-gallery.md')

  const expectedRulesByExhibit = {
    1: ['katex-starred-macro', 'split-display-sentence', 'unanticipated-fragment', 'opaque-by-warrant'],
    2: ['interpolated-figure-caption'],
    3: ['leftover-alt-title', 'split-display-sentence'],
    4: ['long-bullet'],
    5: ['slide-crossref', 'appendix-pointer', 'long-bullet'],
    6: ['imperative-slide-command', 'subscript-indicator'],
    7: ['imperative-slide-command'],
    8: ['compound-bullet'],
  }

  for (const sec of sections) {
    const numMatch = sec.match(/^## (\d+)\./)
    const num = Number(numMatch[1])
    const lines = sec.split('\n')
    let inMd = false
    let inR = false
    const codeLines = []
    for (const ln of lines.slice(1)) {
      if (!inMd && ln.trim().startsWith('```markdown')) {
        inMd = true
        continue
      }
      if (inMd) {
        if (ln.trim().startsWith('```{')) {
          inR = true
          codeLines.push(ln)
        } else if (ln.trim() === '```' && inR) {
          inR = false
          codeLines.push(ln)
        } else if (ln.trim() === '```' && !inR) {
          break
        } else {
          codeLines.push(ln)
        }
      }
    }
    const res = scoreQmdContent(codeLines.join('\n'))
    const rulesFound = new Set(res.issues.map(i => i.rule))
    for (const expRule of expectedRulesByExhibit[num]) {
      assert.ok(
        rulesFound.has(expRule),
        `Exhibit #${num} should flag ${expRule}, got [${[...rulesFound].join(', ')}]`,
      )
    }
  }
})

test('scoreQmdDeck: held-out David slides and MLT lectures outscore agent_style and gamed decks', () => {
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

  // Check real phase2 heldout.qmd if available in /Users/skip/work/dot-claude
  if (fs.existsSync('/Users/skip/work/dot-claude/.git')) {
    const heldoutQmd = execFileSync(
      'git',
      ['-C', '/Users/skip/work/dot-claude', '--no-pager', 'show', '604ba9c:slide-rater/phase2/corpus/heldout.qmd'],
      { encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024 },
    )
    const fullHeldout = scoreQmdContent(heldoutQmd)
    assert.equal(fullHeldout.scoredSlides, 58)
    assert.ok(
      fullHeldout.meanLogProbPerBullet > -5.0 && fullHeldout.meanLogProbPerBullet > agentStyle.meanLogProbPerBullet,
      `Expected phase2 heldout.qmd mean (${fullHeldout.meanLogProbPerBullet}) > -5.0 and > agent_style (${agentStyle.meanLogProbPerBullet})`,
    )
  }
})

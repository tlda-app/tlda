#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  alignHtmlSlidesToQmd,
  checkSlideGeometry,
  extractWordsOnlyStripFromHtml,
  extractWordsOnlyStripFromQmd,
  formatProgressionTable,
  formatWordsOnlyStrip,
  toRaterMeasurements,
} from '../cli/lib/slide-geometry-check.mjs'
import {
  DEFAULT_GRAMMAR_PATH,
  formatRankedSlidesSection,
  retrainGrammar,
  scoreQmdDeck,
} from '../cli/lib/slide-pcfg.mjs'

const __filename = fileURLToPath(import.meta.url)

function printUsage(stream = process.stdout) {
  stream.write(
    [
      'Usage: node bin/tlda-slide-check.mjs <deck.qmd | deck.html | url> [options]',
      '',
      'Options:',
      '  --html <built.html|url>   Rendered Reveal HTML file or URL to measure alongside a .qmd deck',
      '  --qmd <deck.qmd>          Source .qmd file to score alongside a rendered .html target',
      '  --auth-origin <origin>    Use the configured read credential only for this rendered origin',
      '  --slide <N|N-M|N,M>       Check only specific 1-based slide index(es)',
      '  --annotations <json>      Pre-measured block annotations/measurements JSON for PCFG scoring',
      '  --measurements <json>     Alias for --annotations <json>',
      '  --grammar <json>          Path to PCFG grammar.json (default: cli/lib/slide-rater/grammar.json)',
      '  --top <N>                 Number of lowest-scoring slides/sections to rank (default: 5)',
      '  --all-issues              Also list every per-bullet discouraged rule diagnostic',
      '  --words-only              Print slide-by-slide spoken words-only strip (alias: --story-strip)',
      '  --progression             Print per-click (Δpic / Δmath / Δwords) table and progression diagnostics',
      '  --retrain                 Retrain grammar.json on the target .qmd deck',
      '  --json                    Emit machine-readable JSON report',
      '  -h, --help                Show this help text',
      '',
    ].join('\n'),
  )
}

export function parseSlideCheckArgs(argv) {
  const opts = {
    target: null,
    html: null,
    qmd: null,
    slide: null,
    annotations: null,
    grammar: DEFAULT_GRAMMAR_PATH,
    top: 5,
    allIssues: false,
    wordsOnly: false,
    progression: false,
    retrain: false,
    json: false,
    help: false,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--retrain') {
      opts.retrain = true
    } else if (arg === '--all-issues') {
      opts.allIssues = true
    } else if (arg === '--words-only' || arg === '--story-strip') {
      opts.wordsOnly = true
    } else if (arg === '--progression') {
      opts.progression = true
    } else if (arg === '--top') {
      opts.top = Number(argv[++i] ?? 5)
    } else if (arg.startsWith('--top=')) {
      opts.top = Number(arg.slice('--top='.length))
    } else if (arg === '--html') {
      opts.html = argv[++i] ?? null
    } else if (arg.startsWith('--html=')) {
      opts.html = arg.slice('--html='.length)
    } else if (arg === '--qmd') {
      opts.qmd = argv[++i] ?? null
    } else if (arg === '--auth-origin') {
      opts.authOrigin = argv[++i] ?? null
    } else if (arg.startsWith('--qmd=')) {
      opts.qmd = arg.slice('--qmd='.length)
    } else if (arg === '--slide' || arg === '--slides') {
      opts.slide = argv[++i] ?? null
    } else if (arg.startsWith('--slide=')) {
      opts.slide = arg.slice('--slide='.length)
    } else if (arg === '--annotations' || arg === '--measurements') {
      opts.annotations = argv[++i] ?? null
    } else if (arg.startsWith('--annotations=')) {
      opts.annotations = arg.slice('--annotations='.length)
    } else if (arg.startsWith('--measurements=')) {
      opts.annotations = arg.slice('--measurements='.length)
    } else if (arg === '--grammar') {
      opts.grammar = argv[++i] ?? DEFAULT_GRAMMAR_PATH
    } else if (arg.startsWith('--grammar=')) {
      opts.grammar = arg.slice('--grammar='.length)
    } else if (!arg.startsWith('-') && !opts.target) {
      opts.target = arg
    } else {
      throw new Error(`Unknown or unexpected argument: ${arg}`)
    }
  }
  return opts
}

function isUrl(target) {
  return /^https?:\/\//i.test(String(target || ''))
}

function isQmdTarget(target) {
  return !isUrl(target) && /\.qmd$/i.test(String(target || ''))
}

export async function runSlideCheck(rawOptions = {}) {
  const opts = {
    grammar: DEFAULT_GRAMMAR_PATH,
    retrain: false,
    json: false,
    ...rawOptions,
  }

  if (!opts.target && !opts.qmd && !opts.html) {
    throw new Error('runSlideCheck requires a target (<deck.qmd | deck.html | url>)')
  }

  const qmdTarget = opts.qmd || (isQmdTarget(opts.target) ? opts.target : null)
  const htmlTarget = opts.html || (!isQmdTarget(opts.target) ? opts.target : null)

  // Fast pure-DOM / pure-QMD path when only --words-only / --story-strip is
  // requested on a local file (no Chromium launch needed).
  const fastWordsOnly =
    Boolean(opts.wordsOnly) &&
    !opts.progression &&
    !opts.retrain &&
    !opts.allIssues &&
    (!htmlTarget || !isUrl(htmlTarget))
  if (fastWordsOnly) {
    let wordsOnlySlides
    if (htmlTarget) {
      const absHtml = path.resolve(htmlTarget)
      const html = fs.readFileSync(absHtml, 'utf8')
      wordsOnlySlides = await extractWordsOnlyStripFromHtml(html, { slides: opts.slide })
    } else {
      const absQmd = path.resolve(qmdTarget)
      const qmd = fs.readFileSync(absQmd, 'utf8')
      wordsOnlySlides = extractWordsOnlyStripFromQmd(qmd, { slides: opts.slide })
    }
    return {
      ok: true,
      observedAt: new Date().toISOString(),
      target: opts.target || qmdTarget || htmlTarget,
      qmdTarget: qmdTarget ? path.resolve(qmdTarget) : null,
      htmlTarget: htmlTarget ? path.resolve(htmlTarget) : null,
      top: opts.top ?? 5,
      allIssues: false,
      wordsOnly: true,
      progression: false,
      wordsOnlySlides,
      progressionSlides: null,
      summary: {
        totalIssues: 0,
        forbiddenCount: 0,
        discouragedCount: 0,
        meanLogProbPerBullet: null,
        nLibrarySkipped: 0,
      },
      retrain: null,
      pcfg: null,
      geometry: null,
      issues: [],
    }
  }

  let retrainResult = null
  if (opts.retrain) {
    if (!qmdTarget) {
      throw new Error('--retrain requires a .qmd deck target')
    }
    retrainResult = retrainGrammar({
      qmdPath: qmdTarget,
      measurementsPath: typeof opts.annotations === 'string' ? opts.annotations : null,
      outPath: opts.grammar || DEFAULT_GRAMMAR_PATH,
    })
  }

  let geometryResult = null
  if (htmlTarget) {
    geometryResult = await checkSlideGeometry(htmlTarget, {
      slides: opts.slide,
      authOrigin: opts.authOrigin,
    })
  }

  let pcfgResult = null
  let htmlToQmdMap = null
  if (qmdTarget) {
    let measurements = opts.annotations || null
    if (!measurements && geometryResult) {
      const unmeasuredPcfg = scoreQmdDeck(qmdTarget, {
        grammarPath: opts.grammar || DEFAULT_GRAMMAR_PATH,
      })
      htmlToQmdMap = alignHtmlSlidesToQmd(geometryResult.slides, unmeasuredPcfg.slides)
      measurements = toRaterMeasurements(geometryResult, unmeasuredPcfg.slides)
    }
    pcfgResult = scoreQmdDeck(qmdTarget, {
      measurements,
      grammarPath: opts.grammar || DEFAULT_GRAMMAR_PATH,
      slides: opts.slide,
    })
  }

  // Merge issues across PCFG/source and rendered geometry, avoiding duplicate
  // wrap/crossref/text-above-figure entries when both run on the same slide.
  const combinedIssues = []
  const geometryRuleKeys = new Set()
  if (geometryResult) {
    for (const issue of geometryResult.issues) {
      const alignedSlideIndex =
        htmlToQmdMap && htmlToQmdMap.has(issue.slideIndex)
          ? htmlToQmdMap.get(issue.slideIndex)
          : issue.slideIndex
      let updatedMessage =
        alignedSlideIndex !== issue.slideIndex
          ? issue.message.replace(/^Slide \d+/, `Slide ${alignedSlideIndex}`)
          : issue.message
      if (
        htmlToQmdMap &&
        issue.rule === 'cross-slide-figure-redraw' &&
        issue.details?.fromSlideIndex != null &&
        issue.details?.toSlideIndex != null
      ) {
        const alignedFrom = htmlToQmdMap.has(issue.details.fromSlideIndex)
          ? htmlToQmdMap.get(issue.details.fromSlideIndex)
          : issue.details.fromSlideIndex
        const alignedTo = htmlToQmdMap.has(issue.details.toSlideIndex)
          ? htmlToQmdMap.get(issue.details.toSlideIndex)
          : issue.details.toSlideIndex
        if (alignedFrom !== issue.details.fromSlideIndex || alignedTo !== issue.details.toSlideIndex) {
          updatedMessage = updatedMessage.replace(
            new RegExp(`consecutive slides ${issue.details.fromSlideIndex} (\\([^)]*\\)) → ${issue.details.toSlideIndex} (\\([^)]*\\))`),
            `consecutive slides ${alignedFrom} $1 → ${alignedTo} $2`,
          )
        }
      }
      geometryRuleKeys.add(`${alignedSlideIndex}::${issue.rule}`)
      combinedIssues.push({
        source: 'geometry',
        ...issue,
        htmlSlideIndex: issue.slideIndex,
        slideIndex: alignedSlideIndex,
        message: updatedMessage,
      })
    }
  }
  if (pcfgResult) {
    for (const issue of pcfgResult.issues) {
      if (
        geometryResult &&
        ['title-wrap', 'body-wrap', 'broken-crossref', 'text-above-figure'].includes(issue.rule) &&
        geometryRuleKeys.has(`${issue.slideIndex}::${issue.rule}`)
      ) {
        continue
      }
      combinedIssues.push({
        source: 'pcfg',
        ...issue,
      })
    }
  }

  const heavyWrap = heavyBodyWrapIssue(geometryResult, combinedIssues)
  if (heavyWrap) combinedIssues.push(heavyWrap)

  combinedIssues.sort((a, b) => (a.slideIndex || 0) - (b.slideIndex || 0))
  const forbiddenCount = combinedIssues.filter(i => i.severity === 'forbidden').length
  const discouragedCount = combinedIssues.filter(i => i.severity === 'discouraged').length

  const wordsOnlySlides = opts.wordsOnly
    ? (geometryResult?.wordsOnly
        || (htmlTarget && !isUrl(htmlTarget)
          ? await extractWordsOnlyStripFromHtml(fs.readFileSync(path.resolve(htmlTarget), 'utf8'), { slides: opts.slide })
          : qmdTarget
            ? extractWordsOnlyStripFromQmd(fs.readFileSync(path.resolve(qmdTarget), 'utf8'), { slides: opts.slide })
            : null))
    : null
  const progressionSlides = geometryResult?.progression || null

  return {
    ok: forbiddenCount === 0,
    observedAt: new Date().toISOString(),
    target: opts.target || qmdTarget || htmlTarget,
    qmdTarget: qmdTarget ? path.resolve(qmdTarget) : null,
    htmlTarget: htmlTarget ? (isUrl(htmlTarget) ? htmlTarget : path.resolve(htmlTarget)) : null,
    top: opts.top ?? 5,
    allIssues: Boolean(opts.allIssues),
    wordsOnly: Boolean(opts.wordsOnly),
    progression: Boolean(opts.progression),
    wordsOnlySlides,
    progressionSlides,
    summary: {
      totalIssues: combinedIssues.length,
      forbiddenCount,
      discouragedCount,
      meanLogProbPerBullet: pcfgResult?.meanLogProbPerBullet ?? null,
      nLibrarySkipped: pcfgResult?.nLibrarySkipped ?? 0,
    },
    retrain: retrainResult,
    pcfg: pcfgResult,
    geometry: geometryResult,
    issues: combinedIssues,
  }
}

// One wrapped line is a slide to fix; wraps on a large share of a deck's slides
// are a deck that cannot pass. Each body-wrap stays `discouraged`, so the Dec 1/3
// decks reported `ok` with wraps on more than half their slides
// (validity-full-audit-dec02.md §4.4). The threshold is read off the course's
// taught decks, measured on their rendered pages (2026-12-02): wrapped slides
// were 0% (georgia-oct29), 5% (conditioning-nov12), 9% (nsw-precision-nov05),
// 13% (ordinary-sampling-ii-nov17), 18% (nsw-identification-nov03) and 29%
// (candy-oct27), against 56% (validity-dec01) and 53% (validity-dec03).
export const HEAVY_BODY_WRAP_SHARE = 0.4
const TAUGHT_DECKS_MAX_WRAP_SHARE = 0.29

export function heavyBodyWrapIssue(geometryResult, issues) {
  const slideCount = geometryResult?.slides?.length || 0
  if (!slideCount) return null
  const wrapped = [...new Set(issues.filter(i => i.rule === 'body-wrap').map(i => i.slideIndex))].sort((a, b) => a - b)
  const share = wrapped.length / slideCount
  if (share <= HEAVY_BODY_WRAP_SHARE) return null
  const percent = Math.round(share * 100)
  const detail = `body text wraps on ${wrapped.length} of ${slideCount} slides (${percent}%; slides ${wrapped.join(', ')}). The course's taught decks wrap on at most ${Math.round(TAUGHT_DECKS_MAX_WRAP_SHARE * 100)}% of slides; above ${Math.round(HEAVY_BODY_WRAP_SHARE * 100)}% the deck fails. This counts the whole deck, not only the slides an edit touched.`
  return {
    source: 'geometry',
    rule: 'heavy-body-wrap',
    severity: 'forbidden',
    slideIndex: null,
    wrappedSlides: wrapped,
    detail,
    message: `Deck [forbidden] heavy-body-wrap: ${detail}`,
  }
}

export function formatSlideCheckReport(result, options = {}) {
  const topN = Number(options.top ?? result.top) || 5
  const showAllIssues = Boolean(options.allIssues ?? result.allIssues)
  const showWordsOnly = Boolean(options.wordsOnly ?? result.wordsOnly)
  const showProgression = Boolean(options.progression ?? result.progression)
  if (showWordsOnly && !showProgression && !result.geometry && !result.pcfg && Array.isArray(result.wordsOnlySlides)) {
    return formatWordsOnlyStrip(result.wordsOnlySlides)
  }
  const lines = [
    `tlda-slide-check: ${result.ok ? 'PASS' : 'FAIL'} (${result.summary.forbiddenCount} forbidden${result.summary.meanLogProbPerBullet != null ? `, mean logprob/unit: ${result.summary.meanLogProbPerBullet}` : ''})`,
    `Observed at: ${result.observedAt}`,
  ]
  if (result.qmdTarget) {
    const scored = result.pcfg?.scoredSlides ?? 0
    const empty = result.pcfg?.emptySlides ?? 0
    const libSkip = result.pcfg?.nLibrarySkipped ? `, ${result.pcfg.nLibrarySkipped} .library skipped` : ''
    lines.push(
      `Source (.qmd): ${result.qmdTarget} (${scored} scored, ${empty} empty${libSkip})`,
    )
  }
  if (result.htmlTarget) {
    lines.push(`Rendered (.html): ${result.htmlTarget} (${result.geometry?.checkedSlides.length ?? 0}/${result.geometry?.totalSlides ?? 0} slides measured)`)
  }
  if (result.retrain) {
    lines.push(`Retrained grammar: ${result.retrain.grammar_out} (${result.retrain.n_slides} slides, ${result.retrain.n_bullets} bullets)`)
  }

  const forbiddenIssues = (result.issues || []).filter(i => i.severity === 'forbidden')
  if (forbiddenIssues.length > 0) {
    lines.push('', 'Forbidden issues:')
    for (const issue of forbiddenIssues) {
      lines.push(`- ${issue.message}`)
    }
  }

  const wrapIssues = (result.issues || []).filter(
    i => i.severity !== 'forbidden' && (i.rule === 'body-wrap' || String(i.rule || '').endsWith('-wrap')),
  )
  if (wrapIssues.length > 0) {
    lines.push('', 'Line wraps:')
    for (const issue of wrapIssues) {
      const inlineWrap =
        Array.isArray(issue.lines) && issue.lines.length > 1
          ? ` → "${issue.lines.join(' [wrap] ')}"`
          : ''
      lines.push(`- ${issue.message}${inlineWrap}`)
    }
  }

  const progressionIssues = (result.issues || []).filter(
    i => i.rule === 'silent-visual-math-swap' || i.rule === 'cross-slide-figure-redraw',
  )
  if (showProgression && Array.isArray(result.progressionSlides)) {
    lines.push('', formatProgressionTable(result.progressionSlides, result.issues))
  } else if (progressionIssues.length > 0 && !showAllIssues && result.pcfg) {
    lines.push('', 'Progression diagnostics:')
    for (const issue of progressionIssues) {
      lines.push(`- ${issue.message}`)
    }
  }

  if (showWordsOnly && Array.isArray(result.wordsOnlySlides)) {
    lines.push('', formatWordsOnlyStrip(result.wordsOnlySlides))
  }

  if (result.pcfg) {
    const rankedLines = formatRankedSlidesSection(result.pcfg, topN)
    if (rankedLines.length > 0) {
      lines.push('', ...rankedLines)
    }
  }

  if (showAllIssues || !result.pcfg) {
    if (result.issues.length > 0) {
      lines.push('', 'All diagnostics:')
      for (const issue of result.issues) {
        lines.push(`- ${issue.message}`)
      }
    } else if (!result.pcfg) {
      lines.push('', 'No forbidden or discouraged slide diagnostics detected.')
    }
  }
  return lines.join('\n')
}

async function main() {
  let opts
  try {
    opts = parseSlideCheckArgs(process.argv.slice(2))
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n\n`)
    printUsage(process.stderr)
    process.exit(2)
  }

  if (opts.help || (!opts.target && !opts.qmd && !opts.html)) {
    printUsage(opts.help ? process.stdout : process.stderr)
    process.exit(opts.help ? 0 : 2)
  }

  try {
    const result = await runSlideCheck(opts)
    const text = opts.json ? JSON.stringify(result, null, 2) : formatSlideCheckReport(result)
    // A pipe takes a large report in pieces; exiting before the write has
    // flushed cut a 841KB report off at 128KB for the grammar bot.
    await new Promise((resolve, reject) => process.stdout.write(`${text}\n`, err => (err ? reject(err) : resolve())))
    process.exit(result.ok ? 0 : 1)
  } catch (err) {
    process.stderr.write(`tlda-slide-check failed at ${new Date().toISOString()}: ${err.stack || err.message}\n`)
    process.exit(2)
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename)) {
  main()
}

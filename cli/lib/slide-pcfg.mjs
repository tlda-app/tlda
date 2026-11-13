import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export const RATER_DIR = path.join(__dirname, 'slide-rater')
export const RATER_PY = path.join(RATER_DIR, 'rater.py')
export const DEFAULT_GRAMMAR_PATH = path.join(RATER_DIR, 'grammar.json')
export const DEFAULT_THRESHOLD = -7.0

function normalizeSlideFilter(slides) {
  if (slides == null) return null
  if (typeof slides === 'number' && Number.isFinite(slides)) return new Set([slides])
  if (Array.isArray(slides)) return new Set(slides.map(Number).filter(Number.isFinite))
  if (typeof slides === 'string') {
    const out = new Set()
    for (const part of slides.split(',').map(s => s.trim()).filter(Boolean)) {
      const range = part.match(/^(\d+)\s*-\s*(\d+)$/)
      if (range) {
        const start = Number(range[1])
        const end = Number(range[2])
        for (let i = Math.min(start, end); i <= Math.max(start, end); i += 1) out.add(i)
      } else {
        const n = Number(part)
        if (Number.isFinite(n)) out.add(n)
      }
    }
    return out.size > 0 ? out : null
  }
  return null
}

/**
 * Retrain the lexicalized PCFG grammar from a .qmd training corpus.
 */
export function retrainGrammar({
  qmdPath,
  measurementsPath = null,
  outPath = DEFAULT_GRAMMAR_PATH,
} = {}) {
  if (!qmdPath) {
    throw new Error('retrainGrammar requires qmdPath')
  }
  const args = [RATER_PY, 'train', path.resolve(qmdPath), '--out', path.resolve(outPath)]
  if (measurementsPath) {
    args.push('--measurements', path.resolve(measurementsPath))
  }
  const stdout = execFileSync('python3', args, {
    cwd: RATER_DIR,
    encoding: 'utf-8',
    maxBuffer: 32 * 1024 * 1024,
  })
  return JSON.parse(stdout)
}

/**
 * Score a Quarto .qmd deck using the lexicalized PCFG + rule analyzer in
 * `cli/lib/slide-rater/rater.py`.
 *
 * @param {string} qmdPath Path to `.qmd` deck
 * @param {object} [options]
 * @param {string|object} [options.measurements] Path to measurements JSON or in-memory object `{ slides: [...] }`
 * @param {string} [options.grammarPath] Path to trained `grammar.json`
 * @param {number|number[]|string} [options.slides] Optional 1-based slide filter
 */
export function scoreQmdDeck(qmdPath, options = {}) {
  const resolvedQmd = path.resolve(qmdPath)
  if (!fs.existsSync(resolvedQmd)) {
    throw new Error(`scoreQmdDeck: .qmd file not found at ${resolvedQmd} (observed at ${new Date().toISOString()})`)
  }
  const grammarPath = path.resolve(options.grammarPath || DEFAULT_GRAMMAR_PATH)
  let tempMeasFile = null
  try {
    let measPath = null
    if (options.measurements) {
      if (typeof options.measurements === 'string') {
        measPath = path.resolve(options.measurements)
      } else if (typeof options.measurements === 'object') {
        tempMeasFile = path.join(os.tmpdir(), `tlda-slide-meas-${process.pid}-${Date.now()}.json`)
        fs.writeFileSync(tempMeasFile, JSON.stringify(options.measurements), 'utf-8')
        measPath = tempMeasFile
      }
    }

    const args = [RATER_PY, 'score', resolvedQmd, '--grammar', grammarPath]
    if (measPath) {
      args.push('--measurements', measPath)
    }
    const stdout = execFileSync('python3', args, {
      cwd: RATER_DIR,
      encoding: 'utf-8',
      maxBuffer: 32 * 1024 * 1024,
    })
    const raw = JSON.parse(stdout)
    const slideFilter = normalizeSlideFilter(options.slides)

    const allIssues = []
    const slides = []
    for (const s of raw.slides || []) {
      const slideIndex = Number(s.slide)
      if (slideFilter && !slideFilter.has(slideIndex)) continue
      const headingLabel = s.title ? `"${s.title}"` : '(untitled)'
      const slideIssues = []
      for (const diag of s.diagnostics || []) {
        const issue = {
          slideIndex,
          heading: s.title ?? null,
          severity: diag.severity || 'discouraged',
          rule: diag.rule,
          evidence: diag.evidence || '',
          production: s.worst_production?.production ?? null,
          logprobPerBullet: s.logprob_per_bullet ?? null,
          message: `Slide ${slideIndex} (${headingLabel}) [${diag.severity}] ${diag.rule}: ${diag.message}`,
        }
        slideIssues.push(issue)
        allIssues.push(issue)
      }
      // If the slide failed the PCFG threshold and had no explicit diagnostic naming the worst production, surface it
      if (
        typeof s.logprob_per_bullet === 'number' &&
        s.logprob_per_bullet <= DEFAULT_THRESHOLD &&
        slideIssues.length === 0
      ) {
        const wp = s.worst_production?.production || 'unknown'
        const wpLp = s.worst_production?.logprob
        const issue = {
          slideIndex,
          heading: s.title ?? null,
          severity: 'discouraged',
          rule: 'low-pcfg-logprob',
          evidence: `${wp} (logprob ${wpLp})`,
          production: wp,
          logprobPerBullet: s.logprob_per_bullet,
          message: `Slide ${slideIndex} (${headingLabel}) [discouraged] low-pcfg-logprob: logprob/bullet ${s.logprob_per_bullet} <= ${DEFAULT_THRESHOLD} (worst production: ${wp}, logprob ${wpLp})`,
        }
        slideIssues.push(issue)
        allIssues.push(issue)
      }

      slides.push({
        slideIndex,
        title: s.title ?? null,
        logprobPerBullet: s.logprob_per_bullet ?? null,
        worstProduction: s.worst_production ?? null,
        features: s.features ?? {},
        perBullet: s.per_bullet ?? [],
        diagnostics: s.diagnostics ?? [],
        issues: slideIssues,
        judgement: s.judgement,
      })
    }

    const scoredSubset = slides.filter(s => typeof s.logprobPerBullet === 'number')
    const meanLogProbPerBullet = scoredSubset.length > 0
      ? Number((scoredSubset.reduce((acc, s) => acc + s.logprobPerBullet, 0) / scoredSubset.length).toFixed(3))
      : null
    const forbiddenCount = allIssues.filter(i => i.severity === 'forbidden').length
    const discouragedCount = allIssues.filter(i => i.severity === 'discouraged').length

    return {
      ok: forbiddenCount === 0,
      deck: resolvedQmd,
      observedAt: new Date().toISOString(),
      meanLogProbPerBullet,
      totalSlides: raw.n_slides ?? slides.length,
      checkedSlides: slides.map(s => s.slideIndex),
      scoredSlides: scoredSubset.length,
      emptySlides: slides.length - scoredSubset.length,
      warnings: raw.warnings || [],
      summary: {
        totalIssues: allIssues.length,
        forbiddenCount,
        discouragedCount,
        meanLogProbPerBullet,
      },
      slides,
      issues: allIssues,
    }
  } finally {
    if (tempMeasFile && fs.existsSync(tempMeasFile)) {
      fs.unlinkSync(tempMeasFile)
    }
  }
}

/**
 * Score a raw `.qmd` string in memory by writing a temporary `.qmd` file.
 */
export function scoreQmdContent(qmdContent, options = {}) {
  const tmpFile = path.join(os.tmpdir(), `tlda-slide-deck-${process.pid}-${Date.now()}.qmd`)
  fs.writeFileSync(tmpFile, String(qmdContent), 'utf-8')
  try {
    return scoreQmdDeck(tmpFile, options)
  } finally {
    if (fs.existsSync(tmpFile)) {
      fs.unlinkSync(tmpFile)
    }
  }
}

export function formatPcfgReport(result) {
  const lines = [
    `Slide PCFG & Source Check: ${result.ok ? 'PASS' : 'FAIL'} (${result.summary.forbiddenCount} forbidden, ${result.summary.discouragedCount} discouraged, mean logprob/bullet: ${result.meanLogProbPerBullet ?? 'N/A'})`,
    `Deck: ${result.deck} (observed at ${result.observedAt})`,
    `Checked ${result.checkedSlides.length}/${result.totalSlides} slide(s) (${result.scoredSlides} scored, ${result.emptySlides} empty)`,
  ]
  if (result.issues.length > 0) {
    lines.push('', 'Findings:')
    for (const issue of result.issues) {
      lines.push(`- ${issue.message}`)
    }
  } else {
    lines.push('', 'No PCFG or source-level slide issues detected.')
  }
  return lines.join('\n')
}

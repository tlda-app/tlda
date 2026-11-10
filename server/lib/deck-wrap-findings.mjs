// Text-wrapping and picture-order findings for a deck build's card.
//
// A deck has no other automatic wrap feedback: the build card's lint runs only
// on a nonempty `*.tex` diff. So for each slides page of the built project
// this runs the reader's own capture driver in measurement-only mode (same
// walk, same clone geometry as `view`), hands the states to the delivery
// check's `checkDeckStates`, and keeps its text-wrapping and picture-order
// issues. Each becomes one entry in the card's `lintFindings`.
//
// A run that cannot measure returns one finding carrying the failure, when it
// was observed and what was run. It never returns an empty list in its place,
// because an empty list is what a clean deck looks like.

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tldaFetch } from '../../shared/http-client.mjs'
import { RESOLUTION_PRESETS, captureRefusal, deckDocPath, extractSlidesBridge, readWalkVersion, sha256Hex } from '../../mcp-server/lib/deck-capture.mjs'
import { checkDeckStates } from '../../mcp-server/lib/deck-delivery-check.mjs'
import { parseRevealSlides } from './slides-parser.mjs'

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SOURCE = 'deck text wrapping'
export const DECK_WRAP_TIMEOUT_MS = 600_000

const isDeckPage = page => page?.variant === 'slides'
  || (typeof page?.file === 'string' && page.file.endsWith('.html') && Array.isArray(page?.slides))

function runCapture(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { timeout: timeoutMs })
    let stderr = ''
    child.stderr.on('data', d => { stderr += d.toString() })
    child.on('error', e => reject(new Error(`capture spawn failed: ${e.message}`)))
    child.on('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(signal ? `capture killed by ${signal} after the ${timeoutMs / 1000}s limit` : (stderr.trim().split('\n').pop() || `capture exited ${code}`)))
    })
  })
}

/**
 * The slides a source change can have rewrapped, as 1-based numbers, or null
 * for the whole deck. Only an edit confined to the deck's own source file and
 * below its front matter is narrowed; each slide owns the lines from its
 * heading to the next slide's heading. Any other changed file (an include, a
 * stylesheet, data, the project config), a front-matter edit, a slide with no
 * source line, or a rebuild with no diff can move every slide.
 */
export async function changedDeckSlides(slides, sourceFile, change) {
  if (!change?.base || !change.head || change.base === change.head || !sourceFile) return null
  const { changed, deleted } = await change.diffRevisions(change.base, change.head)
  if (deleted.length || changed.length !== 1 || changed[0] !== sourceFile) return null
  const ranges = await change.changedLineRanges(change.base, change.head, sourceFile)
  if (!ranges.length) return null
  const content = slides.filter(slide => slide.sourceKind !== 'title-metadata')
  if (!content.length || content.some((slide, i) => !Number.isInteger(slide.sourceLine)
    || (i > 0 && slide.sourceLine <= content[i - 1].sourceLine))) return null
  const selected = new Set()
  for (const [first, last] of ranges) {
    if (first < content[0].sourceLine) return null
    content.forEach((slide, i) => {
      const end = i + 1 < content.length ? content[i + 1].sourceLine - 1 : Infinity
      if (slide.sourceLine <= last && end >= first) selected.add(slide.index + 1)
    })
  }
  return [...selected].sort((a, b) => a - b)
}

async function deckPageFindings({ name, page, serverUrl, serverFetch, timeoutMs, sourceChange }) {
  const deckHtml = await serverFetch(deckDocPath(name, page.file))
  if (typeof deckHtml !== 'string' || !deckHtml.includes('<section')) throw new Error(`built file ${page.file} is not deck HTML`)
  const bridge = extractSlidesBridge(deckHtml)
  if (!bridge) throw new Error(`built deck ${page.file} carries no slides bridge`)
  const walkVersion = readWalkVersion(PROJECT_ROOT)
  if (walkVersion == null) throw new Error('walk source unreadable in this checkout')
  const { slides } = parseRevealSlides(deckHtml)
  if (!slides.length) throw new Error(`built deck ${page.file} contains no slides`)
  const changedSlides = await changedDeckSlides(slides, page.source?.file, sourceChange)
  if (changedSlides && !changedSlides.length) return { findings: [], scope: 'no slides' }
  const checked = changedSlides ? slides.filter(slide => changedSlides.includes(slide.index + 1)) : slides
  const outDir = mkdtempSync(join(tmpdir(), 'tlda-deck-wrap-'))
  const deckHtmlPath = join(outDir, 'resolved-deck.html')
  writeFileSync(deckHtmlPath, deckHtml)
  const args = [
    join(PROJECT_ROOT, 'cli', 'lib', 'deck-capture.mjs'),
    '--server', serverUrl, '--project', name, '--deck-file', page.file, '--deck-html', deckHtmlPath,
    ...(page.source?.file ? ['--source-file', page.source.file] : []),
    '--deck-sha', sha256Hex(deckHtml), '--bridge-sha', sha256Hex(bridge),
    '--walk-version', String(walkVersion),
    '--source-revision', page.build?.sourceRevision || 'unknown', '--build-id', page.build?.buildId || 'unknown',
    '--slides', changedSlides ? changedSlides.join(',') : `1-${slides.length}`, '--measure-only',
    '--viewport-w', String(RESOLUTION_PRESETS.half.viewportW), '--viewport-h', String(RESOLUTION_PRESETS.half.viewportH),
    '--timeout-ms', String(timeoutMs), '--out', outDir,
  ]
  try {
    try {
      await runCapture(args, timeoutMs + 30_000)
    } catch (error) {
      error.invocation = `node ${args.map(a => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`
      throw error
    }
    const result = JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8'))
    const { issues } = checkDeckStates({ slides: checked.map(s => ({ index: s.index, frames: s.frames })), states: result.states })
    return {
      // A state the walk did not measure completely is a state whose wrapping
      // is unknown, so it is reported rather than dropped with the other rules.
      findings: deckCardFindings(issues, page.file),
      scope: changedSlides ? `changed slide(s) ${changedSlides.join(', ')}` : `all ${slides.length} slides`,
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
}

/**
 * The delivery-check issues a deck build's card carries: text that wraps and
 * a picture below visible text, each as a warning beside the other; and every
 * state the walk did not measure completely, since its wrapping and picture
 * order are unknown.
 */
const CARD_RULES = new Map([
  ['text-wrapping', SOURCE],
  ['figure-order', 'deck picture order'],
])

export function deckCardFindings(issues, file) {
  return issues
    .filter(issue => CARD_RULES.has(issue.rule)
      || (issue.kind === 'missing-proof' && ['rendered-measurements', 'capture-coverage'].includes(issue.rule)))
    .map(issue => CARD_RULES.has(issue.rule)
      ? { source: CARD_RULES.get(issue.rule), text: `${file} ${issue.where}: ${issue.message}` }
      : { source: SOURCE, text: `${file} ${issue.where}: wrapping and picture order not measured. ${issue.message}` })
}

/**
 * Wrap findings for every slides page `name` builds, or null when it builds
 * none. Pages restricted from capture are skipped, as the reader skips them.
 * `sourceChange` ({ base, head, diffRevisions, changedLineRanges }) narrows
 * the walk to the slides the change touched; without it every slide is
 * walked.
 */
export async function deckWrapFindings(name, {
  serverUrl,
  serverFetch = (path, options = {}) => tldaFetch(path, { ...options, server: serverUrl }),
  timeoutMs = DECK_WRAP_TIMEOUT_MS,
  sourceChange = null,
} = {}) {
  let pages
  try {
    const info = await serverFetch(`/api/projects/${encodeURIComponent(name)}?include=page-info`)
    pages = (Array.isArray(info?.pageInfo) ? info.pageInfo : [])
      .filter(isDeckPage)
      .filter(page => !captureRefusal({ projectName: name, pageEntry: page }))
  } catch (error) {
    return [{ source: SOURCE, text: `Wrap check could not read ${name}'s pages at ${new Date().toISOString()}: ${error.message}. Run view({ project: "${name}", check: true }) for the delivery check.` }]
  }
  if (!pages.length) return null
  const findings = []
  for (const page of pages) {
    const started = Date.now()
    try {
      const checked = await deckPageFindings({ name, page, serverUrl, serverFetch, timeoutMs, sourceChange })
      findings.push(...checked.findings)
      console.log(`[build:${name}] Deck wrap check of ${page.file} (${checked.scope}): ${checked.findings.length} finding(s) in ${Math.round((Date.now() - started) / 1000)}s`)
    } catch (error) {
      if (/served deck changed/.test(error.message)) {
        findings.push({ source: SOURCE, text: `Wrap check of ${page.file} stopped at ${new Date().toISOString()}: a newer build replaced this deck while it was being measured, and that build's card carries the check.` })
        continue
      }
      findings.push({ source: SOURCE, text: `Wrap check of ${page.file} failed at ${new Date().toISOString()} after ${Math.round((Date.now() - started) / 1000)}s, so its wrapping is unknown: ${error.message}.${error.invocation ? ` The server ran: ${error.invocation}` : ''} Run view({ project: "${name}", check: true }) for the delivery check.` })
    }
  }
  return findings
}

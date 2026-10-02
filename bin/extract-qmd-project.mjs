#!/usr/bin/env node
/**
 * extract-qmd-project — one command that names a book chapter (or deck) and
 * creates/opens an editable one-document tlda project for it.
 *
 *   node bin/extract-qmd-project.mjs --course <dir> --doc <rel.qmd>
 *     --project <name> --out <dir> [--server <url>] [--timeout <sec>]
 *     [--artifacts <dir>] [--headed]
 *
 * Steps, every run including refresh:
 *   1. Compute the document's transitive closure (content + metadata +
 *      filters + styles + extensions + math + data) with the existing
 *      dependency scanners.
 *   2. Materialize it to --out at course-relative paths, symlinks resolved to
 *      real files; a deck takes the slides profile as _quarto.yml verbatim,
 *      a chapter takes a generated config carrying the book's render inputs.
 *      No rendered output travels and no reference is rewritten, so no
 *      cross-project URL can form. A refresh re-runs this over the same --out
 *      (keeping its .git), so a course-side edit flows through the same path.
 *      --out is also the edit surface: it is the linked checkout, so edits
 *      made there rebuild through the ordinary watcher/push path.
 *   3. Commit (when changed) and link/push as format:qmd through the ordinary
 *      `tlda project link` primitive. Never a source-owner projection.
 *   4. Await build success, then require viewer readiness: the document
 *      visibly rendered (live laid-out text, not served bytes) — plus slide
 *      1→2 navigation for a deck.
 *   5. Print the openable project URL.
 *
 * --verify-only skips closure/materialize/commit/link and runs await-build +
 * gate + URL: the editor loop (edit in --out, `tlda build`, verify) without
 * the refresh loop (course wins) clobbering the checkout.
 *
 * Exit 0 prints the Viewer URL last. Any failure exits 1 with the evidence
 * inline (missing closure entries, build status/log, gate readings).
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'

import { computeDocClosure, materializeDocClosure } from '../server/lib/qmd-doc-closure.mjs'
import { getReadToken, getRwToken, getServerUrl } from '../shared/config.mjs'

function usage() {
  return [
    'usage: node bin/extract-qmd-project.mjs --course <dir> --doc <rel.qmd> --project <name> --out <dir>',
    '  [--server <url>] [--timeout <sec>] [--artifacts <dir>] [--headed] [--tlda <bin>] [--verify-only]',
    '  [--expect-text <string>]',
  ].join('\n')
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (!flag.startsWith('--')) throw new Error(`unexpected argument: ${flag}\n${usage()}`)
    const key = flag.slice(2)
    if (key === 'headed' || key === 'verify-only') {
      args[key] = true
      continue
    }
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${flag}\n${usage()}`)
    args[key] = value
    i += 1
  }
  return args
}

function fail(message) {
  console.error(`extract-qmd-project: ${message}`)
  process.exit(1)
}

function inside(root, path) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && rel !== ''
}

function frontMatterTitle(courseDir, doc) {
  try {
    const content = readFileSync(join(courseDir, doc), 'utf8')
    const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
    if (!match) return null
    const title = parseYaml(match[1])?.title
    return typeof title === 'string' && title.trim() ? title.trim() : null
  } catch {
    return null
  }
}

function gitCommitIfChanged(outDir, doc, files) {
  const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: outDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    git('rev-parse', '--show-toplevel')
  } catch {
    execFileSync('git', ['init', '-b', 'main'], { cwd: outDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  }
  git('add', '-A')
  try {
    git('diff', '--cached', '--quiet')
    return { committed: false }
  } catch {
    // Nonzero means there are staged changes; anything else throws below.
  }
  // Explicit identity: the fence clears the global gitconfig, so this commit
  // cannot rely on the ambient user.
  git('-c', 'user.name=tlda-extract', '-c', 'user.email=tlda-extract@local', 'commit', '-q', '-m',
    `extract ${doc} (${files} files)`)
  return { committed: true, revision: git('rev-parse', 'HEAD').trim() }
}

function linkProject({ tldaBin, server, project, doc, outDir }) {
  const args = ['project', 'link', project, doc, '--format', 'qmd']
  if (server) args.push('--server', server)
  try {
    const output = execFileSync(tldaBin, args, { cwd: outDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    process.stdout.write(output)
    return
  } catch (error) {
    const output = `${error.stdout || ''}${error.stderr || ''}`
    // Environmental, measured 2026-09-29: the link's real work (history seed,
    // binding write, registration) completes BEFORE the daemon's all-bindings
    // sync sweep, and stale bindings for deleted checkouts abort that sweep —
    // so link exits nonzero with the binding in place but nothing submitted.
    // The single-project submit path (`tlda build`) has no sweep and finishes
    // the job. Taken ONLY when the failure names the sweep and never this
    // project; any other link failure still fails here, and the await-build
    // poll below verifies the fallback actually submitted.
    const sweep = output.match(/project Git sync bindings? failed:([\s\S]*)$/)
    if (sweep && !sweep[1].includes(project)) {
      console.log(`[extract] link hit stale unrelated bindings; submitting this project directly`)
      const buildArgs = ['build', project]
      try {
        const buildOutput = execFileSync(tldaBin, buildArgs, { cwd: outDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
        process.stdout.write(buildOutput)
        return
      } catch (buildError) {
        fail(`${tldaBin} ${buildArgs.join(' ')} failed after the link sweep failure:\n${buildError.stdout || ''}${buildError.stderr || buildError.message}`)
      }
    }
    fail(`${tldaBin} ${args.join(' ')} failed:\n${output || error.message}`)
  }
}

async function projectRecord(server, token, project) {
  const response = await fetch(`${server}/api/projects/${encodeURIComponent(project)}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!response.ok) throw new Error(`GET /api/projects/${project}: ${response.status}`)
  const body = await response.json()
  return body.project || body
}

function projectStatusLog({ tldaBin, server, project }) {
  const args = ['project', 'status', project]
  if (server) args.push('--server', server)
  try {
    return execFileSync(tldaBin, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  } catch (error) {
    return error.stdout || error.message
  }
}

async function awaitBuild({ server, token, project, timeoutSec, tldaBin, wantFormat }) {
  const deadline = Date.now() + timeoutSec * 1000
  for (;;) {
    const record = await projectRecord(server, token, project).catch(error => ({ fetchError: error.message }))
    if (!record.fetchError) {
      const status = record.buildStatus
      if (status === 'success') {
        if (record.renderedFormat !== wantFormat) {
          fail(`build succeeded but renderedFormat is ${JSON.stringify(record.renderedFormat)}, not ${JSON.stringify(wantFormat)}`)
        }
        if ((record.pages ?? 0) < 1) fail('build succeeded with zero pages')
        return record
      }
      if (status === 'error' || status === 'failed' || status === 'partial') {
        fail(`build ended ${status}:\n${projectStatusLog({ tldaBin, server, project })}`)
      }
      process.stdout.write(`  build status: ${status ?? 'unknown'} (pages ${record.pages ?? '?'}) — waiting\n`)
    } else {
      process.stdout.write(`  project poll failed (${record.fetchError}) — retrying\n`)
    }
    if (Date.now() > deadline) {
      fail(`build did not succeed within ${timeoutSec}s:\n${projectStatusLog({ tldaBin, server, project })}`)
    }
    await new Promise(resolveTimer => setTimeout(resolveTimer, 10000))
  }
}

// Real functions, not strings: page.evaluate/page.waitForFunction only invoke
// a string when an argument is also passed, so an arg-less string resolves to
// the function itself — which serializes as undefined. (Measured: the chapter
// gate read `undefined` back from a string probe.)
function deckReadyFn() {
  const ed = window.__tldraw_editor__
  if (!ed) return false
  const frame = document.querySelector('iframe')
  if (!frame || !frame.contentWindow || !frame.contentWindow.Reveal) return false
  try { return frame.contentWindow.Reveal.isReady() === true } catch { return false }
}

function readSlideFn() {
  const frame = document.querySelector('iframe')
  const w = frame.contentWindow
  const slide = w.Reveal.getCurrentSlide()
  const rect = slide.getBoundingClientRect()
  const frameRect = frame.getBoundingClientRect()
  return {
    indices: w.Reveal.getIndices(),
    slides: w.Reveal.getSlides().length,
    title: frame.contentDocument.title,
    text: (slide.innerText || '').replace(/\s+/g, ' ').trim(),
    rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
    frame: { w: frameRect.width, h: frameRect.height },
  }
}

function gotoSlideFn(indexh) {
  document.querySelector('iframe').contentWindow.postMessage(
    { type: 'tlda-slide-goto', indexh, indexv: 0 }, '*')
}

function slideAdvancedFn() {
  try { return document.querySelector('iframe').contentWindow.Reveal.getIndices().h === 1 } catch { return false }
}

function chapterReadyFn(minChars) {
  const ed = window.__tldraw_editor__
  if (!ed) return false
  const frame = document.querySelector('iframe')
  if (!frame || !frame.contentDocument || !frame.contentDocument.body) return false
  try {
    return (frame.contentDocument.body.innerText || '').trim().length >= minChars
  } catch { return false }
}

function katexSettledFn() {
  try {
    const doc = document.querySelector('iframe').contentDocument
    if (!doc || !doc.querySelectorAll) return false
    if (doc.querySelectorAll('.math').length === 0) return true
    return doc.querySelectorAll('.katex-html').length > 0
  } catch { return false }
}

function readChapterFn() {
  const frame = document.querySelector('iframe')
  const doc = frame.contentDocument
  const text = (doc.body.innerText || '').replace(/\s+/g, ' ').trim()
  const h1s = [...doc.querySelectorAll('h1')].map(h => (h.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean)
  const rect = doc.body.getBoundingClientRect()
  return { title: doc.title, h1s, chars: text.length, head: text.slice(0, 120), text, rect: { w: rect.width, h: rect.height } }
}

async function viewerGate({ server, project, readToken, artifactsDir, headed, kind, expectedTitle, expectText }) {
  const { chromium } = await import('playwright')
  mkdirSync(artifactsDir, { recursive: true })
  const browser = await chromium.launch({ headless: !headed })
  const messages = []
  let page = null
  const failWithShot = async message => {
    try {
      if (page) await page.screenshot({ path: join(artifactsDir, 'gate-failure.png') })
    } catch {
      // screenshotting a dead page must not mask the real failure
    }
    fail(`${message} (screenshot: ${join(artifactsDir, 'gate-failure.png')})`)
  }
  try {
    page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
    page.on('pageerror', error => messages.push(`pageerror: ${String(error.message).slice(0, 300)}`))
    page.on('console', entry => {
      if (entry.type() === 'error') messages.push(`console.error: ${entry.text().slice(0, 300)}`)
    })
    // Headless is the automation default and headed is one flag away. The gate
    // reads laid-out DOM text plus the document runtime's own state and takes
    // real screenshots — none of which depends on pointer semantics, which is
    // the axis headless differs on. The headed confirmation of this same gate
    // happened through the shared pool during development.
    const url = `${server}/?project=${encodeURIComponent(project)}&name=extract-gate&token=${readToken}&pw=1`
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
    if (kind === 'deck') return await gateDeck(page, artifactsDir, messages, failWithShot, expectText)
    return await gateChapter(page, artifactsDir, messages, expectedTitle, failWithShot, expectText)
  } finally {
    await browser.close()
  }
}

async function gateDeck(page, artifactsDir, messages, failWithShot, expectText) {
  await page.waitForFunction(deckReadyFn, null, { timeout: 180000, polling: 1000 })
  const before = await page.evaluate(readSlideFn)
  if (!before.slides || before.slides < 2) {
    await failWithShot(`viewer gate: deck exposes ${before.slides ?? 0} slides, need at least 2 for the 1→2 advance`)
  }
  if (!before.text) {
    await failWithShot(`viewer gate: slide 1 has no rendered text (title ${JSON.stringify(before.title)}). ${messages.join(' | ') || 'no page errors'}`)
  }
  if (!(before.rect.w > 0 && before.rect.h > 0)) {
    await failWithShot(`viewer gate: slide 1 has no laid-out box (${JSON.stringify(before.rect)})`)
  }
  try {
    await page.waitForFunction(katexSettledFn, null, { timeout: 60000, polling: 1000 })
  } catch {
    await failWithShot('viewer gate: math never typeset on slide 1 (no .katex-html within 60s)')
  }
  await page.screenshot({ path: join(artifactsDir, 'slide-1.png') })
  await page.evaluate(gotoSlideFn, 1)
  try {
    await page.waitForFunction(slideAdvancedFn, null, { timeout: 30000, polling: 500 })
  } catch {
    await failWithShot(`viewer gate: slide did not advance to 2 within 30s. ${messages.join(' | ') || 'no page errors'}`)
  }
  const after = await page.evaluate(readSlideFn)
  if (!after.text) await failWithShot('viewer gate: slide 2 has no rendered text after advancing')
  if (after.text === before.text) {
    await failWithShot(`viewer gate: slide 2 text is identical to slide 1 after advancing (${JSON.stringify(after.text.slice(0, 80))})`)
  }
  if (expectText && !`${before.text} ${after.text}`.includes(expectText)) {
    await failWithShot(`viewer gate: expected text not rendered on slides 1–2: ${JSON.stringify(expectText)}`)
  }
  await page.screenshot({ path: join(artifactsDir, 'slide-2.png') })
  return { summary: `slide 1 ${JSON.stringify(before.text.slice(0, 60))} → slide 2 ${JSON.stringify(after.text.slice(0, 60))}`, messages }
}

async function gateChapter(page, artifactsDir, messages, expectedTitle, failWithShot, expectText) {
  const MIN_CHARS = 200
  try {
    await page.waitForFunction(chapterReadyFn, MIN_CHARS, { timeout: 180000, polling: 1000 })
  } catch {
    await failWithShot(`viewer gate: chapter never reached ${MIN_CHARS} rendered characters. ${messages.join(' | ') || 'no page errors'}`)
  }
  const reading = await page.evaluate(readChapterFn)
  if (reading.h1s.length < 1) {
    await failWithShot(`viewer gate: chapter rendered no headings (title ${JSON.stringify(reading.title)}, ${reading.chars} chars)`)
  }
  if (!(reading.rect.w > 0 && reading.rect.h > 0)) {
    await failWithShot(`viewer gate: chapter body has no laid-out box (${JSON.stringify(reading.rect)})`)
  }
  if (expectedTitle) {
    const haystack = `${reading.title} ${reading.h1s.join(' ')}`
    if (!haystack.includes(expectedTitle)) {
      await failWithShot(`viewer gate: rendered chapter does not name ${JSON.stringify(expectedTitle)} (title ${JSON.stringify(reading.title)}, h1 ${JSON.stringify(reading.h1s[0])})`)
    }
  }
  if (expectText && !reading.text.includes(expectText)) {
    await failWithShot(`viewer gate: expected text not rendered in chapter: ${JSON.stringify(expectText)}`)
  }
  // KaTeX typesets after the text lands (measured: spans present while the
  // screenshot still showed blanks), so the artifact waits for it.
  try {
    await page.waitForFunction(katexSettledFn, null, { timeout: 60000, polling: 1000 })
  } catch {
    await failWithShot('viewer gate: math never typeset (no .katex-html within 60s of rendered text)')
  }
  await page.screenshot({ path: join(artifactsDir, 'chapter.png') })
  return { summary: `${JSON.stringify(reading.h1s[0])}, ${reading.chars} rendered chars`, messages }
}

const args = parseArgs(process.argv.slice(2))
for (const required of ['course', 'doc', 'project', 'out']) {
  if (!args[required]) fail(`missing --${required}\n${usage()}`)
}
const courseDir = resolve(args.course)
const outDir = resolve(args.out)
const doc = String(args.doc).replace(/\\/g, '/').replace(/^\.?\/+/, '')
const server = args.server || getServerUrl()
const token = getRwToken()
const readToken = getReadToken()
if (!token || !readToken) fail('no API tokens configured (need read + write)')
if (!existsSync(courseDir)) fail(`course directory not found: ${courseDir}`)
if (inside(courseDir, outDir) || inside(outDir, courseDir) || courseDir === outDir) {
  fail('course and output directories must be separate')
}
const timeoutSec = args.timeout ? Number(args.timeout) : 3600
if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) fail(`bad --timeout: ${args.timeout}`)
const artifactsDir = args.artifacts ? resolve(args.artifacts) : resolve(`${outDir}.gate`)
const tldaBin = args.tlda || 'tlda'

console.log(`[extract] course: ${courseDir}`)
console.log(`[extract] doc: ${doc}`)
const closure = await computeDocClosure(courseDir, doc)
console.log(`[extract] ${closure.kind} closure: ${closure.files.length} files (config from ${closure.quartoYml.rel}, metadata ${closure.metadataFiles.join(', ') || 'none'})`)
for (const warning of closure.warnings) console.log(`[extract] warning: ${warning}`)

if (!args['verify-only']) {
  // Refresh overwrites the checkout with course content; uncommitted edits
  // would be destroyed silently, so they refuse instead. Committed checkout
  // edits survive in history but leave the branch — refresh means course wins.
  if (existsSync(join(outDir, '.git'))) {
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: outDir, encoding: 'utf8' }).trim()
    if (dirty) fail(`checkout has uncommitted edits; commit them or use --verify-only:\n${dirty.split('\n').slice(0, 10).join('\n')}`)
  }
  const materialized = materializeDocClosure(closure, outDir)
  console.log(`[extract] materialized ${materialized.files} files (${(materialized.bytes / 1048576).toFixed(1)}MB) to ${outDir}`)

  const git = gitCommitIfChanged(outDir, doc, materialized.files)
  console.log(git.committed ? `[extract] committed ${git.revision.slice(0, 7)}` : '[extract] no changes to commit')

  linkProject({ tldaBin, server: args.server || null, project: args.project, doc, outDir })
} else {
  console.log('[extract] verify-only: skipping materialize/commit/link')
}

const wantFormat = closure.kind === 'deck' ? 'slides' : 'html'
const record = await awaitBuild({ server, token, project: args.project, timeoutSec, tldaBin, wantFormat })
console.log(`[extract] build success: ${record.pages} page(s), format ${record.renderedFormat}`)

const expectedTitle = frontMatterTitle(courseDir, doc)
const gate = await viewerGate({ server, project: args.project, readToken, artifactsDir, headed: !!args.headed, kind: closure.kind, expectedTitle, expectText: args['expect-text'] || null })
console.log(`[extract] viewer gate: ${gate.summary}`)
if (gate.messages.length > 0) console.log(`[extract] viewer messages:\n  ${gate.messages.join('\n  ')}`)
console.log(`[extract] screenshots: ${artifactsDir}`)

console.log(`\nViewer: ${server}/?project=${args.project}`)

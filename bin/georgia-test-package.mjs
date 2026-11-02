#!/usr/bin/env node
/**
 * Stage the Georgia handoff package into the isolated test site checkout.
 *
 * The course publisher only posts configured ready book items, which couples
 * an outside-tailnet handoff to live schedule/readiness edits. This tool is
 * the separated Georgia-only route: it stages the already-built Georgia deck,
 * the handoff documents rendered from their canonical Markdown, and the data
 * files into one package directory inside the test checkout, and nothing
 * else. It never reconciles the site inventory, so unrelated fixtures are
 * preserved by construction.
 *
 * Default is stage-only: files are copied into the site checkout and the
 * staged list is printed; nothing is committed or pushed. Posting requires
 * --post with --checked-revision naming the manager-checked source revision
 * the deck build came from.
 *
 * Usage:
 *   node bin/georgia-test-package.mjs --georgia-dir <checkout> \
 *     --deck-output-dir <built decks dir> --site-dir <test checkout> \
 *     [--post --checked-revision <hex>]
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PACKAGE_REL = join('static', 'book', 'georgia-handoff')

const HANDOFF_MD = [
  'README.md',
  'full-transcript-in-sequence.md',
  'referenced-materials.md',
  'conversation-inventory.md',
  'skip-on-these-slides.md',
  'manager-brief.md',
  'georgia-2020-turnout-provenance.md',
]
const HANDOFF_COPY = ['georgia-2020-turnout-by-race-county.xlsx']
const DATA_COPY = ['ga_turnout_2024_county_race.csv']
const HOMEWORK_COPY = ['homework-06.qmd']
const DATA_MD = ['ga_turnout_2024_provenance.md']

function walkFiles(dir) {
  const out = []
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walkFiles(p))
    else out.push(p)
  }
  return out
}

export function planGeorgiaTestPackage({ georgiaDir, deckOutputDir, siteDir, originalsDir }) {
  for (const [label, dir] of [['georgia-dir', georgiaDir], ['site-dir', siteDir]]) {
    if (!dir || !existsSync(dir)) throw new Error(`${label} missing: ${dir}`)
  }
  const deckHtml = deckOutputDir ? join(deckOutputDir, 'georgia-oct29.html') : null
  if (!deckHtml || !existsSync(deckHtml)) throw new Error(`deck georgia-oct29.html missing in ${deckOutputDir}`)
  const packageDir = join(siteDir, PACKAGE_REL)
  const files = []
  const add = (from, toRel, kind) => {
    if (!existsSync(from)) throw new Error(`package input missing: ${from}`)
    files.push({ from, to: join(packageDir, toRel), kind })
  }
  add(deckHtml, join('decks', 'georgia-oct29.html'), 'copy')
  const deckFiles = join(deckOutputDir, 'georgia-oct29_files')
  if (existsSync(deckFiles)) {
    for (const p of walkFiles(deckFiles)) {
      add(p, join('decks', 'georgia-oct29_files', relative(deckFiles, p)), 'copy')
    }
  }
  for (const name of HANDOFF_MD) {
    add(join(georgiaDir, 'handoff', name), join('handoff', name.replace(/\.md$/, '.html')), 'render-md')
  }
  const convDir = join(georgiaDir, 'handoff', 'conversation')
  if (existsSync(convDir)) {
    for (const p of walkFiles(convDir)) {
      const rel = relative(join(georgiaDir, 'handoff'), p)
      if (p.endsWith('.md')) add(p, join('handoff', rel.replace(/\.md$/, '.html')), 'render-md')
      else add(p, join('handoff', rel), 'copy')
    }
  }
  for (const name of HANDOFF_COPY) add(join(georgiaDir, 'handoff', name), join('handoff', name), 'copy')
  for (const name of DATA_COPY) {
    const from = join(georgiaDir, 'data', name)
    if (existsSync(from)) add(from, join('data', name), 'copy')
  }
  for (const name of DATA_MD) {
    const from = join(georgiaDir, 'data', name)
    if (existsSync(from)) add(from, join('data', name.replace(/\.md$/, '.html')), 'render-md')
  }
  for (const name of HOMEWORK_COPY) {
    const from = join(georgiaDir, 'homework', name)
    if (existsSync(from)) add(from, join('homework', name), 'copy')
  }
  if (originalsDir) {
    if (!existsSync(originalsDir)) throw new Error(`originals-dir missing: ${originalsDir}`)
    for (const p of walkFiles(originalsDir)) {
      add(p, join('originals', relative(originalsDir, p)), 'copy')
    }
  }
  files.push({ from: null, to: join(packageDir, 'index.html'), kind: 'index' })
  return { packageDir, files }
}

export function assertPostGate({ post, checkedRevision }) {
  if (!post) return
  if (!checkedRevision || !/^[0-9a-f]{7,40}$/.test(checkedRevision)) {
    throw new Error('posting requires a checked revision via --checked-revision naming the manager-checked source revision (hex)')
  }
}

const ORIGINAL_LINKS = [
  ['Power deck (Detecting Success, Point of Power, Power Calculation)', '../decks/chapter-bias-and-coverage-slides.html'],
  ['Bootstrap deck (Walking the Edge, A Drop in the Ocean)', '../decks/chapter-bootstrap-slides.html'],
]

export function packageIndexHtml(plan) {
  const items = plan.files
    .filter(f => f.kind !== 'index' && !f.to.includes('_files/') && !f.to.includes('_files\\'))
    .map(f => {
      const rel = relative(plan.packageDir, f.to).split('\\').join('/')
      return `<li><a href="${rel}">${rel}</a></li>`
    })
  const originals = ORIGINAL_LINKS.map(([label, href]) => `<li><a href="${href}">${label}</a></li>`)
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Georgia lecture handoff (test package)</title></head>
<body>
<h1>Georgia lecture handoff (test package)</h1>
<p>Lecture, chronological transcript, referenced materials and data for the Georgia turnout lecture. Course originals already on this test site are linked below the package files.</p>
<h2>Package files</h2>
<ul>
${items.join('\n')}
</ul>
<h2>Course originals on this test site</h2>
<ul>
${originals.join('\n')}
</ul>
</body></html>
`
}

async function main() {
  const args = process.argv.slice(2)
  const arg = (name) => {
    const i = args.indexOf(`--${name}`)
    return i >= 0 ? args[i + 1] : null
  }
  const post = args.includes('--post')
  const checkedRevision = arg('checked-revision')
  assertPostGate({ post, checkedRevision })
  const georgiaDir = arg('georgia-dir')
  const deckOutputDir = arg('deck-output-dir')
  const siteDir = arg('site-dir')
  const plan = planGeorgiaTestPackage({ georgiaDir, deckOutputDir, siteDir, originalsDir: arg('originals-dir') })

  const { execFileSync } = await import('node:child_process')
  const { mkdirSync, copyFileSync, writeFileSync, mkdtempSync, rmSync } = await import('node:fs')
  const { dirname, basename } = await import('node:path')

  const dirty = execFileSync('git', ['-C', siteDir, 'status', '--porcelain'], { encoding: 'utf8' })
    .split('\n').filter(line => line && !line.includes(PACKAGE_REL.split('\\').join('/')))
  if (dirty.length) throw new Error(`site checkout is dirty outside the package dir:\n${dirty.join('\n')}`)

  // Render under the site checkout, not the OS temp dir: on macOS the /tmp
  // symlink makes quarto resolve a private/ sibling it cannot create.
  const renderTmp = mkdtempSync(join(siteDir, '.georgia-pkg-render-'))
  try {
    for (const f of plan.files) {
      mkdirSync(dirname(f.to), { recursive: true })
      if (f.kind === 'copy') {
        copyFileSync(f.from, f.to)
      } else if (f.kind === 'render-md') {
        const outName = basename(f.to)
        const srcCopy = join(renderTmp, basename(f.from))
        copyFileSync(f.from, srcCopy)
        execFileSync('quarto', ['render', srcCopy, '--to', 'html', '--standalone', '--output', outName], { cwd: renderTmp, stdio: 'pipe' })
        copyFileSync(join(renderTmp, outName), f.to)
      } else if (f.kind === 'index') {
        writeFileSync(f.to, packageIndexHtml(plan))
      }
    }
  } finally {
    rmSync(renderTmp, { recursive: true, force: true })
  }

  const staged = execFileSync('git', ['-C', siteDir, 'status', '--porcelain', '--', PACKAGE_REL], { encoding: 'utf8' })
  process.stdout.write(`staged package at ${plan.packageDir}\n${staged}`)
  if (!post) {
    process.stdout.write('stage-only: nothing committed or pushed\n')
    return
  }
  execFileSync('git', ['-C', siteDir, 'add', '--', PACKAGE_REL], { stdio: 'inherit' })
  execFileSync('git', ['-C', siteDir, 'commit', '-m', `Georgia handoff test package at checked revision ${checkedRevision}`], { stdio: 'inherit' })
  execFileSync('git', ['-C', siteDir, 'push', 'test', 'HEAD:refs/heads/main'], { stdio: 'inherit' })
  process.stdout.write(`posted Georgia handoff package at checked revision ${checkedRevision}\n`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(e => { process.stderr.write(`georgia-test-package: ${e.message}\n`); process.exit(1) })
}

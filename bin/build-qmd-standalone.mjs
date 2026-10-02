#!/usr/bin/env node
/**
 * Render selected Quarto documents by looping renderSingleQmdDocument.
 * Full declared sets receive final book assembly; subsets keep the workspace.
 *
 *   node bin/build-qmd-standalone.mjs --source <dir> --output <dir>
 *     [--changed a.qmd,b.qmd] [--main root.qmd] [--name label]
 *     [--figure-stamp 123]
 */

import { cpSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { readTldaManifest } from '../server/lib/tlda-manifest.mjs'

import {
  renderSingleQmdDocument,
  quartoBookRoots,
  qmdDeckRenderRoots,
  qmdIncrementalRenderRoots,
  isSharedLibraryPath,
  retainFreezeOutsideRender,
  writeSourceScopeFile,
  writeTocJson,
  qmdManifest,
  normalizedBookSource,
  copySourceTreeOverSeed,
  qmdStandingRenderEntries,
  qmdUnplacedChangedFiles,
  qmdFilesReferencedByDocuments,
  syncUnplacedChangedFiles,
} from '../server/lib/incremental-qmd-build.mjs'

function usage() {
  return [
    'usage: node bin/build-qmd-standalone.mjs --source <dir> --output <dir>',
    '  [--changed a.qmd,b.qmd] [--main root.qmd] [--name label] [--figure-stamp N]',
  ].join('\n')
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (!flag.startsWith('--')) throw new Error(`unexpected argument: ${flag}\n${usage()}`)
    const key = flag.slice(2)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${flag}\n${usage()}`)
    args[key] = value
    i += 1
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
if (!args.source || !args.output) {
  console.error(usage())
  process.exit(2)
}

const changedFiles = args.changed
  ? args.changed.split(',').map(s => s.trim()).filter(Boolean)
  : null
const bookRoots = quartoBookRoots(args.source)
const mainFiles = args.main ? [args.main] : (bookRoots.length > 0 ? bookRoots : ['index.qmd'])

const deckRoots = qmdDeckRenderRoots(args.source)
const declaredRoots = bookRoots.length > 0 || deckRoots.length > 0
  ? [...new Set([...bookRoots, ...deckRoots])]
  : mainFiles
const scopedMain = (bookRoots.length === 0 && deckRoots.length === 0) || (args.main && args.main !== bookRoots[0])
// An explicit .qmd path names its document, declared or not: generated
// sources such as the solutions documents are members of the book without
// being chapters in _quarto.yml, and naming one must render it rather than
// sync it as an artifact. The library is not a document no matter how
// explicitly it is named. A path that names no file still refuses below.
const explicitDocs = !scopedMain && changedFiles
  ? [...new Set(changedFiles
      .filter(file => /\.qmd$/i.test(String(file)) && existsSync(join(args.source, String(file))) && !isSharedLibraryPath(String(file)))
      .map(normalizedBookSource))]
  : []
const documentRoots = scopedMain
  ? mainFiles
  : [...new Set([...(qmdIncrementalRenderRoots(args.source, changedFiles) ?? declaredRoots), ...explicitDocs])]
const projectMeta = { format: 'qmd', mainFile: mainFiles[0] }
if (documentRoots.length === 0) {
  const library = (changedFiles || []).filter(isSharedLibraryPath)
  if (library.length > 0 && library.length === (changedFiles || []).length) {
    console.log(`[qmd] ${library.join(', ')}: shared library — no document renders for a library change`)
    process.exit(0)
  }
}
const results = []
for (const documentRoot of documentRoots) {
  const rendered = await renderSingleQmdDocument({
    sourceDir: args.source,
    outputDir: args.output,
    documentRoot,
    name: args.name || 'standalone',
    log: line => console.log(line),
    ...(args['figure-stamp'] !== undefined ? { figureStamp: Number(args['figure-stamp']) } : {}),
    projectMeta,
    sourceScopeFiles: null,
  })
  results.push(rendered)
}
// Publish fresh bare renders into the book tree: a deck renders beside its
// source (the slides profile is a plain project), but the link stages the
// book tree. Mirrors publishDeckIntoBook: the page plus its _files sidecar,
// replacing whatever the book tree holds. A deck root whose render has no
// slides rendered as the wrong format — loud, never published.
{
  const deckSet = new Set(deckRoots.map(normalizedBookSource))
  const bookDir = join(args.output, '_book')
  for (const rendered of results) {
    const isDeckRoot = deckSet.has(normalizedBookSource(rendered.documentRoot))
    for (const page of rendered.nativePageInfo) {
      const file = String(page?.file || '').replace(/\\/g, '/')
      if (!file || file.startsWith('_book/')) continue
      if (isDeckRoot && page?.slides === undefined) {
        throw new Error(`[qmd] ${rendered.documentRoot}: deck render produced ${file} without slides — refusing to publish the wrong format into the book tree`)
      }
      mkdirSync(join(bookDir, dirname(file)), { recursive: true })
      copyFileSync(join(args.output, file), join(bookDir, file))
      const fromFiles = join(args.output, file.replace(/\.html$/i, '_files'))
      if (existsSync(fromFiles)) {
        const toFiles = join(bookDir, file.replace(/\.html$/i, '_files'))
        rmSync(toFiles, { recursive: true, force: true })
        cpSync(fromFiles, toFiles, { recursive: true })
      }
      page.file = `_book/${file}`
      console.log(`[qmd] ${rendered.documentRoot}: published ${file} into the book tree`)
    }
  }
}
const unplaced = qmdUnplacedChangedFiles(args.source, changedFiles)
let syncedUnplaced = 0
if (unplaced.length > 0) {
  if (results.length === 0) {
    mkdirSync(args.output, { recursive: true })
    copySourceTreeOverSeed(args.source, args.output)
  }
  const renderedManifest = readTldaManifest(args.output)
  const bookDir = renderedManifest ? dirname(renderedManifest.path) : join(args.output, '_book')
  const referenced = qmdFilesReferencedByDocuments(args.output)
  syncedUnplaced = syncUnplacedChangedFiles(args.output, bookDir, unplaced, referenced, line => console.log(line), args.source)
  if (results.length === 0 && syncedUnplaced === 0 && unplaced.some(file => existsSync(join(args.source, file)))) {
    throw new Error(`[qmd] refusing scope: ${unplaced.join(', ')} match no chapter, deck, configuration, or referenced artifact — nothing to render or sync`)
  }
}
// Merge this run's pages over the standing manifests: entries for rendered
// documents are replaced, every other entry passes through byte-identical,
// so rendering one document into an output tree never unlists the rest.
// Declaration order, since the ToC numbers entries by position.
const standingPages = (() => {
  try {
    const parsed = JSON.parse(readFileSync(join(args.output, 'page-info.json'), 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
})()
const freshKeys = new Set(results.flatMap(rendered => rendered.nativePageInfo.map(page => normalizedBookSource(page?.source?.file))))
const mergedPages = [
  ...standingPages.filter(page => !freshKeys.has(normalizedBookSource(page?.source?.file))),
  ...results.flatMap(rendered => rendered.nativePageInfo),
]
// Join standing renders: declared documents this run did not render but
// whose outputs stand in the book tree keep their manifest entries, so
// linking one fresh document never unpublishes the rest. Without this, a
// one-page render followed by a link would publish a one-page site. Only
// book-tree outputs join: a render beside the source is not in the tree
// the static linker stages, so joining it would claim a page the site
// cannot carry. Those roots stay unbuilt, and the link says so.
{
  const covered = new Set(mergedPages.map(page => normalizedBookSource(page?.source?.file)))
  for (const root of declaredRoots) {
    if (covered.has(normalizedBookSource(root))) continue
    const standing = qmdStandingRenderEntries(args.output, root)
    const joined = standing.filter(entry => String(entry.file || '').replace(/\\/g, '/').startsWith('_book/'))
    if (joined.length > 0) {
      console.log(`[qmd] ${root}: joined ${joined.length} standing render(s) (${joined.map(entry => entry.file).join(', ')})`)
      mergedPages.push(...joined)
      covered.add(normalizedBookSource(root))
    } else if (standing.length > 0) {
      console.log(`[qmd] ${root}: ${standing.length} standing render(s) stand beside the source, not in the book tree — left unbuilt (${standing.map(entry => entry.file).join(', ')})`)
    }
  }
}
// Only book-tree pages are manifested: the static linker stages the book
// tree, so a bare entry claims a page the site cannot carry. A fresh bare
// render ran but is not linked (today that means a deck, which renders
// beside the source until a beside-to-book publish step exists); a bare
// standing entry is an earlier listing being corrected out. Both are named,
// neither is silent.
const isBookTreePath = file => String(file || '').replace(/\\/g, '/').startsWith('_book/')
for (const page of results.flatMap(rendered => rendered.nativePageInfo).filter(page => !isBookTreePath(page?.file))) {
  console.log(`[qmd] ${page?.source?.file}: rendered ${page?.file}, which stands beside the source and not in the book tree — the link cannot stage it`)
}
for (const page of mergedPages.filter(page => !isBookTreePath(page?.file) && !freshKeys.has(normalizedBookSource(page?.source?.file)))) {
  console.log(`[qmd] ${page?.file}: standing entry beside the source, not in the book tree — corrected out of the manifests`)
}
for (let i = mergedPages.length - 1; i >= 0; i--) {
  if (!isBookTreePath(mergedPages[i]?.file)) mergedPages.splice(i, 1)
}
// A change set that rendered nothing, synced nothing and stands on no prior
// manifests is not an empty success — it matched nothing this build owns.
// Name it rather than crashing on the missing page list below.
if (results.length === 0 && syncedUnplaced === 0 && mergedPages.length === 0 && (changedFiles || []).length > 0) {
  throw new Error(`[qmd] refusing scope: ${changedFiles.join(', ')} match no chapter, deck, configuration, or referenced artifact — nothing to render or sync`)
}
{
  const order = new Map(declaredRoots.map((root, index) => [normalizedBookSource(root), index]))
  mergedPages.sort((a, b) => (order.get(normalizedBookSource(a?.source?.file)) ?? Infinity) - (order.get(normalizedBookSource(b?.source?.file)) ?? Infinity))
}
let manifest
if (results.length > 0) {
  retainFreezeOutsideRender(args.output, line => console.log(line))
  writeFileSync(join(args.output, 'page-info.json'), JSON.stringify(mergedPages, null, 2))
  writeTocJson(args.output, mergedPages)
  writeSourceScopeFile(args.output, null)
  // The static linker's input: build-site.py refuses a book tree without
  // this manifest, since nothing would record which source produced it.
  const renderedManifest = readTldaManifest(args.output)
  const bookDir = renderedManifest ? dirname(renderedManifest.path) : join(args.output, '_book')
  if (mergedPages.some(page => String(page?.file || '').replace(/\\/g, '/').startsWith('_book/'))) {
    mkdirSync(bookDir, { recursive: true })
    const manifestPages = mergedPages
      .filter(page => page.format !== 'slides')
      .filter(page => String(page?.file || '').replace(/\\/g, '/').startsWith('_book/'))
      .map(page => ({
        file: relative(bookDir, join(args.output, page.file)).replace(/\\/g, '/'),
        title: page.title,
        source: page.source,
      }))
    writeFileSync(join(bookDir, 'tlda-manifest.json'), `${JSON.stringify({ version: 1, kind: 'tlda', pages: manifestPages }, null, 2)}\n`)
  }
  const renderedFormat = mergedPages.length > 0 && mergedPages.every(page => page.format === 'slides') ? 'slides' : 'html'
  manifest = qmdManifest(projectMeta, mergedPages, renderedFormat)
} else {
  manifest = qmdManifest(projectMeta, mergedPages, mergedPages.length > 0 && mergedPages.every(page => page.format === 'slides') ? 'slides' : 'html')
}
const result = { ok: results.every(rendered => rendered.ok), manifest, regenerateBookTocs: true }
if (!result.ok) process.exitCode = 1

const pageInfo = JSON.parse(readFileSync(`${args.output}/page-info.json`, 'utf8'))
console.log(JSON.stringify({
  ok: result.ok,
  rendered: results.length,
  renderedRoots: results.map(rendered => rendered.documentRoot),
  pages: pageInfo.length,
  manifestPages: result.manifest.pages.length,
  regenerateBookTocs: result.regenerateBookTocs,
}, null, 2))

#!/usr/bin/env node
/**
 * Render selected Quarto documents by looping renderSingleQmdDocument.
 * Full declared sets receive final book assembly; subsets keep the workspace.
 *
 *   node bin/build-qmd-standalone.mjs --source <dir> --output <dir>
 *     [--changed a.qmd,b.qmd] [--main root.qmd] [--name label]
 *     [--figure-stamp 123]
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { readTldaManifest } from '../server/lib/tlda-manifest.mjs'

import {
  renderSingleQmdDocument,
  quartoBookRoots,
  qmdDeckRenderRoots,
  qmdIncrementalRenderRoots,
  linkNativeQmdOutput,
  retainFreezeOutsideRender,
  retainNativeTldaRender,
  writeSourceScopeFile,
  writeTocJson,
  qmdManifest,
  normalizedBookSource,
  copySourceTreeOverSeed,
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
const documentRoots = scopedMain ? mainFiles : (qmdIncrementalRenderRoots(args.source, changedFiles) ?? declaredRoots)
const projectMeta = { format: 'qmd', mainFile: mainFiles[0] }
const results = []
let linkState = null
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
    scopeChangedFiles: changedFiles,
    linkState,
  })
  results.push(rendered)
  linkState = rendered.linkState
}
const unplaced = qmdUnplacedChangedFiles(args.source, changedFiles)
if (unplaced.length > 0) {
  if (results.length === 0) {
    mkdirSync(args.output, { recursive: true })
    copySourceTreeOverSeed(args.source, args.output)
  }
  const renderedManifest = readTldaManifest(args.output)
  const bookDir = renderedManifest ? dirname(renderedManifest.path) : join(args.output, '_book')
  const referenced = qmdFilesReferencedByDocuments(args.output)
  const synced = syncUnplacedChangedFiles(args.output, bookDir, unplaced, referenced, line => console.log(line), args.source)
  if (results.length === 0 && synced === 0 && unplaced.some(file => existsSync(join(args.source, file)))) {
    throw new Error(`[qmd] refusing scope: ${unplaced.join(', ')} match no chapter, deck, configuration, or referenced artifact — nothing to render or sync`)
  }
}
const declaredSources = results.at(-1)?.declaredSources || declaredRoots
const renderedSources = new Set(documentRoots.map(normalizedBookSource))
const coversAll = declaredSources.every(root => renderedSources.has(normalizedBookSource(root)))
let manifest
if (results.length > 0 && results.every(rendered => rendered.bookDir) && coversAll) {
  const endLinked = linkNativeQmdOutput({ ...linkState, freshScope: documentRoots, final: true })
  retainFreezeOutsideRender(args.output, line => console.log(line))
  retainNativeTldaRender(args.output, join(endLinked.bookDir, 'tlda-manifest.json'))
  const nativeManifestPages = endLinked.nativePageInfo
    .filter(page => page.format !== 'slides')
    .map(page => ({
      file: relative(endLinked.bookDir, join(args.output, page.file)).replace(/\\/g, '/'),
      title: page.title,
      source: page.source,
    }))
  writeFileSync(join(endLinked.bookDir, 'tlda-manifest.json'), `${JSON.stringify({ version: 1, kind: 'tlda', pages: nativeManifestPages }, null, 2)}\n`)
  writeFileSync(join(args.output, 'page-info.json'), JSON.stringify(endLinked.nativePageInfo, null, 2))
  writeFileSync(join(args.output, 'toc.json'), JSON.stringify(endLinked.toc, null, 2))
  writeSourceScopeFile(args.output, null)
  manifest = endLinked.manifest
} else if (results.length > 0 && results.every(rendered => rendered.bookDir)) {
  manifest = results.at(-1).manifest
} else if (results.length > 0) {
  const pages = results.flatMap(rendered => rendered.nativePageInfo)
  writeFileSync(join(args.output, 'page-info.json'), JSON.stringify(pages, null, 2))
  writeTocJson(args.output, pages)
  writeSourceScopeFile(args.output, null)
  manifest = qmdManifest(projectMeta, pages, results.length === 1 && results[0].manifest.view.kind === 'slides' ? 'slides' : 'html')
} else {
  const pages = JSON.parse(readFileSync(join(args.output, 'page-info.json'), 'utf8'))
  manifest = qmdManifest(projectMeta, pages, pages.length > 0 && pages.every(page => page.format === 'slides') ? 'slides' : 'html')
}
const result = { ok: results.every(rendered => rendered.ok), manifest, regenerateBookTocs: true }
if (!result.ok) process.exitCode = 1

const pageInfo = JSON.parse(readFileSync(`${args.output}/page-info.json`, 'utf8'))
console.log(JSON.stringify({
  ok: result.ok,
  pages: pageInfo.length,
  manifestPages: result.manifest.pages.length,
  regenerateBookTocs: result.regenerateBookTocs,
}, null, 2))

#!/usr/bin/env node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { basename, dirname, join, relative, resolve } from 'node:path'

import { assembleCoursePublication, installPublicationHalves } from '../server/lib/course-publication-build.mjs'
import { deriveCourseAppSpec } from '../server/lib/course-app-build.mjs'
import { deriveCourseBookSpec } from '../shared/course-book-spec.mjs'
import { linkBook } from '../server/lib/book-link.mjs'
import { declaredEntriesOfRevision, declaredRootsOfRevision } from '../server/lib/build-quarto-project.mjs'

function usage() {
  return 'usage: node bin/build-qmd-course-publication.mjs --source <course-checkout> --index <index-md> --output <dir> --static-builder <build-site.py> [--static-python <python>] [--figure-stamp N] [--source-revision <40-hex-sha>]'
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]
    const value = argv[i + 1]
    if (!flag?.startsWith('--') || value === undefined) throw new Error(usage())
    args[flag.slice(2)] = value
  }
  if (args['source-revision'] !== undefined && !/^[0-9a-f]{40}$/.test(args['source-revision'])) {
    throw new Error(`invalid --source-revision: expected 40 hex characters\n${usage()}`)
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
if (!args.source || !args.index || !args.output || !args['static-builder']) {
  console.error(usage())
  process.exit(2)
}

const courseDir = resolve(args.source)
const outputDir = resolve(args.output)
const indexFile = relative(courseDir, resolve(courseDir, args.index)).replace(/\\/g, '/')
const spec = deriveCourseAppSpec(courseDir, indexFile)
const staticBuilder = resolve(args['static-builder'])
const execFileAsync = promisify(execFile)
const storeRoot = process.env.TLDA_BUILD_EXECUTOR_ROOT
if (!storeRoot) throw new Error('TLDA_BUILD_EXECUTOR_ROOT is required to read retained course artifacts')

const roots = declaredRootsOfRevision(courseDir)
const membership = await deriveCourseBookSpec(courseDir)
const mainFiles = roots.length
  ? [...membership.documents, ...membership.decks]
  : [spec.index]
const documentRoots = [...new Set(mainFiles)]
const items = documentRoots.map(root => ({
  project: basename(root).replace(/\.[^.]+$/, ''),
  root,
  branch: 'main',
}))

const outputParent = dirname(outputDir)
mkdirSync(outputParent, { recursive: true })
const renderedDir = mkdtempSync(join(outputParent, '.course-render-'))
// Assembly lands in a sibling staging directory, never in the served output:
// the slot already serves flat pages the halves must join, not replace, and a
// failed builder must leave that tree intact.
const stageOutput = mkdtempSync(join(outputParent, '.course-publish-'))
let result
try {
  const bookDir = join(renderedDir, '_book')
  const linked = linkBook({
    project: 'course-publication', branch: 'main', into: bookDir, storeRoot, items,
    declaredRoots: documentRoots,
    declaredEntries: roots.length ? declaredEntriesOfRevision(courseDir) : null,
    log: line => console.log(line),
  })
  const bookPages = JSON.parse(readFileSync(join(bookDir, 'page-info.json'), 'utf8'))
  const publicationPages = bookPages.map(page => ({ ...page, file: `_book/${page.file}` }))
  writeFileSync(join(renderedDir, 'page-info.json'), `${JSON.stringify(publicationPages, null, 2)}\n`)
  writeFileSync(join(renderedDir, 'toc.json'), readFileSync(join(bookDir, 'toc.json'), 'utf8'))
  // The native manifest the published site reads, with paths relative to the
  // book directory as its consumers expect.
  writeFileSync(join(bookDir, 'tlda-manifest.json'), `${JSON.stringify({
    version: 1, kind: 'tlda',
    pages: bookPages.map(page => ({ file: page.file, title: page.title, source: page.source })),
  }, null, 2)}\n`)
  console.log(`[qmd] publication linked ${documentRoots.length} document(s) into _book`)

  if (!existsSync(join(renderedDir, 'page-info.json'))) {
    throw new Error('the shared Quarto/TLDA render produced no page-info.json')
  }
  result = await assembleCoursePublication(courseDir, indexFile, renderedDir, stageOutput, async ({ renderedDir, outputDir }) => {
    await execFileAsync(args['static-python'] || 'python3', [
      staticBuilder,
      '--course-dir', courseDir,
      '--book-dir', join(renderedDir, '_book'),
      '--site-dir', outputDir,
      '--incomplete-ok',
      ...(args['source-revision'] !== undefined ? ['--source-revision', args['source-revision']] : []),
    ], {
      cwd: dirname(staticBuilder),
      env: { ...process.env, PYTHONPATH: join(dirname(staticBuilder), 'python') },
      maxBuffer: 16 * 1024 * 1024,
    })
  })
  // Only a completed assembly reaches the served tree, and only as its halves.
  // The root redirect disposition travels in the terminal result: a preserved
  // existing index must never read as an installed redirect.
  const installed = installPublicationHalves(stageOutput, outputDir, line => console.log(line))
  result = { ...result, staticDir: installed.staticDir, appDir: installed.appDir, rootIndex: installed.rootIndex }
} finally {
  rmSync(stageOutput, { recursive: true, force: true })
  rmSync(renderedDir, { recursive: true, force: true })
}
const appPages = JSON.parse(readFileSync(`${outputDir}/app/page-info.json`, 'utf8'))
console.log(JSON.stringify({
  ok: true,
  documents: result.app.spec.documents.length,
  decks: result.app.spec.decks.length,
  assets: result.app.spec.assets.length,
  pages: appPages.length,
  output: outputDir,
  rootIndex: result.rootIndex,
}, null, 2))

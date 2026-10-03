#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join, relative, resolve } from 'node:path'

import { buildCoursePublication } from '../server/lib/course-publication-build.mjs'
import { deriveCourseAppSpec } from '../server/lib/course-app-build.mjs'
import { deriveCourseBookSpec, applyCourseBookRenderSelection } from '../server/lib/course-book-spec.mjs'
import {
  renderSingleQmdDocument,
  copySourceTreeOverSeed,
  quartoBookRoots,
  linkNativeQmdOutput,
  retainFreezeOutsideRender,
  retainNativeTldaRender,
  writeSourceScopeFile,
  writeTocJson,
  normalizedBookSource,
} from '../server/lib/incremental-qmd-build.mjs'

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
let renderCount = 0
const result = await buildCoursePublication({
  courseDir,
  indexFile,
  outputDir,
  render: async renderedDir => {
    renderCount += 1
    const roots = quartoBookRoots(courseDir)
    const membership = await deriveCourseBookSpec(courseDir)
    const mainFiles = roots.length
      ? [...membership.documents, ...membership.decks]
      : [spec.index]
    const renderSourceDir = mkdtempSync(join(dirname(renderedDir), '.course-source-'))
    try {
      copySourceTreeOverSeed(courseDir, renderSourceDir)
      if (roots.length) applyCourseBookRenderSelection(renderSourceDir, membership)
      const results = []
      let linkState = null
      for (const documentRoot of [...new Set(mainFiles)]) {
        const rendered = await renderSingleQmdDocument({
          sourceDir: renderSourceDir,
          outputDir: renderedDir,
          documentRoot,
          name: 'course-publication',
          log: line => console.log(line),
          ...(args['figure-stamp'] !== undefined ? { figureStamp: Number(args['figure-stamp']) } : {}),
          projectMeta: { format: 'qmd', mainFile: roots[0] || spec.index },
          sourceScopeFiles: null,
          scopeChangedFiles: null,
          linkState,
        })
        results.push(rendered)
        linkState = rendered.linkState
      }
      const failed = results.filter(rendered => !rendered.ok).map(rendered => rendered.documentRoot)
      if (failed.length > 0) throw new Error(`[qmd] failed to render: ${failed.join(', ')}`)
      const renderedSources = new Set(mainFiles.map(normalizedBookSource))
      const coversAll = results.at(-1)?.declaredSources.every(root => renderedSources.has(normalizedBookSource(root)))
      if (results.length > 0 && results.every(rendered => rendered.bookDir) && coversAll) {
        const endLinked = linkNativeQmdOutput({ ...linkState, freshScope: mainFiles, final: true })
        retainFreezeOutsideRender(renderedDir, line => console.log(line))
        retainNativeTldaRender(renderedDir, join(endLinked.bookDir, 'tlda-manifest.json'))
        const nativeManifestPages = endLinked.nativePageInfo
          .filter(page => page.format !== 'slides')
          .map(page => ({
            file: relative(endLinked.bookDir, join(renderedDir, page.file)).replace(/\\/g, '/'),
            title: page.title,
            source: page.source,
          }))
        writeFileSync(join(endLinked.bookDir, 'tlda-manifest.json'), `${JSON.stringify({ version: 1, kind: 'tlda', pages: nativeManifestPages }, null, 2)}\n`)
        writeFileSync(join(renderedDir, 'page-info.json'), JSON.stringify(endLinked.nativePageInfo, null, 2))
        writeFileSync(join(renderedDir, 'toc.json'), JSON.stringify(endLinked.toc, null, 2))
        writeSourceScopeFile(renderedDir, null)
      } else if (!results.every(rendered => rendered.bookDir)) {
        const pages = results.flatMap(rendered => rendered.nativePageInfo)
        writeFileSync(join(renderedDir, 'page-info.json'), JSON.stringify(pages, null, 2))
        writeTocJson(renderedDir, pages)
        writeSourceScopeFile(renderedDir, null)
      }
    } finally {
      rmSync(renderSourceDir, { recursive: true, force: true })
    }
  },
  assembleStatic: async ({ renderedDir, outputDir }) => {
    await execFileAsync(args['static-python'] || 'python3', [
      staticBuilder,
      '--course-dir', courseDir,
      '--book-dir', join(renderedDir, '_book'),
      '--site-dir', outputDir,
      ...(args['source-revision'] !== undefined ? ['--source-revision', args['source-revision']] : []),
    ], {
      cwd: dirname(staticBuilder),
      env: { ...process.env, PYTHONPATH: join(dirname(staticBuilder), 'python') },
      maxBuffer: 16 * 1024 * 1024,
    })
  },
})
const appPages = JSON.parse(readFileSync(`${outputDir}/app/page-info.json`, 'utf8'))
console.log(JSON.stringify({
  ok: true,
  renderCount,
  documents: result.app.spec.documents.length,
  decks: result.app.spec.decks.length,
  assets: result.app.spec.assets.length,
  pages: appPages.length,
  output: outputDir,
}, null, 2))

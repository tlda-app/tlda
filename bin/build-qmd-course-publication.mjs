#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join, relative, resolve } from 'node:path'

import { buildCoursePublication } from '../server/lib/course-publication-build.mjs'
import { deriveCourseAppSpec } from '../server/lib/course-app-build.mjs'
import { deriveCourseBookSpec, applyCourseBookRenderSelection } from '../server/lib/course-book-spec.mjs'
// MIGRATED, not deleted. This CLI used to reach into the book build engine for
// nine internals and drive a render itself. The engine is gone, and the
// replacement primitives do the same three things in the same order: compile one
// root, retain its artifact, link the retained set. So the CLI now uses them
// rather than a parallel implementation of them.
//
// The only engine helper carried out is the symlink-preserving tree copy, which
// matters because this course's `_quarto.yml` IS a symlink and dereferencing it
// would duplicate the config.
import { compileQuartoRoot } from '../server/lib/build-quarto-root.mjs'
import { retainArtifact } from '../server/lib/build-artifacts.mjs'
import { linkBook } from '../server/lib/book-link.mjs'
import { declaredEntriesOfRevision, declaredRootsOfRevision, stageRootOutput } from '../server/lib/build-quarto-project.mjs'
import { copySourceTreeOverSeed } from '../server/lib/qmd-deck-roots.mjs'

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
    const roots = declaredRootsOfRevision(courseDir)
    const membership = await deriveCourseBookSpec(courseDir)
    const mainFiles = roots.length
      ? [...membership.documents, ...membership.decks]
      : [spec.index]
    const renderSourceDir = mkdtempSync(join(dirname(renderedDir), '.course-source-'))
    // A one-shot publication has no persistent branch, so its artifacts are
    // retained in a store that lives and dies with the run. The code path is the
    // real one; only the store's lifetime differs.
    const storeRoot = mkdtempSync(join(dirname(renderedDir), '.course-artifacts-'))
    try {
      copySourceTreeOverSeed(courseDir, renderSourceDir)
      if (roots.length) applyCourseBookRenderSelection(renderSourceDir, membership)
      const compiled = []
      for (const documentRoot of [...new Set(mainFiles)]) {
        // One root at a time, through the same compiler the queue uses.
        await compileQuartoRoot({ projectDir: renderSourceDir, root: documentRoot, name: 'course-publication', log: line => console.log(line) })
        const retained = retainArtifact({
          project: 'course-publication', root: documentRoot, branch: 'publication', storeRoot,
          sourceRevision: args['source-revision'] || 'publication',
          fromDir: stageRootOutput(renderSourceDir, documentRoot, line => console.log(line)),
        })
        compiled.push({ root: documentRoot, buildId: retained.buildId })
      }
      // Link the retained set into the publication's output, which writes
      // `page-info.json` and `toc.json` through the app's own extractor.
      const linked = linkBook({
        project: 'course-publication', branch: 'publication', into: renderedDir, storeRoot,
        declaredRoots: [...new Set(mainFiles)],
        declaredEntries: roots.length ? declaredEntriesOfRevision(courseDir) : null,
        log: line => console.log(line),
      })
      const unbuilt = linked.entries.filter(entry => !entry.built).map(entry => entry.root)
      if (unbuilt.length > 0) {
        throw new Error(`[qmd] publication is incomplete: ${unbuilt.length} declared document(s) produced nothing — ${unbuilt.join(', ')}`)
      }
      console.log(`[qmd] publication linked ${compiled.length} document(s)`)
    } finally {
      rmSync(storeRoot, { recursive: true, force: true })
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

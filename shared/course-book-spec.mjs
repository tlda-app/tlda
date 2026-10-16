import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { parseDocument } from 'yaml'

// The engine that used to hold these is deleted. Both questions survive it: the
// declared book roots are read by the surviving config reader, and the declared
// decks by the module that carried that responsibility out.
import { bookItemProjectName, bookRootsFrom, findQuartoProjectConfigSync, isAnyProjectConfig } from './quarto-project-config.mjs'
import { qmdDeckRenderRoots } from './qmd-deck-roots.mjs'

const execFileAsync = promisify(execFile)

/** Current member bytes from the existing bindings, never neighbouring stale copies. */
export function boundCourseSources(bindings) {
  const files = {}
  for (const [project, binding] of Object.entries(bindings)) {
    if (!binding?.sourceDir) continue
    for (const entry of binding.documentRoots || []) {
      const source = typeof entry === 'string' ? entry : entry?.path
      if (typeof source !== 'string' || !/\.qmd$/i.test(source) || bookItemProjectName(source) !== project) continue
      if (source.startsWith('/') || source.split(/[\\/]/).includes('..')) throw new Error(`invalid bound course source: ${source}`)
      files[source] = null
      try {
        files[source] = readFileSync(join(binding.sourceDir, source), 'utf8')
      } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }
  return files
}

/**
 * Use the course generator's authored schedule and ready rules when present.
 * Courses without that generator retain their declared chapter/deck selection.
 * Current bindings are an input to the generator, never another selector.
 *
 * Membership is by declared source, and a source with several generated
 * outputs is one member with several pages: a master homework's
 * `output-file:` solutions render (e.g. `homework-calibration.qmd` →
 * `homework-calibration-solutions.html`) is a member through its master.
 * Selection below must therefore match pages by their source, never assume
 * one page per source.
 */
export async function deriveCourseBookSpec(courseDir, { sourceBindings = null, sourceFiles = null } = {}) {
  if (sourceBindings !== null && sourceFiles !== null) throw new Error('Course preparation takes source bindings or accepted source bytes, not both')
  const root = resolve(courseDir)
  const generator = join(root, 'bin', 'generate-index.py')
  if (existsSync(generator)) {
    sourceFiles = sourceBindings === null ? sourceFiles : boundCourseSources(sourceBindings)
    if (sourceFiles !== null && (!sourceFiles || typeof sourceFiles !== 'object' || Array.isArray(sourceFiles)
      || Object.entries(sourceFiles).some(([path, text]) => !/\.qmd$/i.test(path) || !(text === null || typeof text === 'string')))) {
      throw new Error('Course preparation requires QMD source paths mapped to text or null')
    }
    if (sourceFiles !== null && sourceFiles['index.qmd'] !== readFileSync(join(root, 'index.qmd'), 'utf8')) {
      throw new Error('Course index differs from the supplied current source bytes; nothing was prepared')
    }
    const running = execFileAsync('python3', [generator, '--book-spec',
      ...(sourceFiles ? ['--source-files-stdin'] : []), join(root, 'index.qmd')], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    })
    if (sourceFiles) running.child.stdin.end(JSON.stringify(sourceFiles))
    const { stdout } = await running
    if (sourceFiles !== null && sourceFiles['index.qmd'] !== readFileSync(join(root, 'index.qmd'), 'utf8')) {
      throw new Error('Course index changed during preparation; nothing was prepared')
    }
    const spec = JSON.parse(stdout)
    if (sourceFiles && typeof spec.indexText !== 'string') {
      throw new Error(`${generator}: bound-source selection returned no prepared indexText; cannot assemble the schedule from the same input`)
    }
    if (sourceFiles && (!Array.isArray(spec.sourceDependencies) || spec.sourceDependencies.some(path => typeof path !== 'string' || !/\.qmd$/i.test(path)))) {
      throw new Error(`${generator}: bound-source selection returned no sourceDependencies; cannot refresh on unready source changes`)
    }
    return spec
  }
  if (sourceBindings !== null || sourceFiles !== null) throw new Error('Bound course selection requires bin/generate-index.py')
  const documents = bookRootsFrom(findQuartoProjectConfigSync(root, { eligible: isAnyProjectConfig, fallback: true })?.parsed)
  if (!documents.includes('index.qmd') && existsSync(join(root, 'index.qmd'))) {
    documents.unshift('index.qmd')
  }
  const decks = qmdDeckRenderRoots(root)
  return { version: 1, documents, decks }
}

export function applyCourseBookRenderSelection(renderSourceDir, membership) {
  const root = resolve(renderSourceDir)
  for (const source of [...membership.documents, ...membership.decks]) {
    if (!existsSync(join(root, source))) throw new Error(`selected course source is absent from render snapshot: ${source}`)
  }
  for (const name of ['_quarto.yml', '_quarto.yaml', '_quarto_book.yml', '_quarto_book.yaml']) {
    const path = join(root, name)
    if (!existsSync(path)) continue
    const config = parseDocument(readFileSync(path, 'utf8'))
    if (config.errors.length) throw new Error(`${name}: ${config.errors.map(error => error.message).join('; ')}`)
    config.setIn(['book', 'chapters'], membership.documents)
    writeFileSync(path, config.toString())
  }
  for (const name of ['_quarto-slides.yml', '_quarto-slides.yaml']) {
    const path = join(root, name)
    if (!existsSync(path)) continue
    const config = parseDocument(readFileSync(path, 'utf8'))
    if (config.errors.length) throw new Error(`${name}: ${config.errors.map(error => error.message).join('; ')}`)
    config.setIn(['project', 'render'], membership.decks)
    writeFileSync(path, config.toString())
  }
  return membership
}

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { parseDocument } from 'yaml'

// The engine that used to hold these is deleted. Both questions survive it: the
// declared book roots are read by the surviving config reader, and the declared
// decks by the module that carried that responsibility out.
import { bookRootsFrom, findQuartoProjectConfigSync, isAnyProjectConfig } from '../../shared/quarto-project-config.mjs'
import { qmdDeckRenderRoots } from './qmd-deck-roots.mjs'

const execFileAsync = promisify(execFile)

/**
 * Derive the book's membership from its authored declarations: every chapter
 * `_quarto.yml` declares, plus every deck the slides profile declares. The
 * index page decides announcement only — whether a title is a link or plain
 * text. It never decides whether a declared document is built.
 *
 * Membership is by declared source, and a source with several generated
 * outputs is one member with several pages: a master homework's
 * `output-file:` solutions render (e.g. `homework-calibration.qmd` →
 * `homework-calibration-solutions.html`) is a member through its master.
 * Selection below must therefore match pages by their source, never assume
 * one page per source.
 */
export async function deriveCourseBookSpec(courseDir) {
  const root = resolve(courseDir)
  const generator = join(root, 'bin', 'generate-index.py')
  if (existsSync(generator)) {
    const { stdout } = await execFileAsync('python3', [generator, '--book-spec', join(root, 'index.qmd')], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    })
    return JSON.parse(stdout)
  }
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

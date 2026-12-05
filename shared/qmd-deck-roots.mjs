import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { bookRootsFrom, findQuartoProjectConfigSync, isAnyProjectConfig } from './quarto-project-config.mjs'

/**
 * The declared-source questions that outlived the book build engine.
 *
 * Deck roots and chunk-sourced files are read by the closure tool and the
 * publication spec, neither of which is build machinery. The engine that housed
 * the answers is deleted; these are carried out rather than restored with it.
 *
 * ORIGINAL FIRST DOC COMMENT FOLLOWS, for the deck reader.
 *
 * Which deck sources the slides profile declares.
 *
 * CARRIED OUT OF THE DELETED ENGINE, not restored with it. The book build
 * machinery is gone; this is a PUBLICATION responsibility -- `course-book-spec`
 * needs the declared decks to work out the book's membership, and that question
 * survives the build engine that happened to house the answer.
 *
 * `quartoBookRoots` is `declaredRootsOfRevision` under its old name: the same
 * question, and the surviving reader additionally handles this course's
 * symlinked config, which the original did not.
 */
export const DECK_PROFILE = 'slides'
export const SUPPLEMENTAL_PROFILE = 'supplemental'
export const READER_PROFILE = 'reader'
export const READER_PROFILE_FILES = [`_quarto-${READER_PROFILE}.yml`, `_quarto-${READER_PROFILE}.yaml`]

// Whether a deck root asks for a reader companion (`tlda.reader: true` in its
// front matter). The opt-in belongs to the authored root, so edits, undo and
// historical builds carry it with the same immutable source as the deck itself.
// The build renders the companion with the reader profile, and the daemon
// captures and watches that profile's inputs, so both ask this one question.
//
// `malformed` holds a value that is neither true nor false. The build refuses
// it (wantsReaderCompanion); the daemon's capture walk must not, since a throw
// there stops every edit of the project from syncing.
export function readReaderOptIn(projectDir, root) {
  if (!/\.(qmd|md)$/i.test(root) || !existsSync(join(projectDir, root))) return { wants: false }
  const text = readFileSync(join(projectDir, root), 'utf8')
  const front = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!front) return { wants: false }
  const value = parseYaml(front[1])?.tlda?.reader
  if (value !== undefined && typeof value !== 'boolean') return { wants: false, malformed: value }
  return { wants: value === true }
}

export function wantsReaderCompanion(projectDir, root) {
  const optIn = readReaderOptIn(projectDir, root)
  if ('malformed' in optIn) throw new Error(`[qmd] ${root}: tlda.reader must be true or false`)
  return optIn.wants
}

// The profile the build renders `root` with (compileQuartoRoot), or null for
// none. A reader companion render passes `reader` itself; that render is not
// a root's own and is decided by its caller.
export function quartoRootProfile(projectDir, root, addLog = () => {}) {
  if (qmdDeckRenderRoots(projectDir, addLog).includes(root)) return DECK_PROFILE
  if (qmdSupplementalRenderRoots(projectDir).includes(root)) return SUPPLEMENTAL_PROFILE
  return null
}

export function qmdSupplementalRenderRoots(dir) {
  for (const name of [`_quarto-${SUPPLEMENTAL_PROFILE}.yml`, `_quarto-${SUPPLEMENTAL_PROFILE}.yaml`]) {
    const path = join(dir, name)
    if (!existsSync(path)) continue
    const config = parseYaml(readFileSync(path, 'utf8'))
    const entries = Array.isArray(config?.project?.render) ? config.project.render : []
    return entries
      .map(entry => String(entry).replace(/\\/g, '/').replace(/^\.?\/+/, ''))
      .filter(rel => rel && !rel.startsWith('!') && !rel.includes('*') && existsSync(join(dir, rel)))
  }
  return []
}

function expandRenderEntry(dir, rel, chapterStems, addLog) {
  if (!rel.includes('*')) return existsSync(join(dir, rel)) ? [rel] : []
  const slash = rel.lastIndexOf('/')
  const parent = slash === -1 ? '' : rel.slice(0, slash)
  const pattern = rel.slice(slash + 1)
  if (parent.includes('*')) {
    // Said out loud rather than dropped: a deck the build silently declined to
    // find is a deck that stops appearing with nothing naming the reason.
    addLog(`[qmd] deck profile: ignoring ${rel} — a wildcard directory is not supported`)
    return []
  }
  const parts = pattern.split('*')
  if (parts.length !== 2) {
    addLog(`[qmd] deck profile: ignoring ${rel} — a name rule substitutes one chapter stem, and this names ${parts.length - 1} places to put it`)
    return []
  }
  const roots = []
  for (const stem of chapterStems) {
    const root = (parent ? `${parent}/` : '') + parts[0] + stem + parts[1]
    if (existsSync(join(dir, root))) roots.push(root)
  }
  return roots
}

/**
 * The deck sources a parsed slides profile names, without a checkout: its
 * `project.render` entries, exclusions skipped, and a `*` name rule expanded
 * against the book's chapter stems as `expandRenderEntry` expands it. Nothing
 * here checks that a file exists; a caller resolving these to projects finds
 * out which ones do. Used where only an accepted revision's bytes are at hand.
 */
export function deckRenderEntriesFrom(profile, chapterStems = []) {
  const entries = Array.isArray(profile?.project?.render) ? profile.project.render : []
  const roots = []
  for (const entry of entries) {
    const rel = String(entry).replace(/\\/g, '/').replace(/^\.?\/+/, '')
    if (!rel || rel.startsWith('!') || !rel.endsWith('.qmd')) continue
    if (!rel.includes('*')) { roots.push(rel); continue }
    const slash = rel.lastIndexOf('/')
    const parent = slash === -1 ? '' : rel.slice(0, slash)
    const parts = rel.slice(slash + 1).split('*')
    if (parent.includes('*') || parts.length !== 2) continue
    for (const stem of chapterStems) roots.push((parent ? `${parent}/` : '') + parts[0] + stem + parts[1])
  }
  return [...new Set(roots)]
}

/**
 * The deck sources `--profile slides` is allowed to build.
 *
 * `_quarto-slides.yml` is a Quarto PROFILE, not a second project: it sets
 * `project: type: default` and `book: null`, so a render under it writes
 * `<deck>.html` beside the source instead of into the book tree, and its
 * `project.render` list is the hand-maintained set of deck sources.
 *
 * That list is the authority, and a `*` in it is a naming rule read against the
 * book's declared chapters — never a listing of a directory. See
 * `expandRenderEntry`: a deck is in the book because a chapter names it, so
 * whatever else is sitting in `decks/` cannot arrive by being there.
 */
export function qmdDeckRenderRoots(dir, addLog = () => {}) {
  for (const name of [`_quarto-${DECK_PROFILE}.yml`, `_quarto-${DECK_PROFILE}.yaml`]) {
    const path = join(dir, name)
    if (!existsSync(path)) continue
    const config = parseYaml(readFileSync(path, 'utf8'))
    const entries = Array.isArray(config?.project?.render) ? config.project.render : []
    // In declaration order, which is the order the chapters are read in, so a
    // deck sits where its chapter does rather than where the alphabet puts it.
    const chapterStems = bookRootsFrom(findQuartoProjectConfigSync(dir, { eligible: isAnyProjectConfig, fallback: true })?.parsed).map((chapter) => basename(chapter).replace(/\.qmd$/i, ''))
    const roots = []
    for (const entry of entries) {
      const rel = String(entry).replace(/\\/g, '/').replace(/^\.?\/+/, '')
      if (!rel) continue
      if (rel.startsWith('!')) {
        addLog(`[qmd] deck profile: ignoring exclusion ${rel}`)
        continue
      }
      for (const root of expandRenderEntry(dir, rel, chapterStems, addLog)) {
        // macOS drops an AppleDouble `._<name>` stub beside a file on a
        // non-native filesystem, and this project has committed several: they
        // match `lectures/*-slides.qmd` exactly as their originals do, are not
        // even UTF-8, and rendering one fails the whole build. The repo's own
        // handout script skips a leading dot for the same reason.
        if (root.split('/').pop().startsWith('.')) {
          addLog(`[qmd] deck profile: skipping ${root} — a dotfile is not a document`)
          continue
        }
        roots.push(root)
      }
    }
    return [...new Set(roots)]
  }
  return []
}


// A script a chunk loads is a dependency of the document, and the markdown
// closure cannot see it -- it walks includes and assets, and `source(...)` is
// neither. Measured on the course: of 37 chapters with a shared dependency, 35
// reach it by `{{< include >}}` and 2 by `source('../shared-code/estimators.R')`.
// Covering only the first leaves those two silently stale, which is the whole
// defect.
//
// Deliberately just this one form. It is what the content uses, and a scanner
// that tries to resolve computed paths would report dependencies that are not
// there -- a wrong edge costs a needless re-execution, but pretending to a
// generality it does not have is how the next person stops checking.
const CHUNK_SOURCE_CALL = /(?:^|[^\w.])source\s*\(\s*(['"])([^'"]+)\1/g

// `runDir` is the project-relative directory R runs the document in: its own
// directory by default; for an included file, the including document's (or the
// project root under execute-dir: project).
export function qmdChunkSourcedFiles(documentPath, projectDir, runDir = dirname(documentPath)) {
  const abs = join(projectDir, documentPath)
  if (!existsSync(abs)) return []
  const found = []
  for (const [, , ref] of readFileSync(abs, 'utf8').matchAll(CHUNK_SOURCE_CALL)) {
    const rel = relative(projectDir, join(projectDir, runDir, ref)).replace(/\\/g, '/')
    if (!rel || rel.startsWith('../')) continue
    found.push(rel)
  }
  return found
}

/**
 * Copy a source tree, preserving symlinks as symlinks.
 *
 * Carried out of the deleted engine for the publication CLI. The symlink
 * handling is the whole reason it is not `cpSync`: this course's `_quarto.yml`
 * IS a symlink onto `_quarto_book.yml`, and dereferencing it on copy would turn
 * the pointer into a duplicate config that then goes stale.
 */
export function copySourceTreeOverSeed(src, out) {
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.git') continue
    const from = join(src, entry.name)
    const to = join(out, entry.name)
    if (entry.isSymbolicLink()) {
      rmSync(to, { force: true })
      symlinkSync(readlinkSync(from), to)
    } else if (entry.isDirectory()) {
      mkdirSync(to, { recursive: true })
      copySourceTreeOverSeed(from, to)
    } else {
      rmSync(to, { force: true })
      copyFileSync(from, to)
    }
  }
}

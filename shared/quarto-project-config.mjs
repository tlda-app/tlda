// Quarto's project-config discovery: the book config behind a document, and the
// `_metadata.yml` chain above it.
//
// WHY IT LIVES HERE. These answer "what configuration does this document render
// against", and two callers need that answer from different layers: extraction in
// `server/lib/qmd-doc-closure.mjs`, and project membership in `daemon/`. The
// daemon cannot import from `server/lib` — `AGENTS.md`: *"The server and machine
// daemon deploy independently"*, with a three-stage procedure for even removing a
// field from their wire — so a build-time coupling is heavier than anything that
// boundary currently carries. `shared/` is the layer both already import from.
//
// MOVED, NOT REWRITTEN. The bodies below are `qmd-doc-closure.mjs`'s, transferred.
// The one unavoidable change is shape rather than behaviour: `metadataChain` was a
// class method that both walked the chain and called `this.addFile` on each
// member. A method cannot move without its class, so the WALK is here and the
// `addFile` stays with the class that owns the file set. Nothing about which files
// are found changed, and that is the property the callers' tests pin.
//
// NOT MERGED WITH `markdown-deps.mjs`, deliberately. That scans a document for
// what it references; this asks Quarto where a document's configuration lives.
// Teaching a markdown scanner about Quarto project layout is the book-specific
// system the spec's §21 says to stop for.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parse as parseYaml } from 'yaml'

// Both spellings, because Quarto accepts either and this course uses a link from
// one onto the other.
export const QUARTO_NAMES = ['_quarto.yml', '_quarto.yaml']
export const BOOK_NAMES = ['_quarto_book.yml', '_quarto_book.yaml']
export const METADATA_NAMES = ['_metadata.yml', '_metadata.yaml']

/** Posix-normalised, leading `./` removed — the form every caller compares on. */
function normalizeRel(rel) {
  return String(rel).replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * The `_metadata.yml` chain above a document, nearest first.
 *
 * Quarto applies metadata from every directory between the document and the
 * project root, so the chain is part of what the document renders against even
 * though nothing in the document references it. That is why a dependency scanner
 * cannot find these and this walk is needed instead.
 *
 * Returns relative paths. The caller decides what to do with them — extraction
 * adds them to its file set, membership admits them to the project.
 */
export function metadataChainFor(root, doc) {
  const chain = []
  let dir = dirname(normalizeRel(doc))
  for (;;) {
    for (const name of METADATA_NAMES) {
      const rel = normalizeRel(dir === '.' ? name : `${dir}/${name}`)
      if (existsSync(join(root, rel))) chain.push(rel)
    }
    if (!dir || dir === '.' || dir === '/') break
    dir = dirname(dir)
  }
  return chain
}

/**
 * The project config a document renders under, or null.
 *
 * `_quarto.yml` is a link onto `_quarto_book.yml` in this course, and either name
 * is acceptable — so both lists are searched, in that order. A config counts only
 * when it declares `project.type: tlda` or carries a `book` key, which is what
 * distinguishes a tlda book's config from an unrelated Quarto file.
 *
 * Returns `{ rel, parsed }`. Async because reading and parsing a config is I/O
 * and this is a shared module: the extraction caller is already async, and the
 * daemon's settle path is too.
 */
export async function findQuartoProjectConfig(root) {
  for (const name of [...QUARTO_NAMES, ...BOOK_NAMES]) {
    const abs = join(root, name)
    if (!existsSync(abs)) continue
    let parsed
    try {
      parsed = parseYaml(await readFile(abs, 'utf8')) ?? null
    } catch (error) {
      // Thrown rather than skipped: an unparseable config is a broken project,
      // and treating it as absent would report "no book config" for a book whose
      // config is merely malformed — a wrong answer in place of a nameable one.
      throw new Error(`${abs}: unparseable YAML: ${error.message}`, { cause: error })
    }
    if (parsed?.project?.type === 'tlda' || parsed?.book) return { rel: name, parsed }
  }
  return null
}

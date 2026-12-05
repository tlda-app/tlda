// What the class publisher will not read, said before it runs. Informational:
// it never refuses a publication, and a failure here is printed and passed.
//
// Two edits have no effect on a post and used to say nothing:
// - a member source edited in the bound index checkout. A member is read from
//   its live source (its own bound checkout, its own item branch, else course
//   main; `liveCourseSources`), never from another item's checkout;
// - a `book.chapters` root the index page does not link. Membership is the
//   index page's links whose documents are ready (`generate-index.py
//   --book-spec`), so a root no link reaches is never selected.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bookRootsFrom, findQuartoProjectConfigSync, isAnyProjectConfig } from '../shared/quarto-project-config.mjs'

/** Top-level front-matter `key: value` lines of a QMD source, or null when it has none. */
function frontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)
  if (!match) return null
  const fields = new Map()
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(line)
    if (field) fields.set(field[1], field[2].trim())
  }
  return fields
}

function differingFields(here, live) {
  const a = frontMatter(here), b = frontMatter(live)
  if (!a || !b) return ['front matter']
  const keys = [...new Set([...a.keys(), ...b.keys()])].filter(key => a.get(key) !== b.get(key))
  const body = text => text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
  return [...keys.map(key => `${key}:`), ...(body(here) !== body(live) ? ['body'] : [])]
}

/**
 * The publisher's notices for the bound index checkout `indexDir`, from its
 * prepared spec (`prepareClassPublishSpec`). `edited` lists the `.qmd` files
 * the index item changed: on its branch since course main, or uncommitted.
 * An item checkout is a full copy of the course, so its untouched copies of
 * other members go stale as their own items move on; only an edit made here
 * is one somebody expects the publisher to see. Returns
 * `{ divergent, unlinked, withheld }`.
 */
export function classPublishNotices({ indexDir, spec, edited }) {
  const root = resolve(indexDir)
  const divergent = []
  for (const source of edited) {
    const live = spec.sourcePaths?.[source]
    if (!live || spec.sourceOwners?.[source] === 'index' || resolve(live) === join(root, source)) continue
    if (!existsSync(join(root, source))) continue
    const here = readFileSync(join(root, source), 'utf8')
    const there = existsSync(live) ? readFileSync(live, 'utf8') : null
    if (here === there) continue
    divergent.push({ source, readFrom: live, fields: there === null ? null : differingFields(here, there) })
  }
  const selected = new Set([...(spec.documents || []), ...(spec.decks || [])])
  const consulted = new Set(spec.sourceDependencies || [])
  const roots = bookRootsFrom(findQuartoProjectConfigSync(root, { eligible: isAnyProjectConfig, fallback: true })?.parsed)
  const unlinked = [], withheld = []
  for (const source of roots) {
    if (source === 'index.qmd' || selected.has(source)) continue
    if (consulted.has(source)) withheld.push({ source, readFrom: spec.sourcePaths?.[source] || null })
    else unlinked.push(source)
  }
  return { divergent, unlinked, withheld }
}

export function formatClassPublishNotices({ divergent, unlinked, withheld }, indexDir) {
  const lines = []
  if (divergent.length) {
    lines.push(`not read: ${divergent.length} source(s) edited in the index item (${indexDir}) differ from the copy the publisher reads:`)
    for (const row of divergent) lines.push(row.fields
      ? `  ${row.source}: ${row.fields.join(', ')} differ${row.fields.length === 1 ? 's' : ''}; read from ${row.readFrom}`
      : `  ${row.source}: absent from ${row.readFrom}, where it is read from`)
  }
  if (unlinked.length) {
    lines.push(`never selected: ${unlinked.length} book.chapters root(s) that index.qmd does not link (membership is the index page's links to ready documents):`)
    for (const source of unlinked) lines.push(`  ${source}`)
  }
  if (withheld.length) {
    lines.push(`withheld: ${withheld.length} book.chapters root(s) linked from index.qmd but not ready: true in the copy the publisher reads:`)
    for (const row of withheld) lines.push(`  ${row.source}: read from ${row.readFrom}`)
  }
  return lines.join('\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [indexDir] = process.argv.slice(2)
  try {
    const { prepareClassPublishSpec } = await import('./class-publish-spec.mjs')
    const { bookGit } = await import('../cli/lib/book-path.mjs')
    const spec = await prepareClassPublishSpec(indexDir)
    const names = args => bookGit(indexDir, args).split('\0').filter(Boolean)
    const edited = [...new Set([
      ...names(['diff', '-z', '--name-only', 'main...HEAD', '--', '*.qmd']),
      ...names(['diff', '-z', '--name-only', 'HEAD', '--', '*.qmd']),
    ])]
    const text = formatClassPublishNotices(classPublishNotices({ indexDir, spec, edited }), indexDir)
    if (text) console.log(text)
  } catch (error) {
    console.log(`publisher notices unavailable (${new Date().toISOString()}): ${error?.message || error}`)
  }
}

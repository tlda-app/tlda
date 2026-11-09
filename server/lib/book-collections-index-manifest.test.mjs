import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProjectStore, closeProjectStore, createProject, sourceLifecycleStore } from './project-store.mjs'
import { deriveBookCollections } from './book-collections.mjs'

// The primary book's own accepted manifest trails the bound index project's,
// where the chapter list is edited: a deck added there belongs in the book.
const BOOK = 'course-book'
const manifest = chapters => `project:\n  type: book\nbook:\n  title: Course\n  chapters:\n${chapters.map(item => `    - ${item}\n`).join('')}`

async function accept(name, files) {
  const lifecycle = await sourceLifecycleStore(name)
  const revision = await (await lifecycle.gitRepository()).acceptRevision({ project: name, files })
  lifecycle.recordRevisionAdmission(name, revision, 1)
}

async function withBook(t, { indexBound }) {
  const root = mkdtempSync(join(tmpdir(), 'book-index-manifest-'))
  const previous = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
  const registry = join(root, 'server-source-bindings.json')
  process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = registry
  await initProjectStore(join(root, 'projects'))
  t.after(async () => {
    await closeProjectStore()
    if (previous === undefined) delete process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
    else process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = previous
    rmSync(root, { recursive: true, force: true })
  })
  const members = { 'chapter-a': 'chapters/chapter-a.qmd', 'new-deck': 'decks/new-deck.qmd' }
  for (const [name, item] of Object.entries(members)) {
    createProject({ name, mainFile: item, format: 'quarto' })
    await accept(name, [{ path: item, content: `---\ntitle: ${name}\n---\n# ${name}\n` }])
  }
  createProject({ name: BOOK, mainFile: 'index.qmd', format: 'quarto' })
  await accept(BOOK, [
    { path: '_quarto.yml', content: manifest(['index.qmd', 'chapters/chapter-a.qmd']) },
    { path: 'index.qmd', content: '---\ntitle: Course\n---\n' },
  ])
  createProject({ name: 'index', mainFile: 'index.qmd', format: 'quarto' })
  await accept('index', [
    { path: '_quarto.yml', content: manifest(['index.qmd', 'chapters/chapter-a.qmd', 'decks/new-deck.qmd']) },
    { path: 'index.qmd', content: '---\ntitle: Course\n---\n' },
  ])
  const bound = ['chapter-a', 'new-deck', ...(indexBound ? ['index'] : [])]
  writeFileSync(registry, JSON.stringify({ bindings: Object.fromEntries(bound.map(project => [project, { project }])) }))
  const { collections, errors } = await deriveBookCollections({ primary: BOOK })
  return { book: collections.find(collection => collection.owner === BOOK), errors }
}

test('a deck only in the bound index project manifest is a linked member of the primary book', async t => {
  const { book, errors } = await withBook(t, { indexBound: true })
  assert.deepEqual(errors, [])
  assert.equal(book.primary, true)
  assert.deepEqual(book.members.map(member => member.item), ['index.qmd', 'chapters/chapter-a.qmd', 'decks/new-deck.qmd'])
  assert.equal(book.members.find(member => member.item === 'decks/new-deck.qmd').state, 'linked')
})

test('with the index project unbound the primary book keeps its own manifest', async t => {
  const { book } = await withBook(t, { indexBound: false })
  assert.deepEqual(book.members.map(member => member.item), ['index.qmd', 'chapters/chapter-a.qmd'])
})

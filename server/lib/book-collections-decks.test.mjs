// A link from one deck to another reaches the deck's own project. Each course
// deck is its own project and never a book chapter, so book membership alone
// could not route it: the presenter run (block 3) clicked
// `block3-plot.html#/plot-slide` in the block3-links deck and nothing happened.
// The book now lists the decks its slides profile names, resolved to their
// projects, and the link path consults them. The course here is the block 3
// disposable course: the classroom-course index and its two decks.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProjectStore, closeProjectStore, createProject, sourceLifecycleStore } from './project-store.mjs'
import { deriveBookCollections } from './book-collections.mjs'
import { bookMemberLinkPath } from '../../src/html-page-navigation-helpers.ts'

const COURSE = 'block3-course'
const CONFIG = 'project:\n  type: book\nbook:\n  title: Sample Course\n  chapters:\n    - index.qmd\n    - homework/hw1.qmd\n'
const SLIDES = 'project:\n  type: default\n  render: [decks/block3-plot.qmd, decks/block3-links.qmd]\n'

async function accept(name, files) {
  const lifecycle = await sourceLifecycleStore(name)
  const revision = await (await lifecycle.gitRepository()).acceptRevision({ project: name, files })
  lifecycle.recordRevisionAdmission(name, revision, 1)
}

async function course(t, { slidesProfile = true, decks = ['block3-plot', 'block3-links'] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'book-collection-decks-'))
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
  createProject({ name: COURSE, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  await accept(COURSE, [
    { path: '_quarto.yml', content: CONFIG },
    ...(slidesProfile ? [{ path: '_quarto-slides.yml', content: SLIDES }] : []),
    { path: 'index.qmd', content: '---\ntitle: Sample Course\n---\n' },
  ])
  for (const name of decks) {
    const item = `decks/${name}.qmd`
    createProject({ name, documentRoots: [{ path: item, format: 'qmd' }] })
    await accept(name, [{ path: item, content: `---\ntitle: ${name}\nformat: revealjs\n---\n\n## A slide {#plot-slide}\n` }])
  }
  writeFileSync(registry, JSON.stringify({ bindings: Object.fromEntries([COURSE, ...decks].map(project => [project, { project }])) }))
  const { collections, errors } = await deriveBookCollections({ primary: COURSE })
  return { collections, book: collections.find(collection => collection.owner === COURSE), errors }
}

const FROM_LINKS_DECK = '/docs/block3-links/decks/block3-links.html?_tldaDeck=1'

test('a book lists its slides profile decks, each resolved to its own project, apart from its members', async t => {
  const { book, collections, errors } = await course(t)
  assert.deepEqual(errors, [])
  assert.deepEqual(book.decks, [
    { item: 'decks/block3-plot.qmd', name: 'block3-plot', state: 'linked' },
    { item: 'decks/block3-links.qmd', name: 'block3-links', state: 'linked' },
  ])
  assert.deepEqual(book.members.map(member => member.item), ['index.qmd', 'homework/hw1.qmd'], 'the book\'s tabs are unchanged')
  assert.equal(bookMemberLinkPath('block3-plot.html', FROM_LINKS_DECK, collections), '/docs/block3-plot/decks/block3-plot.html')
})

test('without the slides profile the book lists no decks, and the link resolves to nothing', async t => {
  const without = await course(t, { slidesProfile: false })
  assert.deepEqual(without.book.decks, [])
  assert.equal(bookMemberLinkPath('block3-plot.html', FROM_LINKS_DECK, without.collections), null)
})

test('a listed deck with no project of its own is not linked, so no link goes to it', async t => {
  const { book, collections } = await course(t, { decks: ['block3-links'] })
  assert.equal(book.decks.find(deck => deck.item === 'decks/block3-plot.qmd').state, 'no-project')
  assert.equal(bookMemberLinkPath('block3-plot.html', FROM_LINKS_DECK, collections), null)
})

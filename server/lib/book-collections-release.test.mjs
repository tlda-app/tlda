import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProjectStore, closeProjectStore, createProject, sourceLifecycleStore } from './project-store.mjs'
import { deriveBookCollections } from './book-collections.mjs'
import { bookItemProjectName } from '../../shared/quarto-project-config.mjs'

// Authoring navigation derives the course's structure independently of its
// publication rule. Existing course samples include ready and unmarked chapters.
const COURSE = new URL('./fixtures/course-release/', import.meta.url)
const course = path => readFileSync(new URL(path, COURSE), 'utf8')
// The carrier's name is the test's own; the deployment would name its book in configuration.
const CARRIER = 'course-book'
const CHAPTERS = {
  ready: ['chapters/chapter-concentration.qmd', 'chapters/chapter-mean-and-variance-of-an-average.qmd'],
  unmarked: ['chapters/chapter-bootstrap.qmd', 'chapters/chapter-sampling.qmd'],
}

async function accept(name, files) {
  const lifecycle = await sourceLifecycleStore(name)
  const revision = await (await lifecycle.gitRepository()).acceptRevision({ project: name, files })
  lifecycle.recordRevisionAdmission(name, revision, 1)
}

async function withCourse(t, { generateIndex = course('bin/generate-index.py'), copies = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'book-release-'))
  const previous = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
  process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = join(root, 'no-bindings.json')
  await initProjectStore(join(root, 'projects'))
  t.after(async () => {
    await closeProjectStore()
    if (previous === undefined) delete process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
    else process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = previous
    rmSync(root, { recursive: true, force: true })
  })
  for (const item of [...CHAPTERS.ready, ...CHAPTERS.unmarked]) {
    const name = bookItemProjectName(item)
    createProject({ name, documentRoots: [{ path: item, format: 'qmd' }] })
    await accept(name, [{ path: item, content: course(item) }])
  }
  createProject({ name: CARRIER, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  await accept(CARRIER, [
    { path: '_quarto.yml', content: course('_quarto.yml') },
    { path: 'index.qmd', content: '---\ntitle: Book\n---\n' },
    ...(generateIndex === null ? [] : [{ path: 'bin/generate-index.py', content: generateIndex }]),
  ])
  for (const copy of copies) {
    createProject({ name: copy, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
    await accept(copy, [
      { path: '_quarto.yml', content: course('_quarto.yml') },
      { path: 'index.qmd', content: '---\ntitle: Book\n---\n' },
    ])
  }
  const { collections, errors } = await deriveBookCollections({ primary: CARRIER })
  return { book: collections.find(collection => collection.owner === CARRIER), errors }
}
test('authoring navigation includes linked chapters regardless of publication readiness', async t => {
  const { book, errors } = await withCourse(t)
  assert.deepEqual(errors, [])
  for (const item of [...CHAPTERS.ready, ...CHAPTERS.unmarked]) {
    assert.equal(book.members.find(member => member.item === item)?.state, 'linked', item)
  }
  assert.ok(book.members.every(member => !Object.hasOwn(member, 'released')))
})

test('missing or incompatible publication scripts cannot break the authoring book index', async t => {
  for (const [label, generateIndex] of [
    ['no generate-index.py at all', null, /bin\/generate-index\.py is absent/],
    ['an empty file', '   \n', /generate-index\.py is empty/],
    ['a script from before the ready rule (calendar data only)', "SCHEDULE_DATES = ['Th Aug 27']\nSCHEDULE_CONTENT = [('session', '[B](chapters/b.qmd)')]\n", /unsupported release rule.*READY_LINE/],
    ['a script that declares the pattern but not its values', 'READY_LINE = re.compile(r"^ready\\s*:\\s*(\\S+)", re.M)\n', /unsupported release rule.*READY_VALUES/],
    ['a changed pattern (approved, not ready)', course('bin/generate-index.py').replace('^ready\\s*:', '^approved\\s*:'), /unsupported release rule.*READY_LINE/],
    ['a changed values literal', course('bin/generate-index.py').replace('READY_VALUES = {"true", "yes", "on", "1"}', "READY_VALUES = {'true'}"), /unsupported release rule.*READY_VALUES/],
  ]) {
    await t.test(label, async sub => {
      const { book, errors } = await withCourse(sub, { generateIndex })
      assert.ok(book)
      assert.deepEqual(errors, [])
      for (const item of [...CHAPTERS.ready, ...CHAPTERS.unmarked]) {
        assert.equal(book.members.find(member => member.item === item)?.state, 'linked', item)
      }
      assert.ok(book.members.every(member => !Object.hasOwn(member, 'released')))
    })
  }
})

test('repeated authoring carriers coalesce without publication diagnostics', async t => {
  const { book, errors } = await withCourse(t, { generateIndex: null, copies: ['course-book-copy'] })
  assert.ok(book)
  assert.deepEqual(errors, [])
})

test('with no primary named the collections still derive and the result says so', async t => {
  const root = mkdtempSync(join(tmpdir(), 'book-release-no-primary-'))
  const previous = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
  process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = join(root, 'no-bindings.json')
  await initProjectStore(join(root, 'projects'))
  t.after(async () => {
    await closeProjectStore()
    if (previous === undefined) delete process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
    else process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = previous
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: CARRIER, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  await accept(CARRIER, [
    { path: '_quarto.yml', content: course('_quarto.yml') },
    { path: 'index.qmd', content: '---\ntitle: Book\n---\n' },
    { path: 'bin/generate-index.py', content: course('bin/generate-index.py') },
  ])
  const none = await deriveBookCollections({ primary: null })
  assert.ok(none.collections.find(collection => collection.owner === CARRIER), 'the book is still derived')
  assert.equal(none.collections.some(collection => collection.primary), false, 'and none is pinned by guess')
  assert.equal(none.primaryOwner, null)
  assert.match(none.primaryNote, /No primary book is configured/)
  const named = await deriveBookCollections({ primary: CARRIER })
  assert.equal(named.collections.find(collection => collection.owner === CARRIER).primary, true)
  assert.equal(named.primaryOwner, CARRIER)
  assert.equal(named.primaryNote, undefined)
})

test('an item checkout carrying a stale copy of the course config is not a book', async t => {
  const root = mkdtempSync(join(tmpdir(), 'book-item-carrier-'))
  const previous = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
  process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = join(root, 'no-bindings.json')
  await initProjectStore(join(root, 'projects'))
  t.after(async () => {
    await closeProjectStore()
    if (previous === undefined) delete process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
    else process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = previous
    rmSync(root, { recursive: true, force: true })
  })
  const config = chapters => `book:\n  chapters:\n${chapters.map(item => `    - ${item}`).join('\n')}\n`
  // The book renders from its index, the manifest's first item.
  createProject({ name: CARRIER, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  await accept(CARRIER, [
    { path: '_quarto.yml', content: config(['index.qmd', 'chapters/a.qmd', 'chapters/b.qmd']) },
    { path: 'index.qmd', content: '---\ntitle: Book\n---\n' },
  ])
  // A chapter's checkout synced the course config when the book had a
  // different chapter list, as chapter-bias-and-coverage did on testing.
  createProject({ name: 'a', documentRoots: [{ path: 'chapters/a.qmd', format: 'qmd' }] })
  await accept('a', [
    { path: '_quarto.yml', content: config(['index.qmd', 'chapters/a.qmd', 'chapters/old.qmd']) },
    { path: 'chapters/a.qmd', content: '---\ntitle: A\n---\n' },
  ])
  // A newly linked deck inherits the course config before that config names
  // the deck. It is still a document, not another copy of the whole book.
  createProject({ name: 'new-deck', documentRoots: [{ path: 'decks/new.qmd', format: 'qmd' }] })
  await accept('new-deck', [
    { path: '_quarto.yml', content: config(['index.qmd', 'chapters/a.qmd']) },
    { path: 'decks/new.qmd', content: '---\ntitle: New deck\nformat: revealjs\n---\n' },
  ])
  const { collections, errors } = await deriveBookCollections({ primary: CARRIER })
  assert.deepEqual(errors, [])
  assert.deepEqual(collections.map(collection => collection.owner), [CARRIER])
})

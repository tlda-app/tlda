import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProjectStore, closeProjectStore, createProject, sourceLifecycleStore } from './project-store.mjs'
import { deriveBookCollections } from './book-collections.mjs'
import { bookItemProjectName } from '../../shared/quarto-project-config.mjs'

// The book view decides release the way the course does. These run the real
// derivation over the course's current files, copied from qtm285-1 at 39883d731: its
// real _quarto.yml and bin/generate-index.py, and the real front matter of its
// chapters (bodies omitted; the rule reads only the front matter). No fixture is
// modelled on the earlier calendar data.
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
    createProject({ name, mainFile: item, format: 'quarto' })
    await accept(name, [{ path: item, content: course(item) }])
  }
  createProject({ name: CARRIER, mainFile: 'index.qmd', format: 'quarto' })
  await accept(CARRIER, [
    { path: '_quarto.yml', content: course('_quarto.yml') },
    { path: 'index.qmd', content: '---\ntitle: Book\n---\n' },
    ...(generateIndex === null ? [] : [{ path: 'bin/generate-index.py', content: generateIndex }]),
  ])
  for (const copy of copies) {
    createProject({ name: copy, mainFile: 'index.qmd', format: 'quarto' })
    await accept(copy, [
      { path: '_quarto.yml', content: course('_quarto.yml') },
      { path: 'index.qmd', content: '---\ntitle: Book\n---\n' },
    ])
  }
  const { collections, errors } = await deriveBookCollections({ primary: CARRIER })
  return { book: collections.find(collection => collection.owner === CARRIER), errors }
}
const released = (book, item) => book.members.find(member => member.item === item)?.released

test("a member is released when its own document is marked ready, by the course's current rule", async t => {
  const { book, errors } = await withCourse(t)
  assert.deepEqual(errors, [])
  for (const item of CHAPTERS.ready) assert.equal(released(book, item), true, item)
  for (const item of CHAPTERS.unmarked) assert.equal(released(book, item), false, `${item} has no ready line`)
  // A manifest item with no project and no document is not ready by omission.
  assert.equal(released(book, 'chapters/chapter-point-and-interval-estimates.qmd'), false)
  // Structure follows its members.
  assert.equal(released(book, 'index.qmd'), true)
  assert.equal(released(book, 'part1-moments.qmd'), true, 'a part that heads a released chapter')
  assert.ok(book.members.some(member => member.released === false), 'the view is not all-released')
})

test('a rule that cannot be read releases nothing, structure included, and says why', async t => {
  for (const [label, generateIndex, pattern] of [
    ['no generate-index.py at all', null, /bin\/generate-index\.py is absent/],
    ['an empty file', '   \n', /generate-index\.py is empty/],
    ['a script from before the ready rule (calendar data only)', "SCHEDULE_DATES = ['Th Aug 27']\nSCHEDULE_CONTENT = [('session', '[B](chapters/b.qmd)')]\n", /unsupported release rule.*READY_LINE/],
    ['a script that declares the pattern but not its values', 'READY_LINE = re.compile(r"^ready\\s*:\\s*(\\S+)", re.M)\n', /unsupported release rule.*READY_VALUES/],
    ['a changed pattern (approved, not ready)', course('bin/generate-index.py').replace('^ready\\s*:', '^approved\\s*:'), /unsupported release rule.*READY_LINE/],
    ['a changed values literal', course('bin/generate-index.py').replace('READY_VALUES = {"true", "yes", "on", "1"}', "READY_VALUES = {'true'}"), /unsupported release rule.*READY_VALUES/],
  ]) {
    await t.test(label, async sub => {
      const { book, errors } = await withCourse(sub, { generateIndex })
      assert.ok(book, 'the book still stands, so the view can say what is wrong')
      assert.equal(book.members.filter(member => member.released).length, 0, 'nothing is released')
      assert.equal(released(book, 'index.qmd'), false)
      assert.equal(errors.length, 1)
      assert.equal(errors[0].owner, CARRIER)
      assert.match(errors[0].cause, /release rule unreadable, so no member is released/)
      assert.match(errors[0].cause, pattern)
    })
  }
})

test('a release error is reported for a carrier the view presents, not for a copy that coalesces into it', async t => {
  // Two carriers with the same manifest and members, neither with a readable rule:
  // the view shows one book. Its error is reported; the copy's is not.
  const { book, errors } = await withCourse(t, { generateIndex: null, copies: ['course-book-copy'] })
  assert.ok(book)
  assert.deepEqual(errors.map(error => error.owner), [CARRIER], 'one error, for the book that is presented')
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
  createProject({ name: CARRIER, mainFile: 'index.qmd', format: 'quarto' })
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

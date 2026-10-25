import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProjectStore, closeProjectStore, createProject, sourceLifecycleStore } from './project-store.mjs'
import { deriveBookCollections, PRIMARY_BOOK_OWNER } from './book-collections.mjs'
import { bookItemProjectName } from '../../shared/quarto-project-config.mjs'

// The book view decides release the way the course does. These run the real
// derivation over the course's current files, copied from qtm285-1 at 39883d731: its
// real _quarto.yml and bin/generate-index.py, and the real front matter of its
// chapters (bodies omitted; the rule reads only the front matter). No fixture is
// modelled on the earlier calendar data.
const COURSE = new URL('./fixtures/course-release/', import.meta.url)
const course = path => readFileSync(new URL(path, COURSE), 'utf8')
const CHAPTERS = {
  ready: ['chapters/chapter-concentration.qmd', 'chapters/chapter-mean-and-variance-of-an-average.qmd'],
  unmarked: ['chapters/chapter-bootstrap.qmd', 'chapters/chapter-sampling.qmd'],
}

async function accept(name, files) {
  const lifecycle = await sourceLifecycleStore(name)
  const revision = await (await lifecycle.gitRepository()).acceptRevision({ project: name, files })
  lifecycle.recordRevisionAdmission(name, revision, 1)
}

async function withCourse(t, { generateIndex = course('bin/generate-index.py') } = {}) {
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
  createProject({ name: PRIMARY_BOOK_OWNER, mainFile: 'index.qmd', format: 'quarto' })
  await accept(PRIMARY_BOOK_OWNER, [
    { path: '_quarto.yml', content: course('_quarto.yml') },
    { path: 'index.qmd', content: '---\ntitle: Book\n---\n' },
    ...(generateIndex === null ? [] : [{ path: 'bin/generate-index.py', content: generateIndex }]),
  ])
  const { collections, errors } = await deriveBookCollections()
  return { book: collections.find(collection => collection.owner === PRIMARY_BOOK_OWNER), errors }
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
      assert.equal(errors[0].owner, PRIMARY_BOOK_OWNER)
      assert.match(errors[0].cause, /release rule unreadable, so no member is released/)
      assert.match(errors[0].cause, pattern)
    })
  }
})

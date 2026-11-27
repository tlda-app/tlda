/**
 * **A book item's rename renames its file and the book's references to it.**
 *
 * A book item's project name is its `.qmd` stem, so a rename moves
 * `chapters/<old>.qmd` to `chapters/<new>.qmd` and rewrites `<old>.qmd` and
 * `<old>.html` references in the book's dependency closure (the `_quarto.yml`
 * chapter entry, a link from another chapter, the index page), as one commit
 * on the item's work branch. A file outside the closure that names it (the
 * course schedule here) is left as it is and reported by name. The binding's
 * document root follows the file, and the course's placement rules accept
 * the new name.
 *
 * Every refusal comes before anything changes. A rename stopped after any
 * step finishes on a re-run in the same end state.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { RENAME_STEPS } from './project-name-rename.mjs'
import { BOOK_ITEM_STEPS } from './book-item-rename.mjs'
import { bookItemProjectName, bookRootsFrom } from '../shared/quarto-project-config.mjs'
import { courseItemPlacementErrors } from '../shared/course-item-role.mjs'
import { parse as parseYaml } from 'yaml'

const quiet = { info() {}, warn() {}, error() {} }
const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim()
const write = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text) }

const COURSE = {
  '_quarto.yml': 'project:\n  type: book\nbook:\n  title: Course\n  chapters:\n    - index.qmd\n    - chapters/alpha-item.qmd   # the first item\n    - chapters/beta-item.qmd\n',
  'index.qmd': '# Course\n\nStart with [the first chapter](chapters/alpha-item.html).\n',
  'chapters/alpha-item.qmd': '# Alpha\n\nThis page is alpha-item.qmd; see [beta](beta-item.qmd).\n',
  'chapters/beta-item.qmd': '# Beta\n\nAfter [alpha](alpha-item.qmd). Not x-alpha-item.qmd, not alpha-item.qmdx.\n',
  'bin/schedule.json': '{ "2026-09-01": "chapters/alpha-item.qmd" }\n',
}

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-book-item-rename-')))
  t.after(async () => { await manager.closeAll(); fs.rmSync(root, { recursive: true, force: true }) })
  const course = path.join(root, 'course')
  fs.mkdirSync(course)
  git(course, 'init', '-q', '-b', 'main')
  for (const [rel, text] of Object.entries(COURSE)) write(course, rel, text)
  fs.mkdirSync(path.join(course, '_projects'))
  git(course, 'add', '-A'); git(course, 'commit', '-q', '-m', 'course')
  const dir = path.join(course, '_projects', 'alpha-item')
  git(course, 'worktree', 'add', '-q', '-b', 'tlda/alpha-item', dir)
  const manager = createGitSyncManager({ bindingsFile: path.join(root, 'bindings.json'), daemonId: 'test:test', server: 'http://127.0.0.1:9', log: quiet })
  manager.bindSource('alpha-item', dir, { documentRoots: ['chapters/alpha-item.qmd'] })
  return { root, course, dir, manager }
}

const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8')
const endState = world => ({
  files: git(world.dir, 'ls-files'),
  quarto: read(world.dir, '_quarto.yml'),
  index: read(world.dir, 'index.qmd'),
  item: read(world.dir, 'chapters/gamma-item.qmd'),
  beta: read(world.dir, 'chapters/beta-item.qmd'),
  schedule: read(world.dir, 'bin/schedule.json'),
  status: git(world.dir, 'status', '--porcelain'),
  branch: git(world.dir, 'symbolic-ref', 'HEAD'),
  trailers: git(world.dir, 'log', '-1', '--format=%(trailers)'),
  roots: world.manager.bindingRecords().find(item => item.project === 'gamma-item')?.documentRoots,
})

test('the file, its chapter entry and the closure\'s references move to the new name; the schedule is reported', async t => {
  const world = fixture(t)
  const result = await world.manager.renameProjectName('alpha-item', 'gamma-item', { bookItem: true })
  assert.deepEqual(result.bookItem.steps.map(step => step.action), ['committed', 'updated'])
  assert.equal(result.bookItem.file, 'chapters/gamma-item.qmd')
  assert.deepEqual(result.bookItem.rewritten, ['_quarto.yml', 'chapters/alpha-item.qmd', 'chapters/beta-item.qmd', 'index.qmd'])
  assert.deepEqual(result.bookItem.outside, ['bin/schedule.json'], 'the schedule is outside the closure and named')
  const state = endState(world)
  assert.ok(!state.files.includes('chapters/alpha-item.qmd') && state.files.includes('chapters/gamma-item.qmd'))
  assert.equal(state.quarto, COURSE['_quarto.yml'].replace('chapters/alpha-item.qmd', 'chapters/gamma-item.qmd'), 'only the entry changes; the comment stays')
  assert.equal(state.index, COURSE['index.qmd'].replace('alpha-item.html', 'gamma-item.html'))
  assert.equal(state.item, COURSE['chapters/alpha-item.qmd'].replace('alpha-item.qmd', 'gamma-item.qmd'))
  assert.equal(state.beta, '# Beta\n\nAfter [alpha](gamma-item.qmd). Not x-alpha-item.qmd, not alpha-item.qmdx.\n', 'longer names are not rewritten')
  assert.equal(state.schedule, COURSE['bin/schedule.json'], 'a file outside the closure is untouched')
  assert.equal(state.status, '', 'the working tree is at the rename commit')
  assert.equal(state.branch, 'refs/heads/tlda/gamma-item', 'the commit is on the renamed work branch')
  assert.match(state.trailers, /Tlda-Renamed-From: alpha-item\nTlda-Renamed-To: gamma-item/)
  assert.deepEqual(state.roots, ['chapters/gamma-item.qmd'], 'the binding\'s document root follows the file')
  assert.equal(git(world.course, 'rev-parse', 'main:chapters/alpha-item.qmd').length, 40, 'course main is untouched; the commit lands through the book path')

  // The course's own rules now accept the item under its new name.
  const roots = bookRootsFrom(parseYaml(state.quarto))
  assert.ok(roots.includes('chapters/gamma-item.qmd'))
  assert.equal(bookItemProjectName('chapters/gamma-item.qmd'), 'gamma-item')
  const scheduled = new Map([['chapters/gamma-item.qmd', ['2026-09-01']]])
  const placed = name => courseItemPlacementErrors({ scheduled, homed: new Set(), projects: [{ name, documents: [{ path: 'chapters/gamma-item.qmd', origin: 'test' }] }] })
  assert.deepEqual(placed('gamma-item'), [], 'placement accepts the renamed item')
  assert.equal(placed('alpha-item')[0]?.kind, 'misplaced', 'positive control: under its old name the same file is misplaced')
})

test('a book item rename stopped after any step finishes on a re-run, in the same end state', async t => {
  const reference = fixture(t)
  await reference.manager.renameProjectName('alpha-item', 'gamma-item', { bookItem: true })
  const want = JSON.parse(JSON.stringify(endState(reference)))
  for (const stopAt of [...RENAME_STEPS, ...BOOK_ITEM_STEPS]) {
    const world = fixture(t)
    await assert.rejects(world.manager.renameProjectName('alpha-item', 'gamma-item', {
      bookItem: true, afterStep: step => { if (step === stopAt) throw new Error(`stopped after ${step}`) },
    }), new RegExp(`stopped after ${stopAt}`))
    const rerun = await world.manager.renameProjectName('alpha-item', 'gamma-item', { bookItem: true })
    assert.equal(rerun.renamed, true)
    assert.deepEqual(endState(world), want, `end state after a stop at ${stopAt}`)
    assert.equal(git(world.dir, 'rev-list', '--count', '--grep=Tlda-Renamed-From', 'HEAD'), '1', `one rename commit after a stop at ${stopAt}`)
  }
})

test('a refused book item rename changes nothing, the name rename included', async t => {
  const snapshot = world => ({
    refs: git(world.course, 'for-each-ref', '--format=%(refname) %(objectname)'),
    status: git(world.dir, 'status', '--porcelain'),
    head: git(world.dir, 'symbolic-ref', 'HEAD'),
    bindings: fs.readFileSync(path.join(world.root, 'bindings.json'), 'utf8'),
  })
  // Local work on a file the rename would change.
  const world = fixture(t)
  write(world.dir, 'chapters/beta-item.qmd', `${COURSE['chapters/beta-item.qmd']}\nA local edit.\n`)
  const before = snapshot(world)
  await assert.rejects(world.manager.renameProjectName('alpha-item', 'gamma-item', { bookItem: true }),
    /alpha-item → gamma-item refused, nothing changed: paths the rename changes have local changes in .*:\n M chapters\/beta-item\.qmd/)
  assert.deepEqual(snapshot(world), before)
  // Both names' files present.
  const both = fixture(t)
  write(both.dir, 'chapters/gamma-item.qmd', '# Gamma\n')
  git(both.dir, 'add', '-A'); git(both.dir, 'commit', '-q', '-m', 'gamma too')
  const bothBefore = snapshot(both)
  await assert.rejects(both.manager.renameProjectName('alpha-item', 'gamma-item', { bookItem: true }),
    /refused, nothing changed: a book item's name is its file's stem, and this checkout's HEAD has chapters\/alpha-item\.qmd and chapters\/gamma-item\.qmd/)
  assert.deepEqual(snapshot(both), bothBefore)
})

test('a rename commit whose working tree has since changed elsewhere is refused, not guessed', async t => {
  const world = fixture(t)
  await assert.rejects(world.manager.renameProjectName('alpha-item', 'gamma-item', {
    bookItem: true, afterStep: step => { if (step === 'commit') throw new Error('stopped after commit') },
  }), /stopped after commit/)
  // Someone staged a different version of a path the commit changed.
  write(world.dir, 'index.qmd', '# Course, edited\n')
  git(world.dir, 'add', 'index.qmd')
  const head = git(world.dir, 'rev-parse', 'HEAD')
  await assert.rejects(world.manager.renameProjectName('alpha-item', 'gamma-item', { bookItem: true }),
    new RegExp(`refused, nothing changed: HEAD ${head} is the rename commit, but the index matches neither it nor its parent on .*index\\.qmd`))
  assert.equal(read(world.dir, 'index.qmd'), '# Course, edited\n', 'the staged work is kept')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authoredTldaRole, courseItemPlacementErrors, scheduledCourseSources } from './course-item-role.mjs'
import { courseItemPlacement } from './course-book-spec.mjs'

const COURSE = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'lib', 'fixtures', 'course-release')
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' })

test('tlda-role has three states: main, source, and absent', () => {
  assert.equal(authoredTldaRole('---\ntitle: x\ntlda-role: main\n---\nbody'), 'main')
  assert.equal(authoredTldaRole('---\ntlda:\n  role: source\n---\n'), 'source')
  assert.equal(authoredTldaRole('---\ntitle: notes\n---\n'), undefined)
  assert.equal(authoredTldaRole('# an include with no front matter\n'), undefined)
  assert.equal(authoredTldaRole(null), undefined)
})

test('the schedule names its primaries and every linked course document, ready or not', () => {
  const scheduled = scheduledCourseSources(readFileSync(join(COURSE, 'bin', 'schedule.json'), 'utf8'))
  assert.deepEqual(scheduled.get('decks/chapter-sampling-slides.qmd'), ['T Sep 1'])
  assert.deepEqual(scheduled.get('chapters/chapter-sampling.qmd'), ['T Sep 1'])
  // Page, handout zip and solutions page all name the master homework.
  assert.ok(scheduled.get('homework/homework-calibration.qmd').length >= 2)
  assert.equal(scheduled.has('homework/homework-calibration-solutions.qmd'), false)
  assert.equal(scheduled.has('homework/handouts/homework-calibration-handout.qmd'), false)
  // A link out of the course is not a course source.
  assert.equal([...scheduled.keys()].some(source => /^https?:/.test(source)), false)
})

const scheduled = new Map([['homework/homework-09.qmd', ['Th Nov 19']], ['homework/homework-06.qmd', ['T Nov 3']]])
const homed = new Set(['homework/homework-06.qmd'])
const place = documents => courseItemPlacementErrors({ scheduled, homed, projects: [{ name: 'nsw-identification-slides', documents }] })

test('placement: a project main deliverable and neutral files are accepted', () => {
  assert.deepEqual(courseItemPlacementErrors({ scheduled, homed, projects: [
    { name: 'homework-09', documents: [{ path: 'homework/homework-09.qmd', role: 'main', origin: 'declared root' }] },
  ] }), [])
  // Includes, notes and rehearsal files are neither main nor source, and need no mark.
  assert.deepEqual(place([
    { path: 'decks/nsw-notes.qmd', role: undefined, origin: 'declared root' },
    { path: 'decks/rehearsal.qmd', role: undefined, origin: 'added on branch tlda/nsw-identification-slides' },
  ]), [])
  // An old homework read beside the deck: its real copy is homed elsewhere.
  assert.deepEqual(place([{ path: 'homework/homework-06.qmd', role: 'main', origin: 'declared root' }]), [])
})

test('placement: source material inside another project is accepted', () => {
  assert.deepEqual(place([{ path: 'homework/homework-09.qmd', role: 'source', origin: 'added on branch tlda/nsw-identification-slides' }]), [])
})

test('placement: a scheduled deliverable whose only copy is in another project is refused', () => {
  const [error, ...rest] = place([{ path: 'homework/homework-09.qmd', role: undefined, origin: 'added on branch tlda/nsw-identification-slides' }])
  assert.deepEqual(rest, [])
  assert.equal(error.kind, 'misplaced')
  assert.equal(error.owner, 'homework-09')
  assert.match(error.message, /homework\/homework-09\.qmd is scheduled \(Th Nov 19\) but its only copy is in project nsw-identification-slides \(added on branch tlda\/nsw-identification-slides\), not in its own project homework-09 on branch tlda\/homework-09/)
})

test('placement: a second main deliverable inside a project is refused, scheduled or not', () => {
  const [error] = place([{ path: 'homework/homework-scratch.qmd', role: 'main', origin: 'declared root' }])
  assert.equal(error.kind, 'second-main')
  assert.match(error.message, /homework\/homework-scratch\.qmd is marked tlda-role: main but its only copy is in project nsw-identification-slides/)
})

test('placement: a role that is neither main nor source is refused', () => {
  const [error] = place([{ path: 'decks/nsw-notes.qmd', role: 'primary', origin: 'declared root' }])
  assert.equal(error.kind, 'unknown-role')
})

// The same rules, read from a course clone the way the publication spec reads it.
test('placement on a course checkout reads roots, branch additions and uncommitted files', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-course-placement-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const main = join(root, 'course')
  cpSync(COURSE, main, { recursive: true })
  git(main, 'init', '-q', '-b', 'main')
  git(main, 'add', '-A')
  git(main, 'commit', '-q', '-m', 'course')
  const deck = join(main, '_projects', 'chapter-bootstrap-slides')
  git(main, 'worktree', 'add', '-q', '-b', 'tlda/chapter-bootstrap-slides', deck, 'main')
  mkdirSync(join(deck, 'decks'), { recursive: true })
  writeFileSync(join(deck, 'decks', 'chapter-bootstrap-slides.qmd'), '---\ntitle: Bootstrap\ntlda-role: main\n---\n')
  writeFileSync(join(deck, 'decks', 'bootstrap-notes.qmd'), '---\ntitle: notes\n---\n')
  git(deck, 'add', 'decks')
  git(deck, 'commit', '-q', '-m', 'deck')
  const bindings = { 'chapter-bootstrap-slides': { sourceDir: deck,
    // An existing homework on main, open beside the deck: allowed, unmarked.
    documentRoots: ['decks/chapter-bootstrap-slides.qmd', 'homework/homework-comparing-estimators.qmd'] } }
  assert.deepEqual(courseItemPlacement(bindings, main).errors, [])

  // The incident: the scheduled homework is written in the deck's checkout.
  mkdirSync(join(deck, 'homework'), { recursive: true })
  writeFileSync(join(deck, 'homework', 'homework-bootstrap.qmd'), '---\ntitle: "Homework: Bootstrap"\n---\n')
  let errors = courseItemPlacement(bindings, main).errors
  assert.deepEqual(errors.map(error => [error.kind, error.source, error.project, error.origin]),
    [['misplaced', 'homework/homework-bootstrap.qmd', 'chapter-bootstrap-slides', `uncommitted in ${deck}`]])
  git(deck, 'add', 'homework')
  git(deck, 'commit', '-q', '-m', 'homework in the deck project')
  errors = courseItemPlacement(bindings, main).errors
  assert.deepEqual(errors.map(error => [error.kind, error.origin]), [['misplaced', 'added on branch tlda/chapter-bootstrap-slides']])

  // Its own project homes it: the deck's copy is then an ordinary read.
  const own = join(main, '_projects', 'homework-bootstrap')
  git(main, 'worktree', 'add', '-q', '-b', 'tlda/homework-bootstrap', own, 'main')
  mkdirSync(join(own, 'homework'), { recursive: true })
  writeFileSync(join(own, 'homework', 'homework-bootstrap.qmd'), '---\ntitle: "Homework: Bootstrap"\ntlda-role: main\n---\n')
  assert.deepEqual(courseItemPlacement(bindings, main).errors, [])
  rmSync(own, { recursive: true, force: true })
  git(main, 'worktree', 'prune')

  // Marked as source material for the deck, it is allowed where it is.
  writeFileSync(join(deck, 'homework', 'homework-bootstrap.qmd'), '---\ntitle: "Homework: Bootstrap"\ntlda-role: source\n---\n')
  assert.deepEqual(courseItemPlacement(bindings, main).errors, [])

  // Unrelated bindings in the machine's registry (a non-git directory, another
  // repository with a tlda-role: main file, and the index binding on mainDir
  // itself with an untracked .qmd) are ignored by courseItemPlacement.
  const nonGitDir = join(root, 'non-git-project')
  mkdirSync(join(nonGitDir, 'decks'), { recursive: true })
  writeFileSync(join(nonGitDir, 'decks', 'non-git-deck.qmd'), '---\ntitle: Non-Git\ntlda-role: main\n---\n')

  const otherRepo = join(root, 'other-repo')
  mkdirSync(join(otherRepo, 'decks'), { recursive: true })
  writeFileSync(join(otherRepo, 'decks', 'other-main.qmd'), '---\ntitle: Other Main\ntlda-role: main\n---\n')
  git(otherRepo, 'init', '-q', '-b', 'main')
  git(otherRepo, 'add', '-A')
  git(otherRepo, 'commit', '-q', '-m', 'other repo')

  mkdirSync(join(main, 'scratch'), { recursive: true })
  writeFileSync(join(main, 'scratch', 'main-untracked.qmd'), '---\ntitle: Scratch\ntlda-role: main\n---\n')

  const mixedBindings = {
    ...bindings,
    index: { sourceDir: main, documentRoots: ['index.qmd'] },
    'non-git-project': { sourceDir: nonGitDir, documentRoots: ['decks/non-git-deck.qmd'] },
    'other-repo-project': { sourceDir: otherRepo, documentRoots: ['decks/other-main.qmd'] },
  }
  assert.deepEqual(courseItemPlacement(mixedBindings, main).errors, [])
})

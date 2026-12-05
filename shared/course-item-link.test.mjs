import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { courseItemLinkRefusal } from './course-book-spec.mjs'
import { scaffoldCourseItem } from '../cli/lib/classroom-new.mjs'

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })

function course(t, { schedule = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'course-link-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const main = join(root, 'course')
  mkdirSync(join(main, 'bin'), { recursive: true })
  writeFileSync(join(main, '_quarto.yml'), 'project:\n  type: book\n')
  if (schedule) writeFileSync(join(main, 'bin', 'schedule.json'), '[]\n')
  writeFileSync(join(main, 'index.qmd'), '# Course\n')
  git(main, 'init', '-q', '-b', 'main')
  git(main, 'add', '-A')
  git(main, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'course')
  return { root, main }
}

test('a course item links only from _projects/<name> on tlda/<name>', t => {
  const { root, main } = course(t)
  git(main, 'worktree', 'add', '-q', '-b', 'tlda/homework-99', join(main, '_projects', 'homework-99'), 'main')
  assert.equal(courseItemLinkRefusal({ project: 'homework-99', sourceDir: join(main, '_projects', 'homework-99') }), null)
  assert.equal(courseItemLinkRefusal({ project: 'qtm285', sourceDir: main }), null, 'the book itself')

  const elsewhere = courseItemLinkRefusal({ project: 'homework-99', sourceDir: join(main, '_projects', 'homework-99', 'homework') })
  assert.match(elsewhere, /homework-99 was not linked: .* a course item is linked only from .*\/_projects\/homework-99 on branch tlda\/homework-99/)
  assert.match(elsewhere, /tlda classroom new <deck\|chapter\|homework> homework-99/)

  git(main, 'worktree', 'add', '-q', '-b', 'side', join(main, '_projects', 'proposals-hw7'), 'main')
  assert.match(courseItemLinkRefusal({ project: 'proposals-hw7', sourceDir: join(main, '_projects', 'proposals-hw7') }), /on branch side\)/,
    'the right place on the wrong branch')
  git(join(main, '_projects', 'homework-99'), 'checkout', '-q', '-b', 'detour')
  assert.match(courseItemLinkRefusal({ project: 'homework-99', sourceDir: join(main, '_projects', 'homework-99') }), /this checkout is there, on branch detour/)

  const copy = join(root, 'copy')
  cpSync(main, copy, { recursive: true, filter: source => !source.includes('/.git') })
  assert.match(courseItemLinkRefusal({ project: 'homework-99', sourceDir: join(copy, '_projects') }), /is inside the course at .*\/copy/, 'a copy that is not Git is still the course')
})

test('scratch notes, classroom staging, source owners and plain Quarto repositories link as before', t => {
  const { main } = course(t)
  mkdirSync(join(main, 'scratch'), { recursive: true })
  assert.equal(courseItemLinkRefusal({ project: 'scratch-notes-nov14', sourceDir: join(main, 'scratch') }), null)
  assert.equal(courseItemLinkRefusal({ project: 'anything', sourceDir: join(main, 'scratch'), sourceOwner: 'fleet:owner' }), null)
  mkdirSync(join(main, '.classroom-projects', 'hw'), { recursive: true })
  assert.equal(courseItemLinkRefusal({ project: 'hw', sourceDir: join(main, '.classroom-projects', 'hw') }), null)
  const plain = course(t, { schedule: false })
  mkdirSync(join(plain.main, 'chapters'), { recursive: true })
  assert.equal(courseItemLinkRefusal({ project: 'paper', sourceDir: join(plain.main, 'chapters') }), null, 'no schedule and no _projects: not a course')
})

// qtm285's layout: the primary checkout holds _projects/ on the book's own
// branch, and course main is checked out somewhere else.
test('items under the course checkout are canonical when main is checked out elsewhere', t => {
  const { root, main: primary } = course(t)
  git(primary, 'checkout', '-q', '-b', 'tlda/qtm285-book')
  git(primary, 'worktree', 'add', '-q', join(root, 'course-main'), 'main')
  git(primary, 'worktree', 'add', '-q', '-b', 'tlda/homework-07', join(primary, '_projects', 'homework-07'), 'main')
  assert.equal(courseItemLinkRefusal({ project: 'homework-07', sourceDir: join(primary, '_projects', 'homework-07') }), null)
  assert.equal(courseItemLinkRefusal({ project: 'qtm285-book', sourceDir: primary }), null)
  assert.match(courseItemLinkRefusal({ project: 'homework-07', sourceDir: join(root, 'course-main') }), /linked only from .*\/course\/_projects\/homework-07/)
})

// A repository started with `git init` inside `_projects/` is its own
// repository: asked from there, Git names no course, and the item could
// never merge back.
test('a repository started inside _projects is refused, with or without a schedule of its own', t => {
  const { main } = course(t)
  for (const [name, schedule] of [['chapter-standalone', false], ['chapter-standalone-scheduled', true]]) {
    const dir = join(main, '_projects', name)
    mkdirSync(join(dir, 'chapters'), { recursive: true })
    writeFileSync(join(dir, '_quarto.yml'), 'project:\n  type: book\n')
    if (schedule) {
      mkdirSync(join(dir, 'bin'))
      writeFileSync(join(dir, 'bin', 'schedule.json'), '[]\n')
    }
    writeFileSync(join(dir, 'chapters', `${name}.qmd`), '# Chapter\n')
    git(dir, 'init', '-q', '-b', `tlda/${name}`)
    const refusal = courseItemLinkRefusal({ project: name, sourceDir: dir })
    assert.ok(refusal, `${name} linked`)
    assert.ok(refusal.startsWith(`${name} was not linked: ${dir} is under the course at ${join(main, '_projects')} but is its own repository (${join(dir, '.git')}), not a worktree of ${main} (${join(main, '.git')}).`), refusal)
    assert.match(refusal, new RegExp(`tlda classroom new <deck\\|chapter\\|homework> ${name} \\(from ${main}\\)`))
  }
})

test('the checkout tlda classroom new makes still links', t => {
  const { main } = course(t)
  writeFileSync(join(main, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters:\n    - index.qmd\n')
  writeFileSync(join(main, 'bin', 'schedule.json'), '{"dates": [], "content": []}\n')
  git(main, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-am', 'chapters')
  const item = scaffoldCourseItem({ courseDir: main, kind: 'chapter', name: 'chapter-new', scheduling: 'unscheduled' })
  assert.equal(item.worktree, join(main, '_projects', 'chapter-new'))
  assert.equal(courseItemLinkRefusal({ project: 'chapter-new', sourceDir: item.worktree }), null)
})

// qtm285's layout again: `tlda classroom new` must put the item where the link
// guard accepts it, the course checkout's `_projects/`, not under the worktree
// that happens to have main checked out.
test('classroom new puts the item under the course checkout when main is checked out elsewhere', t => {
  const { root, main: primary } = course(t)
  writeFileSync(join(primary, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters:\n    - index.qmd\n')
  writeFileSync(join(primary, 'bin', 'schedule.json'), '{"dates": [], "content": []}\n')
  git(primary, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-am', 'chapters')
  git(primary, 'checkout', '-q', '-b', 'tlda/qtm285-book')
  const elsewhere = join(root, 'course-main')
  git(primary, 'worktree', 'add', '-q', elsewhere, 'main')
  for (const [name, from] of [['chapter-from-primary', primary], ['chapter-from-main', elsewhere]]) {
    const item = scaffoldCourseItem({ courseDir: from, kind: 'chapter', name, scheduling: 'unscheduled' })
    assert.equal(item.worktree, join(primary, '_projects', name), `run from ${from}`)
    assert.equal(courseItemLinkRefusal({ project: name, sourceDir: item.worktree }), null)
  }
})

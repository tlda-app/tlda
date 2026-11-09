import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { boundCourseSources, courseMainWorktree, deriveCourseBookSpec, liveCourseSources } from './course-book-spec.mjs'

test('course preparation reads each source from its own binding rather than a neighbouring copy', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-bound-readiness-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const index = join(root, 'index')
  const member = join(root, 'member')
  mkdirSync(join(index, 'chapters'), { recursive: true })
  mkdirSync(join(member, 'chapters'), { recursive: true })
  writeFileSync(join(index, 'index.qmd'), '# Schedule\n')
  writeFileSync(join(index, 'chapters', 'one.qmd'), '---\nready: false\n---\nStale copy\n')
  const current = '---\nready: true\n---\nCurrent member\n'
  writeFileSync(join(member, 'chapters', 'one.qmd'), current)
  const sources = boundCourseSources({
    index: { sourceDir: index, documentRoots: ['index.qmd'] },
    one: { sourceDir: member, documentRoots: [{ path: 'chapters/one.qmd' }] },
    wrong: { sourceDir: index, documentRoots: ['chapters/two.qmd'] },
    missing: { sourceDir: member, documentRoots: ['chapters/missing.qmd'] },
  })
  assert.equal(sources['chapters/one.qmd'], current)
  assert.equal(sources['chapters/missing.qmd'], null)
  assert.equal('chapters/two.qmd' in sources, false)
})

test('no bindings supplies no sources and a root cannot escape its binding', () => {
  assert.deepEqual(boundCourseSources({}), {})
  assert.throws(() => boundCourseSources({ one: { sourceDir: '/unused', documentRoots: ['../one.qmd'] } }), /invalid bound course source/)
})

test('bound selection cannot silently fall back to local declarations without its generator', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-bound-selection-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  await assert.rejects(async () => {
    await deriveCourseBookSpec(root, { sourceBindings: {} })
  }, /requires bin\/generate-index\.py/)
})

test('each member reads its live source: bound checkout, else its item branch checkout, else course main', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-live-sources-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const main = join(root, 'main')
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid' } })
  mkdirSync(join(main, 'chapters'), { recursive: true })
  for (const name of ['bound', 'branched', 'completed', 'unbound', 'unreachable']) {
    writeFileSync(join(main, 'chapters', `${name}.qmd`), `main ${name}\n`)
  }
  git(root, 'init', '-q', '-b', 'main', main)
  git(main, 'add', '.')
  git(main, 'commit', '-q', '-m', 'course main')
  // An active item: its own branch checkout, with an edit main does not have.
  const branched = join(root, 'branched')
  git(main, 'worktree', 'add', '-q', '-b', 'tlda/branched', branched)
  writeFileSync(join(branched, 'chapters', 'branched.qmd'), 'branch branched\n')
  // A bound item is authoritative even where its checkout lacks a root.
  const bound = join(root, 'bound')
  mkdirSync(join(bound, 'chapters'), { recursive: true })
  writeFileSync(join(bound, 'chapters', 'bound.qmd'), 'bound checkout\n')
  const bindings = {
    bound: { sourceDir: bound, documentRoots: ['chapters/bound.qmd'] },
    unreachable: { sourceDir: join(root, 'gone'), documentRoots: ['chapters/unreachable.qmd'] },
  }
  assert.equal(courseMainWorktree(branched), main)
  const { files, paths, owners } = liveCourseSources(bindings, main)
  assert.equal(files['chapters/bound.qmd'], 'bound checkout\n')
  assert.equal(paths['chapters/bound.qmd'], join(bound, 'chapters', 'bound.qmd'))
  assert.equal(files['chapters/branched.qmd'], 'branch branched\n')
  assert.equal(paths['chapters/branched.qmd'], join(branched, 'chapters', 'branched.qmd'))
  // Completing an item merges its branch into main and removes its checkout
  // and binding; an unbound item that was never completed has only main too.
  assert.equal(files['chapters/completed.qmd'], 'main completed\n')
  assert.equal(paths['chapters/completed.qmd'], join(main, 'chapters', 'completed.qmd'))
  assert.equal(owners['chapters/completed.qmd'], 'completed')
  assert.equal(files['chapters/unbound.qmd'], 'main unbound\n')
  assert.equal(files['chapters/unreachable.qmd'], null)
  assert.equal(owners['chapters/unreachable.qmd'], 'unreachable')
})

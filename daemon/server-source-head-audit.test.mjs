/**
 * **Relinking continues the server's accepted source head in either relation.**
 *
 * A checkout can descend from the accepted head, which is the existing pass.
 * A course item's server instead records acceptance as a project-revision
 * commit whose parents are the previous accepted head and the branch head it
 * was formed from, so the accepted head contains HEAD. That continues the
 * project only when HEAD still carries every accepted entry; an accepted
 * browser edit HEAD never received refuses. These run the audit the link RPC
 * calls, against real repositories and the real shadow mirror.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createShadowMirror } from './shadow-mirror.mjs'
import { auditServerSourceHead } from './completed-book-item.mjs'

const git = (cwd, args, input) => execFileSync('git', args, { cwd, encoding: 'utf8', ...(input === undefined ? {} : { input }) }).trim()
const mirror = createShadowMirror({ getSourceDir: () => null, log: { info() {}, warn() {}, error() {} } })

function item(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-source-head-audit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  git(dir, ['init', '-q', '-b', 'tlda/chapter', '.'])
  git(dir, ['config', 'user.email', 'test@example.test'])
  git(dir, ['config', 'user.name', 'test'])
  writeFileSync(join(dir, 'chapter.qmd'), '# Chapter\n')
  writeFileSync(join(dir, 'data.csv'), 'x\n1\n')
  writeFileSync(join(dir, 'course-wide.qmd'), '# Not a member\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'course'])
  const previousHead = git(dir, ['rev-parse', 'HEAD'])
  writeFileSync(join(dir, 'chapter.qmd'), '# Chapter, finished\n')
  git(dir, ['commit', '-qam', 'tlda settled edit cluster'])
  const head = git(dir, ['rev-parse', 'HEAD'])
  // The member tree the server keeps: only the project's files.
  const blob = git(dir, ['rev-parse', `${head}:chapter.qmd`])
  const data = git(dir, ['rev-parse', `${head}:data.csv`])
  const member = (mode, object = blob, withData = true) => git(dir, ['mktree'],
    `${mode} blob ${object}\tchapter.qmd\n${withData ? `100644 blob ${data}\tdata.csv\n` : ''}`)
  const previous = git(dir, ['commit-tree', member('100644', git(dir, ['rev-parse', `${previousHead}:chapter.qmd`])), '-m', 'tlda project revision'])
  const formed = git(dir, ['commit-tree', member('100644'), '-p', previous, '-p', head, '-m', 'tlda project revision'])
  const edited = git(dir, ['hash-object', '-w', '--stdin'], '# Chapter, edited in the browser\n')
  // Formed from HEAD (so the parent rule passes) but carrying content HEAD lacks.
  const browserEdit = git(dir, ['commit-tree', member('100644', edited), '-p', previous, '-p', head, '-m', 'tlda project revision'])
  const modeChange = git(dir, ['commit-tree', member('100755'), '-p', previous, '-p', head, '-m', 'tlda project revision'])
  // A later accepted revision that deletes a project file HEAD still carries;
  // every surviving entry still matches HEAD.
  const deletion = git(dir, ['commit-tree', member('100644', blob, false), '-p', formed, '-m', 'tlda project revision'])
  // As in a real checkout, server revisions are reachable from the fetched refs.
  for (const [name, commit] of Object.entries({ previous, formed, browserEdit, modeChange, deletion })) git(dir, ['update-ref', `refs/tlda/fetched/${name}`, commit])
  return { dir, head, previous, formed, browserEdit, modeChange, deletion }
}
const audit = (i, serverHead, linkHead = i.head) =>
  auditServerSourceHead({ project: 'chapter', sourceDir: i.dir, serverHead, linkHead, mirror })

test('a link head descending from the accepted head keeps the existing pass', async t => {
  const i = item(t)
  const later = git(i.dir, ['rev-parse', 'HEAD~1'])
  assert.equal(await audit(i, later), 'descends')
})

test('an accepted project revision formed from HEAD passes when HEAD carries its files', async t => {
  const i = item(t)
  assert.equal(await audit(i, i.formed), 'formed-from')
})

test('an accepted browser edit HEAD never received refuses the link', async t => {
  const i = item(t)
  await assert.rejects(audit(i, i.browserEdit), /accepted source head .* has 1 file\(s\) that HEAD \(.*\) does not carry: chapter\.qmd/)
})

test('an accepted entry with a different mode refuses the link', async t => {
  const i = item(t)
  await assert.rejects(audit(i, i.modeChange), /has 1 file\(s\) that HEAD \(.*\) does not carry: chapter\.qmd/)
})

test('a later accepted deletion HEAD would undo refuses the link', async t => {
  const i = item(t)
  await assert.rejects(audit(i, i.deletion), /accepted source head .* was not formed from HEAD/)
})

test('an accepted head unrelated to HEAD in both directions refuses the link', async t => {
  const i = item(t)
  await assert.rejects(audit(i, i.previous), /is present in .* but is not an ancestor of HEAD \(.*\), and HEAD is not in its history either/)
})

test('an accepted head this checkout does not hold refuses the link', async t => {
  const i = item(t)
  await assert.rejects(audit(i, 'a'.repeat(40)), /accepted source head a{40} is not in /)
})

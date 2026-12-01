import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
async function git(cwd, args) { return (await execFile('git', args, { cwd, encoding: 'utf8', timeout: 30000 })).stdout }

// The stat fields `git ls-files --debug` prints for one index entry. A bare
// `read-tree` writes zeros, which makes Git re-hash that file's content the
// next time anything compares the index with the working tree.
async function statOf(checkout, file) {
  const debug = await git(checkout, ['ls-files', '--debug', '--', file])
  return { mtime: debug.match(/mtime: (\S+)/)[1], size: Number(debug.match(/size: (\d+)/)[1]) }
}

// A settle publishes the settled tree into the person's index. Built from
// nothing, that index carried no stat data, so the next settle's conflict check
// (`git diff`) or `git add -u`, and the person's own `git status`, re-hashed
// every tracked file: 2-3.5 s of every save on a 477 MB course checkout.
test('a settle keeps the stat data of the index entries its edit did not change', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-settle-index-stat-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  writeFileSync(join(checkout, 'main.tex'), '\\input{chapter}\n')
  writeFileSync(join(checkout, 'chapter.tex'), 'one\n')
  writeFileSync(join(checkout, 'notes.txt'), 'tracked, not project source\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base'])

  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a',
    documentRoots: ['main.tex'], onSubmitted: () => {}, log: { info() {}, warn() {} },
  })
  await sync.standOnWorkBranch()
  await git(checkout, ['status', '--porcelain'])
  const before = await statOf(checkout, 'notes.txt')
  assert.notEqual(before.size, 0, 'the fixture index starts with stat data')

  writeFileSync(join(checkout, 'chapter.tex'), 'two\n')
  const proposal = await sync.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(proposal.status, 'SubmittedToBuildQueue')

  assert.deepEqual(await statOf(checkout, 'notes.txt'), before, 'an entry the edit left alone keeps its stat data')
  // The index still holds exactly the settled tree, and the checkout is clean.
  const index = (await git(checkout, ['ls-files', '--format=%(objectmode) %(objectname) %(path)'])).trim().split('\n')
  const tree = (await git(checkout, ['ls-tree', '-r', '--format=%(objectmode) %(objectname) %(path)', 'HEAD'])).trim().split('\n')
  assert.deepEqual(index, tree)
  assert.equal(await git(checkout, ['status', '--porcelain']), '')
})

// Git trusts an entry's stat data only when the entry is older than the index
// file holding it. The settle stages into a copy of the person's index; a copy
// stamped with the current time made a same-size edit, written in the second
// its old content was recorded, look unchanged, and the settle committed
// without it while the checkout went on reporting it modified.
test('a same-size edit in the second its file was last recorded is committed', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-settle-racy-edit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  await git(checkout, ['remote', 'add', 'tlda', remote])
  writeFileSync(join(checkout, 'main.tex'), '\\input{chapter}\n')
  writeFileSync(join(checkout, 'chapter.tex'), 'zero\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base'])
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a',
    documentRoots: ['main.tex'], onSubmitted: () => {}, log: { info() {}, warn() {} },
  })
  await sync.standOnWorkBranch()
  writeFileSync(join(checkout, 'chapter.tex'), 'one\n')
  assert.equal((await sync.editClusterSettled({ explicitOperation: 'edit' })).status, 'SubmittedToBuildQueue')

  // Write `one`, record it, and make the same-size edit inside one wall-clock
  // second, then let the settle run in a later second.
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  await sleep(1000 - (Date.now() % 1000) + 20)
  writeFileSync(join(checkout, 'chapter.tex'), 'one\n')
  await git(checkout, ['status', '--porcelain'])
  writeFileSync(join(checkout, 'chapter.tex'), 'two\n')
  const second = Math.floor(Date.now() / 1000)
  await sleep(1000 - (Date.now() % 1000) + 20)
  assert.ok(Math.floor(Date.now() / 1000) > second)

  const proposal = await sync.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(proposal.status, 'SubmittedToBuildQueue')
  assert.equal(await git(checkout, ['show', 'HEAD:chapter.tex']), 'two\n', 'the settle committed the edit')
  assert.equal(await git(checkout, ['status', '--porcelain']), '')
})

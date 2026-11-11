/**
 * Whether a checkout has anything for its startup settle to find, read from
 * git: it stands on its work branch, carries no tracked edit and no untracked
 * file a document root names, and its HEAD is the tree its last proposal was
 * built from.
 *
 * Each start of the testing daemon settled every bound project, about 60, and
 * 48 of the 62 at 08:53 UTC on 2026-11-11 found nothing (`equal-tree`), one of
 * them after 74 s of git work.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const REMOTE = 'https://server.example.test/git/paper'

test('a settled checkout has nothing to settle until it changes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-unchanged-checkout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const git = args => execFile('git', args, { cwd: checkout, encoding: 'utf8' })
  await execFile('git', ['init', '-b', 'main', checkout])
  await git(['config', 'user.name', 'author'])
  await git(['config', 'user.email', 'author@example.test'])
  writeFileSync(join(checkout, 'paper.md'), '# Paper\n')
  await git(['add', '-A'])
  await git(['commit', '-m', 'base'])
  const runGit = async (args, options = {}) => {
    if (args.includes('push')) return { stdout: `To ${REMOTE}\n*\tHEAD:refs/tlda/proposals/x\t[new reference]\nDone\n`, stderr: '' }
    if (args.includes('fetch') || args.includes('ls-remote')) return { stdout: '', stderr: '' }
    return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
  }
  const sync = createGitProjectSync({ sourceDir: checkout, project: 'paper', daemonId: 'daemon', bindingId: 'paper', remote: REMOTE, documentRoots: ['paper.md'], runGit, log: { info() {}, warn() {} } })
  await sync.standOnWorkBranch()
  assert.equal(await sync.settledAtLastProposal(), false, 'never proposed: settle')

  writeFileSync(join(checkout, 'paper.md'), '# Paper\n\nA sentence.\n')
  assert.equal((await sync.editClusterSettled({ explicitOperation: 'edit' })).ok, true)
  await sync.watchedMembers()
  assert.equal(await sync.settledAtLastProposal(), true, 'settled and untouched: nothing to find')

  writeFileSync(join(checkout, 'paper.md'), '# Paper\n\nAn edit made while the daemon was down.\n')
  assert.equal(await sync.settledAtLastProposal(), false, 'a tracked edit')
  await git(['commit', '-qam', 'committed by hand'])
  assert.equal(await sync.settledAtLastProposal(), false, 'a commit of their own moves HEAD off the proposal')
  await sync.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(await sync.settledAtLastProposal(), true)

  writeFileSync(join(checkout, 'paper.md'), '# Paper\n\n{{< include notes.md >}}\n')
  await sync.editClusterSettled({ explicitOperation: 'edit' })
  await sync.watchedMembers()
  assert.equal(await sync.settledAtLastProposal(), true)
  writeFileSync(join(checkout, 'notes.md'), 'Notes the root names, not yet tracked.\n')
  await sync.watchedMembers()
  assert.equal(await sync.settledAtLastProposal(), false, 'an untracked file a root names')
  writeFileSync(join(checkout, 'scratch.txt'), 'nothing names this\n')
  await sync.editClusterSettled({ explicitOperation: 'edit' })
  await sync.watchedMembers()
  assert.equal(await sync.settledAtLastProposal(), true, 'an untracked file nothing names is not an edit')

  await git(['checkout', '-qb', 'elsewhere'])
  assert.equal(await sync.settledAtLastProposal(), false, 'off the work branch: the settle reports that')
})

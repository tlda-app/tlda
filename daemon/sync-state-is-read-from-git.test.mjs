/**
 * What the server asks a daemon to say whether a checkout holds content its
 * project lacks, read from git each time rather than recorded: the branch the
 * checkout stands on, whether anything in it is unproposed, and its last
 * proposal, which the server checks against its own accepted head.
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

test('sync state follows the checkout: unproposed edits, the last proposal, and the branch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-sync-state-'))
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

  writeFileSync(join(checkout, 'paper.md'), '# Paper\n\nA sentence.\n')
  assert.deepEqual(await sync.syncState(), { onWorkBranch: true, unproposed: true, lastProposal: null })

  const saved = await sync.editClusterSettled({ explicitOperation: 'edit' })
  await sync.watchedMembers()
  assert.deepEqual(await sync.syncState(), { onWorkBranch: true, unproposed: false, lastProposal: saved.revision })

  writeFileSync(join(checkout, 'paper.md'), '# Paper\n\nAn edit nothing has proposed.\n')
  assert.equal((await sync.syncState()).unproposed, true)

  await git(['checkout', '-qb', 'elsewhere'])
  const off = await sync.syncState()
  assert.equal(off.onWorkBranch, false)
  assert.equal(off.head, 'refs/heads/elsewhere')
  assert.match(off.reason, /not syncing because this checkout is on refs\/heads\/elsewhere/)
  assert.equal(off.lastProposal, saved.revision)
})

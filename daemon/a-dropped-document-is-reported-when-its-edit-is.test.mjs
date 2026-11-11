/**
 * A file no document root reaches is reported when an edit touches it, and
 * not again until one does.
 *
 * "Already reported" used to be a signature held in the daemon's memory, so
 * every restart reported every project's dropped files again; after the
 * 2026-11-11 07:53 deploy about 20 projects announced their scratch notes at
 * once. It is now derived from the checkout's history: a drop is news when the
 * settle that left it out also changed it.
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

test('a dropped document is reported by the settle whose edit touched it, and not by a later settle or a restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-dropped-edit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const git = args => execFile('git', args, { cwd: checkout, encoding: 'utf8' })
  await execFile('git', ['init', '-b', 'main', checkout])
  await git(['config', 'user.name', 'author'])
  await git(['config', 'user.email', 'author@example.test'])
  writeFileSync(join(checkout, 'paper.md'), '# Paper\n')
  writeFileSync(join(checkout, 'notes.md'), '# Notes no root reaches\n')
  await git(['add', '-A'])
  await git(['commit', '-m', 'base'])
  const runGit = async (args, options = {}) => {
    if (args.includes('push')) return { stdout: `To ${REMOTE}\n*\tHEAD:refs/tlda/proposals/x\t[new reference]\nDone\n`, stderr: '' }
    if (args.includes('fetch') || args.includes('ls-remote')) return { stdout: '', stderr: '' }
    return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
  }
  const options = { sourceDir: checkout, project: 'paper', daemonId: 'daemon', bindingId: 'paper', remote: REMOTE, documentRoots: ['paper.md'], runGit, log: { info() {}, warn() {} } }
  const sync = createGitProjectSync(options)
  await sync.standOnWorkBranch()

  // The first proposal has said nothing yet, so it says what it leaves out.
  writeFileSync(join(checkout, 'paper.md'), '# Paper\n\nA first edit.\n')
  assert.deepEqual((await sync.editClusterSettled({ explicitOperation: 'edit' })).dropped, ['notes.md'])

  writeFileSync(join(checkout, 'paper.md'), '# Paper\n\nAn edit to the root only.\n')
  assert.deepEqual((await sync.editClusterSettled({ explicitOperation: 'edit' })).dropped, [], 'notes.md was not touched')

  writeFileSync(join(checkout, 'notes.md'), '# Notes no root reaches\n\nEdited.\n')
  assert.deepEqual((await sync.editClusterSettled({ explicitOperation: 'edit' })).dropped, ['notes.md'], 'this edit touched it')

  // The daemon restarts: a new process, nothing in memory, no edit.
  const restarted = createGitProjectSync(options)
  assert.deepEqual((await restarted.editClusterSettled({ explicitOperation: 'edit' })).dropped ?? [], [])
})

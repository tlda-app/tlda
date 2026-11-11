/**
 * A save the server accepted is not proposed again when the daemon restarts.
 *
 * The daemon compared its retained proposal with the last head it had heard
 * of, so a save accepted after that read as outstanding: every restart
 * proposed it again, and each re-proposal of the accepted head queued a
 * rebuild of an idle project (card-wrap-owner, 2026-11-11: about 13 per
 * testing deploy). Recovery now asks for the head before comparing.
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

test('the accepted head is not proposed again by recovery or by the startup settle', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-accepted-restart-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const git = args => execFile('git', args, { cwd: checkout, encoding: 'utf8' })
  await execFile('git', ['init', '-b', 'main', checkout])
  await git(['config', 'user.name', 'author'])
  await git(['config', 'user.email', 'author@example.test'])
  writeFileSync(join(checkout, 'paper.md'), '# Paper\n')
  await git(['add', '-A'])
  await git(['commit', '-m', 'base'])

  // The server's accepted head; null until it accepts something.
  let serverHead = null
  const pushes = []
  const runGit = async (args, options = {}) => {
    if (args.includes('push')) {
      pushes.push(args)
      return { stdout: `To ${REMOTE}\n*\tHEAD:refs/tlda/proposals/x\t[new reference]\nDone\n`, stderr: '' }
    }
    if (args.includes('fetch')) {
      const [source, destination] = args.at(-1).replace(/^\+/, '').split(':')
      if (!serverHead) throw Object.assign(new Error(`fatal: couldn't find remote ref ${source}`), { code: 128, stderr: `fatal: couldn't find remote ref ${source}` })
      await git(['update-ref', destination, serverHead])
      return { stdout: '', stderr: '' }
    }
    if (args.includes('ls-remote')) return { stdout: '', stderr: '' }
    return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
  }
  const options = { sourceDir: checkout, project: 'paper', daemonId: 'daemon', bindingId: 'paper', remote: REMOTE, documentRoots: ['paper.md'], runGit, log: { info() {}, warn() {} } }

  const before = createGitProjectSync(options)
  await before.standOnWorkBranch()
  writeFileSync(join(checkout, 'paper.md'), '# Paper\n\nA saved sentence.\n')
  const saved = await before.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(saved.ok, true)
  assert.equal(pushes.length, 1)

  // The server accepts it after this daemon last read the head, then the
  // daemon restarts: a new process, with only what the checkout records.
  serverHead = saved.revision
  const after = createGitProjectSync(options)
  const recovered = await after.recover({ explicitOperation: 'edit' })
  assert.equal(recovered.status, 'current')
  await after.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(pushes.length, 1, 'neither recovery nor the startup settle proposes the accepted head again')
})

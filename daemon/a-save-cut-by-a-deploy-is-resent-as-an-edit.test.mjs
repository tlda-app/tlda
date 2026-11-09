/**
 * A save whose proposal push lands while a deploy has the server stopped is
 * sent again after the restart as the edit it was.
 *
 * Measured on testing 2026-11-09: a settle committed three seconds after the
 * cutover stopped the server, its push got a 502, and the daemon's startup
 * recovery re-sent it with no operation. The server refuses that by design
 * (requireSourceOperation), so the author's save stayed unpublished.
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

function sourceOperationOf(options) {
  const env = options?.env || {}
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT || 0); i++) {
    const match = /^X-Tlda-Source-Operation: (.*)$/.exec(env[`GIT_CONFIG_VALUE_${i}`] || '')
    if (match) return match[1]
  }
  return null
}

test('a proposal refused with 502 during a restart is re-sent with edit and accepted', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-resend-edit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const git = args => execFile('git', args, { cwd: checkout, encoding: 'utf8' })
  await execFile('git', ['init', '-b', 'main', checkout])
  await git(['config', 'user.name', 'author'])
  await git(['config', 'user.email', 'author@example.test'])
  writeFileSync(join(checkout, 'paper.md'), '# Paper\n')
  await git(['add', '-A'])
  await git(['commit', '-m', 'base'])

  let serverUp = true
  const pushes = []
  const runGit = async (args, options = {}) => {
    if (args.includes('push')) {
      pushes.push({ operation: sourceOperationOf(options), serverUp })
      if (!serverUp) {
        throw Object.assign(new Error(`fatal: unable to access '${REMOTE}/': The requested URL returned error: 502`), { code: 128, stderr: 'The requested URL returned error: 502' })
      }
      return { stdout: `To ${REMOTE}\n*\tHEAD:refs/tlda/proposals/x\t[new reference]\nDone\n`, stderr: '' }
    }
    if (args.includes('fetch') || args.includes('ls-remote')) return { stdout: '', stderr: '' }
    return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
  }
  const options = { sourceDir: checkout, project: 'paper', daemonId: 'daemon', bindingId: 'paper', remote: REMOTE, documentRoots: ['paper.md'], runGit, log: { info() {}, warn() {} } }

  const before = createGitProjectSync(options)
  await before.standOnWorkBranch()
  writeFileSync(join(checkout, 'paper.md'), '# Paper\n\nA sentence saved during the deploy.\n')
  serverUp = false
  const cut = await before.editClusterSettled({ explicitOperation: 'edit' }).catch(error => ({ ok: false, error }))
  assert.equal(cut.ok, false, 'the push during the stop fails')
  assert.deepEqual(pushes.map(push => push.operation), ['edit'])

  // The daemon restarts: a new process, with only what the checkout records.
  serverUp = true
  const after = createGitProjectSync(options)
  const recovered = await after.recover({ explicitOperation: 'unknown' })

  assert.equal(pushes.length, 2, 'recovery sends the unpublished save again')
  assert.equal(pushes[1].operation, 'edit', 'as the edit it was, not as an unknown operation')
  assert.equal(recovered.ok, true)
})

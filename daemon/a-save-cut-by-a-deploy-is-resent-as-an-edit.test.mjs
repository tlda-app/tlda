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

// What git says when the server has no shared head yet, as on a new project.
function noSharedHead(args) {
  const source = args.at(-1).replace(/^\+/, '').split(':')[0]
  return Object.assign(new Error(`fatal: couldn't find remote ref ${source}`), { code: 128, stderr: `fatal: couldn't find remote ref ${source}` })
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
    if (args.includes('fetch')) throw noSharedHead(args)
    if (args.includes('ls-remote')) return { stdout: '', stderr: '' }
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

test('a settle that reuses a stranded explicit proposal sends it as the operation it records, not as an edit', async t => {
  // A settle sends what it finds as an edit, but when the checkout is
  // unchanged since a refused rebuild, the settle reuses that rebuild's
  // revision. Sending it as an edit would carry an explicit operation past the
  // teaching guard (docs/live-deploy.md: never relabel an old explicit
  // operation as an edit).
  const root = mkdtempSync(join(tmpdir(), 'tlda-recorded-op-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const git = args => execFile('git', args, { cwd: checkout, encoding: 'utf8' })
  await execFile('git', ['init', '-b', 'main', checkout])
  await git(['config', 'user.name', 'author'])
  await git(['config', 'user.email', 'author@example.test'])
  writeFileSync(join(checkout, 'paper.md'), '# Paper\n')
  await git(['add', '-A'])
  await git(['commit', '-m', 'base'])
  let refuse = true
  const pushes = []
  const runGit = async (args, options = {}) => {
    if (args.includes('push')) {
      pushes.push(sourceOperationOf(options))
      if (refuse) throw Object.assign(new Error('fatal: teaching window'), { code: 128, stderr: 'teaching window' })
      return { stdout: `To ${REMOTE}\n*\tHEAD:refs/tlda/proposals/x\t[new reference]\nDone\n`, stderr: '' }
    }
    if (args.includes('fetch')) throw noSharedHead(args)
    if (args.includes('ls-remote')) return { stdout: '', stderr: '' }
    return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
  }
  const sync = createGitProjectSync({ sourceDir: checkout, project: 'paper', daemonId: 'daemon', bindingId: 'paper', remote: REMOTE, documentRoots: ['paper.md'], runGit, log: { info() {}, warn() {} } })
  await sync.standOnWorkBranch()
  writeFileSync(join(checkout, 'paper.md'), '# Paper\n\nRebuilt.\n')
  await sync.editClusterSettled({ explicitOperation: 'rebuild' }).catch(() => null)
  refuse = false
  await sync.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(pushes[0], 'rebuild')
  assert.equal(pushes.at(-1), 'rebuild', `pushes were ${JSON.stringify(pushes)}`)
})

test('recovery leaves a stranded commit that records no operation to the settle, instead of a re-send the server must refuse', async t => {
  // student-bootstrap-hw-2026-10-02, 2026-11-11: after every restart its
  // re-send was refused ("missing or unknown operation metadata") and the
  // startup settle then sent the same content as an edit. The refusal was
  // certain in advance, so the re-send is not made.
  const root = mkdtempSync(join(tmpdir(), 'tlda-recover-skip-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const git = args => execFile('git', args, { cwd: checkout, encoding: 'utf8' })
  await execFile('git', ['init', '-b', 'main', checkout])
  await git(['config', 'user.name', 'author'])
  await git(['config', 'user.email', 'author@example.test'])
  writeFileSync(join(checkout, 'paper.md'), '# Paper\n')
  await git(['add', '-A'])
  await git(['commit', '-m', 'base'])
  let refuse = true
  const pushes = []
  const runGit = async (args, options = {}) => {
    if (args.includes('push')) {
      pushes.push(sourceOperationOf(options))
      if (refuse) throw Object.assign(new Error('fatal: missing or unknown operation metadata'), { code: 128, stderr: 'refused' })
      return { stdout: `To ${REMOTE}\n*\tHEAD:refs/tlda/proposals/x\t[new reference]\nDone\n`, stderr: '' }
    }
    if (args.includes('fetch')) throw noSharedHead(args)
    if (args.includes('ls-remote')) return { stdout: '', stderr: '' }
    return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
  }
  const options = { sourceDir: checkout, project: 'paper', daemonId: 'daemon', bindingId: 'paper', remote: REMOTE, documentRoots: ['paper.md'], runGit, log: { info() {}, warn() {} } }
  const before = createGitProjectSync(options)
  await before.standOnWorkBranch()
  writeFileSync(join(checkout, 'paper.md'), '# Paper\n\nSaved by an older sender.\n')
  await before.editClusterSettled({ explicitOperation: 'unknown' }).catch(() => null)
  assert.deepEqual(pushes, ['unknown'])
  refuse = false
  const after = createGitProjectSync(options)
  const recovered = await after.recover({ explicitOperation: 'unknown' })
  assert.deepEqual(pushes, ['unknown'], 'no re-send the server must refuse')
  assert.equal(recovered.ok, true)
  assert.equal(recovered.status, 'unclassified')
  // The settle that follows sends the content as the edit it is.
  await after.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(pushes.at(-1), 'edit')
})

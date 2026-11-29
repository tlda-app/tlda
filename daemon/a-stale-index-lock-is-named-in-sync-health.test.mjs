// A Git index lock left by a git that stopped blocks every settle of a
// checkout, and the person was told only that the checkout "holds changes no
// save has sent". Measured 2026-11-29: snmm-zach-review's `.git/index.lock`, 0
// bytes, dated Nov 10 23:22 and held by no process, had refused every settle
// as `checkout-index-locked` for 19 days; the daemon log said so, and its
// `/sync/health` said `unproposed` with no cause.
//
// The project's sync health now names the lock, with what was checked and
// when. The removal command is offered only when the holder check ran and found
// nobody, and it is conditional on no git running there.
//
// A real checkout, the real syncState and projectSyncHealth, and real lsof.
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, openSync, closeSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { createGitProjectSync } from './git-project-sync.mjs'
import { projectSyncHealth } from '../server/lib/source-sync-state.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })

async function checkoutWithAnUnsentEdit(t, { execFileImpl } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-index-lock-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'paper.md'), '# paper\n')
  await git(checkout, ['add', '-A'])
  await git(checkout, ['commit', '-qm', 'base'])
  await git(checkout, ['checkout', '-q', '-b', 'tlda/paper'])
  writeFileSync(join(checkout, 'paper.md'), '# paper\n\nan edit no save has sent\n')
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'paper',
    documentRoots: ['paper.md'], log: { info() {}, warn() {}, error() {} },
    ...(execFileImpl ? { execFileImpl } : {}),
  })
  const health = async () => projectSyncHealth('paper', {
    bindings: [{ daemonKey: 'mini:testing' }],
    connected: () => true,
    askDaemon: async () => ({ state: 'read', ...(await sync.syncState()) }),
    reached: async () => true,
  })
  return { checkout, lock: join(checkout, '.git', 'index.lock'), health }
}

test('a stale index lock no process holds is named, with the conditional command', async t => {
  const { checkout, lock, health } = await checkoutWithAnUnsentEdit(t)
  writeFileSync(lock, '')
  const said = await health()
  assert.equal(said.ok, false)
  assert.equal(said.sync, 'unproposed')
  assert.match(said.error, new RegExp(`^paper: your save was not published: Git's index lock ${lock.replace(/[.]/g, '\\.')} has existed since \\d{4}-\\d\\d-\\d\\dT[^ ]+Z \\(0 min\\)`))
  assert.match(said.error, /At \d{4}-\d\d-\d\dT[^ ]+Z no process held it open/)
  assert.ok(said.error.endsWith(`If no git is running in ${checkout}: rm ${lock}`), said.error)
})

test('a lock a process holds open names the holder and offers no removal', async t => {
  const { lock, health } = await checkoutWithAnUnsentEdit(t)
  writeFileSync(lock, '')
  const fd = openSync(lock, 'r')
  t.after(() => closeSync(fd))
  const said = await health()
  assert.match(said.error, new RegExp(`held open by [^ ]+ \\(pid ${process.pid}\\)`), said.error)
  assert.doesNotMatch(said.error, /\brm\b/)
})

test('when the holder check cannot run, it says so and offers no removal', async t => {
  const execFileImpl = (command, args, options) => (command === 'lsof'
    ? Promise.reject(Object.assign(new Error('spawn lsof ENOENT'), { code: 'ENOENT' }))
    : execFile(command, args, options))
  const { lock, health } = await checkoutWithAnUnsentEdit(t, { execFileImpl })
  writeFileSync(lock, '')
  const said = await health()
  assert.match(said.error, /Whether a process holds it could not be checked at [^ ]+: spawn lsof ENOENT$/)
  assert.doesNotMatch(said.error, /\brm\b|no process held/)
})

test('CONTROL: with no lock, the unsent edit gets the general answer', async t => {
  const { health } = await checkoutWithAnUnsentEdit(t)
  const said = await health()
  assert.deepEqual([said.ok, said.sync], [false, 'unproposed'])
  assert.match(said.error, /holds changes no save has sent$/)
})

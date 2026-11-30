// `tlda project reline`: the work branch moves onto a commit built on the
// collaborator's history (Idio and Survival, 2026-11-30: a rebuild on Overleaf's
// latest, kept changes on top), the working tree follows, and the move is
// settled at once. The server admits a proposal only when its accepted head is
// an ancestor (git-proposals' WrongHead rule); a revision's first parent is the
// previous revision, so the relined one is admitted without any new authority,
// and the old branch line stays in the history it was published in.
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const git = async (cwd, args) => (await execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })).stdout.trim()
const quiet = { info() {}, warn() {}, error() {} }
const isAncestor = async (cwd, older, newer) => { try { await git(cwd, ['merge-base', '--is-ancestor', older, newer]); return true } catch { return false } }

async function identity(dir) {
  await git(dir, ['config', 'user.name', 'fixture'])
  await git(dir, ['config', 'user.email', 'fixture@example.test'])
}

// A project served from its own line, and a collaborator's line it never shared
// a commit with, with a rebuild on top of it: the shape every reline starts from.
async function world(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-reline-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'server.git')
  await git(root, ['init', '-q', '--bare', remote])
  const overleaf = join(root, 'overleaf')
  mkdirSync(overleaf)
  await git(overleaf, ['init', '-q', '-b', 'main', '.'])
  await identity(overleaf)
  writeFileSync(join(overleaf, 'paper.tex'), '\\documentclass{article}\\begin{document}\\input{body}\\end{document}\n')
  writeFileSync(join(overleaf, 'body.tex'), 'The collaborator\'s text.\n')
  await git(overleaf, ['add', '-A'])
  await git(overleaf, ['commit', '-qm', 'Update on Overleaf.'])
  const upstream = await git(overleaf, ['rev-parse', 'HEAD'])
  await git(overleaf, ['checkout', '-q', '-b', 'rebuild'])
  writeFileSync(join(overleaf, 'body.tex'), 'The collaborator\'s text, with our kept change.\n')
  await git(overleaf, ['commit', '-qam', 'Kept change, replayed on the collaborator\'s state'])
  const rebuild = await git(overleaf, ['rev-parse', 'HEAD'])

  const checkout = join(root, 'checkout')
  mkdirSync(checkout)
  await git(checkout, ['init', '-q', '-b', 'main', '.'])
  await identity(checkout)
  writeFileSync(join(checkout, 'paper.tex'), '\\documentclass{article}\\begin{document}\\input{body}\\end{document}\n')
  writeFileSync(join(checkout, 'body.tex'), 'The served text, on a root of its own.\n')
  await git(checkout, ['add', '-A'])
  await git(checkout, ['commit', '-qm', 'served line'])
  await git(checkout, ['checkout', '-q', '-b', 'tlda/paper'])
  await git(checkout, ['fetch', '-q', overleaf, 'main:overleaf-main', 'rebuild:rebuild/on-overleaf'])
  const sync = createGitProjectSync({ sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'paper', remote, documentRoots: ['paper.tex'], log: quiet })
  const served = await sync.submitCurrent()
  assert.equal(served.ok, true, JSON.stringify(served))
  return { checkout, sync, upstream, rebuild, served: served.revision, oldTip: await git(checkout, ['rev-parse', 'tlda/paper']) }
}

test('a dry run says what leaves and what arrives, and moves nothing', async t => {
  const { checkout, sync, rebuild, oldTip } = await world(t)
  const plan = await sync.reline({ onto: 'rebuild/on-overleaf' })
  assert.equal(plan.status, 'dry-run', JSON.stringify(plan))
  assert.deepEqual({ from: plan.from, onto: plan.onto, leaving: plan.leaving, arriving: plan.arriving, pending: plan.pending, collisions: plan.collisions },
    { from: oldTip, onto: rebuild, leaving: 1, arriving: 2, pending: [], collisions: [] })
  assert.equal(await git(checkout, ['rev-parse', 'tlda/paper']), oldTip)
  assert.equal(readFileSync(join(checkout, 'body.tex'), 'utf8'), 'The served text, on a root of its own.\n')
})

test('applied, the branch and the tree are the rebuild, and the settled revision is admissible and carries the collaborator\'s line', async t => {
  const { checkout, sync, upstream, rebuild, served, oldTip } = await world(t)
  const result = await sync.reline({ onto: rebuild, apply: true })
  assert.equal(result.status, 'relined', JSON.stringify(result))
  assert.equal(await git(checkout, ['rev-parse', 'tlda/paper']), rebuild)
  assert.equal(await git(checkout, ['symbolic-ref', 'HEAD']), 'refs/heads/tlda/paper')
  assert.equal(await git(checkout, ['status', '--porcelain', '--untracked-files=no']), '', 'index and working tree are the rebuild\'s')
  assert.equal(readFileSync(join(checkout, 'body.tex'), 'utf8'), 'The collaborator\'s text, with our kept change.\n')
  const revision = result.revision
  assert.ok(revision && revision !== served, JSON.stringify(result))
  // The server's admission rule: the accepted head is an ancestor of the proposal.
  assert.equal(await isAncestor(checkout, served, revision), true, 'the relined revision descends from the one served before')
  assert.equal(await isAncestor(checkout, upstream, revision), true, 'the collaborator\'s commit is in the served history')
  assert.equal(await isAncestor(checkout, oldTip, revision), true, 'the old branch line stays reachable through the history')
  assert.equal(await git(checkout, ['show', `${revision}:body.tex`]), 'The collaborator\'s text, with our kept change.')
  assert.equal(await git(checkout, ['show', `${served}:body.tex`]), 'The served text, on a root of its own.')
  assert.match(await git(checkout, ['log', '-1', '--format=%B', revision]), /^Tlda-Source-Operation: reline$/m)
})

test('a file on disk the rebuild would overwrite refuses by name, and nothing moves', async t => {
  const { checkout, sync, rebuild, oldTip } = await world(t)
  // Untracked here, tracked by the rebuild: the live checkouts' scratch/ case.
  const overleaf = join(checkout, '..', 'overleaf')
  writeFileSync(join(overleaf, 'notes.tex'), 'tracked on the rebuild\n')
  await git(overleaf, ['add', 'notes.tex'])
  await git(overleaf, ['commit', '-qm', 'notes'])
  await git(checkout, ['fetch', '-q', overleaf, '+rebuild:rebuild/on-overleaf'])
  const onto = await git(checkout, ['rev-parse', 'rebuild/on-overleaf'])
  writeFileSync(join(checkout, 'notes.tex'), 'someone\'s untracked notes\n')
  const result = await sync.reline({ onto, apply: true })
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.status, 'untracked-collisions')
  assert.deepEqual(result.collisions, ['notes.tex'])
  assert.match(result.reason, /^paper: 1 file\(s\) on disk that [0-9a-f]{12} tracks would be overwritten \(notes\.tex\); nothing moved$/)
  assert.equal(await git(checkout, ['rev-parse', 'tlda/paper']), oldTip)
  assert.equal(readFileSync(join(checkout, 'notes.tex'), 'utf8'), 'someone\'s untracked notes\n')
  assert.notEqual(onto, rebuild)
})

test('tracked edits no settle has taken refuse by name, and nothing moves', async t => {
  const { checkout, sync, rebuild, oldTip } = await world(t)
  writeFileSync(join(checkout, 'body.tex'), 'An edit typed a moment ago.\n')
  const result = await sync.reline({ onto: rebuild, apply: true })
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.status, 'unsettled-edits')
  assert.deepEqual(result.pending, ['body.tex'])
  assert.equal(await git(checkout, ['rev-parse', 'tlda/paper']), oldTip)
  assert.equal(readFileSync(join(checkout, 'body.tex'), 'utf8'), 'An edit typed a moment ago.\n')
  assert.equal(existsSync(join(checkout, '.git', 'MERGE_HEAD')), false)
})

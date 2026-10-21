/**
 * **A checkout whose history has diverged from the accepted head must get its
 * next save published, not refused forever.**
 *
 * Measured on Skip's deck, 2026-10-20 23:47 → 2026-10-21 02:26: another editor
 * (the in-app source room) had its revisions accepted at 23:44; from then on
 * every one of 96 proposals from his worktree was answered `WrongHead`, and
 * nothing in the daemon merged the accepted inputs into the checkout, so the
 * next save was WrongHead too. Two and a half hours of his edits never built.
 *
 * The shape, with two NATIVE checkouts of one project (the room is not needed
 * to reproduce it): B edits one line and is accepted. A, which never saw B's
 * revision, edits a different line. A's proposal does not descend from the
 * accepted head, so the server (here, the same ancestry rule as a pre-receive
 * hook) refuses it. The repair under test: A's daemon merges the accepted
 * revision's BUILD INPUTS — a full tree — into A's work branch, and the next
 * settle descends from the accepted head and carries both edits.
 *
 * A genuine conflict (both edit the same line) is reported as such, with the
 * file named, and A's checkout is left clean: no merge markers on disk.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })
const BASE = '# paper\n\nalpha\nbravo\ncharlie\ndelta\necho\nfoxtrot\ngolf\nhotel\n'
const quiet = { info() {}, warn() {}, error() {} }

function installAncestryRule(remote) {
  const hook = join(remote, 'hooks', 'pre-receive')
  writeFileSync(hook, `#!/bin/sh
head=$(git rev-parse --verify --quiet refs/tlda/source/paper)
[ -z "$head" ] && exit 0
while read old new ref; do
  case "$ref" in
    refs/tlda/source/*) continue ;;
  esac
  if ! git merge-base --is-ancestor "$head" "$new"; then
    echo "WrongHead $head" >&2
    exit 1
  fi
done
exit 0
`)
  chmodSync(hook, 0o755)
}

async function twoNativeCheckouts(root) {
  const remote = join(root, 'server.git')
  const a = join(root, 'a')
  const b = join(root, 'b')
  await git(root, ['init', '--bare', remote])
  mkdirSync(a, { recursive: true })
  await git(a, ['init', '-b', 'main'])
  await git(a, ['config', 'user.name', 'a'])
  await git(a, ['config', 'user.email', 'a@example.test'])
  await git(a, ['remote', 'add', 'tlda', remote])
  writeFileSync(join(a, 'paper.md'), BASE)
  await git(a, ['add', '-A'])
  await git(a, ['commit', '-qm', 'base'])
  const head = (await git(a, ['rev-parse', 'HEAD'])).stdout.trim()
  await git(a, ['push', '-q', 'tlda', `${head}:refs/tlda/source/paper`, `${head}:refs/heads/main`])
  await git(root, ['clone', '-q', '-b', 'main', remote, b])
  await git(b, ['config', 'user.name', 'b'])
  await git(b, ['config', 'user.email', 'b@example.test'])
  await git(b, ['remote', 'rename', 'origin', 'tlda'])
  for (const dir of [a, b]) {
    await git(dir, ['fetch', '-q', 'tlda', '+refs/tlda/source/paper:refs/tlda/fetched/paper'])
    await git(dir, ['update-ref', 'refs/tlda/project/paper', head])
    await git(dir, ['checkout', '-q', '-B', 'tlda/paper'])
  }
  installAncestryRule(remote)
  return { remote, a, b }
}

const syncFor = (dir, remote, daemonId) => createGitProjectSync({
  sourceDir: dir, project: 'paper', daemonId, bindingId: `paper:${daemonId}`, remote, documentRoots: ['paper.md'], log: quiet,
})

async function acceptNewestProposal(remote, daemonId) {
  const refs = (await git(remote, ['for-each-ref', '--format=%(refname)', `refs/tlda/proposals/${daemonId}`])).stdout.split('\n').filter(Boolean)
  assert.ok(refs.length, `${daemonId} pushed a proposal`)
  const revision = (await git(remote, ['rev-parse', refs[refs.length - 1]])).stdout.trim()
  await git(remote, ['update-ref', 'refs/tlda/source/paper', revision])
  return revision
}

const published = async remote => (await git(remote, ['show', 'refs/tlda/source/paper:paper.md'])).stdout

test('a diverged checkout merges the accepted inputs and its next save carries both edits', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-diverged-')))
  const { remote, a, b } = await twoNativeCheckouts(root)

  // B edits and is accepted. A never fetched this.
  writeFileSync(join(b, 'paper.md'), BASE.replace('bravo', 'bravo-FROM-B'))
  const bPush = await syncFor(b, remote, 'daemon-b').editClusterSettled()
  assert.notEqual(bPush?.ok, false, `B published: ${JSON.stringify(bPush)}`)
  await acceptNewestProposal(remote, 'daemon-b')
  assert.match(await published(remote), /bravo-FROM-B/)

  // A edits a different line and settles: refused, because A's history does
  // not descend from the accepted head. That refusal must leave A's checkout
  // holding the accepted inputs, so the NEXT settle goes through.
  writeFileSync(join(a, 'paper.md'), BASE.replace('hotel', 'hotel-FROM-A'))
  const syncA = syncFor(a, remote, 'daemon-a')
  const first = await syncA.editClusterSettled()
  const onDisk = readFileSync(join(a, 'paper.md'), 'utf8')
  assert.match(onDisk, /bravo-FROM-B/, `after the refusal A's checkout carries B's accepted edit; first result ${JSON.stringify(first)}; disk:\n${onDisk}`)
  assert.match(onDisk, /hotel-FROM-A/, 'and still carries its own edit')
  assert.doesNotMatch(onDisk, /<<<<<<<|>>>>>>>/, 'with no conflict markers')

  const second = first?.ok ? first : await syncA.editClusterSettled()
  assert.notEqual(second?.ok, false, `A's next settle is accepted by the ancestry rule: ${JSON.stringify(second)}`)
  await acceptNewestProposal(remote, 'daemon-a')
  const text = await published(remote)
  assert.match(text, /hotel-FROM-A/, 'A\'s edit is published')
  assert.match(text, /bravo-FROM-B/, `and B's accepted edit survived:\n${text}`)
})

test('a genuine conflict is reported with the file named and the checkout left clean', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-diverged-conflict-')))
  const { remote, a, b } = await twoNativeCheckouts(root)
  writeFileSync(join(b, 'paper.md'), BASE.replace('bravo', 'bravo-FROM-B'))
  assert.notEqual((await syncFor(b, remote, 'daemon-b').editClusterSettled())?.ok, false)
  await acceptNewestProposal(remote, 'daemon-b')

  writeFileSync(join(a, 'paper.md'), BASE.replace('bravo', 'bravo-FROM-A'))
  const result = await syncFor(a, remote, 'daemon-a').editClusterSettled()
  assert.equal(result?.ok, false, `refused: ${JSON.stringify(result)}`)
  assert.ok(Array.isArray(result.conflicted) && result.conflicted.includes('paper.md'), `names the conflicting file: ${JSON.stringify(result)}`)
  assert.match(String(result.reason || ''), /paper\.md/, `the reason names the file: ${JSON.stringify(result)}`)
  const onDisk = readFileSync(join(a, 'paper.md'), 'utf8')
  assert.doesNotMatch(onDisk, /<<<<<<<|>>>>>>>/, 'no conflict markers were left on disk')
  assert.match(onDisk, /bravo-FROM-A/, 'A\'s own edit is untouched')
  assert.equal((await git(a, ['status', '--porcelain'])).stdout.trim(), '', 'the checkout is clean, no merge in progress')
})

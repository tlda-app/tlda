/**
 * **An accepted head the checkout shares no history with must be NAMED, not thrown.**
 *
 * Measured on testing 2026-09-24: the slides project's server head and its
 * work-branch head had no merge base (a relink preserved server history the
 * checkout never descended from), so every auto-settle died the same way —
 * push rejected as WrongHead, `merge-tree --write-tree` refusing `unrelated
 * histories` with exit 128, `combineWithAcceptedHead` throwing, `proposal
 * failed` in the log, nothing submitted, forever.
 *
 * A throw is the wrong shape for a state that persists across settles: the
 * watcher logs it and retries identically. The recovery is an operator act
 * (relink adopting local history), so what the person needs is the NAME of
 * the state — `unrelated-histories` through the ordinary refusal channel,
 * with its all-clear when sync flows again — and never a commit built from
 * a merge that refused to happen.
 *
 * Since 6d9c9d217 a push refused as WrongHead returns WrongHead rather than
 * merging and pushing the combination, and since 9aa094fd8 the merge happens
 * in `headChanged`, which merges the accepted inputs into a checkout that has
 * moved. That is where `combineWithAcceptedHead` runs now, so that is what
 * these drive: a real diverged checkout with real refs, and only `merge-tree`
 * replaced, because the thing under test is the shape of the answer to each
 * merge-tree outcome, not git's exit code (measured separately, in the
 * teaching checkout, as 128 with `refusing to merge unrelated histories`).
 * The real unrelated-histories case, two trees with no common commit, is
 * two-trees-one-project-lose-nothing.test.mjs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })
const BASE = '# paper\n\nalpha\nbravo\ncharlie\n'
const quiet = { info() {}, warn() {}, error() {} }

// A's checkout has moved (its own commit) and B's revision has been accepted,
// so A's next headChanged has to merge. Returns A's sync with merge-tree
// answered by `mergeTree`, every other git call real.
async function divergedCheckout(mergeTree) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-unrelated-named-')))
  const remote = join(root, 'server.git')
  const a = join(root, 'a')
  const b = join(root, 'b')
  await git(root, ['init', '--bare', remote])
  mkdirSync(a)
  await git(a, ['init', '-b', 'main'])
  for (const [key, value] of [['user.name', 'a'], ['user.email', 'a@example.test']]) await git(a, ['config', key, value])
  await git(a, ['remote', 'add', 'tlda', remote])
  writeFileSync(join(a, 'paper.md'), BASE)
  await git(a, ['add', '-A'])
  await git(a, ['commit', '-qm', 'base'])
  const base = (await git(a, ['rev-parse', 'HEAD'])).stdout.trim()
  await git(a, ['push', '-q', 'tlda', `${base}:refs/tlda/source/paper`, `${base}:refs/heads/main`])
  await git(root, ['clone', '-q', '-b', 'main', remote, b])
  for (const [key, value] of [['user.name', 'b'], ['user.email', 'b@example.test']]) await git(b, ['config', key, value])
  await git(b, ['remote', 'rename', 'origin', 'tlda'])
  for (const dir of [a, b]) {
    await git(dir, ['fetch', '-q', 'tlda', '+refs/tlda/source/paper:refs/tlda/fetched/paper'])
    await git(dir, ['update-ref', 'refs/tlda/project/paper', base])
    await git(dir, ['checkout', '-q', '-B', 'tlda/paper'])
  }
  const options = dir => ({ sourceDir: dir, project: 'paper', bindingId: 'paper', remote, documentRoots: ['paper.md'], log: quiet })
  writeFileSync(join(b, 'paper.md'), BASE.replace('bravo', 'bravo-FROM-B'))
  const bPush = await createGitProjectSync({ ...options(b), daemonId: 'daemon-b' }).editClusterSettled()
  assert.notEqual(bPush?.ok, false, JSON.stringify(bPush))
  const accepted = (await git(remote, ['rev-parse', bPush.proposalRef])).stdout.trim()
  await git(remote, ['update-ref', 'refs/tlda/source/paper', accepted])
  writeFileSync(join(a, 'paper.md'), BASE.replace('charlie', 'charlie-FROM-A'))
  await git(a, ['commit', '-qam', 'A moves on'])
  const head = (await git(a, ['rev-parse', 'HEAD'])).stdout.trim()
  const calls = []
  const sync = createGitProjectSync({
    ...options(a),
    daemonId: 'daemon-a',
    runGit: async (args, opts = {}) => {
      calls.push(args.join(' '))
      if (args[0] === 'merge-tree') return mergeTree()
      return execFile('git', args, { cwd: a, encoding: 'utf8', timeout: 30_000, ...opts })
    },
  })
  return { sync, accepted, head, calls, a }
}

const fatal = stderr => () => {
  const error = new Error('Command failed: git merge-tree --write-tree')
  error.code = 128
  error.stderr = stderr
  throw error
}
const unrelated = fatal('fatal: refusing to merge unrelated histories\n')

test('unrelated accepted history resolves as a named refusal, not a throw', async () => {
  const { sync, accepted } = await divergedCheckout(unrelated)
  const result = await sync.headChanged(accepted)
  assert.equal(result?.ok, false, `it resolves not-ok: ${JSON.stringify(result)}`)
  assert.equal(result?.status, 'unrelated-histories', `it names the state: ${JSON.stringify(result)}`)
  assert.match(result?.reason || '', /relink/i, 'and it points at the recovery')
})

test('no commit is built from a merge that refused to happen', async () => {
  const { sync, accepted, head, calls, a } = await divergedCheckout(unrelated)
  await sync.headChanged(accepted)
  assert.ok(calls.some(call => call.startsWith('merge-tree')), 'the control: the merge was attempted')
  assert.equal(calls.some(call => call.startsWith('commit-tree')), false, 'nothing was committed from the refused merge')
  assert.equal((await git(a, ['rev-parse', 'HEAD'])).stdout.trim(), head, 'and the checkout did not move')
})

test('a real merge-tree failure still throws as itself', async () => {
  // 128 WITHOUT the unrelated-histories signature: corruption, a bad object,
  // something genuinely broken. That must still throw.
  const { sync, accepted } = await divergedCheckout(fatal('fatal: bad object 0000000000000000000000000000000000000000\n'))
  await assert.rejects(() => sync.headChanged(accepted), /merge-tree failed \(128\)/, 'a non-unrelated fatal still throws')
})

test('a broken merge-tree invocation is never reported as an author conflict', async () => {
  // Exit 0 with output that is not a tree id is this code or its git being
  // wrong, never two authors disagreeing (was a-locked-out-checkout's test 5,
  // which reached the merge through pushRevision before 6d9c9d217).
  const { sync, accepted } = await divergedCheckout(async () => ({ stdout: "error: unknown option `write-tree'\n", stderr: '' }))
  await assert.rejects(
    () => sync.headChanged(accepted),
    error => {
      assert.match(error.message, /merge-tree reported success but wrote no tree/)
      assert.doesNotMatch(error.message, /conflict/i)
      return true
    },
    'a malformed merge-tree success must throw rather than resolve',
  )
})

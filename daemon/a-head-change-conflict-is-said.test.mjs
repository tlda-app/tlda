/**
 * **A checkout that a new accepted head cannot be merged into is told at once.**
 *
 * On 2026-12-01 a checkout's save went up on a stale base while the in-app
 * editor kept publishing. Every head-changed notice ran the merge, met the
 * conflict and composed the sentence for the person -- and the handler
 * discarded it. The person heard nothing until the checkout changed again and
 * a settle met the same conflict, 19 minutes later; with no further change,
 * never. The notice now says it through the settle path's own reporter, once
 * per commit of the checkout: every later browser edit is a new head, and one
 * unresolved conflict is one message. A successful settle clears it, so a
 * later conflict is said again.
 *
 * **And a checkout that lost the race with a disjoint edit lands it.** The
 * in-app editor re-submits after a head change; a checkout merged the accepted
 * head in and then waited for the person's next edit, its own edit unpublished
 * and unannounced. A participant of the same kind re-proposes at once
 * (docs/what-sync-owes.md B1, B3).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { createGitSyncManager } from './git-sync-manager.mjs'
import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })
const BASE = '# paper\n\nalpha\nbravo\ncharlie\ndelta\necho\nfoxtrot\ngolf\nhotel\n'
const quiet = { info() {}, warn() {}, error() {} }

function testWatcher() {
  const watcher = new EventEmitter()
  watcher.watch = (root, onChange) => { watcher.change = onChange; return watcher }
  watcher.close = async () => {}
  return watcher
}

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

async function acceptNewestProposal(remote, daemonId) {
  const refs = (await git(remote, ['for-each-ref', '--sort=committerdate', '--format=%(refname)', `refs/tlda/proposals/${daemonId}`])).stdout.split('\n').filter(Boolean)
  assert.ok(refs.length, `${daemonId} pushed a proposal`)
  const revision = (await git(remote, ['rev-parse', refs[refs.length - 1]])).stdout.trim()
  await git(remote, ['update-ref', 'refs/tlda/source/paper', revision])
  return revision
}

// B (another editor) saves `edit` and the server accepts it.
async function acceptedEditFromB(remote, b, edit) {
  writeFileSync(join(b, 'paper.md'), edit(readFileSync(join(b, 'paper.md'), 'utf8')))
  const sync = createGitProjectSync({ sourceDir: b, project: 'paper', daemonId: 'daemon-b', bindingId: 'paper:daemon-b', remote, documentRoots: ['paper.md'], log: quiet })
  const pushed = await sync.editClusterSettled()
  assert.notEqual(pushed?.ok, false, `B published: ${JSON.stringify(pushed)}`)
  return acceptNewestProposal(remote, 'daemon-b')
}

// A (this checkout) commits its own edit of the same line, not yet accepted.
async function committedEditInA(a, edit, message) {
  writeFileSync(join(a, 'paper.md'), edit(readFileSync(join(a, 'paper.md'), 'utf8')))
  await git(a, ['commit', '-qam', message])
}

test('a head that conflicts with the checkout\'s saved commit is said once, and again for a new conflict after a good settle', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-head-conflict-')))
  const { remote, a, b } = await twoNativeCheckouts(root)
  const reports = []
  const watcher = testWatcher()
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'daemon-a', server: 'http://unused.test',
    remoteUrlFor: () => remote, quietMs: 10, watch: watcher.watch, log: quiet,
    onSyncRefused: async report => { reports.push(report) },
  })
  t.after(() => manager.closeAll())
  manager.bindSource('paper', a, { documentRoots: ['paper.md'] })

  const first = await acceptedEditFromB(remote, b, text => text.replace('bravo', 'bravo-FROM-B'))
  await committedEditInA(a, text => text.replace('bravo', 'bravo-FROM-A'), 'A edits bravo')
  const result = await manager.headChanged('paper', first)
  assert.equal(result?.status, 'conflicted', `the head cannot be merged: ${JSON.stringify(result)}`)
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.equal((await git(remote, ['for-each-ref', '--format=%(refname)', 'refs/tlda/proposals/daemon-a'])).stdout.trim(), '', 'a conflicted checkout proposes nothing')
  assert.equal(reports.length, 1, `the conflict is said once: ${JSON.stringify(reports)}`)
  assert.match(String(reports[0].reason || ''), /paper\.md/, 'naming the file')

  // The other editor keeps publishing: each is a new head, the same unresolved conflict.
  const second = await acceptedEditFromB(remote, b, text => text.replace('charlie', 'charlie-FROM-B'))
  await manager.headChanged('paper', second)
  assert.equal(reports.length, 1, `one unresolved conflict is one message: ${JSON.stringify(reports.map(r => r.status))}`)

  // A takes the accepted side and saves: the settle goes through.
  await git(a, ['merge', '-q', '-X', 'theirs', '--no-edit', 'refs/tlda/fetched/paper'])
  watcher.change('change', 'paper.md')
  const deadline = Date.now() + 30_000
  let accepted = null
  while (Date.now() < deadline && !accepted) {
    const refs = (await git(remote, ['for-each-ref', '--format=%(refname)', 'refs/tlda/proposals/daemon-a'])).stdout.trim()
    if (refs) accepted = await acceptNewestProposal(remote, 'daemon-a')
    else await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(accepted, 'A\'s resolved save was proposed')
  await manager.headChanged('paper', accepted)

  // A new conflict afterwards is said again.
  const third = await acceptedEditFromB(remote, b, text => text.replace('delta', 'delta-FROM-B'))
  await committedEditInA(a, text => text.replace('delta', 'delta-FROM-A'), 'A edits delta')
  await manager.headChanged('paper', third)
  assert.equal(reports.length, 2, `a new conflict after a good settle is said: ${JSON.stringify(reports.map(r => r.status))}`)
})

test('a checkout whose saved edit lost the race to a disjoint accepted edit re-proposes it at once, and both land', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-head-disjoint-')))
  const { remote, a, b } = await twoNativeCheckouts(root)
  const reports = []
  const watcher = testWatcher()
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'daemon-a', server: 'http://unused.test',
    remoteUrlFor: () => remote, quietMs: 10, watch: watcher.watch, log: quiet,
    onSyncRefused: async report => { reports.push(report) },
  })
  t.after(() => manager.closeAll())
  manager.bindSource('paper', a, { documentRoots: ['paper.md'] })
  await manager.sync([{ name: 'paper', mainFile: 'paper.md' }])
  const proposalsOf = async () => (await git(remote, ['for-each-ref', '--format=%(refname)', 'refs/tlda/proposals/daemon-a'])).stdout.trim().split('\n').filter(Boolean)

  // A saves; its proposal goes up on the old base and waits.
  writeFileSync(join(a, 'paper.md'), readFileSync(join(a, 'paper.md'), 'utf8').replace('hotel', 'hotel-FROM-A'))
  watcher.change('change', 'paper.md')
  let deadline = Date.now() + 20_000
  while (Date.now() < deadline && (await proposalsOf()).length === 0) await new Promise(resolve => setTimeout(resolve, 200))
  const before = await proposalsOf()
  assert.equal(before.length, 1, 'A\'s save was proposed')

  // Another participant's edit of a different line is accepted first.
  const accepted = await acceptedEditFromB(remote, b, text => text.replace('bravo', 'bravo-FROM-B'))
  const result = await manager.headChanged('paper', accepted)
  assert.equal(result?.status, 'merged', `the accepted head merges into A: ${JSON.stringify(result)}`)

  // With no further edit, A proposes its rebased edit.
  deadline = Date.now() + 20_000
  while (Date.now() < deadline && (await proposalsOf()).length === before.length) await new Promise(resolve => setTimeout(resolve, 200))
  const fresh = (await proposalsOf()).filter(ref => !before.includes(ref))
  assert.equal(fresh.length, 1, 'A re-proposed without another edit')
  const proposed = (await git(remote, ['show', `${fresh[0]}:paper.md`])).stdout
  assert.match(proposed, /bravo-FROM-B/, 'carrying the accepted edit')
  assert.match(proposed, /hotel-FROM-A/, 'and its own')
  await acceptNewestProposal(remote, 'daemon-a')
  const published = (await git(remote, ['show', 'refs/tlda/source/paper:paper.md'])).stdout
  assert.ok(/bravo-FROM-B/.test(published) && /hotel-FROM-A/.test(published), `both edits are published:\n${published}`)
  assert.deepEqual(reports, [], 'nothing to report: no conflict')
})

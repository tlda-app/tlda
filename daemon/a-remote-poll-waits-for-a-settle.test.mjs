// A remote poll fetches, pulls and merges in the checkout a settle commits in.
// Run beside each other, the merge moved the branch under the settle
// (checkout-head-changed), left MERGE_HEAD for it to refuse
// (merge-in-progress), or collided with its index work ("stash failed",
// "Unable to write index"), and the checkout could stay in a merge after that.
// The poll now runs in the sync's serialized chain, between settles.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createGitSyncManager } from './git-sync-manager.mjs'

const execFile = promisify(execFileCb)
const git = async (cwd, args) => (await execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })).stdout.trim()

async function remoteBackedCheckout(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-poll-settle-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const external = join(root, 'external.git'), seed = join(root, 'seed'), checkout = join(root, 'checkout')
  const server = join(root, 'server.git'), peer = join(root, 'peer')
  await git(root, ['init', '--bare', external])
  await git(external, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  await git(root, ['init', '--bare', server])
  await git(root, ['init', '-b', 'main', seed])
  await git(seed, ['config', 'user.name', 'fixture'])
  await git(seed, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(seed, 'README.md'), '# paper\n')
  writeFileSync(join(seed, 'notes.md'), 'notes 0\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-qm', 'seed'])
  await git(seed, ['push', '-q', external, 'main'])
  for (const [dir, name] of [[checkout, 'author'], [peer, 'peer']]) {
    await git(root, ['clone', '-q', external, dir])
    await git(dir, ['config', 'user.name', name])
    await git(dir, ['config', 'user.email', `${name}@example.test`])
  }
  const watcher = Object.assign(new EventEmitter(), { watch(_root, onChange) { this.change = onChange; return this }, async close() {} })
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'poll-settle', server: 'http://unused.test',
    remoteUrlFor: () => server, onProposalSubmitted: async () => {}, watch: () => watcher, quietMs: 10,
    log: { info() {}, warn() {}, error() {} },
  })
  t.after(() => manager.closeAll())
  manager.bindSource('paper', checkout, { kind: 'git', remote: 'origin', branch: 'main', pollSeconds: 3600 })
  await manager.sync([{ name: 'paper', mainFile: 'README.md' }])
  await manager.standOnWorkBranch('paper')
  return { manager, checkout, peer }
}

test('a remote poll and a submit started together each finish, and the checkout is never left in a merge', async t => {
  const { manager, checkout, peer } = await remoteBackedCheckout(t)
  const wrong = []
  for (let i = 1; i <= 20; i++) {
    writeFileSync(join(checkout, 'README.md'), `# paper\n\nlocal ${i}\n`)
    writeFileSync(join(peer, 'notes.md'), `notes ${i}\n`)
    await git(peer, ['commit', '-qam', `remote ${i}`])
    await git(peer, ['push', '-q', 'origin', 'main'])
    const [submitted, polled] = await Promise.allSettled([
      manager.submit('paper', { explicitOperation: 'edit' }),
      manager.pollRemote('paper'),
    ])
    for (const [what, outcome] of [['submit', submitted], ['poll', polled]]) {
      if (outcome.status === 'rejected') wrong.push(`${i} ${what} threw: ${String(outcome.reason?.message || outcome.reason).split('\n')[0]}`)
      else if (outcome.value?.ok === false) wrong.push(`${i} ${what} refused: ${outcome.value.status} ${outcome.value.reason || ''}`.trim())
    }
  }
  assert.deepEqual(wrong, [], 'no submit refused and no poll failed while the other ran')
  await assert.rejects(git(checkout, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']), 'no merge is left in progress')
  // Both sides arrived: the last remote edit is merged and the last local
  // edit is still the author's.
  assert.equal(readFileSync(join(checkout, 'notes.md'), 'utf8'), 'notes 20\n')
  assert.equal(readFileSync(join(checkout, 'README.md'), 'utf8'), '# paper\n\nlocal 20\n')
})

test('control: a poll after a submit, one after the other, also finishes cleanly', async t => {
  const { manager, checkout, peer } = await remoteBackedCheckout(t)
  for (let i = 1; i <= 5; i++) {
    writeFileSync(join(checkout, 'README.md'), `# paper\n\nlocal ${i}\n`)
    writeFileSync(join(peer, 'notes.md'), `notes ${i}\n`)
    await git(peer, ['commit', '-qam', `remote ${i}`])
    await git(peer, ['push', '-q', 'origin', 'main'])
    const submitted = await manager.submit('paper', { explicitOperation: 'edit' })
    assert.notEqual(submitted?.ok, false, JSON.stringify(submitted))
    const polled = await manager.pollRemote('paper')
    assert.notEqual(polled?.ok, false, JSON.stringify(polled))
  }
  assert.equal(readFileSync(join(checkout, 'notes.md'), 'utf8'), 'notes 5\n')
})

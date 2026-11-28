// A remote poll or publish fetches from the remote and merges into the
// checkout a settle commits in. Run beside a settle, the merge moved the branch
// under it (checkout-head-changed), left MERGE_HEAD for it to refuse
// (merge-in-progress), or collided with its index work ("stash failed",
// "Unable to write index"), and the checkout could stay in a merge after that.
// The merge now runs in the sync's serialized chain, between settles; the
// fetch stays outside it, so a slow remote holds up no settle.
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
  const logged = []
  const record = line => { logged.push(String(line)) }
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'poll-settle', server: 'http://unused.test',
    remoteUrlFor: () => server, onProposalSubmitted: async () => {}, watch: (_root, onChange) => { watcher.change = onChange; return watcher }, quietMs: 10,
    log: { info: record, warn: record, error: record },
  })
  t.after(() => manager.closeAll())
  manager.bindSource('paper', checkout, { kind: 'git', remote: 'origin', branch: 'main', pollSeconds: 3600 })
  await manager.sync([{ name: 'paper', mainFile: 'README.md' }])
  await manager.standOnWorkBranch('paper')
  return { manager, checkout, peer, watcher, logged, root }
}

// A refusal a watch settle meets is logged, not returned.
const refusedSettles = logged => logged.filter(line => / outcome=(?!committed|pushed|already-submitted|equal-tree|unchanged)/.test(line) && / settle cycle /.test(line))

test('a remote poll beside a submit and a watch settle: each finishes, and the checkout is never left in a merge', async t => {
  const { manager, checkout, peer, watcher, logged } = await remoteBackedCheckout(t)
  // The startup settle ran before the work branch was stood on; count from here.
  const from = logged.length
  const wrong = []
  for (let i = 1; i <= 20; i++) {
    writeFileSync(join(checkout, 'README.md'), `# paper\n\nlocal ${i}\n`)
    writeFileSync(join(peer, 'notes.md'), `notes ${i}\n`)
    await git(peer, ['commit', '-qam', `remote ${i}`])
    await git(peer, ['push', '-q', 'origin', 'main'])
    // A watch settle on alternate rounds, an explicit submit on every one.
    if (i % 2) watcher.change('change', 'README.md')
    const [submitted, polled] = await Promise.allSettled([
      manager.submit('paper', { explicitOperation: 'edit' }),
      manager.pollRemote('paper'),
    ])
    for (const [what, outcome] of [['submit', submitted], ['poll', polled]]) {
      if (outcome.status === 'rejected') wrong.push(`${i} ${what} threw: ${String(outcome.reason?.message || outcome.reason).split('\n')[0]}`)
      else if (outcome.value?.ok === false) wrong.push(`${i} ${what} refused: ${outcome.value.status} ${outcome.value.reason || ''}`.trim())
    }
  }
  // Let the last watch settle run (the edit cluster's quiet period).
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.deepEqual(wrong, [], 'no submit refused and no poll failed while the other ran')
  assert.deepEqual(refusedSettles(logged.slice(from)), [], 'no watch settle was refused either')
  assert.ok(logged.slice(from).some(line => line.startsWith('paper: settle via watch')), 'watch settles ran')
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
  assert.equal(readFileSync(join(checkout, 'README.md'), 'utf8'), '# paper\n\nlocal 5\n')
  await assert.rejects(git(checkout, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']), 'no merge is left in progress')
})

// The server accepts a submit: its revision becomes the project's shared head.
const accept = (root, revision) => git(join(root, 'server.git'), ['update-ref', 'refs/tlda/source/paper', revision])

test('a publish beside a submit: its merge waits for the settle, and the checkout is never left in a merge', async t => {
  // claude-6rktownq's probe. headChanged publishes the accepted head to the
  // remote; a peer has pushed, so the publish fetches and merges.
  const { manager, checkout, peer, root } = await remoteBackedCheckout(t)
  // Widen the merge a publish makes, as a large merge or a loaded machine does.
  writeFileSync(join(checkout, '.git', 'hooks', 'pre-merge-commit'), '#!/bin/sh\nsleep 0.4\n', { mode: 0o755 })
  const wrong = []
  writeFileSync(join(checkout, 'README.md'), '# paper\n\nlocal 0\n')
  let accepted = (await manager.submit('paper', { explicitOperation: 'edit' })).revision
  for (let i = 1; i <= 12; i++) {
    await accept(root, accepted)
    writeFileSync(join(checkout, 'README.md'), `# paper\n\nlocal ${i}\n`)
    writeFileSync(join(peer, 'notes.md'), `notes ${i}\n`)
    await git(peer, ['pull', '-q', '--no-rebase', 'origin', 'main'])
    await git(peer, ['commit', '-qam', `remote ${i}`])
    await git(peer, ['push', '-q', 'origin', 'main'])
    const [headed, submitted] = await Promise.allSettled([
      manager.headChanged('paper', accepted),
      new Promise(resolve => setTimeout(resolve, (i * 37) % 600)).then(() => manager.submit('paper', { explicitOperation: 'edit' })),
    ])
    for (const [what, outcome] of [['headChanged+publish', headed], ['submit', submitted]]) {
      if (outcome.status === 'rejected') wrong.push(`${i} ${what} threw: ${String(outcome.reason?.message || outcome.reason).split('\n')[0]}`)
      else if (outcome.value?.ok === false) wrong.push(`${i} ${what} refused: ${outcome.value.status} ${outcome.value.reason || ''}`.trim())
    }
    if (submitted.status === 'fulfilled' && submitted.value?.revision) accepted = submitted.value.revision
  }
  assert.deepEqual(wrong, [], 'no submit refused and no publish failed while the other ran')
  await assert.rejects(git(checkout, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']), 'no merge is left in progress')
  assert.equal(readFileSync(join(checkout, 'notes.md'), 'utf8'), 'notes 12\n')
})

test('a submit does not wait for a poll fetching from a slow remote', async t => {
  const { manager, checkout, peer } = await remoteBackedCheckout(t)
  // Every fetch from origin takes 3 s, as a slow or distant remote does.
  await git(checkout, ['config', 'remote.origin.uploadpack', "sh -c 'sleep 3; exec git-upload-pack \"$@\"' upload-pack"])
  writeFileSync(join(peer, 'notes.md'), 'notes 1\n')
  await git(peer, ['commit', '-qam', 'remote 1'])
  await git(peer, ['push', '-q', 'origin', 'main'])
  writeFileSync(join(checkout, 'README.md'), '# paper\n\nlocal 1\n')
  const polled = manager.pollRemote('paper')
  await new Promise(resolve => setTimeout(resolve, 100))
  const started = Date.now()
  const submitted = await manager.submit('paper', { explicitOperation: 'edit' })
  const submitMs = Date.now() - started
  const poll = await polled
  assert.notEqual(submitted?.ok, false, JSON.stringify(submitted))
  assert.ok(submitMs < 2000, `the submit took ${submitMs}ms behind a 3s fetch`)
  assert.equal(poll?.status, 'merged', JSON.stringify(poll))
  assert.equal(readFileSync(join(checkout, 'notes.md'), 'utf8'), 'notes 1\n')
})

test('a pull from the remote panel beside a submit: its merge waits for the settle', async t => {
  const { manager, checkout, peer } = await remoteBackedCheckout(t)
  const wrong = []
  for (let i = 1; i <= 10; i++) {
    writeFileSync(join(checkout, 'README.md'), `# paper\n\nlocal ${i}\n`)
    writeFileSync(join(peer, 'notes.md'), `notes ${i}\n`)
    await git(peer, ['commit', '-qam', `remote ${i}`])
    await git(peer, ['push', '-q', 'origin', 'main'])
    const [submitted, pulled] = await Promise.allSettled([
      manager.submit('paper', { explicitOperation: 'edit' }),
      manager.remoteOperation('paper', 'pull', { name: 'origin', branch: 'main' }),
    ])
    for (const [what, outcome] of [['submit', submitted], ['pull', pulled]]) {
      if (outcome.status === 'rejected') wrong.push(`${i} ${what} threw: ${String(outcome.reason?.message || outcome.reason).split('\n')[0]}`)
      else if (outcome.value?.ok === false) wrong.push(`${i} ${what} refused: ${outcome.value.status} ${outcome.value.reason || ''}`.trim())
    }
  }
  assert.deepEqual(wrong, [], 'no submit refused and no pull failed while the other ran')
  await assert.rejects(git(checkout, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']), 'no merge is left in progress')
  assert.equal(readFileSync(join(checkout, 'notes.md'), 'utf8'), 'notes 10\n')
  assert.equal(readFileSync(join(checkout, 'README.md'), 'utf8'), '# paper\n\nlocal 10\n')
})

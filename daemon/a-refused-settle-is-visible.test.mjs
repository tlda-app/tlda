/**
 * **A refused settle must not flood, and a working checkout must stay silent.**
 *
 * A checkout standing on a branch the daemon does not manage is refused
 * `not-on-work-branch`. The refusal is correct and stays — Skip's rule is *"if
 * you have a daemon-managed branch checked out, it commits, and pushes, and all
 * that shit. otherwise it doesn't."* **Nothing here pushes a branch the daemon
 * does not manage.**
 *
 * The refusal was inaudible: the person edits, the daemon commits, their tree
 * goes clean, nothing errors, and the project never receives a revision.
 * Measured on testing 2026-08-29 — **1702 refusals across 85 distinct
 * projects**, 24 of the affected bindings in the user's own project directories.
 *
 * **Reporting it from the startup sweep shipped a flood, and the first test is
 * that regression.** The sweep runs once per binding at daemon start whether or
 * not anybody touched anything, so one restart put **42 messages into root's
 * chat in 90 seconds** — and every deploy restarts the daemon.
 *
 * Edited-save refusals report immediately. A startup branch refusal stays
 * quiet during a short branch excursion; after 60 seconds the manager reads
 * the actual branch again and raises the same condition if it is still wrong.
 * This does not depend on a second edit or on having watched members.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { createGitSyncManager } from './git-sync-manager.mjs'
import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })
const quiet = { info() {}, warn() {}, error() {} }

/** A checkout with one commit, a published head, and a bare remote. */
async function checkoutOn(branch, project) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-refusal-'))
  const remote = join(root, 'server.git')
  const dir = join(root, 'work')
  await git(root, ['init', '--bare', '-b', 'main', remote])
  await git(root, ['init', '-b', 'main', dir])
  await git(dir, ['config', 'user.email', 'me@tlda'])
  await git(dir, ['config', 'user.name', 'me'])
  writeFileSync(join(dir, 'main.md'), '# paper\n\nbaseline\n')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-qm', 'base'])
  await git(dir, ['push', '-q', remote, `HEAD:refs/tlda/source/${project}`])
  if (branch !== 'main') await git(dir, ['checkout', '-q', '-b', branch])
  return { root, dir, remote, project }
}

function managerOver(root, remote, onSyncRefused, onSyncChanged = async () => {}, options = {}) {
  return createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'),
    daemonId: 'daemon-a',
    server: 'http://unused.test',
    remoteUrlFor: () => `file://${remote}`,
    log: quiet,
    quietMs: 10,
    onSyncRefused,
    onSyncChanged,
    ...options,
  })
}

/** Wait for `read()` to satisfy `done`, or fail saying what it last saw. */
async function until(read, done, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = read()
    if (done(last)) return last
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail(`timed out waiting for ${what} — last saw ${JSON.stringify(last)}`)
}

async function startDaemon(manager, project, dir) {
  manager.bindSource(project, dir, { documentRoots: ['main.md'] })
  await manager.sync([{ name: project, mainFile: 'main.md' }]).catch(() => {})
}

test('a daemon startup sweep reports no immediate branch warning', async () => {
  // 42 messages in 90 seconds from one restart, before this narrowing. Every
  // deploy restarts the daemon, so this is the test that keeps it quiet.
  const { root, dir, remote, project } = await checkoutOn('main', 'paper')
  const seen = []
  const manager = managerOver(root, remote, event => { seen.push(event) })
  await startDaemon(manager, project, dir)

  assert.deepEqual(seen, [],
    `startup must say nothing — nobody edited anything: ${JSON.stringify(seen)}`)
  await manager.closeAll()
})

test('a sustained startup branch refusal reaches the existing warning channel without an edit', async () => {
  const { root, dir, remote, project } = await checkoutOn('main', 'paper')
  const seen = []
  const manager = managerOver(root, remote, event => { seen.push(event) }, undefined, { branchRefusalAfterMs: 250 })
  try {
    await startDaemon(manager, project, dir)
    assert.deepEqual(seen, [], 'startup itself remains quiet')
    await git(dir, ['checkout', '-q', '-b', 'actual-other-branch'])
    await until(() => seen.at(-1)?.head, head => head === 'refs/heads/actual-other-branch', 'a sustained warning for the observed branch')
    assert.equal(seen.at(-1).status, 'not-on-work-branch')
    assert.match(seen.at(-1).reason, /paper.*actual-other-branch.*tlda\/paper/)
    assert.equal((await git(dir, ['symbolic-ref', 'HEAD'])).stdout.trim(), 'refs/heads/actual-other-branch', 'reporting never switches the checkout')
  } finally { await manager.closeAll() }
})

test('a standing branch refusal reports only changes and recovery, and re-announces once after restart', async () => {
  const { root, dir, remote, project } = await checkoutOn('main', 'paper')
  const refused = [], recovered = []
  let probes = 0
  const options = {
    branchRefusalAfterMs: 50,
    syncRefusalReminderMs: 100,
    createProjectSync: options => {
      const sync = createGitProjectSync(options)
      return { ...sync, workBranchStatus: async () => { probes++; return sync.workBranchStatus() } }
    },
  }
  let manager = managerOver(root, remote, event => refused.push(event), event => recovered.push(event), options)
  try {
    await startDaemon(manager, project, dir)
    await until(() => refused.length, n => n > 0, 'the first branch warning')
    const before = probes
    await until(() => probes, n => n >= before + 6, 'six subsequent branch checks beyond the reminder interval')
    assert.equal(refused.length, 1, 'an unchanged standing condition does not repeat after the reminder interval')

    await git(dir, ['checkout', '-q', '-b', 'different'])
    await until(() => refused.at(-1)?.head, head => head === 'refs/heads/different', 'the changed branch condition')
    await git(dir, ['checkout', '-q', 'main'])
    await until(() => refused.at(-1)?.head, head => head === 'refs/heads/main', 'the original branch recurring as a new condition')
    assert.equal(refused.length, 3)

    await git(dir, ['checkout', '-q', '-b', 'tlda/paper'])
    await until(() => recovered.length, n => n === 1, 'branch recovery')
    await git(dir, ['checkout', '-q', 'main'])
    writeFileSync(join(dir, 'main.md'), '# paper\n\nnew edit\n')
    await until(() => refused.length, n => n === 4, 'a new refusal after recovery')

    await manager.closeAll()
    manager = managerOver(root, remote, event => refused.push(event), event => recovered.push(event), options)
    await startDaemon(manager, project, dir)
    await until(() => refused.length, n => n > 4, 'one re-announcement after restart')
    const restarted = probes
    await until(() => probes, n => n >= restarted + 6, 'restarted checks beyond the reminder interval')
    assert.equal(refused.length, 5)
  } finally { await manager.closeAll() }
})

test('a branch restored before the delayed re-read does not raise a stale condition', async () => {
  const { root, dir, remote, project } = await checkoutOn('main', 'paper')
  const seen = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  let readComplete
  const checked = new Promise(resolve => { readComplete = resolve })
  const manager = managerOver(root, remote, event => { seen.push(event) }, undefined, {
    branchRefusalAfterMs: 25,
    createProjectSync: options => {
      const sync = createGitProjectSync(options)
      return { ...sync, workBranchStatus: async () => { await gate; const result = await sync.workBranchStatus(); readComplete(); return result } }
    },
  })
  try {
    await startDaemon(manager, project, dir)
    await git(dir, ['checkout', '-q', '-b', 'tlda/paper'])
    release()
    await checked
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual(seen, [])
  } finally { release(); await manager.closeAll() }
})

for (const teardown of ['unbind', 'close']) {
  test(`a pending branch condition is cancelled on ${teardown}`, async () => {
    const { root, dir, remote, project } = await checkoutOn('main', 'paper')
    const seen = []
    const manager = managerOver(root, remote, event => { seen.push(event) }, undefined, { branchRefusalAfterMs: 250 })
    try {
      await startDaemon(manager, project, dir)
      if (teardown === 'unbind') manager.unbindSource(project)
      else await manager.closeAll()
      await new Promise(resolve => setTimeout(resolve, 450))
      assert.deepEqual(seen, [])
    } finally { await manager.closeAll() }
  })
}

test('an in-flight branch read cannot report after the binding is removed', async () => {
  const { root, dir, remote, project } = await checkoutOn('main', 'paper')
  const seen = []
  let entered
  const reading = new Promise(resolve => { entered = resolve })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const manager = managerOver(root, remote, event => { seen.push(event) }, undefined, {
    branchRefusalAfterMs: 25,
    createProjectSync: options => {
      const sync = createGitProjectSync(options)
      return { ...sync, workBranchStatus: async () => { entered(); await gate; return sync.workBranchStatus() } }
    },
  })
  try {
    await startDaemon(manager, project, dir)
    await reading
    manager.unbindSource(project)
    release()
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.deepEqual(seen, [])
  } finally { release(); await manager.closeAll() }
})

test('a failed branch query is an error, not evidence of a detached HEAD', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-unreadable-branch-'))
  const sync = createGitProjectSync({ sourceDir: root, project: 'paper', daemonId: 'daemon-a', bindingId: 'paper', log: quiet })
  await assert.rejects(sync.workBranchStatus(), error => error.code === 128)
})

test('a raised branch condition clears on clean branch restoration without another settle', async () => {
  const { root, dir, remote, project } = await checkoutOn('main', 'paper')
  await git(dir, ['branch', 'tlda/paper'])
  const refused = [], recovered = []
  let settles = 0
  const manager = managerOver(root, remote, event => { refused.push(event) }, event => { recovered.push(event) }, {
    branchRefusalAfterMs: 50,
    log: { ...quiet, info: message => { if (message.includes(': settle via ')) settles++ } },
  })
  try {
    await startDaemon(manager, project, dir)
    await until(() => refused.length, count => count === 1, 'the sustained condition to be raised')
    const before = settles
    await git(dir, ['checkout', '-q', 'tlda/paper'])
    await until(() => recovered.length, count => count === 1, 'the condition to clear without an edit')
    assert.equal(recovered[0].project, project)
    assert.equal(settles, before, 'the read-only check clears the condition without a new settle')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(recovered.length, 1)
  } finally { await manager.closeAll() }
})

test('branch recovery never clears a newer unrelated refusal', async () => {
  const { root, dir, remote, project } = await checkoutOn('main', 'paper')
  await git(dir, ['branch', 'tlda/paper'])
  const refused = [], recovered = []
  let viewing = {}
  let entered, release, readComplete, sourceSync
  const reading = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const checked = new Promise(resolve => { readComplete = resolve })
  let reads = 0
  const manager = managerOver(root, remote, event => { refused.push(event) }, event => { recovered.push(event) }, {
    branchRefusalAfterMs: 50,
    recoverySweepMs: 250,
    fetchViewing: async () => viewing,
    createProjectSync: options => {
      const sync = createGitProjectSync(options)
      sourceSync = sync
      return {
        ...sync,
        workBranchStatus: async () => {
          const currentRead = ++reads
          if (currentRead === 2) { entered(); await gate }
          const result = await sync.workBranchStatus()
          if (currentRead === 2) readComplete()
          return result
        },
        dirtyTrackedMembers: async () => { throw new Error('newer checkout probe failure') },
      }
    },
  })
  try {
    await startDaemon(manager, project, dir)
    await until(() => refused.length, count => count === 1, 'the branch condition')
    await reading
    viewing = { reader: { doc: project, updatedAt: Date.now() } }
    await until(() => refused.at(-1)?.status, status => status === 'broken-binding', 'the newer unrelated refusal')
    viewing = {}
    release()
    await checked
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(refused.at(-1).status, 'broken-binding', 'the older branch read cannot replace the newer condition')
    await git(dir, ['checkout', '-q', 'tlda/paper'])
    assert.equal((await sourceSync.workBranchStatus()).ok, true)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(recovered, [], 'the newer probe failure is not the branch condition to clear')
  } finally { release(); await manager.closeAll() }
})

test('CONTROL: a checkout on its own work branch is not refused at all', async () => {
  // THE LINE THAT MUST NOT MOVE. A warning that fires on correct setups gets
  // muted, and then catches nothing.
  const { root, dir, remote, project } = await checkoutOn('tlda/paper', 'paper')
  const seen = []
  const manager = managerOver(root, remote, event => { seen.push(event) })
  await startDaemon(manager, project, dir)

  assert.equal(seen.filter(event => event.status === 'not-on-work-branch').length, 0,
    `a checkout on its work branch is not refused for being on the wrong branch: ${JSON.stringify(seen)}`)
  await manager.closeAll()
})

test('the refusal carries the project, both branches, and the fix', async () => {
  // The payload the warning exists to deliver, asserted where it is composed.
  // `settle` builds this sentence; nothing downstream rewrites it, so this is
  // the text a person would receive.
  const { dir, remote, project } = await checkoutOn('main', 'paper')
  const result = await createGitProjectSync({
    sourceDir: dir,
    project,
    daemonId: `source-room:${project}`,
    bindingId: project,
    remote: `file://${remote}`,
    documentRoots: ['main.md'],
    log: quiet,
  }).editClusterSettled()

  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.status, 'not-on-work-branch', JSON.stringify(result))
  assert.match(result.reason, /paper/, `names the project: ${result.reason}`)
  assert.match(result.reason, /\bmain\b/, `names the branch the checkout is ON: ${result.reason}`)
  assert.match(result.reason, /tlda\/paper/, `names the managed branch: ${result.reason}`)
  assert.match(result.reason, /git checkout tlda\/paper/, `and the fix: ${result.reason}`)
})

/**
 * **A refusal that stops being true has to be said, and this is the test of that.**
 *
 * The server computes whether saves reached the project from the checkout
 * (lib/source-sync-state.mjs) and stores no mark; what it cannot see is a
 * checkout that comes right with no save reaching it. Going back to the work
 * branch is that case, and the branch watcher says so (`onSyncChanged`, a
 * notice with no state). A save that pushes is announced by the server's
 * admission, so the daemon says nothing more for it.
 *
 * **The shape is Skip's, not a contrivance:** a checkout that has been syncing
 * gets moved off its work branch, an edit is refused, and checking the branch
 * back out must reach the readers. A checkout that has NEVER settled has no
 * watched members, so an edit there reaches no settle at all and this path is
 * still silent for it — that gap is the file's own docstring and is unchanged.
 */
test('a refusal is raised on an edit, and going back to the work branch is noticed without one', async t => {
  const { root, dir, remote, project } = await checkoutOn('tlda/paper', 'paper')
  const refused = []
  const noticed = []
  const manager = managerOver(root, remote, e => { refused.push(e) }, e => { noticed.push(e) }, { branchRefusalAfterMs: 300 })
  t.after(() => manager.closeAll())
  await startDaemon(manager, project, dir)
  // Startup can announce equal-tree recovery; the assertion below is about
  // the subsequent save, not that initial reconciliation.
  noticed.length = 0

  // Settling once on the work branch is what gives the watcher members to see.
  writeFileSync(join(dir, 'main.md'), '# paper\n\nfirst\n')
  await until(() => refused.length, n => n === 0, 'nothing refused while on the work branch', 2000)
    .catch(() => {})
  assert.deepEqual(noticed, [], 'a save that pushed is the server\'s to announce')

  // Now the failure: parked on a branch the daemon does not manage.
  await git(dir, ['checkout', '-q', '-b', 'someone-elses-branch'])
  writeFileSync(join(dir, 'main.md'), '# paper\n\nedited off the work branch\n')
  const seen = await until(() => refused, r => r.length > 0, 'the off-branch edit to be refused')
  assert.equal(seen[0].status, 'not-on-work-branch', JSON.stringify(seen[0]))
  assert.equal(seen[0].project, project)
  assert.deepEqual(noticed, [], 'nothing changed while still refused')

  // And the recovery, with no edit: back on the work branch.
  await git(dir, ['checkout', '-q', 'tlda/paper'])
  const said = await until(() => noticed, r => r.length > 0, 'the branch watcher to notice the work branch')
  assert.equal(said[0].project, project, JSON.stringify(said[0]))

  // The counterfactual that makes the count mean something: an edit on the
  // work branch pushes, and the daemon adds no notice of its own.
  writeFileSync(join(dir, 'main.md'), '# paper\n\nstill fine\n')
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.equal(noticed.length, 1, `one notice for the branch, none per settle: ${JSON.stringify(noticed)}`)

  await manager.closeAll()
})

test('a settle cut off by the daemon stopping is not reported as a refused save; any other thrown settle is', async () => {
  // nsw-precision-nov05, 2026-11-11: a deploy closed the git executor while an
  // edit was settling, the daemon reported "your save was not published", and
  // the mark outlived the restart for 6½ hours although the edit, left in the
  // tree, published at the next start.
  for (const [failure, reported] of [[{ code: 'ERR_DAEMON_GIT_EXECUTOR_UNAVAILABLE', reason: 'closed' }, false], [{ code: 'ERR_DAEMON_GIT_EXECUTOR_UNAVAILABLE', reason: 'exited' }, true], [{}, true]]) {
    const { root, dir, remote, project } = await checkoutOn('tlda/paper', 'paper')
    const refused = []
    let failNext = false
    const manager = managerOver(root, remote, e => { refused.push(e) }, async () => {}, {
      createProjectSync: options => {
        const sync = createGitProjectSync(options)
        return { ...sync, editClusterSettled: async args => {
          if (failNext) throw Object.assign(new Error(`Daemon Git executor ${failure.reason || 'boom'}`), failure)
          return sync.editClusterSettled(args)
        } }
      },
    })
    try {
      await startDaemon(manager, project, dir)
      writeFileSync(join(dir, 'main.md'), '# paper\n\nfirst\n')
      await new Promise(resolve => setTimeout(resolve, 1500))
      failNext = true
      writeFileSync(join(dir, 'main.md'), '# paper\n\nsaved as the daemon stopped\n')
      if (reported) {
        const seen = await until(() => refused, r => r.length > 0, `a ${failure.reason || 'plain'} failure to be reported`)
        assert.match(seen[0].reason, /your save was not published/)
      } else {
        await new Promise(resolve => setTimeout(resolve, 1500))
        assert.deepEqual(refused, [], 'a shutdown is not a refused save')
      }
    } finally { await manager.closeAll() }
  }
})

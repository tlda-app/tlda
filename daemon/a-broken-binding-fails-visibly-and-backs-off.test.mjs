/**
 * **A broken binding fails visibly, once, and then backs off.**
 *
 * A project whose bound `sourceDir` is not a usable git repository made the
 * daemon fail a recovery sweep every 1.5 seconds, forever, with no backoff:
 * measured 2026-10-23, one project produced 2007 identical `recovery sweep
 * failed` lines while it was viewed, and no refusal was ever reported — the
 * project looked fine in the app because its built output already existed.
 *
 * The failure is now recorded once, through the existing sync-refusal path,
 * carrying the project, the bound directory, the git error the probe actually
 * got, and the observation time. That project's probes then back off
 * exponentially to a cap, identical repeats stay silent, and a successful
 * probe or a binding change resets the state. The binding itself is never
 * touched: unbinding would discard a synchronization choice the user made and
 * hide the defect behind the old render.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { createGitSyncManager } from './git-sync-manager.mjs'
import { createGitProjectSync } from './git-project-sync.mjs'
import { createDaemonGitExecutor } from './git-executor.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** A checkout with one commit and a bare remote, standing on main. */
async function checkoutOn(project) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-broken-binding-'))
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
  return { root, dir, remote, project }
}

/** Break the checkout the way the incident did: .git present, HEAD gone. */
async function breakCheckout(dir) {
  rmSync(join(dir, '.git', 'HEAD'))
  const message = await git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--', '.'])
    .then(() => null, error => String(error.message))
  assert.match(message || '', /not a git repository/, 'the broken binding must actually fail git status')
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

function watchedManager(t, options = {}) {
  const warns = []
  const refusals = []
  const recovered = []
  const probes = []
  const manager = createGitSyncManager({
    bindingsFile: join(t.root, 'bindings.json'),
    daemonId: 'daemon-broken-binding',
    server: 'http://unused.test',
    remoteUrlFor: () => `file://${t.remote}`,
    log: { info() {}, warn(m) { warns.push(String(m)) }, error(m) { warns.push(String(m)) } },
    quietMs: 10,
    recoverySweepMs: 250,
    fetchViewing: async () => ({ local: { doc: t.project, updatedAt: Date.now() } }),
    onSyncRefused: async event => { refusals.push(event) },
    onSyncChanged: async event => { recovered.push(event) },
    createProjectSync: syncOptions => {
      const sync = createGitProjectSync(syncOptions)
      const inner = sync.dirtyTrackedMembers
      sync.dirtyTrackedMembers = async () => { probes.push(Date.now()); return inner() }
      return sync
    },
    ...options,
  })
  return { manager, warns, refusals, recovered, probes }
}

const sweepFailures = warns => warns.filter(m => m.includes('recovery sweep failed'))

test('a recovery read refused by the shutting-down executor is not a checkout fault', async t => {
  const checkout = await checkoutOn('shutdown-read')
  t.after(() => rmSync(checkout.root, { recursive: true, force: true }))
  const executor = createDaemonGitExecutor()
  t.after(() => executor.close('test cleanup'))
  await executor.close('SIGTERM')
  let attempts = 0
  const { manager, warns, refusals } = watchedManager(checkout, {
    createProjectSync: options => ({
      ...createGitProjectSync(options),
      dirtyTrackedMembers: async () => {
        attempts++
        return executor.execFile('git', ['status'], { cwd: checkout.dir })
      },
    }),
  })
  try {
    manager.bindSource(checkout.project, checkout.dir, { documentRoots: ['main.md'] })
    await manager.sync([{ name: checkout.project, mainFile: 'main.md' }])
    await until(() => attempts, n => n >= 1, 'the shutdown recovery read')
    await sleep(100)
    assert.deepEqual(refusals, [], 'executor shutdown must not claim the checkout is broken')
    assert.deepEqual(sweepFailures(warns), [])
  } finally { await manager.closeAll() }
})

test('a recovery probe completing after manager close cannot report a stale fault', async t => {
  const checkout = await checkoutOn('closed-read')
  t.after(() => rmSync(checkout.root, { recursive: true, force: true }))
  let entered, rejectRead
  const reading = new Promise(resolve => { entered = resolve })
  const { manager, refusals } = watchedManager(checkout, {
    createProjectSync: options => ({
      ...createGitProjectSync(options),
      dirtyTrackedMembers: () => { entered(); return new Promise((_resolve, reject) => { rejectRead = reject }) },
    }),
  })
  try {
    manager.bindSource(checkout.project, checkout.dir, { documentRoots: ['main.md'] })
    await manager.sync([{ name: checkout.project, mainFile: 'main.md' }])
    await reading
    await manager.closeAll()
    rejectRead(Object.assign(new Error('git was terminated'), { signal: 'SIGTERM' }))
    await sleep(100)
    assert.deepEqual(refusals, [], 'a stopped manager no longer owns a project fault to report')
  } finally { await manager.closeAll() }
})

test('a broken binding reports once, with the project, directory, git error and time', async () => {
  const t = await checkoutOn('broken-once')
  const seen = watchedManager(t)
  const { manager, warns, refusals, probes } = seen
  try {
    manager.bindSource(t.project, t.dir, { documentRoots: ['main.md'] })
    await manager.sync([{ name: t.project, mainFile: 'main.md' }]).catch(() => {})

    await breakCheckout(t.dir)
    await until(() => refusals, r => r.length > 0, 'the broken binding to be refused')
    const probesAtRefusal = probes.length
    // Several sweep periods pass inside the backoff window: nothing more may
    // probe, log, or report.
    await sleep(1000)

    assert.equal(probes.length, probesAtRefusal, `no retry inside the backoff window (probes went ${probesAtRefusal} -> ${probes.length})`)
    assert.equal(sweepFailures(warns).length, 1, `exactly one failure record: ${JSON.stringify(warns)}`)
    assert.equal(refusals.length, 1, `exactly one refusal: ${JSON.stringify(refusals)}`)
    const [refusal] = refusals
    assert.equal(refusal.status, 'broken-binding', JSON.stringify(refusal))
    assert.equal(refusal.project, t.project, JSON.stringify(refusal))
    assert.equal(refusal.sourceDir, t.dir, JSON.stringify(refusal))
    assert.match(refusal.reason, new RegExp(t.project), `names the project: ${refusal.reason}`)
    assert.match(refusal.reason, /not a git repository/, `carries the actual git error: ${refusal.reason}`)
    assert.match(refusal.reason, /recovery probe failed at 20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d/, `carries the observation time: ${refusal.reason}`)
    assert.ok(
      manager.bindingRecords().some(r => r.project === t.project),
      'the binding is preserved, never silently unbound',
    )
  } finally {
    // A failing assertion must still release the watcher and timer: without
    // this the file process holds its handles open and the run never exits.
    await manager.closeAll()
  }
})

test('the probe retries past the window, stays silent, and a repair resets it', async () => {
  const t = await checkoutOn('broken-backoff')
  const { manager, warns, refusals, recovered, probes } = watchedManager(t, {
    recoveryBackoffBaseMs: 400,
    recoveryBackoffCapMs: 800,
  })
  try {
    manager.bindSource(t.project, t.dir, { documentRoots: ['main.md'] })
    await manager.sync([{ name: t.project, mainFile: 'main.md' }]).catch(() => {})

    await breakCheckout(t.dir)
    await until(() => refusals, r => r.length > 0, 'the broken binding to be refused')
    const probesAtRefusal = probes.length

    // Past the first window the probe retries — and the identical repeat adds
    // no log line and no second refusal.
    await until(() => probes, p => p.length > probesAtRefusal, 'the probe to retry past the window')
    await sleep(300)
    assert.equal(sweepFailures(warns).length, 1, `the identical repeat stays silent: ${JSON.stringify(warns)}`)
    assert.equal(refusals.length, 1, `the identical repeat is not re-reported: ${JSON.stringify(refusals)}`)

    // Repair the checkout: the next probe succeeds and the refusal clears.
    await git(t.dir, ['init', '-b', 'main'])
    await until(() => recovered, r => r.length > 0, 'the all-clear after repair', 8000)
    assert.equal(recovered[0].project, t.project, JSON.stringify(recovered))

    // And the reset is real: breaking again is a new failure, recorded again.
    await breakCheckout(t.dir)
    await until(() => refusals, r => r.length > 1, 'the re-broken binding to be refused again')
    assert.equal(sweepFailures(warns).length, 2, `the new failure is recorded: ${JSON.stringify(warns)}`)
  } finally {
    // A failing assertion must still release the watcher and timer: without
    // this the file process holds its handles open and the run never exits.
    await manager.closeAll()
  }
})

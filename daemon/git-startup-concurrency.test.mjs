import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createGitSyncManager } from './git-sync-manager.mjs'

const execFile = promisify(execFileCallback)

async function startupScenario(t, options) {
  const root = await mkdtemp(path.join(tmpdir(), 'tlda-startup-isolation-'))
  const manager = createGitSyncManager({
    bindingsFile: path.join(root, 'bindings.json'), daemonId: 'startup-check', server: 'http://unused.test',
    remoteUrlFor: () => 'remote.git',
    execFile: async (_command, args, options) => ({ stdout: args.includes('--git-common-dir') ? options.cwd : args[0] === 'remote' && args.length === 1 ? 'tlda\n' : 'remote.git\n' }),
    watch: () => Object.assign(new EventEmitter(), { close() {} }),
    log: { info() {}, warn() {}, error() {} },
    ...options,
    // The manager reads the watched set separately from the members
    // (97b014d31); these stubs watch exactly their members.
    ...(options.createProjectSync ? { createProjectSync: (...args) => {
      const sync = options.createProjectSync(...args)
      return { watchedMembers: () => sync.members(), ...sync }
    } } : {}),
  })
  t.after(async () => { await manager.closeAll(); await rm(root, { recursive: true, force: true }) })
  return { root, manager }
}

const projectSync = recover => ({ recover, members: async () => ['main.md'],
  editClusterSettled: async () => ({ ok: true, status: 'equal-tree' }) })

for (const failure of [false, true]) {
  test(`throwing timing logs preserve recovery ${failure ? 'failure' : 'success'}`, async t => {
    const original = new Error('original recovery failure')
    let settled = 0, logFailures = 0
    const operations = []
    const { root, manager } = await startupScenario(t, {
      log: { info(line) { if (line.startsWith('[source-startup-recovery] ')) { logFailures++; throw new Error('diagnostic logging failed') } }, warn() {}, error() {} },
      createProjectSync: () => ({
        ...projectSync(async () => { if (failure) throw original; return { revision: 'observed-revision' } }),
        editClusterSettled: async ({ explicitOperation }) => { settled++; operations.push(explicitOperation); return { ok: true, status: 'equal-tree' } },
      }),
    })
    manager.bindSource('project', path.join(root, 'project'))
    if (failure) {
      await assert.rejects(manager.sync(), error => {
        assert.equal(error.errors[0].cause, original, 'the original recovery error must survive both logging failures')
        return true
      })
    } else {
      await manager.sync()
    }
    // The startup settle runs whether or not the re-send was refused, and it
    // carries what it finds as the edit it is.
    assert.equal(settled, 1)
    assert.deepEqual(operations, ['edit'])
    assert.equal(logFailures, 2, 'both start and end emission failures were exercised')
  })
}

test('startup settles a checkout that changed since its last proposal, and skips one that did not', async t => {
  const settled = []
  const { root, manager } = await startupScenario(t, {
    createProjectSync: ({ project }) => ({
      ...projectSync(async () => {}),
      settledAtLastProposal: async () => project === 'clean',
      editClusterSettled: async () => { settled.push(project); return { ok: true, status: 'equal-tree' } },
    }),
  })
  manager.bindSource('clean', path.join(root, 'clean'))
  manager.bindSource('dirty', path.join(root, 'dirty'))
  await manager.sync()
  assert.deepEqual(settled, ['dirty'])
})

test('every local watcher and its member filter are ready before both recovery slots stall', async t => {
  let release
  const stalled = new Promise(resolve => { release = resolve })
  const callbacks = new Map(), started = [], edits = [], registrationCounts = []
  const trace = []
  const { root, manager } = await startupScenario(t, {
    log: { info(line) { if (line.startsWith('[source-startup-recovery] ')) trace.push(JSON.parse(line.slice('[source-startup-recovery] '.length))) }, warn() {}, error() {} },
    watch: (dir, callback) => {
      callbacks.set(dir, callback)
      return Object.assign(new EventEmitter(), { close() {} })
    },
    createProjectSync: ({ project }) => ({
      ...projectSync(async () => { registrationCounts.push(manager.watchedProjects().length); started.push(project); await stalled }),
      members: async () => project === 'project-11' ? [] : ['main.md'],
      editClusterSettled: async () => { edits.push(project); return { ok: true, status: 'equal-tree' } },
    }),
  })
  for (let i = 0; i < 12; i++) manager.bindSource(`project-${i}`, path.join(root, `project-${i}`))
  const syncing = manager.sync()
  try {
    const deadline = Date.now() + 2000
    while (started.length < 2 && Date.now() < deadline) await delay(10)
    assert.equal(started.length, 2)
    assert.equal(trace.filter(event => event.phase === 'start').length, 2, 'recovery starts must be recorded before the network wait')
    assert.equal(trace.filter(event => event.phase === 'end').length, 0, 'a stalled recovery must not look complete')
    assert.deepEqual(registrationCounts, [12, 12], 'no recovery may begin before the last local watcher')
    assert.equal(manager.watchedProjects().length, 12, 'network recovery must not gate any later watcher')
    callbacks.get(path.join(root, 'project-11'))('change', '.git/index')
    await delay(300)
    assert.ok(!edits.includes('project-11'), 'Git writes must not trigger an uninitialized membership filter')
    callbacks.get(path.join(root, 'project-11'))('change', 'main.md')
    const editDeadline = Date.now() + 2000
    while (!edits.includes('project-11') && Date.now() < editDeadline) await delay(10)
    assert.ok(edits.includes('project-11'), 'the last watcher must capture a member edit while recovery waits')
  } finally { release(); await syncing }
  const begins = trace.filter(event => event.phase === 'start')
  const ends = trace.filter(event => event.phase === 'end')
  assert.equal(begins.length, 12)
  assert.equal(ends.length, 12)
  for (const end of ends) {
    assert.ok(begins.some(begin => begin.bindingId === end.bindingId && begin.project === end.project && begin.startedAt === end.startedAt))
    assert.equal(end.outcome, 'returned')
    assert.ok(end.durationMs >= 0)
    assert.ok(Date.parse(end.endedAt) >= Date.parse(end.startedAt))
  }
})

test('a stalled recovery does not prevent later watchers, while startup stays bounded', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tlda-startup-concurrency-'))
  let release
  const stalled = new Promise(resolve => { release = resolve })
  let active = 0, peak = 0
  const started = [], warnings = [], trace = []
  const manager = createGitSyncManager({
    bindingsFile: path.join(root, 'bindings.json'), daemonId: 'startup-check', server: 'http://unused.test',
    remoteUrlFor: () => 'remote.git',
    execFile: async (_command, args, options) => ({ stdout: args.includes('--git-common-dir') ? options.cwd : args[0] === 'remote' && args.length === 1 ? 'tlda\n' : 'remote.git\n' }),
    watch: () => Object.assign(new EventEmitter(), { close() {} }),
    createProjectSync: ({ project }) => ({
      recover: async () => {
        started.push(project)
        peak = Math.max(peak, ++active)
        try {
          if (project === 'project-0') await stalled
          else await delay(10)
          if (project === 'project-1') throw new Error('broken remote')
        } finally { active-- }
      },
      members: async () => ['main.md'],
      watchedMembers: async () => ['main.md'],
      editClusterSettled: async () => ({ ok: true, status: 'equal-tree' }),
    }),
    onSourceStartupWarning: warning => warnings.push(warning),
    log: { info(line) { if (line.startsWith('[source-startup-recovery] ')) trace.push(JSON.parse(line.slice('[source-startup-recovery] '.length))) }, warn() {}, error() {} },
  })
  t.after(async () => { release(); await manager.closeAll(); await rm(root, { recursive: true, force: true }) })
  // Real checkouts: binding installs the sandbox push hook in each (e6cc17fc3),
  // so a folder that is not a repository warns on its own account.
  for (let i = 0; i < 12; i++) await execFile('git', ['init', '-q', path.join(root, `project-${i}`)])
  for (let i = 0; i < 12; i++) manager.bindSource(`project-${i}`, path.join(root, `project-${i}`))
  const syncing = manager.sync().then(() => null, error => error)
  try {
    const deadline = Date.now() + 2000
    while (started.length < 12 && Date.now() < deadline) await delay(10)
    assert.equal(started.length, 12, 'all later projects must start while the first recovery is stalled')
    assert.ok(peak > 1 && peak <= 2, `expected at most two concurrent recoveries, observed ${peak}`)
    assert.equal(manager.watchedProjects().length, 12)
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].project, 'project-1')
    // A second welcome must await an initialization that already installed
    // its watcher but is still recovering, rather than declare it complete.
    let rejoined = false
    const rejoining = manager.sync().finally(() => { rejoined = true })
    await delay(30)
    assert.equal(rejoined, false)
    release()
    await rejoining
  } finally { release() }
  const error = await syncing
  assert.ok(error instanceof AggregateError)
  assert.equal(error.errors.length, 1)
  assert.match(error.message, /project-1: broken remote/)
  const failed = trace.find(event => event.phase === 'end' && event.project === 'project-1')
  assert.equal(failed.outcome, 'error')
  assert.match(failed.error, /broken remote/)
})

test('overlapping sync calls share the two recovery slots', async t => {
  let release
  const stalled = new Promise(resolve => { release = resolve })
  const started = []
  let active = 0, peak = 0, allowed = new Set()
  const { root, manager } = await startupScenario(t, {
    ownsSourceDir: dir => allowed.has(dir),
    createProjectSync: ({ project }) => projectSync(async () => {
      started.push(project)
      peak = Math.max(peak, ++active)
      try { await stalled } finally { active-- }
    }),
  })
  const dirs = Array.from({ length: 8 }, (_, i) => path.join(root, `project-${i}`))
  dirs.forEach((dir, i) => manager.bindSource(`project-${i}`, dir))
  allowed = new Set(dirs.slice(0, 2))
  const first = manager.sync()
  let second
  try {
    const deadline = Date.now() + 2000
    while (started.length < 2 && Date.now() < deadline) await delay(10)
    assert.equal(started.length, 2)
    allowed = new Set(dirs.slice(2))
    second = manager.sync()
    await delay(100)
    assert.equal(started.length, 2, 'the second sync must wait for the manager-wide slots')
    assert.equal(manager.watchedProjects().length, 8, 'a later registration batch must not wait for network slots')
  } finally { release(); await Promise.all([first, second]) }
  assert.equal(started.length, 8)
  assert.equal(peak, 2)
})

for (const teardown of ['unbind and replace', 'close']) {
  test(`${teardown} invalidates recovery waiting for a network slot`, async t => {
    let release, releaseClose
    const stalled = new Promise(resolve => { release = resolve })
    const closeStalled = new Promise(resolve => { releaseClose = resolve })
    const recovered = [], settled = [], remoteTimers = [], trace = []
    const generations = new Map()
    let allowed = new Set(), blockClose = false
    const realSetInterval = globalThis.setInterval
    t.mock.method(globalThis, 'setInterval', (...args) => {
      const timer = realSetInterval(...args)
      if (args[1] >= 15000) remoteTimers.push(timer)
      return timer
    })
    const { root, manager } = await startupScenario(t, {
      log: { info(line) { if (line.startsWith('[source-startup-recovery] ')) trace.push(JSON.parse(line.slice('[source-startup-recovery] '.length))) }, warn() {}, error() {} },
      ownsSourceDir: dir => allowed.has(dir),
      watch: () => Object.assign(new EventEmitter(), { close: () => blockClose ? closeStalled : undefined }),
      createProjectSync: ({ project }) => {
        const generation = (generations.get(project) || 0) + 1
        generations.set(project, generation)
        const id = `${project}:${generation}`
        return {
          ...projectSync(async () => { recovered.push(id); await stalled }),
          editClusterSettled: async () => { settled.push(id); return { ok: true, status: 'equal-tree' } },
        }
      },
    })
    const dirs = Array.from({ length: 8 }, (_, i) => path.join(root, `project-${i}`))
    dirs.forEach((dir, i) => manager.bindSource(`project-${i}`, dir, i === 4 ? { remote: 'origin' } : {}))
    const waitFor = async predicate => {
      const deadline = Date.now() + 2000
      while (!predicate() && Date.now() < deadline) await delay(10)
      assert.ok(predicate())
    }
    allowed = new Set(dirs.slice(0, 2))
    const first = manager.sync()
    let second, closing
    try {
      await waitFor(() => recovered.length === 2)
      allowed = new Set(dirs.slice(2))
      second = manager.sync()
      await waitFor(() => manager.watchedProjects().length === 8)
      await delay(30)
      assert.equal(recovered.length, 2, 'the second batch is waiting for network slots')
      if (teardown === 'close') {
        blockClose = true
        closing = manager.closeAll()
      } else {
        manager.unbindSource('project-4')
        manager.bindSource('project-4', dirs[4])
        allowed = new Set([dirs[4]])
        await manager.sync([], { prepareOnly: true })
        assert.equal(generations.get('project-4'), 2, 'a replacement generation is registered')
      }
      release()
      const results = await Promise.allSettled([first, second])
      assert.ok(!recovered.includes('project-4:1'), 'removed generation must never recover')
      assert.ok(!settled.includes('project-4:1'), 'removed generation must never settle')
      assert.equal(remoteTimers.length, 0, 'removed generation must not recreate remote polling')
      assert.ok(results.every(result => result.status === 'fulfilled'))
      if (teardown === 'close') {
        assert.equal(settled.length, 0, 'in-flight recoveries cannot continue to settle after close begins')
        assert.equal(recovered.length, 2, 'all queued runtimes are invalid before the first watcher closes')
        const cancelled = trace.filter(event => event.phase === 'end')
        assert.equal(cancelled.length, 2)
        assert.ok(cancelled.every(event => event.outcome === 'cancelled'))
      } else {
        assert.ok(recovered.includes('project-7:1'), 'other queued runtimes still recover')
        await manager.sync()
        assert.ok(recovered.includes('project-4:2'), 'the replacement generation still recovers normally')
      }
    } finally {
      release(); releaseClose(); blockClose = false
      await Promise.allSettled([first, second, closing])
      remoteTimers.forEach(clearInterval)
    }
  })
}

for (const stage of ['ensureRepo', 'members']) {
  for (const teardown of ['unbind', 'close']) {
    test(`${teardown} invalidates preparation paused in ${stage}`, async t => {
      let release, entered, paused = false
      const stalled = new Promise(resolve => { release = resolve })
      const reached = new Promise(resolve => { entered = resolve })
      const registered = [], recovered = []
      const pause = async () => { paused = true; entered(); await stalled }
      const { root, manager } = await startupScenario(t, {
        execFile: async (_command, args, options) => {
          if (stage === 'ensureRepo' && !paused && args[0] === 'rev-parse' && args[1] === '--git-dir') await pause()
          return { stdout: args.includes('--git-common-dir') ? options.cwd : args[0] === 'remote' && args.length === 1 ? 'tlda\n' : 'remote.git\n' }
        },
        watch: dir => {
          registered.push(dir)
          return Object.assign(new EventEmitter(), { close() {} })
        },
        createProjectSync: ({ project }) => ({
          ...projectSync(async () => { recovered.push(project) }),
          members: async () => { if (stage === 'members' && !paused) await pause(); return ['main.md'] },
        }),
      })
      const dir = path.join(root, 'project')
      manager.bindSource('project', dir)
      const syncing = manager.sync()
      try {
        await reached
        if (teardown === 'unbind') manager.unbindSource('project')
        else await manager.closeAll()
        release()
        await Promise.allSettled([syncing])
        assert.deepEqual(registered, [], 'stale preparation must not register after teardown')
        assert.deepEqual(recovered, [], 'stale preparation must not recover after teardown')
        assert.deepEqual(manager.watchedProjects(), [])
        if (teardown === 'unbind') {
          manager.bindSource('project', dir)
          await manager.sync()
          assert.deepEqual(recovered, ['project'], 'a new reservation must still start normally')
        } else {
          await manager.sync()
          assert.deepEqual(registered, [], 'a closed manager cannot create another start reservation')
        }
      } finally { release(); await Promise.allSettled([syncing]) }
    })
  }
}

test('an invalidated preparation cannot clear its replacement reservation', async t => {
  let release, entered, generation = 0
  const stalled = new Promise(resolve => { release = resolve })
  const reached = new Promise(resolve => { entered = resolve })
  const registered = [], recovered = []
  const { root, manager } = await startupScenario(t, {
    watch: dir => { registered.push(dir); return Object.assign(new EventEmitter(), { close() {} }) },
    createProjectSync: () => {
      const id = ++generation
      return {
        ...projectSync(async () => { recovered.push(id) }),
        members: async () => { if (id === 1) { entered(); await stalled }; return ['main.md'] },
      }
    },
  })
  const dir = path.join(root, 'project')
  manager.bindSource('project', dir)
  const first = manager.sync()
  let replacement
  try {
    await reached
    manager.unbindSource('project')
    manager.bindSource('project', dir)
    replacement = manager.sync()
    await delay(30)
    release()
    await Promise.all([first, replacement])
    assert.equal(registered.length, 1, 'only the replacement may register')
    assert.deepEqual(recovered, [2], 'only the replacement may recover')
  } finally { release(); await Promise.allSettled([first, replacement]) }
})

for (const replace of [false, true, 'unchanged']) {
  test(`a queued binding ${replace === 'unchanged' ? 'replaced with identical metadata' : replace ? 'replaced' : 'unbound'} before reservation cannot initialize`, async t => {
    let release
    const stalled = new Promise(resolve => { release = resolve })
    const initialized = [], registered = [], recovered = []
    let paused = 0, allowed = null
    const { root, manager } = await startupScenario(t, {
      ownsSourceDir: dir => !allowed || allowed.has(dir),
      watch: dir => { registered.push(dir); return Object.assign(new EventEmitter(), { close() {} }) },
      createProjectSync: ({ project, documentRoots }) => {
        initialized.push({ project, documentRoots })
        return {
          ...projectSync(async () => { recovered.push(project) }),
          members: async () => {
            if (project !== 'project-4') { paused++; await stalled }
            return ['main.md']
          },
        }
      },
    })
    const dirs = Array.from({ length: 5 }, (_, i) => path.join(root, `project-${i}`))
    dirs.forEach((dir, i) => manager.bindSource(`project-${i}`, dir, { documentRoots: ['old.md'] }))
    const syncing = manager.sync()
    try {
      const deadline = Date.now() + 2000
      while (paused < 2 && Date.now() < deadline) await delay(10)
      assert.equal(paused, 2, 'both local preparation slots are held before the fifth reservation')
      assert.ok(!initialized.some(item => item.project === 'project-4'))
      manager.unbindSource('project-4')
      const replacementRoots = [replace === 'unchanged' ? 'old.md' : 'new.md']
      if (replace) manager.bindSource('project-4', dirs[4], { documentRoots: replacementRoots })
      release()
      await syncing
      assert.ok(!initialized.some(item => item.project === 'project-4'), 'captured stale binding must not initialize')
      assert.ok(!registered.includes(dirs[4]), 'captured stale binding must not register')
      assert.ok(!recovered.includes('project-4'), 'captured stale binding must not recover')
      assert.equal(recovered.length, 4, 'remaining live bindings still recover')
      if (replace) {
        allowed = new Set([dirs[4]])
        await manager.sync()
        assert.deepEqual(initialized.filter(item => item.project === 'project-4'), [{ project: 'project-4', documentRoots: replacementRoots }])
        assert.ok(recovered.includes('project-4'), 'a fresh snapshot starts the replacement normally')
      }
    } finally { release(); await Promise.allSettled([syncing]) }
  })
}

test('linked worktrees and symlink aliases serialize by their real Git common directory', async t => {
  let release
  const stalled = new Promise(resolve => { release = resolve })
  const started = []
  let active = 0, peak = 0
  const { root, manager } = await startupScenario(t, {
    execFile,
    createProjectSync: ({ project }) => projectSync(async () => {
      started.push(project)
      peak = Math.max(peak, ++active)
      try { await stalled } finally { active-- }
    }),
  })
  const repo = path.join(root, 'repo'), worktree = path.join(root, 'worktree'), alias = path.join(root, 'alias')
  const otherWorktree = path.join(root, 'other-worktree')
  await execFile('git', ['init', '-b', 'main', repo])
  await execFile('git', ['-c', 'user.name=Startup check', '-c', 'user.email=startup@example.test', 'commit', '--allow-empty', '-qm', 'base'], { cwd: repo })
  await execFile('git', ['worktree', 'add', '--detach', worktree, 'HEAD'], { cwd: repo })
  await execFile('git', ['worktree', 'add', '--detach', otherWorktree, 'HEAD'], { cwd: repo })
  await symlink(otherWorktree, alias, 'dir')
  manager.bindSource('original', repo)
  manager.bindSource('worktree', worktree)
  manager.bindSource('alias', alias)
  const syncing = manager.sync()
  try {
    const deadline = Date.now() + 10000
    while (!started.length && Date.now() < deadline) await delay(10)
    assert.equal(started.length, 1)
    assert.equal(manager.watchedProjects().length, 3, 'shared-repository watchers must register before network recovery')
    await delay(500)
    assert.equal(started.length, 1, 'all three paths share one repository initialization lock')
  } finally { release(); await syncing }
  assert.equal(started.length, 3)
  assert.equal(peak, 1)
})

test('sync state is answered from the running sync, says saving while a settle runs, and unknown with no runtime', async t => {
  let release
  const settling = new Promise(resolve => { release = resolve })
  let entered
  const reached = new Promise(resolve => { entered = resolve })
  const { root, manager } = await startupScenario(t, {
    createProjectSync: () => ({
      ...projectSync(async () => {}),
      syncState: async () => ({ onWorkBranch: true, unproposed: false, lastProposal: 'abc' }),
      editClusterSettled: async () => { entered(); await settling; return { ok: true, status: 'equal-tree' } },
    }),
  })
  manager.bindSource('paper', path.join(root, 'paper'))
  manager.bindSource('idle', path.join(root, 'idle'))
  await assert.rejects(manager.remoteOperation('missing', 'sync-state'), /not bound on this daemon/)
  assert.deepEqual(await manager.remoteOperation('idle', 'sync-state'), { state: 'unknown', reason: 'idle has no running sync on this daemon' })
  const syncing = manager.sync()
  await reached
  assert.deepEqual(await manager.remoteOperation('paper', 'sync-state'), { state: 'saving' })
  release()
  await syncing
  assert.deepEqual(await manager.remoteOperation('paper', 'sync-state'), { state: 'read', onWorkBranch: true, unproposed: false, lastProposal: 'abc' })
})

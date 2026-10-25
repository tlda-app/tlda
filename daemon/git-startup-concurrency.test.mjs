import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createGitSyncManager } from './git-sync-manager.mjs'

test('a stalled recovery does not prevent later watchers, while startup stays bounded', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tlda-startup-concurrency-'))
  let release
  const stalled = new Promise(resolve => { release = resolve })
  let active = 0, peak = 0
  const started = [], warnings = []
  const manager = createGitSyncManager({
    bindingsFile: path.join(root, 'bindings.json'), daemonId: 'startup-check', server: 'http://unused.test',
    remoteUrlFor: () => 'remote.git',
    execFile: async (_command, args) => ({ stdout: args[0] === 'remote' && args.length === 1 ? 'tlda\n' : 'remote.git\n' }),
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
      editClusterSettled: async () => ({ ok: true, status: 'equal-tree' }),
    }),
    onSourceStartupWarning: warning => warnings.push(warning),
    log: { info() {}, warn() {}, error() {} },
  })
  t.after(async () => { release(); await manager.closeAll(); await rm(root, { recursive: true, force: true }) })
  for (let i = 0; i < 12; i++) manager.bindSource(`project-${i}`, path.join(root, `project-${i}`))
  const syncing = manager.sync().then(() => null, error => error)
  try {
    const deadline = Date.now() + 2000
    while (started.length < 12 && Date.now() < deadline) await delay(10)
    assert.equal(started.length, 12, 'all later projects must start while the first recovery is stalled')
    assert.ok(peak > 1 && peak <= 4, `expected at most four concurrent recoveries, observed ${peak}`)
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
})

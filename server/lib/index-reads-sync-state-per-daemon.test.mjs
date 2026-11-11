/**
 * The index page shows on load every project whose save truly was not
 * published, asking each connected daemon once for all its bindings. Asking
 * only after a `sync-changed` event left a checkout already off its work
 * branch at load with no red row (this morning's five true errors, bregman
 * among them); asking per project cost a daemon round trip per binding.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { projectsSyncHealth } from './source-sync-state.mjs'

const bindings = {
  bregman: [{ daemonKey: 'mini' }],
  paper: [{ daemonKey: 'mini' }],
  notes: [{ daemonKey: 'imac' }],
  away: [{ daemonKey: 'laptop' }],
}

test('a binding already off its work branch at load shows red, with one request per daemon', async () => {
  const asked = []
  const health = await projectsSyncHealth(Object.keys(bindings), {
    bindingsFor: project => bindings[project],
    connected: daemonKey => daemonKey !== 'laptop',
    askDaemonAll: async daemonKey => {
      asked.push(daemonKey)
      if (daemonKey === 'imac') throw new Error('unsupported daemon request source-sync-states')
      return {
        bregman: { state: 'read', onWorkBranch: false, reason: 'bregman is not syncing because this checkout is on refs/heads/main' },
        paper: { state: 'read', onWorkBranch: true, unproposed: false, lastProposal: 'abc' },
      }
    },
    reached: async () => true,
  })
  assert.deepEqual(asked.sort(), ['imac', 'mini'], 'each connected daemon once, however many projects it binds')
  assert.equal(health.bregman.ok, false)
  assert.match(health.bregman.error, /refs\/heads\/main/)
  assert.deepEqual(health.paper, { ok: true, sync: 'published' })
  assert.equal(health.notes.ok, true, 'a daemon without the request is unknown, not red')
  assert.match(health.notes.reason, /unsupported daemon request/)
  assert.match(health.away.reason, /laptop\) is not connected/)
})

test('the projects health route reads sync state in the batch and keeps eight rooms at a time', () => {
  const source = readFileSync(new URL('../routes/projects.mjs', import.meta.url), 'utf8')
  const start = source.indexOf("router.get('/health'")
  const route = source.slice(start, source.indexOf('router.', start + 1))
  assert.match(route, /projectsSyncHealth\?\.\(projects\)/)
  assert.doesNotMatch(route, /locals\??\.projectSyncHealth\b/, 'never the per-project read')
  assert.match(route, /Math\.min\(8, projects\.length\)/)
})

test('readers arriving while a daemon pass is in flight share it', async () => {
  let passes = 0
  const pending = []
  const options = {
    bindingsFor: () => [{ daemonKey: 'mini' }],
    connected: () => true,
    askDaemonAll: () => { passes++; return new Promise(resolve => { pending.push(resolve) }) },
    reached: async () => true,
  }
  const first = projectsSyncHealth(['paper'], options)
  const second = projectsSyncHealth(['paper'], options)
  await new Promise(resolve => setImmediate(resolve))
  for (const finish of pending) finish({ paper: { state: 'read', onWorkBranch: true, unproposed: false } })
  const [a, b] = await Promise.all([first, second])
  assert.equal(passes, 1, 'two concurrent index loads run one pass')
  assert.deepEqual(a, b)
  await projectsSyncHealth(['paper'], { ...options, askDaemonAll: async () => { passes++; return {} } })
  assert.equal(passes, 2, 'a later load, after the pass ended, asks again: nothing is kept')
})

test('the daemon runs one pass however many readers ask while it runs', async () => {
  const { createGitSyncManager } = await import('../../daemon/git-sync-manager.mjs')
  const manager = createGitSyncManager({ bindingsFile: '/nonexistent/bindings.json', daemonId: 'd', server: 'http://unused.test', log: { info() {}, warn() {}, error() {} } })
  try {
    const first = manager.syncStates()
    assert.equal(manager.syncStates(), first, 'the second reader is handed the pass in flight')
    await first
  } finally { await manager.closeAll() }
})

test('tlda doctor reads rooms only, so it starts no pass and answers inside its timeout', () => {
  const route = (() => {
    const source = readFileSync(new URL('../routes/projects.mjs', import.meta.url), 'utf8')
    const start = source.indexOf("router.get('/health'")
    return source.slice(start, source.indexOf('router.', start + 1))
  })()
  assert.match(route, /req\.query\?\.only === 'rooms' \? \{\}/)
  const cli = readFileSync(new URL('../../cli/tlda.mjs', import.meta.url), 'utf8')
  assert.match(cli, /api\('GET', '\/api\/projects\/health\?only=rooms'/)
  assert.doesNotMatch(cli, /api\('GET', '\/api\/projects\/health'[,)]/)
})

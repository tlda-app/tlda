import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { validateDaemonConfigTopLevel } from '../shared/daemon-config-schema.mjs'
import { createJsonlIngestor as currentIngestor } from './jsonl-ingestor.mjs'
import { createGooseSupervisor as currentGooseSupervisor } from './goose-supervisor.mjs'
import { GOOSE_SESSIONS_DB } from '../agent-runtime/goose-kick.mjs'

let createJsonlIngestor = currentIngestor
let createGooseSupervisor = currentGooseSupervisor
if (process.env.JSONL_ROOT_BASELINE_REF) {
  const sourceUrl = new URL('./jsonl-ingestor.mjs', import.meta.url)
  const source = execFileSync('git', ['show', `${process.env.JSONL_ROOT_BASELINE_REF}:daemon/jsonl-ingestor.mjs`], { encoding: 'utf8' })
    .replace(/from '([.][^']+)'/g, (_match, relative) => `from '${new URL(relative, sourceUrl).href}'`)
  ;({ createJsonlIngestor } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`))
  const gooseUrl = new URL('./goose-supervisor.mjs', import.meta.url)
  const gooseSource = execFileSync('git', ['show', `${process.env.JSONL_ROOT_BASELINE_REF}:daemon/goose-supervisor.mjs`], { encoding: 'utf8' })
    .replace(/from '([.][^']+)'/g, (_match, relative) => `from '${new URL(relative, gooseUrl).href}'`)
  ;({ createGooseSupervisor } = await import(`data:text/javascript;base64,${Buffer.from(gooseSource).toString('base64')}`))
}

function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-private-jsonl-'))
  const root = join(dir, 'private')
  const outside = join(dir, 'other-sessions')
  mkdirSync(root)
  mkdirSync(outside)
  const insideFile = join(root, 'inside.jsonl')
  const outsideFile = join(outside, 'outside.jsonl')
  writeFileSync(insideFile, '{}\n')
  writeFileSync(outsideFile, '{}\n')
  const messages = [], roots = [], logs = []
  const rootCallbacks = new Map()
  let agents = []
  let connected = true
  const child = new EventEmitter()
  child.connected = true
  child.send = msg => { messages.push(msg); return true }
  child.kill = () => {}
  const ingestor = createJsonlIngestor({
    configDir: join(dir, 'config'), cursorsFile: join(dir, 'config', 'cursors.json'),
    projectsDir: outside, jsonlTranscriptRoots: [root],
    daemonDir: fileURLToPath(new URL('../bin', import.meta.url)),
    log: { info: line => logs.push(line), warn: line => logs.push(line), error: line => logs.push(line) },
    sendMsg: () => true, sendMsgWithReply: async () => ({}),
    isConnected: () => connected, isServerReady: () => connected,
    getAgents: () => agents, listSessions: async () => ({ sessions: ['fleet-test'] }),
    selectAgentKind: () => 'claude',
    harnessAdapters: {
      claude: { activity: { kind: 'claude', backfillSearch: false } },
      muse: { activity: { kind: 'muse', backfillSearch: false } },
    },
    bufferActivity: () => true, extractActivityEvents: () => [],
    daemonKey: 'test:preview', forkProcess: () => child,
    watchTree: (watchedRoot, onChange) => {
      roots.push(watchedRoot)
      rootCallbacks.set(watchedRoot, onChange)
      const watcher = new EventEmitter()
      watcher.close = () => {}
      return watcher
    },
    museSessionsRoot: outside, museSessionIndexPath: join(outside, 'index.db'),
  })
  t.after(() => { ingestor.shutdown(); rmSync(dir, { recursive: true, force: true }) })
  return {
    root, outside, insideFile, outsideFile, roots, messages, logs, ingestor,
    setAgents: rows => { agents = rows },
    sync: rows => ingestor.sync(rows),
    ambiguousRootChange: () => rootCallbacks.get(root)('rename', null),
    namedRootChange: name => rootCallbacks.get(root)('rename', name),
    disconnect: () => { connected = false; ingestor.teardown() },
    reconnect: () => { connected = true },
    watches: () => messages.filter(msg => msg.type === 'watch').map(msg => msg.jsonlPath),
  }
}

test('configured roots validate; omitted configuration stays omitted; malformed roots fail loudly', () => {
  assert.equal(validateDaemonConfigTopLevel({}).jsonlTranscriptRoots, undefined)
  assert.deepEqual(validateDaemonConfigTopLevel({ jsonlTranscriptRoots: ['/private/sessions'] }).jsonlTranscriptRoots, ['/private/sessions'])
  for (const roots of [[], null, '', ['relative'], [42]]) {
    assert.throws(() => validateDaemonConfigTopLevel({ jsonlTranscriptRoots: roots }), /jsonlTranscriptRoots/)
  }
})

test('explicit roots exclude outside bound paths and symlinks while watching the inside control', async t => {
  const h = harness(t)
  const alias = join(h.root, 'escape.jsonl')
  symlinkSync(h.outsideFile, alias)
  const rows = [h.outsideFile, alias].map((path, i) => ({
    id: `fleet:outside${i}`, session_path: path, session_id: `outside-${i}`, tmux_session: 'fleet-test', daemon_key: 'test:preview',
  }))
  h.setAgents(rows)
  await h.sync(rows)
  await h.ingestor.reconcileDesiredTails()
  assert.deepEqual(h.roots, [h.root])
  assert.deepEqual(h.watches(), [h.insideFile])
})

test('explicit roots do not start the global Muse history walk', t => {
  const h = harness(t)
  assert.equal(h.ingestor.startMuseHistoricalBackfill(), false)
  assert.equal(h.messages.some(msg => msg.jobKind === 'muse-history'), false)
})

test('shutdown during descriptor I/O cannot attach a new transcript watcher', async t => {
  const h = harness(t)
  const open = fs.promises.open
  let entered
  const reading = new Promise(resolve => { entered = resolve })
  let resume
  const paused = new Promise(resolve => { resume = resolve })
  t.mock.method(fs.promises, 'open', async (...args) => {
    entered()
    await paused
    return open(...args)
  })
  const syncing = h.sync([])
  await reading
  h.ingestor.shutdown()
  resume()
  await syncing
  assert.deepEqual(h.watches(), [])
})

test('an ambiguous directory change during discovery remains pending for the next sweep', async t => {
  const h = harness(t)
  const readdir = fs.promises.readdir
  let entered
  const reading = new Promise(resolve => { entered = resolve })
  let resume
  const paused = new Promise(resolve => { resume = resolve })
  let first = true
  t.mock.method(fs.promises, 'readdir', async (...args) => {
    const entries = await readdir(...args)
    if (args[0] === h.root && first) {
      first = false
      entered()
      await paused
    }
    return entries
  })
  const syncing = h.sync([])
  await reading
  const newFile = join(h.root, 'created-during-discovery.jsonl')
  writeFileSync(newFile, '{}\n')
  h.ambiguousRootChange()
  resume()
  await syncing
  assert.deepEqual(h.watches(), [h.insideFile])
  await h.sync([])
  assert.deepEqual(h.watches(), [h.insideFile, newFile])
})

test('separate named batches and a full roster request all survive a pending discovery', async t => {
  const h = harness(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const readdir = fs.promises.readdir
  let entered, resume
  const reading = new Promise(resolve => { entered = resolve })
  const paused = new Promise(resolve => { resume = resolve })
  let first = true
  t.mock.method(fs.promises, 'readdir', async (...args) => {
    const entries = await readdir(...args)
    if (args[0] === h.root && first) {
      first = false
      entered()
      await paused
    }
    return entries
  })
  const syncing = h.sync([])
  await reading
  const a = join(h.root, 'new-a.jsonl'), b = join(h.root, 'new-b.jsonl')
  writeFileSync(a, '{}\n')
  h.namedRootChange('new-a.jsonl')
  t.mock.timers.tick(50)
  const bound = join(h.root, 'new-bound.jsonl')
  writeFileSync(bound, '{}\n')
  const rows = [{ id: 'fleet:new', session_path: bound, session_id: 'new-bound', tmux_session: 'fleet-test', daemon_key: 'test:preview' }]
  h.setAgents(rows)
  const rosterSync = h.sync(rows)
  writeFileSync(b, '{}\n')
  h.namedRootChange('new-b.jsonl')
  t.mock.timers.tick(50)
  resume()
  await syncing
  await rosterSync
  assert.deepEqual(h.watches().sort(), [h.insideFile, a, b, bound].sort())
})

for (const reconnectBeforeRead of [false, true]) {
  test(`teardown invalidates in-flight and queued discovery; early reconnect=${reconnectBeforeRead}`, async t => {
    const h = harness(t)
    const open = fs.promises.open
    let entered, resume
    const reading = new Promise(resolve => { entered = resolve })
    const paused = new Promise(resolve => { resume = resolve })
    let first = true
    t.mock.method(fs.promises, 'open', async (...args) => {
      if (first) {
        first = false
        entered()
        await paused
      }
      return open(...args)
    })
    const syncing = h.sync([])
    await reading
    const queued = h.sync([])
    h.disconnect()
    if (reconnectBeforeRead) h.reconnect()
    resume()
    await syncing
    await queued
    assert.deepEqual(h.watches(), [])
    h.reconnect()
    await h.sync([])
    assert.deepEqual(h.watches(), [h.insideFile])
  })
}

test('the configured boundary holds Goose polling and turn reads before opening its global database', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const checked = []
  const supervisor = createGooseSupervisor({
    transcriptPathAllowed: file => { checked.push(file); return false },
    getAgents: () => { throw new Error('outside boundary reached polling') },
    harnessForAgent: () => { throw new Error('outside boundary reached turn reads') },
  })
  supervisor.startActivityPolling()
  t.mock.timers.tick(3000)
  await supervisor.kickSweep([{ id: 'fleet:test', tmux_session: 'test' }])
  assert.deepEqual(checked, [GOOSE_SESSIONS_DB, GOOSE_SESSIONS_DB])
})

test('omitted boundary retains the existing Goose polling and sweep entry paths', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const supervisor = createGooseSupervisor({
    getAgents: () => { throw new Error('poll reached') },
    harnessForAgent: () => { throw new Error('sweep reached') },
  })
  supervisor.startActivityPolling()
  assert.throws(() => t.mock.timers.tick(3000), /poll reached/)
  await assert.rejects(supervisor.kickSweep([{ id: 'fleet:test', tmux_session: 'test' }]), /sweep reached/)
})

test('the public preview snippet declares roots and polling without private deployment values', () => {
  const source = readFileSync(new URL('../config/examples/daemon-preview.yaml', import.meta.url), 'utf8')
  const config = validateDaemonConfigTopLevel(parse(source))
  assert.equal(config.statusScanSeconds, 3)
  assert.equal(config.jsonlTranscriptRoots.length, 1)
  assert.equal(config.environments.values['preview-store'].database, 'https://preview.example.test:8443')
  assert.equal(config.environments.values['preview-store'].licenseKey, '')
})

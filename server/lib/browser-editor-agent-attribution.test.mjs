import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import * as Y from 'yjs'

import { pwSetupUrl, myFleetAgentActor } from '../../cli/lib/pw.mjs'
import { resolveBrowserEditorActor } from '../../shared/browser-editor-actor.mjs'
import { createGitSyncManager } from '../../daemon/git-sync-manager.mjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { completedBuildEvent, publishBuildCompletion } from './build-completion.mjs'
import { parseActorTrailers } from '../../shared/revision-actor-trailers.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })

test('pwSetupUrl and resolveBrowserEditorActor preserve the real editing agent while ignoring pwAgent outside pw=1', () => {
  const fleetUrl = pwSetupUrl(['--project', 'deck'], 'https://tlda.example.test', {
    FLEET_ID: 'fleet:eedef970',
    FLEET_NAME: 'app-lead-astra',
    AGENT_WIN: 'win-0',
  })
  const parsedFleet = new URL(fleetUrl)
  assert.equal(parsedFleet.searchParams.get('pw'), '1')
  assert.equal(parsedFleet.searchParams.get('pwAgent'), 'fleet:eedef970')
  assert.equal(
    resolveBrowserEditorActor({ search: parsedFleet.search, fallback: 'fleet:fleet_eedef970' }),
    'fleet:eedef970',
  )

  const namedUrl = pwSetupUrl(['--project', 'deck'], 'https://tlda.example.test', {
    TLDA_PW_AS: 'app-lead-astra',
  })
  const parsedNamed = new URL(namedUrl)
  assert.equal(parsedNamed.searchParams.get('pwAgent'), 'app-lead-astra')
  assert.equal(
    resolveBrowserEditorActor({ search: parsedNamed.search, fallback: 'fleet:app-lead-astra' }),
    'app-lead-astra',
  )

  assert.equal(myFleetAgentActor({ USER: 'operator' }), null)
  const localUrl = pwSetupUrl(['--project', 'deck'], 'https://tlda.example.test', { USER: 'operator' })
  assert.equal(new URL(localUrl).searchParams.get('pwAgent'), null)

  // Ordinary human tabs without pw=1 never accept pwAgent overrides.
  assert.equal(
    resolveBrowserEditorActor({ search: '?project=deck&pwAgent=fleet:eedef970', fallback: 'fleet:person' }),
    'fleet:person',
  )
})

test('source-room WebSocket edit/flush stamps the resolved agent and publishBuildCompletion normalizes friendly names to canonical fleet IDs', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-browser-agent-edit-')))
  const remote = join(root, 'server.git')
  const projectsDir = join(root, 'projects')
  const working = join(projectsDir, 'deck', '.source-room', 'working')
  await git(root, ['init', '--bare', remote])
  mkdirSync(join(working, 'decks'), { recursive: true })
  await git(working, ['init', '-b', 'main'])
  await git(working, ['config', 'user.name', 'source-room'])
  await git(working, ['config', 'user.email', 'room@tlda'])

  const watcher = new EventEmitter()
  watcher.add = () => {}
  watcher.unwatch = async () => {}
  watcher.close = async () => {}
  const quiet = { info() {}, warn() {}, error() {} }
  let daemon = null
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'),
    daemonId: 'source-room:deck',
    server: 'http://unused.test',
    remoteUrlFor: () => remote,
    quietMs: 10,
    watch: () => watcher,
    log: quiet,
    resolveProposalActor: ({ project, members }) => {
      const actor = daemon.editorFor(project, members)
      return actor ? { actor } : { unknown: 'browser-actor-unwired' }
    },
  })
  daemon = createSourceRoomDaemon({
    projectDir: project => join(projectsDir, project),
    readProject: async name => ({ name, mainFile: 'decks/topic.qmd' }),
    sourceLifecycleStore: async () => ({
      gitRepository: async () => ({ head: async () => null }),
      readCurrentFile: async () => null,
      readRevisionFile: async () => Buffer.from(''),
    }),
    readClientSourceManifest: async () => ['decks/topic.qmd'],
    gitSyncManagerForProject: () => manager,
    serializedPublication: async (_project, operation) => operation(),
    pushDelayMs: 5,
    log: quiet,
  })

  try {
    const setupUrl = pwSetupUrl(['--project', 'deck'], 'https://tlda.example.test', {
      TLDA_PW_AS: 'app-lead-astra',
    })
    const editedBy = resolveBrowserEditorActor({
      search: new URL(setupUrl).search,
      fallback: 'fleet:app-lead-astra',
    })
    assert.equal(editedBy, 'app-lead-astra')

    const ws = new EventEmitter()
    const outbound = []
    ws.readyState = 1
    ws.send = raw => outbound.push(JSON.parse(String(raw)))
    ws.close = () => { ws.readyState = 3 }

    await daemon.handleSocket('deck', 'decks/topic.qmd', ws, { editedBy: null })
    const syncMsg = outbound.find(m => m.type === 'sync')
    assert.ok(syncMsg, 'room emitted initial sync')

    const clientDoc = new Y.Doc()
    Y.applyUpdate(clientDoc, Buffer.from(syncMsg.update, 'base64'))
    clientDoc.getText('source').insert(0, '## Slide\n\nBody\n')
    const update = Buffer.from(Y.encodeStateAsUpdate(clientDoc)).toString('base64')

    ws.emit('message', JSON.stringify({ type: 'update', update }))
    // Flush carries editedBy (matching transcriptDocument and post-login flushes).
    ws.emit('message', JSON.stringify({ type: 'flush', editedBy }))

    const deadline = Date.now() + 15_000
    let proposals = []
    while (Date.now() < deadline) {
      proposals = (await git(remote, ['for-each-ref', '--format=%(objectname)', 'refs/tlda/proposals/'])).stdout
        .split('\n').filter(Boolean)
      if (proposals.length) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.ok(proposals.length, 'the WebSocket browser save reached the remote as a proposal')
    const revisionSha = proposals[0]
    const trailers = parseActorTrailers((await git(remote, ['log', '-1', '--format=%B', revisionSha])).stdout)
    assert.equal(trailers.actor, 'app-lead-astra')
    assert.equal(trailers.daemon, 'source-room:deck')

    // Store holds both the synthetic human tab row (id: fleet:app-lead-astra)
    // and the real editing agent (id: fleet:eedef970, friendly_name: app-lead-astra),
    // plus a concurrent reader (id: fleet:reader).
    const rows = [
      { id: 'fleet:app-lead-astra', friendly_name: 'app-lead-astra-2', human: true, dead: false },
      { id: 'fleet:eedef970', friendly_name: 'app-lead-astra', human: false, dead: false },
      { id: 'fleet:reader', friendly_name: 'deck-reader', human: false, dead: false },
    ]
    const pushed = []
    const store = {
      async findAgent(query) {
        return rows.find(r => r.id === query) || rows.find(r => !r.dead && r.friendly_name === query) || null
      },
      async insertEventRecord(record) {
        return { ...record, id: 99, timestamp: '2026-11-20T19:30:00.000Z' }
      },
    }
    const buildHash = 'b'.repeat(40)
    const event = completedBuildEvent({
      name: 'deck',
      hash: buildHash,
      sourceRevision: revisionSha,
      acceptSeq: 42,
      revisionActor: { actor: trailers.actor, actorDaemon: trailers.daemon },
      pages: [{
        file: 'decks/topic.html',
        source: { file: 'decks/topic.qmd' },
        slides: [{}],
        build: { project: 'deck', branch: 'main', buildId: 'b-1', sourceRevision: revisionSha },
      }],
    })
    await publishBuildCompletion(event, {
      store,
      push: rec => pushed.push(rec),
      noteUnattributed: () => true,
      tellAppLane: () => {},
    })
    assert.equal(pushed.length, 1)
    assert.equal(pushed[0].metadata.actor, 'fleet:eedef970', 'normalized to canonical agent ID for store-agents-by-ids')
    assert.equal(pushed[0].metadata.actorIsAgent, true)
    assert.deepEqual(pushed[0].to, [], 'completion event never broadcasts directly to readers')
  } finally {
    await manager.closeAll()
    daemon.closeAll()
    rmSync(root, { recursive: true, force: true })
  }
})

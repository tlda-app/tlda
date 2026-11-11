// A save through the source room names its editor on the revision.
//
// 2026-11-10: 786 of nsw-precision-nov05's saves between 18:55Z and 20:42Z
// were written by `source-room:nsw-precision-nov05` and stamped
// `Tlda-Actor-Unknown: browser-actor-unwired`: a person typing in the browser
// editor, whose `editedBy` the server dropped. Every build card for them had
// no saver and fell back to the app lane.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { createGitSyncManager } from '../../daemon/git-sync-manager.mjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { parseActorTrailers } from '../../shared/revision-actor-trailers.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })

async function roomSave(editedBy) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-room-editor-')))
  const remote = join(root, 'server.git')
  const projectsDir = join(root, 'projects')
  const working = join(projectsDir, 'paper', '.source-room', 'working')
  await git(root, ['init', '--bare', remote])
  mkdirSync(working, { recursive: true })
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
    daemonId: 'source-room:paper',
    server: 'http://unused.test',
    remoteUrlFor: () => remote,
    quietMs: 10,
    watch: () => watcher,
    log: quiet,
    // The same resolver unified-server.mjs gives the source-room manager.
    resolveProposalActor: ({ project, members }) => {
      const actor = daemon.editorFor(project, members)
      return actor ? { actor } : { unknown: 'browser-actor-unwired' }
    },
  })
  daemon = createSourceRoomDaemon({
    projectDir: project => join(projectsDir, project),
    readProject: async name => ({ name, mainFile: 'main.md' }),
    sourceLifecycleStore: async () => ({
      gitRepository: async () => ({ head: async () => null }),
      readCurrentFile: async () => null,
      readRevisionFile: async () => Buffer.from(''),
    }),
    readClientSourceManifest: async () => ['main.md'],
    gitSyncManagerForProject: () => manager,
    serializedPublication: async (_project, operation) => operation(),
    pushDelayMs: 5,
    log: quiet,
  })
  try {
    const answer = await daemon.submitFiles('paper', {
      files: [{ path: 'main.md', content: '# paper\n\nfirst words\n' }],
      ...(editedBy ? { editedBy } : {}),
    })
    assert.equal(answer.status, 202, `the save was accepted: ${JSON.stringify(answer)}`)
    const deadline = Date.now() + 30_000
    let proposals = []
    while (Date.now() < deadline) {
      proposals = (await git(remote, ['for-each-ref', '--format=%(objectname)', 'refs/tlda/proposals/'])).stdout
        .split('\n').filter(Boolean)
      if (proposals.length) break
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    assert.ok(proposals.length, 'the save reached the remote as a proposal')
    return parseActorTrailers((await git(remote, ['log', '-1', '--format=%B', proposals[0]])).stdout)
  } finally {
    await manager.closeAll()
    daemon.closeAll()
  }
}

test('a browser save stamps the editor it names', async () => {
  const trailers = await roomSave('fleet:dan')
  assert.equal(trailers.actor, 'fleet:dan', JSON.stringify(trailers))
})

test('a save that names nobody still stamps the gap', async () => {
  const trailers = await roomSave(null)
  assert.equal(trailers.actor ?? null, null, JSON.stringify(trailers))
  assert.equal(trailers.unknown, 'browser-actor-unwired')
})

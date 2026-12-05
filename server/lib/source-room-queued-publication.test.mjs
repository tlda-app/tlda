import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitSyncManager } from '../../daemon/git-sync-manager.mjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { publishBuildInstance } from './build-dispatch.mjs'
import { initProjectStore, closeProjectStore, createProject, sourceLifecycleStore } from './project-store.mjs'
import { buildTreeMessageBody } from '../../shared/build-tree-trailers.mjs'
import { parseGuardedSourcePinTrailer } from '../../shared/guarded-source-pin-trailers.mjs'

const execFile = promisify(execFileCb)
const quiet = { info() {}, warn() {}, error() {} }

test('queued ordinary room snapshots publish in order while competing and explicitly pinned proposals remain protected', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-room-queued-'))
  const name = 'paper'
  const working = join(root, name, '.source-room', 'working')
  const store = join(root, 'store')
  let daemon, manager
  try {
    await initProjectStore(store)
    createProject({ name, documentRoots: [{ path: 'doc.qmd', format: 'qmd' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const repository = await lifecycle.gitRepository()
    const remote = join(store, name, '.source-lifecycle', 'git')
    mkdirSync(working, { recursive: true })
    const git = async (...args) => (await execFile('git', args, { cwd: working, encoding: 'utf8' })).stdout.trimEnd()
    await git('init', '-b', 'tlda/paper')
    await git('config', 'user.name', 'test author')
    await git('config', 'user.email', 'author@example.test')
    writeFileSync(join(working, 'doc.qmd'), '# Paper\n\nOriginal sentence.\n')
    await git('add', '.')
    await git('commit', '-qm', 'Initial inputs')
    const full = await git('rev-parse', 'HEAD')
    const base = await git('commit-tree', 'HEAD^{tree}', '-p', full, '-m', `Initial source\n\n${buildTreeMessageBody(full)}`)
    await git('push', remote, `${base}:refs/tlda/source/paper`)
    await git('reset', '--hard', base)
    const proposals = []
    manager = createGitSyncManager({
      bindingsFile: join(root, 'bindings.json'), daemonId: 'queued-test', server: 'http://unused.test',
      remoteUrlFor: () => remote, preserveAcceptedBuildTree: true, automaticEdits: false,
      recoveryOperation: 'edit', log: quiet,
      onProposalSubmitted: async event => { proposals.push(event.revision) },
    })
    let publication = Promise.resolve()
    daemon = createSourceRoomDaemon({
      projectDir: project => join(root, project), readProject: async () => ({ name, mainFile: 'doc.qmd' }),
      sourceLifecycleStore: async () => ({ gitRepository: async () => ({
        head: () => repository.head(name),
        readManifest: async revision => (await git('ls-tree', '-r', revision)).split('\n').map(line => {
          const [header, path] = line.split('\t'); const [mode, , sha256] = header.split(' ')
          return { path, mode, sha256 }
        }),
        readBlobBytes: async sha => (await execFile('git', ['cat-file', '-p', sha], { cwd: working, encoding: 'buffer' })).stdout,
      }) }),
      serializedPublication: (_project, operation) => {
        const result = publication.then(operation); publication = result.catch(() => {}); return result
      },
      readClientSourceManifest: async () => ['doc.qmd'], gitSyncManagerForProject: () => manager,
      pushDelayMs: 60_000, log: quiet,
    })
    const room = await daemon.getRoom(name, 'doc.qmd')
    const append = text => room.ydoc.transact(() => room.ytext.insert(room.ytext.length, text))
    append('First ordinary edit.\n')
    await daemon.flushRoom(room)
    const first = proposals.at(-1)
    append('Second ordinary edit.\n')
    await daemon.flushRoom(room)
    const second = proposals.at(-1)
    assert.notEqual(first, second)
    await git('merge-base', '--is-ancestor', first, second)
    const publish = async revision => {
      const instance = join(root, `instance-${revision}`)
      mkdirSync(join(instance, 'source'), { recursive: true })
      const source = (await execFile('git', ['--git-dir', remote, 'show', `${revision}:doc.qmd`], { encoding: 'utf8' })).stdout
      writeFileSync(join(instance, 'source', 'doc.qmd'), source)
      return publishBuildInstance(name, revision, null, instance, [], ['source'])
    }
    assert.equal((await publish(first)).published, true)
    const later = await publish(second)
    assert.equal(later.published, true, `a queued descendant must publish after its earlier checkpoint: ${JSON.stringify(later)}`)
    assert.match(readFileSync(join(store, name, 'source', 'doc.qmd'), 'utf8'), /First ordinary edit\.\nSecond ordinary edit\./)
    await daemon.headChanged(name, second)
    assert.equal(room.blocked, false)
    const competing = await repository.acceptRevision({ project: name, parent: base,
      files: [{ path: 'doc.qmd', content: '# Paper\n\nCompeting text.\n' }], message: 'Independent competing edit' })
    const rejected = await publish(competing)
    assert.equal(rejected.published, false)
    assert.equal(rejected.stale, true, 'the actual publisher still rejects a non-descendant proposal')
    assert.equal(await repository.head(name), second)
    const choice = room.ytext.toString() + 'Explicit chosen text.\n'
    assert.equal((await daemon.submitFiles(name, { expectedRevision: second, files: [{ path: 'doc.qmd', content: choice }] })).status, 202)
    const explicit = proposals.at(-1)
    const pin = parseGuardedSourcePinTrailer(await git('log', '-1', '--format=%B', explicit))
    assert.equal(pin.present, true)
    assert.equal(pin.pin, second)
    const peer = await repository.acceptRevision({ project: name, parent: second,
      files: [{ path: 'doc.qmd', content: '# Paper\n\nNew peer text.\n' }], message: 'New peer edit' })
    assert.equal((await publish(peer)).published, true)
    const refused = await publish(explicit)
    assert.equal(refused.refused, true, 'explicit choices retain the exact accepted-head pin')
    assert.match(refused.reason, /guarded write pinned accepted head/)
    assert.equal(await repository.head(name), peer)
  } finally {
    daemon?.closeAll()
    await manager?.closeAll()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})

// Two people with the same file open share one room. Each editor's save
// trigger sends `flush` on its own schedule (typing pause, leaving the editor,
// Cmd-S), so the room receives flushes from both, including one while the
// other's submission is still on its way to being accepted. None of that is a
// conflict: every edit is in the room's one text, and each accepted revision is
// the room's own.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Y from 'yjs'
import { createGitSyncManager } from '../../daemon/git-sync-manager.mjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { publishBuildInstance } from './build-dispatch.mjs'
import { initProjectStore, closeProjectStore, createProject, sourceLifecycleStore } from './project-store.mjs'
import { buildTreeMessageBody } from '../../shared/build-tree-trailers.mjs'

const execFile = promisify(execFileCb)
const quiet = { info() {}, warn() {}, error() {} }
const settle = ms => new Promise(resolve => setTimeout(resolve, ms))

// A browser editor as the room sees it: a socket whose Y.Doc follows the room.
function editor(name) {
  const ws = new EventEmitter()
  const doc = new Y.Doc()
  const statuses = []
  ws.readyState = 1
  ws.close = () => {}
  ws.send = data => {
    const message = JSON.parse(String(data))
    if (typeof message.update === 'string') Y.applyUpdate(doc, Buffer.from(message.update, 'base64'), 'room')
    if (message.type === 'status' || message.type === 'error') statuses.push(message)
  }
  const send = before => ws.emit('message', JSON.stringify({ type: 'update', update: Buffer.from(Y.encodeStateAsUpdate(doc, before)).toString('base64') }))
  return {
    name, ws, doc, statuses,
    text: () => doc.getText('source').toString(),
    insertAfter(anchor, line) {
      const text = doc.getText('source')
      const at = text.toString().indexOf(anchor)
      assert.ok(at >= 0, `${name}: ${JSON.stringify(anchor)} is in the text`)
      const before = Y.encodeStateVector(doc)
      text.insert(at + anchor.length, line)
      send(before)
    },
    flush: () => ws.emit('message', JSON.stringify({ type: 'flush' })),
  }
}

test('two editors in one room both save on their own schedule without a conflict', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-room-two-editors-'))
  const name = 'deck'
  const file = 'deck.qmd'
  const working = join(root, name, '.source-room', 'working')
  const store = join(root, 'store')
  let daemon, manager
  const skip = editor('skip')
  const dan = editor('dan')
  try {
    await initProjectStore(store)
    createProject({ name, documentRoots: [{ path: file, format: 'qmd' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const repository = await lifecycle.gitRepository()
    const remote = join(store, name, '.source-lifecycle', 'git')
    mkdirSync(working, { recursive: true })
    const git = async (...args) => (await execFile('git', args, { cwd: working, encoding: 'utf8' })).stdout.trimEnd()
    await git('init', '-b', 'tlda/deck')
    await git('config', 'user.name', 'test author')
    await git('config', 'user.email', 'author@example.test')
    writeFileSync(join(working, file), '# Section\n\n## First slide\n\n- a bullet\n\n## Second slide\n\n- another bullet\n')
    await git('add', '.')
    await git('commit', '-qm', 'Initial inputs')
    const full = await git('rev-parse', 'HEAD')
    const base = await git('commit-tree', 'HEAD^{tree}', '-p', full, '-m', `Initial source\n\n${buildTreeMessageBody(full)}`)
    await git('push', remote, `${base}:refs/tlda/source/deck`)
    await git('reset', '--hard', base)
    const proposals = []
    manager = createGitSyncManager({
      bindingsFile: join(root, 'bindings.json'), daemonId: 'two-editors-test', server: 'http://unused.test',
      remoteUrlFor: () => remote, preserveAcceptedBuildTree: true, automaticEdits: false,
      recoveryOperation: 'edit', log: quiet,
      onProposalSubmitted: async event => { proposals.push(event.revision) },
    })
    let publication = Promise.resolve()
    daemon = createSourceRoomDaemon({
      projectDir: project => join(root, project), readProject: async () => ({ name, mainFile: file }),
      sourceLifecycleStore: async () => ({ gitRepository: async () => ({
        head: () => repository.head(name),
        isAncestor: (a, b) => repository.isAncestor(a, b),
        readManifest: async revision => (await git('ls-tree', '-r', revision)).split('\n').map(line => {
          const [header, path] = line.split('\t'); const [mode, , sha256] = header.split(' ')
          return { path, mode, sha256 }
        }),
        readBlobBytes: async sha => (await execFile('git', ['cat-file', '-p', sha], { cwd: working, encoding: 'buffer' })).stdout,
      }) }),
      serializedPublication: (_project, operation) => {
        const result = publication.then(operation); publication = result.catch(() => {}); return result
      },
      readClientSourceManifest: async () => [file], gitSyncManagerForProject: () => manager,
      pushDelayMs: 5, log: quiet,
    })
    const publish = async revision => {
      const instance = join(root, `instance-${revision}`)
      mkdirSync(join(instance, 'source'), { recursive: true })
      const source = (await execFile('git', ['--git-dir', remote, 'show', `${revision}:${file}`], { encoding: 'utf8' })).stdout
      writeFileSync(join(instance, 'source', file), source)
      const result = await publishBuildInstance(name, revision, null, instance, [], ['source'])
      assert.equal(result.published, true, `${revision} publishes: ${JSON.stringify(result)}`)
      await daemon.headChanged(name, revision)
    }
    const until = async (what, done) => {
      for (let i = 0; i < 200 && !done(); i++) await settle(25)
      assert.ok(done(), what)
    }

    await daemon.handleSocket(name, file, skip.ws, { editedBy: 'skip' })
    await daemon.handleSocket(name, file, dan.ws, { editedBy: 'dan' })
    await until('both editors open on the committed text', () => skip.text().includes('another bullet') && dan.text() === skip.text())

    // Both type on different slides, then both pauses run out together.
    skip.insertAfter('- a bullet\n', '- skip adds this\n')
    dan.insertAfter('- another bullet\n', '- dan adds this\n')
    skip.flush()
    dan.flush()
    await until('the two flushes are submitted', () => proposals.length >= 1)
    await settle(300)

    // Dan keeps typing and saves again before Skip's save is accepted.
    dan.insertAfter('## Second slide\n', '\n::: {.notes}\nDan\'s note.\n:::\n')
    dan.flush()
    await until('the later save is submitted', () => proposals.length >= 2)

    // Skip saves the same text again (Cmd-S with nothing new).
    skip.flush()
    await settle(300)

    for (const revision of [...proposals]) await publish(revision)
    await settle(300)
    // Anything a head change asked for is submitted and accepted too.
    for (let round = 0; round < 3 && (await repository.head(name)) !== proposals.at(-1); round++) {
      await publish(proposals.at(-1))
      await settle(300)
    }

    const accepted = readFileSync(join(store, name, 'source', file), 'utf8')
    for (const line of ['- skip adds this\n', '- dan adds this\n', 'Dan\'s note.\n']) {
      assert.ok(accepted.includes(line), `the accepted source carries ${JSON.stringify(line)}:\n${accepted}`)
    }
    assert.equal(skip.text(), accepted, 'Skip\'s editor shows the accepted text')
    assert.equal(dan.text(), accepted, 'Dan\'s editor shows the accepted text')
    for (const person of [skip, dan]) {
      const bad = person.statuses.filter(message => message.type === 'error' || ['conflict', 'error', 'waiting'].includes(message.status))
      assert.deepEqual(bad, [], `${person.name}'s editor was told nothing alarming`)
      assert.equal(person.statuses.at(-1)?.status, 'synced', `${person.name}'s editor ends synced: ${JSON.stringify(person.statuses)}`)
    }
  } finally {
    daemon?.closeAll()
    await manager?.closeAll()
    await closeProjectStore()
    skip.doc.destroy()
    dan.doc.destroy()
    rmSync(root, { recursive: true, force: true })
  }
})

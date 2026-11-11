import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitSyncManager } from '../../daemon/git-sync-manager.mjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { buildTreeMessageBody, parseBuildTreeTrailer } from '../../shared/build-tree-trailers.mjs'

const execFile = promisify(execFileCb)
const quiet = { info() {}, warn() {}, error() {} }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

test('real room manager never publishes a held file through watch, index, startup, mirror or a healthy save', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-room-manager-hold-'))
  const working = join(root, 'paper', '.source-room', 'working')
  const remote = join(root, 'remote.git')
  mkdirSync(working, { recursive: true })
  const git = async (...args) => (await execFile('git', args, { cwd: working, encoding: 'utf8' })).stdout.trimEnd()
  const remoteGit = async (...args) => (await execFile('git', ['--git-dir', remote, ...args], { encoding: 'utf8' })).stdout.trimEnd()
  await git('init', '--bare', remote)
  await git('init', '-b', 'tlda/paper')
  await git('config', 'user.name', 'test author')
  await git('config', 'user.email', 'author@example.test')
  const original = '# Paper\n\nOriginal sentence.\n\n{{< include part.qmd >}}\n'
  writeFileSync(join(working, 'doc.qmd'), original)
  writeFileSync(join(working, 'part.qmd'), 'Original include.\n')
  writeFileSync(join(working, 'theme.scss'), 'body { color: black; }\n')
  await git('add', '.')
  await git('commit', '-qm', 'Initial inputs')
  const full = await git('rev-parse', 'HEAD')
  const base = await git('commit-tree', 'HEAD^{tree}', '-p', full, '-m', `Initial source\n\n${buildTreeMessageBody(full)}`)
  await git('push', remote, `${base}:refs/tlda/source/paper`)
  await git('reset', '--hard', base)
  let accepted = base
  const proposals = []
  let duringSubmission = null
  let acceptProposals = true
  let daemon
  let documentRoots = [{ path: 'doc.qmd', format: 'qmd' }]
  const makeManager = () => createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'source-room-test', server: 'http://unused.test',
    remoteUrlFor: () => remote, preserveAcceptedBuildTree: true, automaticEdits: false,
    recoveryOperation: 'edit', log: quiet,
    onProposalSubmitted: async event => {
      duringSubmission?.()
      proposals.push(event.revision)
      if (acceptProposals) {
        await remoteGit('update-ref', 'refs/tlda/source/paper', event.revision)
        accepted = event.revision
      }
    },
  })
  let manager = makeManager()
  const repository = {
    head: async () => accepted,
    readManifest: async revision => (await git('ls-tree', '-r', revision)).split('\n').map(line => {
      const [header, path] = line.split('\t')
      const [mode, , sha256] = header.split(' ')
      return { path, mode, sha256 }
    }),
    readBlobBytes: async sha => (await execFile('git', ['cat-file', '-p', sha], { cwd: working, encoding: 'buffer' })).stdout,
  }
  let publication = Promise.resolve()
  daemon = createSourceRoomDaemon({
    projectDir: project => join(root, project), readProject: async name => ({ name, mainFile: 'doc.qmd', documentRoots }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => repository }),
    serializedPublication: (_project, operation) => {
      const result = publication.then(operation)
      publication = result.catch(() => {})
      return result
    },
    readClientSourceManifest: async () => ['doc.qmd', 'part.qmd'],
    gitSyncManagerForProject: () => manager, pushDelayMs: 60_000, log: quiet,
  })
  t.after(async () => { daemon.closeAll(); await manager.closeAll(); rmSync(root, { recursive: true, force: true }) })
  const room = await daemon.getRoom('paper', 'doc.qmd')
  const healthy = await daemon.getRoom('paper', 'part.qmd')
  const draft = original.replace('Original sentence.', 'Browser draft.')
  room.ydoc.transact(() => { room.ytext.delete(0, room.ytext.length); room.ytext.insert(0, draft) })
  const incomingText = original.replace('Original sentence.', 'Incoming native sentence.')
  // Build an actual competing Git revision without materializing it over the draft.
  const incomingFile = join(root, 'incoming.qmd')
  writeFileSync(incomingFile, incomingText)
  const blob = await git('hash-object', '-w', incomingFile)
  const index = join(root, 'incoming.index')
  const indexedGit = async (...args) => (await execFile('git', args, { cwd: working, env: { ...process.env, GIT_INDEX_FILE: index }, encoding: 'utf8' })).stdout.trim()
  await indexedGit('read-tree', base)
  await indexedGit('update-index', '--cacheinfo', `100644,${blob},doc.qmd`)
  const tree = await indexedGit('write-tree')
  const incomingInputs = await git('commit-tree', tree, '-p', full, '-m', 'Native inputs')
  const incoming = await git('commit-tree', tree, '-p', base, '-p', incomingInputs, '-m', `Native source\n\n${buildTreeMessageBody(incomingInputs)}`)
  await git('push', remote, `${incoming}:refs/tlda/source/paper`)
  accepted = incoming
  await daemon.headChanged('paper', incoming)
  assert.equal(room.blocked, true)
  room.ydoc.transact(() => room.ytext.insert(room.ytext.length, 'Continued held typing.\n'))
  await git('add', 'doc.qmd')
  await manager.closeAll()
  manager = makeManager()
  await manager.sync([{ name: 'paper', mainFile: 'doc.qmd' }])
  await manager.headChanged('paper', incoming)
  await pause(1000)
  assert.equal(accepted, incoming, 'draft persistence, staging, startup and mirroring cannot publish a held choice')
  assert.equal(proposals.length, 0)
  const heldText = room.ytext.toString()
  healthy.ydoc.transact(() => healthy.ytext.insert(healthy.ytext.length, 'Healthy edit.\n'))
  duringSubmission = () => {
    healthy.ydoc.transact(() => healthy.ytext.insert(healthy.ytext.length, 'Typing while Git submits.\n'))
    duringSubmission = null
  }
  await daemon.flushRoom(healthy)
  assert.equal(proposals.length, 1, 'a healthy file still submits through the actual manager')
  assert.equal(await git('show', `${accepted}:doc.qmd`), incomingText.trimEnd())
  const healthyInputs = parseBuildTreeTrailer(await git('log', '-1', '--format=%B', accepted))
  assert.equal(await git('show', `${healthyInputs}:doc.qmd`), incomingText.trimEnd(), 'build inputs cannot contain the held draft either')
  assert.equal(room.ytext.toString(), heldText)
  assert.equal(readFileSync(join(working, 'doc.qmd'), 'utf8'), heldText)
  assert.equal(room.blocked, true)
  assert.equal(readFileSync(join(working, 'part.qmd'), 'utf8'), healthy.ytext.toString(), 'snapshot publication cannot overwrite newer typing')
  assert.match(healthy.ytext.toString(), /Typing while Git submits\./)
  assert.doesNotMatch(await git('show', `${accepted}:part.qmd`), /Typing while Git submits\./, 'the first immutable snapshot contains only its approved bytes')
  assert.equal(await git('show', 'HEAD^2:doc.qmd'), heldText.trimEnd(), 'held bytes remain in preservation history')
  await daemon.headChanged('paper', accepted)
  assert.equal(room.blocked, true, 'a healthy file revision does not resolve a held file')
  room.ydoc.transact(() => room.ytext.insert(room.ytext.length, 'Still holding after healthy acceptance.\n'))
  await daemon.flushRoom(room)
  assert.equal(proposals.length, 1, 'a later flush still cannot choose the held side')
  await daemon.flushRoom(healthy)
  await daemon.headChanged('paper', accepted)
  assert.equal(proposals.length, 2)
  assert.match(await git('show', `${accepted}:part.qmd`), /Typing while Git submits\./)
  assert.equal(await git('show', `${accepted}:doc.qmd`), incomingText.trimEnd())
  assert.equal(room.blocked, true)
  const chosenText = room.ytext.toString()
  const resolved = await daemon.submitFiles('paper', { expectedRevision: accepted, files: [{ path: 'doc.qmd', content: chosenText }] })
  assert.equal(resolved.status, 202)
  await daemon.headChanged('paper', accepted)
  assert.equal(room.blocked, false)
  assert.equal(await git('show', `${accepted}:doc.qmd`), chosenText.trimEnd())
  acceptProposals = false
  room.ydoc.transact(() => room.ytext.insert(room.ytext.length, 'Ordinary writing after resolution.\n'))
  await daemon.flushRoom(room)
  const submittedCount = proposals.length
  await daemon.flushRoom(room)
  assert.equal(proposals.length, submittedCount, 'a blur before acceptance does not resubmit the same immutable snapshot')
  accepted = proposals.at(-1)
  await remoteGit('update-ref', 'refs/tlda/source/paper', accepted)
  await daemon.headChanged('paper', accepted)
  assert.match(await git('show', `${accepted}:doc.qmd`), /Ordinary writing after resolution\./)
  assert.equal(room.blocked, false)
  await git('merge-base', '--is-ancestor', incoming, accepted)

  // Conflict handling must still work after an ordinary snapshot has moved
  // the shared working branch. A guarded proposal is not an explicit choice
  // for a different, later same-line collision.
  const nextBase = accepted
  const nextIncomingText = room.ytext.toString().replace('Ordinary writing after resolution.', 'Next incoming sentence.')
  room.ydoc.transact(() => {
    const from = room.ytext.toString().indexOf('Ordinary writing after resolution.')
    room.ytext.delete(from, 'Ordinary writing after resolution.'.length)
    room.ytext.insert(from, 'Next browser sentence.')
  })
  writeFileSync(incomingFile, nextIncomingText)
  const nextBlob = await git('hash-object', '-w', incomingFile)
  await indexedGit('read-tree', nextBase)
  await indexedGit('update-index', '--cacheinfo', `100644,${nextBlob},doc.qmd`)
  const nextTree = await indexedGit('write-tree')
  const nextInputs = await git('commit-tree', nextTree, '-p', nextBase, '-m', 'Next native inputs')
  accepted = await git('commit-tree', nextTree, '-p', nextBase, '-p', nextInputs, '-m', `Next native source\n\n${buildTreeMessageBody(nextInputs)}`)
  await git('push', remote, `${accepted}:refs/tlda/source/paper`)
  await daemon.headChanged('paper', accepted)
  assert.equal(room.blocked, true, 'ordinary snapshot history cannot bypass the next genuine collision')
  const secondChoice = room.ytext.toString()
  acceptProposals = true
  assert.equal((await daemon.submitFiles('paper', { expectedRevision: accepted, files: [{ path: 'doc.qmd', content: secondChoice }] })).status, 202)
  await daemon.headChanged('paper', accepted)
  assert.equal(room.blocked, false)
  const thirdBase = accepted
  const thirdIncomingText = secondChoice.replace('Next browser sentence.', 'Third incoming sentence.')
  room.ydoc.transact(() => {
    const from = room.ytext.toString().indexOf('Next browser sentence.')
    room.ytext.delete(from, 'Next browser sentence.'.length)
    room.ytext.insert(from, 'Third browser sentence.')
  })
  writeFileSync(incomingFile, thirdIncomingText)
  const thirdBlob = await git('hash-object', '-w', incomingFile)
  await indexedGit('read-tree', thirdBase)
  await indexedGit('update-index', '--cacheinfo', `100644,${thirdBlob},doc.qmd`)
  const thirdTree = await indexedGit('write-tree')
  const thirdInputs = await git('commit-tree', thirdTree, '-p', thirdBase, '-m', 'Third native inputs')
  accepted = await git('commit-tree', thirdTree, '-p', thirdBase, '-p', thirdInputs, '-m', `Third native source\n\n${buildTreeMessageBody(thirdInputs)}`)
  await git('push', remote, `${accepted}:refs/tlda/source/paper`)
  await daemon.headChanged('paper', accepted)
  assert.equal(room.blocked, true, 'new typing after an explicit resolution still receives a real three-way conflict judgment')
  // A new browser document must survive the server's old deck-only root list.
  // Resolve the held file first so this measures membership, not a conflict.
  await daemon.submitFiles('paper', { expectedRevision: accepted, files: [{ path: 'doc.qmd', content: room.ytext.toString() }] })
  await daemon.headChanged('paper', accepted)
  const notes = '# Notes\n\nA second editable document.\n'
  const added = await daemon.submitFiles('paper', { expectedRevision: accepted, files: [{ path: 'notes.md', content: notes }] })
  assert.equal(added.status, 202)
  assert.equal(await git('show', `${accepted}:notes.md`), notes.trimEnd())
  assert.match(await git('show', `${accepted}:doc.qmd`), /Third browser sentence/)
  await daemon.headChanged('paper', accepted)
  const notesRoom = await daemon.getRoom('paper', 'notes.md')
  notesRoom.ytext.insert(notesRoom.ytext.length, 'An ordinary browser edit.\n')
  await daemon.flushRoom(notesRoom)
  await daemon.headChanged('paper', accepted)
  assert.equal(await git('show', `${accepted}:notes.md`), notesRoom.ytext.toString().trimEnd())
  assert.equal(notesRoom.submission, null, 'the browser room observes accepted project source')
  // A removed document must not return when a different room saves, even
  // while metadata still names the old root across a server/daemon rollout.
  documentRoots = [...documentRoots, { path: 'notes.md', format: 'markdown' }]
  const removed = await daemon.submitFiles('paper', { expectedRevision: accepted, deletedFiles: ['notes.md'] })
  assert.equal(removed.status, 202)
  await daemon.headChanged('paper', accepted)
  documentRoots = [{ path: 'doc.qmd', format: 'qmd' }]
  await manager.sync([{ name: 'paper', mainFile: 'doc.qmd', documentRoots }], { prepareOnly: true })
  healthy.ytext.insert(healthy.ytext.length, 'Edit after deleting notes.\n')
  await daemon.flushRoom(healthy)
  await daemon.headChanged('paper', accepted)
  assert.ok(!(await git('ls-tree', '-r', '--name-only', accepted)).split('\n').includes('notes.md'))
})

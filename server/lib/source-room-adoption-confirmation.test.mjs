import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Y from 'yjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { createGitProjectSync } from '../../daemon/git-project-sync.mjs'
import { sourceTextDiff } from './source-text-diff.mjs'

const execFile = promisify(execFileCb)

for (const aligns of [false, true]) test(`an unchanged adoption ${aligns ? 'succeeds after' : 'refuses without'} actual room alignment`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-room-adoption-confirmation-'))
  const path = 'doc.qmd'
  const target = join(root, 'paper', '.source-room', 'working', path)
  const warnings = []
  const manager = {
    bindSource() {}, sync: async () => {}, queuePaths() {},
    standOnWorkBranch: async () => ({ ok: true }),
    submitRoomFiles: async (_project, operation) => {
      if (aligns) {
        writeFileSync(target, operation.files[0].content)
        operation.onMaterialized({ path, present: true, revision: 'a'.repeat(40), acceptedRevision: null })
      }
      return { ok: true, status: 'unchanged', revision: null }
    },
  }
  const daemon = createSourceRoomDaemon({
    projectDir: name => join(root, name), readProject: async name => ({ name, mainFile: path }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => ({ head: async () => null }) }),
    readClientSourceManifest: async () => [path], gitSyncManagerForProject: () => manager,
    serializedPublication: async (_project, operation) => operation(), pushDelayMs: 60_000,
    log: { info() {}, error() {}, warn: value => warnings.push(value) },
  })
  t.after(() => { daemon.closeAll(); rmSync(root, { recursive: true, force: true }) })
  const room = await daemon.getRoom('paper', path)
  room.ytext.insert(0, 'retained draft\n')
  const result = await daemon.submitFiles('paper', { expectedRevision: null, files: [{ path, content: 'chosen source\n' }] })
  assert.equal(result.status, aligns ? 202 : 409)
  assert.equal(result.body.ok, aligns)
  assert.equal(room.ytext.toString(), aligns ? 'chosen source\n' : 'retained draft\n')
  assert.equal(readFileSync(target, 'utf8'), room.ytext.toString())
  if (!aligns) {
    assert.match(result.body.error, /not confirmed/)
    assert.match(warnings.at(-1), /paper:doc.qmd:.*not confirmed/)
  }
})

async function connectedRoom(t, publishHeld, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-connected-adoption-'))
  const working = join(root, 'paper', '.source-room', 'working')
  const remote = join(root, 'server.git')
  await execFile('git', ['init', '--bare', remote])
  await execFile('git', ['init', '-b', 'tlda/paper', working])
  const git = async (...args) => (await execFile('git', args, { cwd: working, encoding: 'utf8' })).stdout.trimEnd()
  await git('config', 'user.name', 'Connected adoption test')
  await git('config', 'user.email', 'connected@example.test')
  writeFileSync(join(working, 'doc.qmd'), '# Base document\n')
  writeFileSync(join(working, 'notes.md'), 'base notes\n')
  await git('add', '.')
  await git('commit', '-qm', 'Base source')
  const base = await git('rev-parse', 'HEAD')
  await git('push', remote, `${base}:refs/tlda/source/paper`)
  await git('checkout', '-b', 'accepted')
  writeFileSync(join(working, 'doc.qmd'), '# Accepted document\n')
  writeFileSync(join(working, 'notes.md'), 'accepted peer notes\n')
  await git('commit', '-qam', 'Peer source')
  const pin = await git('rev-parse', 'HEAD')
  await git('checkout', 'tlda/paper')
  let accepted = base
  const sync = createGitProjectSync({ sourceDir: working, project: 'paper', daemonId: 'connected-adoption', bindingId: 'paper', remote, documentRoots: ['doc.qmd'], preserveAcceptedBuildTree: true })
  const manager = {
    bindSource() {}, sync: async () => {}, queuePaths() {},
    standOnWorkBranch: () => sync.standOnWorkBranch(),
    headChanged: (_project, revision) => sync.headChanged(revision),
    submitRoomFiles: (_project, operation) => sync.submitRoomFiles(operation),
  }
  const repository = {
    head: async () => accepted,
    readManifest: async revision => (await git('ls-tree', '-r', '-z', revision)).split('\0').filter(Boolean).map(row => {
      const [entry, path] = row.split('\t'), [mode, , sha256] = entry.split(' ')
      return { path, mode, sha256 }
    }),
    readBlobBytes: async blob => (await execFile('git', ['cat-file', 'blob', blob], { cwd: working, encoding: 'buffer' })).stdout,
  }
  const warnings = [], frames = []
  const daemon = createSourceRoomDaemon({
    projectDir: name => join(root, name), readProject: async name => ({ name, mainFile: 'doc.qmd' }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => repository }),
    readClientSourceManifest: async () => ['doc.qmd'], gitSyncManagerForProject: () => manager,
    serializedPublication: async (_project, operation) => operation(), pushDelayMs: 60_000,
    log: { info() {}, error() {}, warn: value => warnings.push(value) },
    ...options,
  })
  t.after(() => { daemon.closeAll(); rmSync(root, { recursive: true, force: true }) })
  const room = await daemon.getRoom('paper', 'doc.qmd')
  const socket = Object.assign(new EventEmitter(), { readyState: 1, send: value => frames.push(JSON.parse(value)), close() { this.emit('close') } })
  await daemon.handleSocket('paper', 'doc.qmd', socket)
  room.ydoc.transact(() => { room.ytext.delete(0, room.ytext.length); room.ytext.insert(0, '# Held document\n') })
  writeFileSync(join(working, 'notes.md'), 'unrelated local notes\n')
  if (publishHeld) await daemon.flushRoom(room)
  await git('push', remote, `${pin}:refs/tlda/source/paper`)
  accepted = pin
  await daemon.headChanged('paper', pin)
  assert.equal(room.clients.size, 1)
  assert.equal(room.blocked, true)
  const heldHash = createHash('sha256').update(room.ytext.toString()).digest('hex')
  assert.equal(room.publishedSubmissions.some(item => item.contentHash === heldHash), publishHeld)
  const advance = async text => {
    const blobFile = join(root, 'incoming.qmd')
    writeFileSync(blobFile, text)
    const index = join(root, 'accepted-index')
    const run = async args => (await execFile('git', args, { cwd: working, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: index } })).stdout.trim()
    await run(['read-tree', accepted])
    const blob = await git('hash-object', '-w', blobFile)
    await run(['update-index', '--add', '--cacheinfo', `100644,${blob},doc.qmd`])
    const tree = await run(['write-tree'])
    const next = await git('commit-tree', tree, '-p', accepted, '-m', 'Next accepted save')
    await git('push', remote, `${next}:refs/tlda/source/paper`)
    accepted = next
    await daemon.headChanged('paper', next)
    return next
  }
  return { daemon, room, working, git, pin, warnings, frames, advance }
}

test('a connected published draft adopts accepted text and follows the next accepted save without a false hold', async t => {
  const { daemon, room, working, git, pin, frames, advance } = await connectedRoom(t, true)
  const beforeIndex = await git('ls-files', '--stage', '--', 'notes.md')
  const beforeStatus = await git('status', '--porcelain=v1', '--', 'notes.md')
  const result = await daemon.submitFiles('paper', { expectedRevision: pin, files: [{ path: 'doc.qmd', content: '# Accepted document\n' }] })
  assert.equal(result.status, 202)
  assert.equal(result.body.status, 'unchanged')
  assert.equal(room.ytext.toString(), '# Accepted document\n')
  assert.equal(room.blocked, false)
  assert.equal(room.guardedPending, false)
  assert.equal(frames.filter(frame => frame.type === 'status').at(-1).status, 'synced')
  const next = await advance('# Next accepted save\n')
  assert.equal(room.ytext.toString(), '# Next accepted save\n')
  assert.equal(readFileSync(join(working, 'doc.qmd'), 'utf8'), '# Next accepted save\n')
  assert.equal(room.heldRevision, next)
  assert.equal(room.blocked, false)
  assert.equal(room.guardedPending, false)
  assert.equal(room.guardError, null)
  assert.equal(frames.filter(frame => frame.type === 'status').at(-1).status, 'synced')
  assert.equal(readFileSync(join(working, 'notes.md'), 'utf8'), 'unrelated local notes\n')
  assert.equal(await git('ls-files', '--stage', '--', 'notes.md'), beforeIndex)
  assert.equal(await git('status', '--porcelain=v1', '--', 'notes.md'), beforeStatus)
})

test('a connected unpublished draft is retained after a refused adoption moves the local branch and selected index entry', async t => {
  const { daemon, room, working, git, pin, warnings } = await connectedRoom(t, false)
  const beforeHead = await git('rev-parse', 'HEAD')
  const beforeSelectedIndex = await git('show', ':doc.qmd')
  const beforeOtherIndex = await git('ls-files', '--stage', '--', 'notes.md')
  const beforeOtherStatus = await git('status', '--porcelain=v1', '--', 'notes.md')
  const result = await daemon.submitFiles('paper', { expectedRevision: pin, files: [{ path: 'doc.qmd', content: '# Accepted document\n' }] })
  assert.equal(result.status, 409)
  assert.match(result.body.error, /materialization-held/)
  assert.equal(room.ytext.toString(), '# Held document\n')
  assert.equal(readFileSync(join(working, 'doc.qmd'), 'utf8'), '# Held document\n')
  assert.equal(room.blocked, true)
  assert.match(warnings.at(-1), /paper:doc.qmd:.*materialization-held/)
  // This refusal preserves text but is not atomic: the chosen file was
  // materialized before the connected-room guard restored its unpublished text.
  assert.notEqual(await git('rev-parse', 'HEAD'), beforeHead)
  assert.equal(await git('show', 'HEAD:doc.qmd'), '# Accepted document')
  assert.notEqual(await git('show', ':doc.qmd'), beforeSelectedIndex)
  assert.equal(await git('show', ':doc.qmd'), '# Accepted document')
  assert.equal(await git('show', 'HEAD^:doc.qmd'), '# Held document')
  assert.equal(await git('ls-files', '--stage', '--', 'notes.md'), beforeOtherIndex)
  assert.equal(await git('status', '--porcelain=v1', '--', 'notes.md'), beforeOtherStatus)
  assert.equal(readFileSync(join(working, 'notes.md'), 'utf8'), 'unrelated local notes\n')
})

test('typing while an accepted-source diff runs survives reconciliation', async t => {
  let armed = false
  let signalEntered, release
  const entered = new Promise(resolve => { signalEntered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const textDiff = async (before, after) => {
    if (armed) {
      armed = false
      signalEntered()
      await gate
    }
    return sourceTextDiff(before, after)
  }
  const { daemon, room, working, pin, advance } = await connectedRoom(t, true, { textDiff })
  await daemon.submitFiles('paper', { expectedRevision: pin, files: [{ path: 'doc.qmd', content: '# Accepted document\n' }] })
  await advance('# Accepted document\n\nUnchanged middle.\n\nUnchanged tail.\n')
  const offline = new Y.Doc()
  t.after(() => offline.destroy())
  Y.applyUpdate(offline, Y.encodeStateAsUpdate(room.ydoc))
  const offlineText = offline.getText('source')
  offlineText.delete(offlineText.toString().indexOf('Unchanged middle.'), 'Unchanged middle.\n'.length)
  armed = true
  const pending = advance('# New accepted title\n\nUnchanged middle.\n\nUnchanged tail.\n')
  await entered
  room.ytext.insert(room.ytext.length, '\nTyped while diffing.\n')
  release()
  const revision = await pending
  const expected = '# New accepted title\n\nUnchanged middle.\n\nUnchanged tail.\n\nTyped while diffing.\n'
  assert.equal(room.ytext.toString(), expected)
  assert.equal(readFileSync(join(working, 'doc.qmd'), 'utf8'), expected)
  assert.equal(room.heldRevision, revision)
  assert.equal(room.blocked, false)
  assert.equal(room.submission.content, expected)
  Y.applyUpdate(offline, Y.encodeStateAsUpdate(room.ydoc))
  assert.equal(offlineText.toString(), expected.replace('Unchanged middle.\n', ''), 'offline deletion keeps its character identity through the worker diff')
})

test('an exhausted diff budget retains the room and reports an error without a partial update', async t => {
  let exhaustBudget = false
  const textDiff = (before, after) => sourceTextDiff(before, after, { timeoutMs: exhaustBudget ? 1 : 30_000 })
  const { daemon, room, working, pin, frames, advance } = await connectedRoom(t, true, { textDiff })
  const original = '# Accepted document\n'
  await daemon.submitFiles('paper', { expectedRevision: pin, files: [{ path: 'doc.qmd', content: original }] })
  const updates = frames.filter(frame => frame.type === 'update').length
  exhaustBudget = true
  await assert.rejects(advance('# New accepted document\n'), /Source text diff exceeded 1 ms/)
  assert.equal(room.ytext.toString(), original)
  assert.equal(room.blocked, true)
  assert.match(room.writeError, /live editor text is retained/)
  assert.equal(frames.filter(frame => frame.type === 'update').length, updates)
  assert.equal(frames.filter(frame => frame.type === 'status').at(-1).status, 'error')
  assert.equal(readFileSync(join(working, 'doc.qmd'), 'utf8'), original, 'working text has no partial diff')
  assert.equal(JSON.parse(readFileSync(room.paths.snapshot, 'utf8')).working, original)
})

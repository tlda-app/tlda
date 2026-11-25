/**
 * The server's record of a project's documents is the authority; the daemon's
 * binding follows it. A binding whose roots differ (written by an older
 * `tlda project add`, which wrote only the binding) takes the server's list on
 * the next metadata refresh, so the two cannot keep disagreeing.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { createGitSyncManager } from './git-sync-manager.mjs'
import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })
const quiet = { info() {}, warn() {}, error() {} }

test('rendered primary changes refresh admission without replacing declared Markdown siblings', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-rendered-roots-'))
  const dir = join(root, 'work'), remote = join(root, 'server.git')
  await git(root, ['init', '--bare', '-b', 'main', remote])
  await git(root, ['init', '-b', 'main', dir])
  await git(dir, ['config', 'user.email', 'roots@example.test'])
  await git(dir, ['config', 'user.name', 'Root admission test'])
  for (const name of ['a', 'b']) writeFileSync(join(dir, `${name}.tex`), `\\label{lemma:${name}}`)
  for (const name of ['notes', 'review']) writeFileSync(join(dir, `${name}.md`), `# ${name}\n`)
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-qm', 'roots'])
  await git(dir, ['push', '-q', remote, 'HEAD:refs/tlda/source/paper'])
  for (const name of ['a', 'b']) {
    mkdirSync(join(dir, 'checks', name), { recursive: true })
    writeFileSync(join(dir, 'checks', name, 'reading.lean'), `-- ---- \\ref{lemma:${name}} ----\n`)
  }
  const bindingsFile = join(root, 'bindings.json')
  let sync
  const manager = createGitSyncManager({ bindingsFile, daemonId: 'test', server: 'http://unused.test',
    remoteUrlFor: () => `file://${remote}`, automaticEdits: false, log: quiet,
    createProjectSync: options => (sync = createGitProjectSync(options)),
  })
  t.after(async () => { await manager.closeAll(); rmSync(root, { recursive: true, force: true }) })
  const documentRoots = ['notes.md', 'review.md']
  manager.bindSource('paper', dir, { documentRoots })
  for (const mainFile of ['a.tex', 'b.tex', null]) {
    await manager.sync([{ name: 'paper', mainFile, documentRoots }], { prepareOnly: true })
    const watched = await sync.watchedMembers()
    assert.equal(watched.includes('checks/a/reading.lean'), mainFile === 'a.tex')
    assert.equal(watched.includes('checks/b/reading.lean'), mainFile === 'b.tex')
    assert.ok(watched.includes('notes.md'))
    assert.ok(watched.includes('review.md'))
  }
  assert.deepEqual(JSON.parse(readFileSync(bindingsFile, 'utf8')).paper.documentRoots, documentRoots)
})

test('a binding whose roots differ from the server record takes the server\'s roots on sync', { timeout: 60_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-roots-follow-'))
  const remote = join(root, 'server.git')
  const dir = join(root, 'work')
  await git(root, ['init', '--bare', '-b', 'main', remote])
  await git(root, ['init', '-b', 'main', dir])
  await git(dir, ['config', 'user.email', 'me@tlda'])
  await git(dir, ['config', 'user.name', 'me'])
  writeFileSync(join(dir, 'main.md'), '# paper\n')
  writeFileSync(join(dir, 'notes.md'), '# notes\n')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-qm', 'base'])
  await git(dir, ['push', '-q', remote, 'HEAD:refs/tlda/source/paper'])
  const bindingsFile = join(root, 'bindings.json')
  const manager = createGitSyncManager({
    bindingsFile, daemonId: 'daemon-a', server: 'http://unused.test',
    remoteUrlFor: () => `file://${remote}`, log: quiet, quietMs: 10,
  })
  t.after(() => manager.close?.())
  manager.bindSource('paper', dir, { documentRoots: ['main.md', 'gone.md'] })
  await manager.sync([{ name: 'paper', mainFile: 'main.md', documentRoots: ['main.md', 'notes.md'] }], { prepareOnly: true })
  const binding = JSON.parse(readFileSync(bindingsFile, 'utf8')).paper
  assert.deepEqual(binding.documentRoots.map(r => r.path || r), ['main.md', 'notes.md'])
})

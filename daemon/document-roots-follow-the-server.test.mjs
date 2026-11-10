/**
 * The server's record of a project's documents is the authority; the daemon's
 * binding follows it. A binding whose roots differ (written by an older
 * `tlda project add`, which wrote only the binding) takes the server's list on
 * the next metadata refresh, so the two cannot keep disagreeing.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { createGitSyncManager } from './git-sync-manager.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })
const quiet = { info() {}, warn() {}, error() {} }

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

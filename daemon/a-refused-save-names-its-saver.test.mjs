/**
 * A refused save is reported with the agent whose save it was, read from the
 * refused commit's Tlda-Actor trailer, and each saver hears its own refusal
 * once. On 2026-11-10 prec-scribe's 22 refused settles were deduplicated
 * behind one notice, addressed to nobody who was saving.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { createGitSyncManager } from './git-sync-manager.mjs'
import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })
const quiet = { info() {}, warn() {}, error() {} }

async function until(read, done, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = read()
    if (done(last)) return last
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail(`timed out waiting for ${what} — last saw ${JSON.stringify(last)}`)
}

test('each agent whose save is refused is named on its own refusal, once', async () => {
  const project = 'paper'
  const root = mkdtempSync(join(tmpdir(), 'tlda-refused-saver-'))
  const remote = join(root, 'server.git')
  const dir = join(root, 'work')
  await git(root, ['init', '--bare', '-b', 'main', remote])
  await git(root, ['init', '-b', 'tlda/paper', dir])
  await git(dir, ['config', 'user.email', 'me@tlda'])
  await git(dir, ['config', 'user.name', 'me'])
  writeFileSync(join(dir, 'main.md'), '# paper\n')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-qm', 'base'])
  const base = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim()
  await git(dir, ['push', '-q', remote, `HEAD:refs/tlda/source/${project}`])
  const tree = (await git(dir, ['rev-parse', 'HEAD^{tree}'])).stdout.trim()
  const savedBy = async actor => (await git(dir, ['commit-tree', tree, '-p', base, '-m', `edit\n\nTlda-Actor: ${actor}`])).stdout.trim()
  const byA = await savedBy('fleet:aaaa1111')
  const byB = await savedBy('fleet:bbbb2222')
  const elsewhere = 'c'.repeat(40)

  // Every settle is refused WrongHead the way prec-scribe's were, with the
  // refused commit as the revision; which saver made it is the only change.
  let next = null
  let settles = 0
  const refused = []
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'),
    daemonId: 'daemon-a',
    server: 'http://unused.test',
    remoteUrlFor: () => `file://${remote}`,
    log: quiet,
    quietMs: 10,
    onSyncRefused: event => { refused.push(event) },
    createProjectSync: options => {
      const sync = createGitProjectSync(options)
      return {
        ...sync,
        watchedMembers: async () => ['main.md'],
        editClusterSettled: async () => {
          settles++
          return next ? { ok: false, status: 'WrongHead', head: elsewhere, revision: next } : { ok: true, status: 'unchanged', revision: null, dropped: [] }
        },
      }
    },
  })
  try {
    manager.bindSource(project, dir, { documentRoots: ['main.md'] })
    await manager.sync([{ name: project, mainFile: 'main.md' }]).catch(() => {})
    const saveAs = async (revision, text) => {
      next = revision
      const before = settles
      writeFileSync(join(dir, 'main.md'), text)
      await until(() => settles, count => count > before, `a settle of ${text.trim()}`)
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    await saveAs(byA, '# paper\n\none\n')
    assert.deepEqual(refused.map(event => event.actor), ['fleet:aaaa1111'], 'the first refusal names its saver')
    await saveAs(byB, '# paper\n\ntwo\n')
    assert.deepEqual(refused.map(event => event.actor), ['fleet:aaaa1111', 'fleet:bbbb2222'], 'a second saver refused for the same reason hears its own')
    await saveAs(byA, '# paper\n\nthree\n')
    assert.equal(refused.length, 2, 'the first saver is not told again within the reminder interval')
    assert.match(refused[0].reason, /git -C .* merge c{40}/, 'the notice keeps its reason and the merge command')
  } finally { await manager.closeAll() }
})

test('the refusals remembered are only those inside the reminder interval', async () => {
  const { createRefusalWindow } = await import('./git-sync-manager.mjs')
  const window = createRefusalWindow(30 * 60 * 1000)
  for (let saver = 0; saver < 100; saver++) assert.equal(window.shouldTell(`WrongHead\nabc\n\nfleet:${saver}`, saver * 60_000), true)
  assert.ok(window.size <= 30, `a day of savers leaves only the last half hour's, not ${window.size}`)
  assert.equal(window.shouldTell('WrongHead\nabc\n\nfleet:99', 99 * 60_000 + 1), false, 'a repeat inside the interval is still not told')
  assert.equal(window.shouldTell('WrongHead\nabc\n\nfleet:99', 129 * 60_000), true, 'and is told again once it has passed')
  const room = createRefusalWindow(0)
  assert.equal(room.shouldTell('x', 1), true)
  assert.equal(room.shouldTell('x', 1), true, 'a zero interval tells every refusal, as the source room needs')
  assert.equal(room.size, 1)
})

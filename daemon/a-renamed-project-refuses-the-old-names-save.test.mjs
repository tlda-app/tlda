/**
 * **A save under a project's old name is refused once, naming the new name.**
 *
 * After a project is renamed on the server, a daemon that has not followed
 * the rename still pushes its proposals to `/git/<old>`. The server refuses
 * them with `RenamedTo <new>` on Git's own error packet, which git prints as
 * "fatal: remote error: …". The daemon returns that as a `renamed` refusal:
 * not retried, not confirmed through the admission callback, not merged, and
 * the revision stays committed on the work branch. The person hears it once
 * per saver, with the new name and the command that finishes the rename
 * here; `WrongHead` keeps its own handling.
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createDaemonGitExecutor } from './git-executor.mjs'
import { createGitProjectSync } from './git-project-sync.mjs'
import { createGitSyncManager, describeSyncRefusal, syncRefusalIsCritical } from './git-sync-manager.mjs'
import { renamedToMessage, renamedToIn } from '../shared/project-renamed.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })
const quiet = { info() {}, warn() {}, error() {} }
const executor = createDaemonGitExecutor()
after(() => executor.close('renamed refusal tests finished'))

const pktLine = text => `${(Buffer.byteLength(text) + 4).toString(16).padStart(4, '0')}${text}`

// The server's refusal of a push to a former name, on the same protocol
// server/lib/git-http.mjs uses for a refused receive-pack discovery.
async function renamedServer(t, from, to) {
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    res.setHeader('Content-Type', 'application/x-git-receive-pack-advertisement')
    res.end(pktLine('# service=git-receive-pack\n') + '0000' + pktLine(`ERR ${renamedToMessage(from, to)}\n`))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { url: `http://127.0.0.1:${server.address().port}/git/${from}`, requests }
}

async function checkoutWithRevision() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-renamed-save-'))
  const dir = join(root, 'work')
  await git(root, ['init', '-b', 'tlda/alpha-item', dir])
  await git(dir, ['config', 'user.name', 'fixture'])
  await git(dir, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(dir, 'main.md'), '# alpha\n')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-qm', 'alpha'])
  return { root, dir, revision: (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim() }
}

test('the token reads back what the server writes', () => {
  assert.equal(renamedToIn(`fatal: remote error: ${renamedToMessage('alpha-item', 'gamma-item')}`), 'gamma-item')
  assert.equal(renamedToIn('fatal: remote error: WrongHead ' + 'a'.repeat(40)), null)
  assert.equal(renamedToIn(''), null)
})

test('a push to a renamed project returns a renamed refusal, once, with no admission check', async t => {
  const { dir, revision } = await checkoutWithRevision()
  const server = await renamedServer(t, 'alpha-item', 'gamma-item')
  let admissions = 0
  const sync = createGitProjectSync({
    sourceDir: dir, project: 'alpha-item', daemonId: 'daemon-a', bindingId: 'binding-renamed',
    remote: server.url, log: quiet, execFileImpl: executor.execFile,
    onSubmitted: async () => { admissions++ },
  })
  const result = await sync.pushRevision(revision)
  assert.deepEqual(result, { ok: false, status: 'renamed', renamedTo: 'gamma-item', revision })
  assert.equal(admissions, 0, 'no admission is confirmed for a project that no longer has this name')
  assert.equal(server.requests.length, 1, `one discovery request, not retried: ${server.requests.join(', ')}`)
  assert.match(server.requests[0], /^GET \/git\/alpha-item\/info\/refs\?service=git-receive-pack/, 'positive control: the push reached the server')
  assert.equal((await git(dir, ['rev-parse', 'HEAD'])).stdout.trim(), revision, 'the revision stays committed on the work branch')
})

test('the refusal names the new name, the kept revision and the command, and raises the badge', () => {
  const sourceDir = '/work/course/_projects/alpha-item'
  const text = describeSyncRefusal({ project: 'alpha-item', sourceDir, result: { status: 'renamed', renamedTo: 'gamma-item', revision: 'abcdef0123456789abcdef0123456789abcdef01' } })
  assert.match(text, /^alpha-item: this project is now gamma-item on the server/)
  assert.match(text, /committed on this checkout's work branch as abcdef0; nothing is lost/)
  assert.ok(text.includes('tlda project rename alpha-item --name gamma-item'), text)
  assert.equal(syncRefusalIsCritical('renamed'), true)
  assert.equal(describeSyncRefusal({ project: 'p', sourceDir, result: { status: 'renamed' } }), 'p: proposal not accepted: renamed', 'without a new name it reports the status')
})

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

test('repeated saves under the old name are told once, and the settle is not looped', async t => {
  const { root, dir } = await checkoutWithRevision()
  const server = await renamedServer(t, 'alpha-item', 'gamma-item')
  const refused = []
  // Settles that committed a save, and the ones that found nothing to commit:
  // before the first write that is the manager's startup settle; after it, a
  // settle the refusal set off on its own.
  let saves = 0, pushed = 0, inFlight = 0, startupSettles = 0, extraSettles = 0, writing = false, lastSettleAt = 0
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'daemon-a', server: 'http://unused.test',
    remoteUrlFor: () => server.url, log: quiet, quietMs: 10,
    onSyncRefused: event => { refused.push(event) },
    createProjectSync: options => {
      const sync = createGitProjectSync(options)
      return {
        ...sync,
        watchedMembers: async () => ['main.md'],
        // The settle as the real one ends: a committed revision, then the push.
        editClusterSettled: async () => {
          inFlight++
          lastSettleAt = Date.now()
          try {
            try { await git(dir, ['commit', '-qam', `save ${saves + 1}`]) } catch (error) {
              if (writing) extraSettles++; else startupSettles++
              throw error
            }
            saves++
            try { return await sync.pushRevision((await git(dir, ['rev-parse', 'HEAD'])).stdout.trim()) } finally { pushed++ }
          } finally { inFlight-- }
        },
      }
    },
  })
  t.after(() => manager.closeAll())
  manager.bindSource('alpha-item', dir, { documentRoots: ['main.md'] })
  await manager.sync([{ name: 'alpha-item', mainFile: 'main.md' }]).catch(() => {})
  // The startup settle, if one runs, finds nothing to commit. Wait until it is
  // over (none in flight, none for 500 ms) rather than for a fixed time: on a
  // loaded machine it ran after a fixed 300 ms and was counted as a save.
  await until(() => ({ inFlight, quiet: Date.now() - lastSettleAt }), now => now.inFlight === 0 && now.quiet >= 500, 'the startup settle to finish')
  const atStart = { saves, requests: server.requests.length, refused: refused.length }
  assert.equal(atStart.saves, 0, 'nothing is saved before a write')
  assert.equal(atStart.refused, 0, 'nothing is reported before a save')
  writing = true
  for (const text of ['one', 'two', 'three']) {
    const before = saves
    writeFileSync(join(dir, 'main.md'), `# alpha\n\n${text}\n`)
    await until(() => saves, count => count > before, `the save of ${text}`)
    await until(() => pushed, count => count >= saves, `the push of ${text}`)
  }
  // Anything the refusal might set off on its own has time to show.
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(saves, 3, 'one settle per save')
  assert.equal(extraSettles, 0, 'a renamed refusal does not settle again on its own')
  assert.equal(refused.length, 1, `told once, not per save: ${JSON.stringify(refused.map(event => event.status))}`)
  assert.equal(refused[0].status, 'renamed')
  assert.match(refused[0].reason, /now gamma-item on the server/)
  assert.equal(server.requests.length - atStart.requests, 3, 'each save pushed once')
  assert.equal((await git(dir, ['rev-list', '--count', 'HEAD'])).stdout.trim(), '4', 'every save is still committed locally')
})

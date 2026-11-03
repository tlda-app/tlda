import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitProjectSync } from './git-project-sync.mjs'
import { parseGuardedSourcePinTrailer } from '../shared/guarded-source-pin-trailers.mjs'

const execFile = promisify(execFileCb)

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-accepted-adoption-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const working = join(root, 'working'), remote = join(root, 'server.git')
  const git = async (...args) => (await execFile('git', args, { cwd: working, encoding: 'utf8' })).stdout.trimEnd()
  await execFile('git', ['init', '--bare', remote])
  await execFile('git', ['init', '-b', 'tlda/paper', working])
  await git('config', 'user.name', 'Adoption test')
  await git('config', 'user.email', 'adoption@example.test')
  for (const file of ['doc.qmd', 'other.md', 'staged.md', 'removed.md']) writeFileSync(join(working, file), `base ${file}\n`)
  await git('add', '.')
  await git('commit', '-qm', 'Common source')
  const base = await git('rev-parse', 'HEAD')
  await git('checkout', '-b', 'accepted')
  writeFileSync(join(working, 'doc.qmd'), 'accepted document\n')
  writeFileSync(join(working, 'other.md'), 'accepted peer notes\n')
  await git('commit', '-qam', 'Accepted peer source')
  const pin = await git('rev-parse', 'HEAD')
  await git('push', remote, `${pin}:refs/tlda/source/paper`)
  await git('checkout', 'tlda/paper')
  writeFileSync(join(working, 'doc.qmd'), 'held document\n')
  writeFileSync(join(working, 'other.md'), 'unrelated local draft\n')
  writeFileSync(join(working, 'staged.md'), 'staged notes\n')
  await git('add', 'staged.md')
  writeFileSync(join(working, 'staged.md'), 'later unstaged notes\n')
  rmSync(join(working, 'removed.md'))
  writeFileSync(join(working, 'untracked.md'), 'untracked notes\n')
  const submissions = []
  const sync = createGitProjectSync({ sourceDir: working, project: 'paper', daemonId: 'adoption', bindingId: 'paper', remote, documentRoots: ['doc.qmd'], onSubmitted: value => submissions.push(value) })
  const optionalRef = async ref => { try { return await git('rev-parse', '--verify', ref) } catch { return null } }
  return { working, remote, git, sync, pin, base, submissions, optionalRef }
}

test('accepted-file adoption preserves conflicting unrelated drafts and their index state without publishing', async t => {
  const { working, remote, git, sync, pin, base, submissions, optionalRef } = await setup(t)
  const unrelated = ['other.md', 'staged.md', 'removed.md', 'untracked.md']
  const beforeStatus = await git('status', '--porcelain=v1', '--', ...unrelated)
  const beforeIndex = await git('ls-files', '--stage', '--', ...unrelated)
  const originalHead = await git('rev-parse', 'HEAD')
  // The same real conflict must still refuse a request for new, unaccepted bytes.
  const refused = await sync.submitRoomFiles({ files: [{ path: 'doc.qmd', content: 'different chosen text\n' }], expectedRevision: pin, hasExpectedRevision: true })
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /preserved non-requested changes/)
  assert.equal(await git('rev-parse', 'HEAD'), originalHead)
  const previousRevision = await optionalRef(sync.refs.localRef)
  chmodSync(join(working, 'doc.qmd'), 0o664)
  const materialized = []
  const adopted = await sync.submitRoomFiles({ files: [{ path: 'doc.qmd', content: 'accepted document\n' }], expectedRevision: pin, hasExpectedRevision: true, onMaterialized: change => materialized.push(change) })
  assert.deepEqual(adopted, { ok: true, status: 'unchanged', revision: null, dropped: [] })
  assert.equal(readFileSync(join(working, 'doc.qmd'), 'utf8'), 'accepted document\n')
  assert.equal(statSync(join(working, 'doc.qmd')).mode & 0o777, 0o664)
  assert.equal(parseGuardedSourcePinTrailer(await git('log', '-1', '--format=%B')).present, false, 'a local adoption is not a pending guarded publication')
  assert.equal(await git('show', 'HEAD:doc.qmd'), 'accepted document')
  assert.equal(await git('show', 'HEAD^:doc.qmd'), 'held document', 'the replaced working draft must remain reachable')
  assert.equal(await git('show', 'HEAD^:other.md'), 'unrelated local draft')
  assert.equal(await git('show', 'HEAD:other.md'), await git('show', `${base}:other.md`), 'adopting one file cannot commit another draft')
  assert.equal(await git('status', '--porcelain=v1', '--', ...unrelated), beforeStatus)
  assert.equal(await git('ls-files', '--stage', '--', ...unrelated), beforeIndex)
  assert.equal(readFileSync(join(working, 'other.md'), 'utf8'), 'unrelated local draft\n')
  assert.equal(readFileSync(join(working, 'staged.md'), 'utf8'), 'later unstaged notes\n')
  assert.equal(readFileSync(join(working, 'untracked.md'), 'utf8'), 'untracked notes\n')
  assert.equal((await execFile('git', ['--git-dir', remote, 'rev-parse', 'refs/tlda/source/paper'], { encoding: 'utf8' })).stdout.trim(), pin)
  assert.equal(await optionalRef(sync.refs.localRef), previousRevision)
  assert.equal(submissions.length, 0)
  assert.equal(materialized.length, 1)
  assert.equal(materialized[0].acceptedRevision, pin)
  await assert.rejects(git('merge-base', '--is-ancestor', pin, 'HEAD'), error => error.code === 1 && !error.stderr.trim(), 'adopting one file cannot claim the full accepted pin was merged')
  const adoptedHead = await git('rev-parse', 'HEAD')
  const after = await sync.submitRoomFiles({ files: [{ path: 'doc.qmd', content: 'a subsequent new document edit\n' }], expectedRevision: pin, hasExpectedRevision: true })
  assert.equal(after.ok, false)
  assert.match(after.reason, /preserved non-requested changes/)
  assert.equal(await git('rev-parse', 'HEAD'), adoptedHead)
  assert.equal(await git('status', '--porcelain=v1', '--', ...unrelated), beforeStatus)
  assert.equal(await git('ls-files', '--stage', '--', ...unrelated), beforeIndex)
  assert.equal(readFileSync(join(working, 'doc.qmd'), 'utf8'), 'accepted document\n')
  assert.equal(readFileSync(join(working, 'other.md'), 'utf8'), 'unrelated local draft\n')
  assert.equal(readFileSync(join(working, 'staged.md'), 'utf8'), 'later unstaged notes\n')
  assert.equal(readFileSync(join(working, 'untracked.md'), 'utf8'), 'untracked notes\n')
})

test('accepted-file adoption refuses a moved pin without touching the checkout', async t => {
  const { working, remote, git, sync, pin } = await setup(t)
  const moved = await git('commit-tree', `${pin}^{tree}`, '-p', pin, '-m', 'A newer accepted head')
  await git('push', remote, `${moved}:refs/tlda/source/paper`)
  const beforeHead = await git('rev-parse', 'HEAD'), beforeIndex = await git('ls-files', '--stage')
  const result = await sync.submitRoomFiles({ files: [{ path: 'doc.qmd', content: 'accepted document\n' }], expectedRevision: pin, hasExpectedRevision: true })
  assert.equal(result.status, 'WrongHead')
  assert.equal(result.head, moved)
  assert.equal(await git('rev-parse', 'HEAD'), beforeHead)
  assert.equal(await git('ls-files', '--stage'), beforeIndex)
  assert.equal(readFileSync(join(working, 'doc.qmd'), 'utf8'), 'held document\n')
})

test('accepted-file adoption refuses a directory at its requested file', async t => {
  const { working, git, sync, pin } = await setup(t)
  rmSync(join(working, 'doc.qmd'))
  mkdirSync(join(working, 'doc.qmd'))
  writeFileSync(join(working, 'doc.qmd', 'child.md'), 'must survive\n')
  const beforeHead = await git('rev-parse', 'HEAD'), beforeIndex = await git('ls-files', '--stage')
  const result = await sync.submitRoomFiles({ files: [{ path: 'doc.qmd', content: 'accepted document\n' }], expectedRevision: pin, hasExpectedRevision: true })
  assert.equal(result.ok, false)
  assert.match(result.reason, /collides structurally/)
  assert.equal(await git('rev-parse', 'HEAD'), beforeHead)
  assert.equal(await git('ls-files', '--stage'), beforeIndex)
  assert.equal(readFileSync(join(working, 'doc.qmd', 'child.md'), 'utf8'), 'must survive\n')
})

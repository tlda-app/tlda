// A source room's save must not record files it never held as deleted.
//
// 2026-11-10, nsw-precision-nov05: each browser save's baseline commit deleted
// data/georgia_county_info.csv (319 lines), because the room's tree had never
// materialized it, and `add -u` read its absence as a deletion. The baseline is
// pushed as a parent of the revision, so that false deletion was in the
// project's history on every save.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)

async function roomMissingAnAcceptedFile(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-room-absent-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const working = join(root, 'working'), remote = join(root, 'server.git')
  const git = async (...args) => (await execFile('git', args, { cwd: working, encoding: 'utf8' })).stdout.trimEnd()
  await execFile('git', ['init', '--bare', remote])
  await execFile('git', ['init', '-b', 'tlda/paper', working])
  await git('config', 'user.name', 'Room test')
  await git('config', 'user.email', 'room@example.test')
  writeFileSync(join(working, 'deck.qmd'), '# Deck\n\nNational Supported Work\n')
  writeFileSync(join(working, 'data.csv'), 'county,count\na,1\nb,2\n')
  writeFileSync(join(working, 'notes.md'), 'notes\n')
  await git('add', '.')
  await git('commit', '-qm', 'Accepted source')
  const pin = await git('rev-parse', 'HEAD')
  await git('push', '-q', remote, `${pin}:refs/tlda/source/paper`)
  // The room never materialized the data file: tracked at HEAD, absent from
  // its index and its disk.
  await git('rm', '-q', '--cached', 'data.csv')
  rmSync(join(working, 'data.csv'))
  const sync = createGitProjectSync({ sourceDir: working, project: 'paper', daemonId: 'source-room:paper', bindingId: 'paper', remote, documentRoots: ['deck.qmd'], log: { info() {}, warn() {}, error() {} } })
  return { git, sync, pin }
}

async function commitsMissing(git, tip, file) {
  const missing = []
  for (const commit of (await git('rev-list', tip)).split('\n').filter(Boolean)) {
    try { await git('cat-file', '-e', `${commit}:${file}`) } catch { missing.push(commit) }
  }
  return missing
}

for (const materialize of [false, true]) {
  test(`a room save (materialize ${materialize}) keeps an accepted file it never held, in every commit it writes`, async t => {
    const { git, sync, pin } = await roomMissingAnAcceptedFile(t)
    const result = await sync.submitRoomFiles({
      files: [{ path: 'deck.qmd', content: '# Deck\n\n**National Supported Work**\n' }],
      expectedRevision: pin, hasExpectedRevision: true, materialize,
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    const branch = await git('rev-parse', 'tlda/paper')
    assert.deepEqual(await commitsMissing(git, branch, 'data.csv'), [],
      'no commit the save wrote drops data.csv')
    assert.equal(await git('show', `${branch}:deck.qmd`), '# Deck\n\n**National Supported Work**')
  })
}

test('a deletion the room requests is still a deletion', async t => {
  const { git, sync, pin } = await roomMissingAnAcceptedFile(t)
  const result = await sync.submitRoomFiles({ files: [], deletedFiles: ['notes.md'], expectedRevision: pin, hasExpectedRevision: true, materialize: false })
  assert.equal(result.ok, true, JSON.stringify(result))
  const branch = await git('rev-parse', 'tlda/paper')
  await assert.rejects(git('cat-file', '-e', `${branch}:notes.md`))
  assert.deepEqual(await commitsMissing(git, branch, 'data.csv'), [])
})

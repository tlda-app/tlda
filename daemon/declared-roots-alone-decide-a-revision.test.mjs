// A project's documents are exactly its declared roots. Before this, a runtime
// added the TeX primary when the declarations held none, and only when it had
// been told `mainFile`: eiv-paper's runtime, started from the bindings file by
// the welcome's headChanged before sync() could give it the server's record,
// was not, and its startup settle published 3 of 118 files (2026-11-30 00:31Z).
// So whether a runtime knew `mainFile` decided what a revision held. Now it
// cannot: the server declares main files as roots, and roots alone decide.
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })

async function paperWithNotes(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-declared-roots-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const remote = join(root, 'server.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'paper.tex'), '\\documentclass{article}\\begin{document}\\input{body}\\end{document}\n')
  writeFileSync(join(checkout, 'body.tex'), 'Body.\n')
  writeFileSync(join(checkout, 'notes.md'), '# Notes\n')
  await git(checkout, ['add', '-A'])
  await git(checkout, ['commit', '-qm', 'paper and notes'])
  await git(checkout, ['checkout', '-q', '-b', 'tlda/paper'])
  return { root, checkout, remote }
}

const membersOf = async (checkout, revision) => (await git(checkout, ['ls-tree', '-r', '--name-only', revision])).stdout.split('\n').filter(Boolean).sort()

test('the same binding settles to the same revision whether or not its runtime knew mainFile', async t => {
  // One checkout each, so the two settles are independent; the members compare.
  const settle = async extra => {
    const { checkout, remote } = await paperWithNotes(t)
    const sync = createGitProjectSync({
      sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'paper', remote,
      documentRoots: ['notes.md'], log: { info() {}, warn() {}, error() {} }, ...extra,
    })
    sync.setDocumentRoots(['notes.md'], extra.mainFile ? { mainFile: extra.mainFile } : undefined)
    const result = await sync.submitCurrent()
    assert.equal(result.ok, true, JSON.stringify(result))
    return membersOf(checkout, result.revision)
  }
  // As sync() starts it, with the server's record, and as headChanged starts it,
  // from the bindings file with no main file.
  const withMainFile = await settle({ mainFile: 'paper.tex' })
  const withoutMainFile = await settle({})
  assert.deepEqual(withMainFile, withoutMainFile, 'which start path ran must not change the revision')
  assert.deepEqual(withoutMainFile, ['notes.md'], 'the revision holds exactly the declared roots and their closure')
})

test('a declared TeX root is published with its closure, with no mainFile anywhere', async t => {
  const { checkout, remote } = await paperWithNotes(t)
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'paper', remote,
    documentRoots: ['notes.md', 'paper.tex'], log: { info() {}, warn() {}, error() {} },
  })
  const result = await sync.submitCurrent()
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(await membersOf(checkout, result.revision), ['body.tex', 'notes.md', 'paper.tex'])
})

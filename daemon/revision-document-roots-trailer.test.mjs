// A revision records the document roots it was formed for, beside the build
// tree it names, so a build can tell a relink that changed the declared roots
// from a change confined to files no previous render read (fine-balance,
// 2026-11-29: relinked to spinoff1.tex, the PDF root dropped, never rendered).
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createGitProjectSync } from './git-project-sync.mjs'
import { parseDocumentRootsTrailer } from '../shared/build-tree-trailers.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30000 })
const quiet = { info() {}, warn() {}, error() {} }

test('each revision names its document roots, and a relink to other roots is a new revision that names them', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-roots-trailer-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'server.git')
  const checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(join(checkout, 'main.tex'), '\\documentclass{article}\\begin{document}paper\\end{document}\n')
  writeFileSync(join(checkout, 'spinoff1.tex'), '\\documentclass{article}\\begin{document}spinoff\\end{document}\n')
  writeFileSync(join(checkout, 'reading.pdf'), '%PDF-1.4 reading\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base'])
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a', remote, log: quiet,
    mainFile: 'main.tex', documentRoots: ['main.tex', 'reading.pdf'],
    resolveActor: async () => null, onSubmitted: async () => {},
  })
  const rootsOf = async revision => parseDocumentRootsTrailer((await git(checkout, ['log', '-1', '--format=%B', revision])).stdout)

  const first = await sync.submitCurrent({ explicitOperation: 'edit' })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.deepEqual(await rootsOf(first.revision), ['main.tex', 'reading.pdf'])

  // The relink: a new main file, the PDF root dropped.
  sync.setDocumentRoots(['spinoff1.tex'], { mainFile: 'spinoff1.tex' })
  const relinked = await sync.submitCurrent({ explicitOperation: 'edit' })
  assert.equal(relinked.ok, true, JSON.stringify(relinked))
  assert.notEqual(relinked.revision, first.revision)
  assert.deepEqual(await rootsOf(relinked.revision), ['spinoff1.tex'])
})

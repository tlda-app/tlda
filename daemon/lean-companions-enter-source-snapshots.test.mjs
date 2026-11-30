import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { createGitProjectSync } from './git-project-sync.mjs'
import { createRuntimeSourceWatcher } from './git-sync-manager.mjs'
import { createEditClusterDebouncer } from './edit-cluster.mjs'
import { parseBuildTreeTrailer } from '../shared/build-tree-trailers.mjs'

const execFile = promisify(execFileCb)
const git = async (cwd, args) => (await execFile('git', args, { cwd, encoding: 'utf8', timeout: 30000 })).stdout

const watcherCases = [
  { owner: 'supplementary_appendix', declared: true, title: 'document-level author folder' },
  { owner: 'appendix_e', declared: true, title: 'included source with declared Markdown siblings' },
  { owner: 'appendix_e', declared: false, title: 'included source with graph-derived xr siblings' },
]
for (const { owner, declared, title } of watcherCases) test(`the initialized watcher captures the first reading and later import for a ${title}`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-first-lean-watch-'))
  const checkout = join(root, 'checkout'), remote = join(root, 'server.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'First reading test'])
  await git(checkout, ['config', 'user.email', 'reading@example.test'])
  const put = (file, content) => {
    mkdirSync(dirname(join(checkout, file)), { recursive: true })
    writeFileSync(join(checkout, file), content)
  }
  put('paper.tex', String.raw`\externaldocument{supplementary_appendix}`)
  put('supplementary_appendix.tex', String.raw`\externaldocument{paper} \input{appendix_e}`)
  put('appendix_e.tex', String.raw`\label{lemma:fixture}`)
  put('notes.md', '# Notes\n')
  put('review.md', '# Review\n')
  put('.gitignore', `checks/${owner}/ignored.lean\n`)
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'paper without checks directory'])
  await git(checkout, ['checkout', '-b', 'tlda/paper'])
  const sync = createGitProjectSync({ sourceDir: checkout, project: 'paper', daemonId: 'test', bindingId: 'paper', remote,
    // The TeX document is declared beside its Markdown siblings: roots alone
    // decide what a project publishes (mainFile no longer implies a primary).
    documentRoots: declared ? ['notes.md', 'review.md', 'supplementary_appendix.tex'] : [],
    log: { info() {}, warn() {} } })
  assert.equal((await sync.editClusterSettled()).status, 'SubmittedToBuildQueue')
  const watchedMembers = new Set((await sync.watchedMembers()).map(file => join(checkout, file)))
  assert.ok(watchedMembers.has(join(checkout, 'appendix_e.tex')))
  assert.equal(watchedMembers.has(join(checkout, 'paper.tex')), !declared)
  let resolveSave, rejectSave, timer
  const nextSave = () => new Promise((resolve, reject) => {
    resolveSave = resolve; rejectSave = reject
    timer = setTimeout(() => reject(new Error('new source file never reached the edit cluster')), 5000)
  })
  const cluster = createEditClusterDebouncer({ sourceDir: checkout, quietMs: 15, onSettled: async () => {
    try { const result = await sync.editClusterSettled(); clearTimeout(timer); resolveSave(result) }
    catch (error) { clearTimeout(timer); rejectSave(error) }
  } })
  const noted = []
  const watcher = createRuntimeSourceWatcher({ sourceDir: checkout, watchedMembers,
    note: file => { noted.push(file); cluster.note(file) },
    discoverMembers: async files => (await sync.discoverSourceMembers(files.map(file => file.slice(checkout.length + 1)))).map(file => join(checkout, file)),
    onDiscoveryError: error => rejectSave(error),
  })
  t.after(async () => { clearTimeout(timer); cluster.close(); watcher.close(); rmSync(root, { recursive: true, force: true }) })
  const firstSave = nextSave()
  put(`checks/${owner}/reading.lean`, String.raw`module
import Mathlib
public import Support.Late
-- ---- \ref{lemma:fixture} ----
-- > x = x
`)
  put(`checks/${owner}/ignored.lean`, String.raw`-- ---- \ref{lemma:fixture} ----`)
  put(`checks/${owner}/unrelated.lean`, String.raw`-- ---- \ref{missing:label} ----`)
  const first = await firstSave
  assert.equal(first.status, 'SubmittedToBuildQueue')
  const firstTree = parseBuildTreeTrailer(await git(remote, ['show', '-s', '--format=%B', first.revision]))
  for (const revision of [firstTree, first.revision]) {
    assert.equal(await git(remote, ['show', `${revision}:checks/${owner}/reading.lean`]),
      readFileSync(join(checkout, 'checks', owner, 'reading.lean'), 'utf8'))
  }
  assert.ok(!noted.some(file => /ignored\.lean|unrelated\.lean/.test(file)))
  const secondSave = nextSave()
  put('Support/Late.lean', 'def lateFact := 1\n')
  const second = await secondSave
  assert.equal(second.status, 'SubmittedToBuildQueue')
  const tree = parseBuildTreeTrailer(await git(remote, ['show', '-s', '--format=%B', second.revision]))
  for (const revision of [tree, second.revision]) assert.equal(await git(remote, ['show', `${revision}:Support/Late.lean`]), 'def lateFact := 1\n')
  // The companion's first check record: a file no one has watched yet, written
  // after the reading it records. It is part of the reading, so it settles.
  const thirdSave = nextSave()
  const record = `checks/${owner}/reading.lean.lean-check.json`
  put(record, '{"version":1}\n')
  const third = await thirdSave
  assert.equal(third.status, 'SubmittedToBuildQueue')
  const recordTree = parseBuildTreeTrailer(await git(remote, ['show', '-s', '--format=%B', third.revision]))
  for (const revision of [recordTree, third.revision]) assert.equal(await git(remote, ['show', `${revision}:${record}`]), '{"version":1}\n')
})

for (const renderedPrimary of [false, true]) test(`${renderedPrimary ? 'a TeX root declared beside two Markdown siblings' : 'declared TeX roots'} admits untracked Lean readings into ordinary immutable snapshots`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-lean-snapshot-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout'), remote = join(root, 'server.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'Source admission test'])
  await git(checkout, ['config', 'user.email', 'admission@example.test'])
  const put = (file, content) => {
    mkdirSync(dirname(join(checkout, file)), { recursive: true })
    writeFileSync(join(checkout, file), content)
  }
  put('paper.tex', String.raw`\input{body} \input{left/part} \input{right/part} \label{lemma:paper}`)
  put('left/part.tex', String.raw`\label{lemma:left}`)
  put('right/part.tex', String.raw`\label{lemma:right}`)
  // Already tracked, so this tests immutable projection even when disk capture
  // would decline to stage it. A later sub-walk must not reinstate the reading.
  put('.closure', 'checks/paper/private\n')
  put('checks/paper/private/reading.lean', String.raw`-- ---- \ref{lemma:paper} ----`)
  put('checks/part/ambiguous.lean', String.raw`-- ---- \ref{lemma:left} ----`)
  put('body.tex', String.raw`\label{lemma:body}`)
  put('appendix.tex', String.raw`\label{lemma:appendix}`)
  put('unused.tex', String.raw`\label{lemma:unused}`)
  put('notes.md', '# Notes\n')
  put('review.md', '# Review\n')
  put('.gitignore', 'checks/paper/ignored.lean\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'paper roots before readings'])
  const before = (await git(checkout, ['rev-parse', 'HEAD'])).trim()
  await git(checkout, ['checkout', '-b', 'tlda/paper'])
  const reading = String.raw`module
import Mathlib
public import Support.Facts
-- ---- \ref{lemma:paper} (i) ----
-- > x = x
lemma reflexive (x : Nat) : x = x := rfl
`
  put('checks/paper/reading.lean', reading)
  put('Support/Facts.lean', 'module\npublic def localFact := 1\n')
  put('checks/appendix/another-name.lean', String.raw`-- ---- \ref{lemma:appendix} ----`)
  put('checks/paper/ignored.lean', String.raw`-- ---- \ref{lemma:paper} ----`)
  put('checks/unused/reading.lean', String.raw`-- ---- \ref{lemma:unused} ----`)
  put('checks/old/reading.lean', String.raw`-- ---- \ref{lemma:paper} ----`)
  put('checks/paper/unrelated.lean', 'import Mathlib\n')
  put('checks/body/wrong-owner.lean', String.raw`-- ---- \ref{lemma:paper} ----`)
  // The TeX document is declared beside its Markdown siblings, not implied by
  // mainFile: roots alone decide what a project publishes.
  const documentRoots = renderedPrimary ? ['notes.md', 'review.md', 'paper.tex'] : ['paper.tex', 'appendix.tex']
  const sync = createGitProjectSync({ sourceDir: checkout, project: 'paper', daemonId: 'test', bindingId: 'paper', remote, documentRoots })
  const watched = await sync.watchedMembers()
  assert.ok(watched.includes('checks/paper/reading.lean'))
  assert.equal(watched.includes('checks/appendix/another-name.lean'), !renderedPrimary)
  assert.ok(watched.includes('Support/Facts.lean'))
  const first = await sync.editClusterSettled()
  assert.equal(first.status, 'SubmittedToBuildQueue')
  const buildTree = parseBuildTreeTrailer(await git(remote, ['show', '-s', '--format=%B', first.revision]))
  for (const revision of [buildTree, first.revision]) {
    assert.equal(await git(remote, ['show', `${revision}:checks/paper/reading.lean`]), reading)
    const files = await git(remote, ['ls-tree', '-r', '--name-only', revision])
    // The folder names no document: a block attaches by its label wherever
    // it sits under checks/. lemma:left is defined once in the paper.
    assert.ok(files.includes('checks/part/ambiguous.lean'))
    assert.equal(files.includes('checks/paper/private/reading.lean'), revision === buildTree)
    assert.match(files, /Support\/Facts\.lean/)
    assert.equal(await git(remote, ['show', `${revision}:Support/Facts.lean`]), 'module\npublic def localFact := 1\n')
    if (renderedPrimary) {
      assert.match(files, /paper\.tex/)
      assert.match(files, /notes\.md/)
      assert.match(files, /review\.md/)
      assert.doesNotMatch(files, /checks\/appendix\/another-name\.lean/)
    } else assert.match(files, /checks\/appendix\/another-name\.lean/)
    assert.match(files, /checks\/old\/reading\.lean/)
    assert.match(files, /checks\/body\/wrong-owner\.lean/)
    assert.doesNotMatch(files, /ignored\.lean|checks\/unused|unrelated\.lean/)
  }
  assert.equal(await git(checkout, ['ls-files', '--', 'checks/paper/ignored.lean']), '')
  assert.equal(readFileSync(join(checkout, 'checks/paper/ignored.lean'), 'utf8'), String.raw`-- ---- \ref{lemma:paper} ----`)
  await assert.rejects(git(checkout, ['cat-file', '-e', `${before}:checks/paper/reading.lean`]))
  put('checks/paper/reading.lean', reading.replace('reflexive', 'reflexive_updated'))
  put('Support/Facts.lean', 'module\npublic def localFact := 2\n')
  const second = await sync.editClusterSettled()
  assert.equal(second.status, 'SubmittedToBuildQueue')
  assert.equal(await git(remote, ['show', `${first.revision}:checks/paper/reading.lean`]), reading)
  assert.match(await git(remote, ['show', `${second.revision}:checks/paper/reading.lean`]), /reflexive_updated/)
  assert.equal(await git(remote, ['show', `${first.revision}:Support/Facts.lean`]), 'module\npublic def localFact := 1\n')
  assert.equal(await git(remote, ['show', `${second.revision}:Support/Facts.lean`]), 'module\npublic def localFact := 2\n')
})

test('empty declarations keep two standalone xr documents in the no-Lean snapshot and watcher', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-graph-xr-watch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout'), remote = join(root, 'server.git')
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'Source graph test'])
  await git(checkout, ['config', 'user.email', 'graph@example.test'])
  for (const [file, sibling] of [['main', 'second'], ['second', 'main']]) {
    writeFileSync(join(checkout, file + '.tex'), `\\documentclass{article}\n\\externaldocument{${sibling}}\n`)
  }
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-qm', 'two standalone documents without any Lean'])
  await git(checkout, ['checkout', '-b', 'tlda/paper'])
  const sync = createGitProjectSync({ sourceDir: checkout, project: 'paper', daemonId: 'test', bindingId: 'paper',
    remote, documentRoots: [], mainFile: 'main.tex' })
  const first = await sync.editClusterSettled()
  assert.equal(first.status, 'SubmittedToBuildQueue')
  assert.deepEqual((await git(remote, ['ls-tree', '-r', '--name-only', first.revision])).trim().split('\n'), ['main.tex', 'second.tex'])
  const watched = await sync.watchedMembers()
  for (const file of ['main.tex', 'second.tex']) {
    assert.ok(watched.includes(file))
    assert.equal(await git(remote, ['show', `${first.revision}:${file}`]), readFileSync(join(checkout, file), 'utf8'))
  }
})

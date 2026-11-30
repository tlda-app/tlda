// A project's documents are exactly its declared roots; `mainFile` is only the
// document opened by default. Records from before that rule imply their main
// file, and the startup migration declares it, once.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { closeProjectStore, createProject, declareMainFileRoots, initProjectStore, readProject, updateProject } from './project-store.mjs'

const rootPaths = project => (project.documentRoots || []).map(root => typeof root === 'string' ? root : root.path)

test('the main file of every active record becomes a declared root, once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-main-file-roots-'))
  await initProjectStore(dir)
  t.after(async () => { await closeProjectStore(); rmSync(dir, { recursive: true, force: true }) })

  // An old record that declares no roots: its main file was implied.
  createProject({ name: 'implied', mainFile: 'paper.tex' })
  await updateProject('implied', { documentRoots: [] })
  // eiv-paper's shape: Markdown roots declared, the TeX primary left out.
  createProject({ name: 'markdown-siblings', mainFile: 'least-squares.tex', documentRoots: ['scratch/notes.md', 'plan.md'] })
  // A Markdown primary left out (dot-claude's shape).
  createProject({ name: 'markdown-primary', mainFile: 'CLAUDE.md', documentRoots: ['handoff.md'] })
  // Untouched: already declared, and archived.
  createProject({ name: 'declared', mainFile: 'main.tex', documentRoots: ['main.tex', 'appendix.tex'] })
  createProject({ name: 'archived', mainFile: 'old.tex', documentRoots: ['notes.md'] })
  await updateProject('archived', { archived: true })
  assert.deepEqual(rootPaths(await readProject('markdown-siblings')), ['scratch/notes.md', 'plan.md'], 'control: the main file is not a root before')

  const logged = []
  const changed = await declareMainFileRoots({ log: { info: line => logged.push(line), warn: line => logged.push(line) } })
  assert.deepEqual(changed.sort(), ['implied', 'markdown-primary', 'markdown-siblings'])
  assert.deepEqual(rootPaths(await readProject('implied')), ['paper.tex'])
  assert.deepEqual(rootPaths(await readProject('markdown-siblings')), ['scratch/notes.md', 'plan.md', 'least-squares.tex'])
  assert.deepEqual(rootPaths(await readProject('markdown-primary')), ['handoff.md', 'CLAUDE.md'])
  assert.deepEqual(rootPaths(await readProject('declared')), ['main.tex', 'appendix.tex'])
  assert.deepEqual(rootPaths(await readProject('archived')), ['notes.md'])
  assert.equal((await readProject('markdown-siblings')).mainFile, 'least-squares.tex', 'mainFile stays, as the document opened by default')
  assert.ok(logged.some(line => /markdown-siblings: declared its main file least-squares\.tex/.test(line)))

  assert.deepEqual(await declareMainFileRoots({ log: { info() {}, warn() {} } }), [], 'a second run changes nothing')
})

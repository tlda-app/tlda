// A relink that changes a project's declared document roots must render, even
// when every file its revision changed lies outside what the last render read.
//
// Shaped after fine-balance on 2026-11-29: relinked to `spinoff1.tex` with a
// PDF root dropped. The relink's revision deleted only that PDF; the worker
// decided `outside-tree`, published source only, recorded `not_required`, and
// the new main file was never rendered until a manual `tlda build`.
//
// Forks the REAL build worker, as outside-tree-publishes-source-only-test does,
// and differs between its halves only in the roots the revisions record. The
// trailers are written out literally so the same fixture runs against a worker
// that predates them.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore, updateProject } from '../server/lib/project-store.mjs'
import { buildTreeMessageBody } from '../shared/build-tree-trailers.mjs'

const MAIN = '\\documentclass{article}\\begin{document}The paper\\end{document}'
const SPINOFF = '\\documentclass{article}\\begin{document}The spinoff\\end{document}'
const roots = list => `Tlda-Document-Roots: ${JSON.stringify([...list].sort())}`

async function runWorker({ baseRoots, relinkRoots }) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-relink-roots-'))
  await initProjectStore(root)
  createProject({ name: 'paper', mainFile: 'main.tex', format: 'svg' })
  await updateProject('paper', { pages: 4 })
  const git = await (await sourceLifecycleStore('paper')).gitRepository()

  // What the last render read: the old main file only.
  mkdirSync(join(root, 'paper', 'output'), { recursive: true })
  writeFileSync(join(root, 'paper', 'output', 'relevant-files.json'), JSON.stringify({ files: ['main.tex'] }))

  const baseFiles = [
    { path: 'main.tex', content: MAIN },
    { path: 'spinoff1.tex', content: SPINOFF },
    { path: 'reading.pdf', content: '%PDF-1.4 a reading the paper links to' },
  ]
  const baseTree = await git.acceptRevision({ project: 'paper', files: baseFiles, message: 'base build tree' })
  const base = await git.acceptRevision({
    project: 'paper', parent: baseTree, files: baseFiles,
    message: `base\n\n${buildTreeMessageBody(baseTree)}${baseRoots ? `\n${roots(baseRoots)}` : ''}`,
  })
  await git.advanceHead('paper', base, null)

  // The relink: the main file becomes spinoff1.tex and the PDF root is dropped,
  // so the revision deletes reading.pdf and changes nothing else.
  await updateProject('paper', { mainFile: 'spinoff1.tex', documentRoots: ['spinoff1.tex'] })
  const relinkFiles = baseFiles.filter(file => file.path !== 'reading.pdf')
  const relinkTree = await git.acceptRevision({ project: 'paper', parent: base, files: relinkFiles, message: 'relink build tree' })
  const relink = await git.acceptRevision({
    project: 'paper', parent: base, files: relinkFiles,
    message: `relink\n\n${buildTreeMessageBody(relinkTree)}${relinkRoots ? `\n${roots(relinkRoots)}` : ''}`,
  })
  await closeProjectStore()

  const child = fork(new URL('./build-worker.mjs', import.meta.url), [], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] })
  let stdout = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  const seen = []
  child.on('message', message => {
    if (message?.t !== 'rpc') return
    seen.push({ method: message.m, args: message.a })
    child.send({ t: 'rpc-result', id: message.id, ok: true, result: { published: true } })
  })
  const scopeHeads = { publishedHead: base, scopeHead: base, successfulBuildHead: base }
  child.send({ t: 'build', name: 'paper', projectsDir: root, kind: 'build', sourceRevision: relink, acceptSeq: 2, buildTree: relinkTree, scopeHeads })
  await new Promise(resolve => child.once('exit', resolve))
  return { publish: seen.find(entry => entry.method === 'publishBuildInstance'), stdout }
}

// Control: both revisions formed for the same roots. A deleted file nothing
// read is outside the tree, and stays source-only.
const same = await runWorker({ baseRoots: ['main.tex', 'reading.pdf'], relinkRoots: ['main.tex', 'reading.pdf'] })
assert.ok(same.publish, 'the worker publishes')
assert.deepEqual(same.publish.args[5], ['source'], 'the same roots and an unread deletion publish source only')

// The relink: the roots changed. It must render rather than publish source only.
const relinked = await runWorker({ baseRoots: ['main.tex', 'reading.pdf'], relinkRoots: ['spinoff1.tex'] })
assert.ok(relinked.publish, 'the worker publishes')
assert.notDeepEqual(relinked.publish.args[5], ['source'],
  `a revision formed for different document roots renders; worker said:\n${relinked.stdout.split('\n').filter(line => /paper/.test(line)).slice(0, 6).join('\n')}`)
assert.match(relinked.stdout, /renders: declared document roots changed from main\.tex, reading\.pdf to spinoff1\.tex/)

// A revision from a writer that predates the trailer proves nothing and keeps
// the existing decision.
const legacy = await runWorker({ baseRoots: null, relinkRoots: null })
assert.deepEqual(legacy.publish.args[5], ['source'], 'with no roots recorded, the decision is the one it was')

console.log('a relink that changes the declared roots renders; the same roots and unrecorded roots keep the outside-tree decision')

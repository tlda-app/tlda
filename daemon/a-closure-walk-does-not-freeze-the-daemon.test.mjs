// A walk over a large bound tree must not freeze the daemon's event loop.
//
// Measured on the Mini 2026-11-30: one closure walk (readFileUtf8, realpath,
// lstat, maskLean, leanImportFiles, diskMemberPaths, all synchronous) held the
// loop 177.7 s; every awake agent flapped awake->dying, the broker went 178 s
// without publishing, and a SIGTERM waited it out. The walk now runs in a
// worker thread; this holds that with a real checkout whose root reaches
// a large local Lean library, timing the loop with a 10 ms ticker while it runs.
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import { createGitProjectSync } from './git-project-sync.mjs'
import { computeDiskSourceMembers, documentClosure, settledTreeWalks, walkTexDependencyClosure } from './disk-source-members.mjs'
import { scanTexDependencyClosure } from '../shared/tex-deps.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000 })
// The expensive walk follows Lean companions' imports into a local Lean
// library, reading each module synchronously: the Mini's worst tree carries
// 12,317 tracked Lean files and blocked the loop 53 s. A chain of library
// modules behind a few companions reproduces it (800 modules: 18 s inline).
const LIBRARY = 300
const COMPANIONS = 20
const MAX_LOOP_GAP_MS = 250

async function largeTree(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-closure-walk-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  mkdirSync(join(checkout, 'parts'), { recursive: true })
  mkdirSync(join(checkout, 'checks', 'Proofs'), { recursive: true })
  mkdirSync(join(checkout, 'checks', 'Lib'), { recursive: true })
  writeFileSync(join(checkout, 'checks', 'lakefile.toml'), 'name = "proofs"\n[[lean_lib]]\nname = "Proofs"\n')
  writeFileSync(join(checkout, 'checks', 'lean-toolchain'), 'leanprover/lean4:v4.0.0\n')
  for (let i = 0; i < LIBRARY; i++) {
    const imports = [i + 1, i + 2].filter(k => k < LIBRARY).map(k => `import Lib.M${k}\n`).join('')
    writeFileSync(join(checkout, 'checks', 'Lib', `M${i}.lean`), `${imports}\ntheorem m${i} : True := trivial\n${'-- c\n'.repeat(100)}`)
  }
  const inputs = []
  for (let i = 0; i < COMPANIONS; i++) {
    writeFileSync(join(checkout, 'parts', `p${i}.tex`), `\\section{Part}\\label{part-${i}}\ntext\n`)
    inputs.push(`\\input{parts/p${i}}`)
    writeFileSync(join(checkout, 'checks', 'Proofs', `P${i}.lean`), `import Lib.M${i * Math.floor(LIBRARY / COMPANIONS)}\n\n-- ----- \\ref{part-${i}} claim ------\ntheorem t${i} : True := trivial\n`)
  }
  writeFileSync(join(checkout, 'main.tex'), `\\documentclass{article}\n\\begin{document}\n${inputs.join('\n')}\n\\end{document}\n`)
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  // The Lean library is tracked, as the real one is; the parts are not, so a
  // recovery sweep has untracked members to look for and walks the closure.
  await git(checkout, ['add', 'main.tex', 'checks'])
  await git(checkout, ['commit', '-qm', 'root and Lean checks; the parts are untracked'])
  await git(checkout, ['checkout', '-q', '-b', 'tlda/paper'])
  return checkout
}

async function longestLoopGapDuring(work) {
  let last = Date.now()
  let longest = 0
  const ticker = setInterval(() => {
    const now = Date.now()
    longest = Math.max(longest, now - last)
    last = now
  }, 10)
  try {
    const result = await work()
    return { result, longest }
  } finally {
    clearInterval(ticker)
  }
}

test('a closure walk through a large local Lean library leaves the event loop running', async t => {
  // In a plain process, as the daemon runs: see test-support/closure-walk-loop-probe.mjs.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-closure-walk-probe-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const probe = fileURLToPath(new URL('./test-support/closure-walk-loop-probe.mjs', import.meta.url))
  const module = fileURLToPath(new URL('./git-project-sync.mjs', import.meta.url))
  const { stdout } = await execFile(process.execPath, ['--import', 'tsx', probe, join(root, 'checkout'), module, String(LIBRARY)], { encoding: 'utf8', timeout: 300_000 })
  const measured = JSON.parse(stdout.trim().split('\n').at(-1))
  assert.ok(measured.members >= LIBRARY, `the walk reached the Lean library: ${JSON.stringify(measured)}`)
  assert.ok(measured.longestGapMs < MAX_LOOP_GAP_MS, `the event loop was blocked for ${measured.longestGapMs}ms during a ${measured.ms}ms walk`)
})

test('a settle projecting a tree through a large local Lean library leaves the event loop running', async t => {
  // projectRevision is the settle's filteredProjectCommit: it walks the TeX
  // closure again over the settled tree it extracted. Measured on the Mini
  // 2026-11-30 at 13 s per settle of a paper with a large Lean library.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-closure-walk-probe-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const probe = fileURLToPath(new URL('./test-support/closure-walk-loop-probe.mjs', import.meta.url))
  const module = fileURLToPath(new URL('./git-project-sync.mjs', import.meta.url))
  const { stdout } = await execFile(process.execPath, ['--import', 'tsx', probe, join(root, 'checkout'), module, String(LIBRARY), 'revision'], { encoding: 'utf8', timeout: 300_000 })
  const measured = JSON.parse(stdout.trim().split('\n').at(-1))
  assert.ok(measured.members >= LIBRARY, `the projection reached the Lean library: ${JSON.stringify(measured)}`)
  assert.ok(measured.longestGapMs < MAX_LOOP_GAP_MS, `the event loop was blocked for ${measured.longestGapMs}ms during a ${measured.ms}ms projection`)
})

test('a settle projecting a Markdown root that links many notes leaves the event loop running', async t => {
  // filteredProjectCommit's Markdown walks ran on the main thread: here, 1500
  // linked notes held the loop 3.0 s of a 6.7 s projection.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-closure-walk-probe-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const probe = fileURLToPath(new URL('./test-support/closure-walk-loop-probe.mjs', import.meta.url))
  const module = fileURLToPath(new URL('./git-project-sync.mjs', import.meta.url))
  const { stdout } = await execFile(process.execPath, ['--import', 'tsx', probe, join(root, 'checkout'), module, String(LIBRARY), 'markdown'], { encoding: 'utf8', timeout: 300_000 })
  const measured = JSON.parse(stdout.trim().split('\n').at(-1))
  assert.ok(measured.members > LIBRARY * 5, `the projection reached every note: ${JSON.stringify(measured)}`)
  assert.ok(measured.longestGapMs < MAX_LOOP_GAP_MS, `the event loop was blocked for ${measured.longestGapMs}ms during a ${measured.ms}ms projection`)
})

test('a settled tree walked in the worker with one memo answers what fresh inline walks answer', async t => {
  const checkout = await largeTree(t)
  const documentRoots = ['main.tex', 'parts/p0.tex']
  const walks = settledTreeWalks(checkout)
  t.after(() => walks.close())
  for (const root of documentRoots) {
    assert.deepEqual(await walks.document(root, { documentRoots }), documentClosure(root, checkout, { documentRoots }))
  }
})

test('the TeX closure in the worker answers exactly what it answers inline', async t => {
  const checkout = await largeTree(t)
  const options = { documentRoots: ['main.tex'] }
  const inline = scanTexDependencyClosure('main.tex', checkout, options)
  assert.ok(inline.assets.length >= LIBRARY, 'the closure reached the Lean library')
  assert.deepEqual(await walkTexDependencyClosure('main.tex', checkout, options), inline)
})

test('the walk in the worker answers exactly what the same walk answers inline', async t => {
  const checkout = await largeTree(t)
  const inline = await computeDiskSourceMembers({ sourceDir: checkout, configuredRoots: ['main.tex'] })
  const viaWorker = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'paper',
    documentRoots: ['main.tex'], log: { info() {}, warn() {}, error() {} },
  })
  const viaInline = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'paper',
    documentRoots: ['main.tex'], log: { info() {}, warn() {}, error() {} },
    walkDiskSourceMembersImpl: computeDiskSourceMembers,
  })
  assert.ok(inline.captureFiles.length >= LIBRARY)
  assert.deepEqual((await viaWorker.dirtyTrackedMembers()).sort(), (await viaInline.dirtyTrackedMembers()).sort())
  assert.deepEqual((await viaWorker.watchedMembers()).sort(), (await viaInline.watchedMembers()).sort())
})

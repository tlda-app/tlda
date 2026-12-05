// A TeX target's scratch build directory is removed however the target ends.
// On the build executor TMPDIR is its rsync-instances module, and every failed
// TeX build left a `tlda-build-<project>-<target>-<ms>` directory there.
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileTexDocument, setBuildReporter } from './build-runner.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceDir } from './project-store.mjs'

const pdflatex = ['/opt/homebrew/bin/pdflatex', '/Library/TeX/texbin/pdflatex', '/usr/bin/pdflatex'].some(existsSync)

test('a failed TeX compile leaves no scratch build directory in TMPDIR', { skip: pdflatex ? false : 'pdflatex is not installed', timeout: 120_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-tex-scratch-'))
  const scratch = join(root, 'tmp')
  mkdirSync(scratch)
  const previousTmp = process.env.TMPDIR
  process.env.TMPDIR = scratch
  setBuildReporter({ broadcastSignal() {}, writeSentinel() { return { skipped: true } }, emitGlobalEvent() {} })
  t.after(async () => {
    if (previousTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmp
    setBuildReporter(null)
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  await initProjectStore(join(root, 'projects'))
  createProject({ name: 'broken-paper', documentRoots: ['main.tex'] })
  mkdirSync(sourceDir('broken-paper'), { recursive: true })
  writeFileSync(join(sourceDir('broken-paper'), 'main.tex'), '\\documentclass{article}\\begin{document}\\undefinedcontrolsequence\\end{document}\n')

  await assert.rejects(compileTexDocument('broken-paper', { roots: ['main.tex'], log: () => {} }))
  const left = readdirSync(scratch).filter(name => name.startsWith('tlda-build-broken-paper-'))
  assert.deepEqual(left, [], 'the failed target\'s scratch directory is removed')
})

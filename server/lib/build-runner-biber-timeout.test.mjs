// biber ships as a PAR-packed binary that unpacks its runtime into a cache on
// first use. Balancing Act's build 89826 failed three times at exactly the 60 s
// biber limit, and every retry cleared that cache first, so every retry ran
// cold again (30 s cold and 4 s warm, by hand at load 17). A timeout is not a
// corrupt cache: the retry keeps it, the limit has headroom, and the failure
// line says the command ran out of time.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { compileLaTeX, setBuildReporter } from './build-runner.mjs'

const commandFailed = (cmd, fields) => Object.assign(new Error(`Command failed: ${cmd}\n`), { cmd, ...fields })
// What `exec` rejects with when a command overruns its timeout, and when it exits 2.
const TIMED_OUT = cmd => commandFailed(cmd, { killed: true, signal: 'SIGTERM', code: null })
const CRASHED = cmd => commandFailed(cmd, { killed: false, signal: null, code: 2 })

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'biber-timeout-'))
  setBuildReporter({ broadcastSignal() {} })
  t.after(() => { setBuildReporter(null); rmSync(root, { recursive: true, force: true }) })
  const srcDir = join(root, 'source')
  const buildDir = join(root, 'build')
  for (const dir of [srcDir, buildDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(srcDir, 'main.tex'), '\\documentclass{article}\\usepackage{biblatex}\\begin{document}\\cite{k}\\end{document}\n')
  // A warm PAR cache from an earlier build.
  const sentinel = join(root, '.biber-par-cache', 'warm-runtime')
  mkdirSync(join(root, '.biber-par-cache'), { recursive: true })
  writeFileSync(sentinel, 'unpacked\n')
  return { root, srcDir, buildDir, sentinel }
}

async function compileWithBiber(t, firstBiberFailure) {
  const { root, srcDir, buildDir, sentinel } = project(t)
  const log = []
  const calls = []
  let biberRuns = 0
  const run = async (cmd, opts = {}) => {
    calls.push({ cmd, timeout: opts.timeout })
    if (cmd.startsWith('biber')) {
      biberRuns += 1
      if (biberRuns === 1) throw firstBiberFailure(cmd)
      writeFileSync(join(buildDir, 'main.bbl'), '\\begin{refsection}\\end{refsection}\n')
      return { stdout: '', stderr: '' }
    }
    if (cmd.startsWith('pdflatex')) {
      // biblatex asks for biber and leaves its control file.
      writeFileSync(join(buildDir, 'main.bcf'), '<bcf/>\n')
      writeFileSync(join(buildDir, 'main.log'), biberRuns ? 'Output written\n' : 'Package biblatex Warning: Please (re)run Biber on the file:\n(biblatex) main\n')
      return { stdout: '', stderr: '' }
    }
    return { stdout: '', stderr: '' }
  }
  // The bibliography steps are done before compileLaTeX reads the project
  // store for its error report, which this test does not set up.
  await compileLaTeX({ name: 'paper', srcDir, buildDir, projDir: root, texBase: 'main', texDir: srcDir, texPath: join(srcDir, 'main.tex'), addLog: line => log.push(line), run })
    .catch(error => { if (!/project store is not initialized/.test(error.message)) throw error })
  return { log, calls, warmCacheKept: existsSync(sentinel) }
}

test('a biber timeout is retried with the warm PAR cache and reported as a timeout', async t => {
  const { log, calls, warmCacheKept } = await compileWithBiber(t, TIMED_OUT)
  const biber = calls.filter(call => call.cmd.startsWith('biber'))
  assert.equal(biber.length, 2, `biber ran, timed out, and was retried once: ${JSON.stringify(log)}`)
  assert.ok(biber.every(call => call.timeout === 180_000), `biber gets 180 s: ${JSON.stringify(biber)}`)
  assert.ok(log.includes('biber failed: biber timed out after 180s and was stopped'), JSON.stringify(log))
  assert.equal(log.some(line => /Command failed/.test(line)), false, JSON.stringify(log))
  assert.equal(warmCacheKept, true, 'the retry starts warm')
  assert.ok(log.includes('Biber retry succeeded'), JSON.stringify(log))
})

test('a biber crash still clears the PAR cache before its retry', async t => {
  const { log, warmCacheKept } = await compileWithBiber(t, CRASHED)
  assert.equal(warmCacheKept, false, 'a crash can be a corrupt cache, so it is cleared')
  assert.ok(log.includes('Biber failed — clearing PAR cache and retrying'), JSON.stringify(log))
  assert.ok(log.includes('Biber retry succeeded'), JSON.stringify(log))
})

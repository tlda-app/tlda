/**
 * A failed quarto render must leave its full output where the carry-out finds it.
 *
 * The thrown message caps both streams at 4000 chars, which is right for a
 * card and wrong for a diagnosis: on 2026-09-29 a whole-book render failed
 * with the real error above the truncation, and the instance holding the
 * only copy was removed before anyone read it. So a failing render also
 * writes its streams to `quarto-failure.*.log` in the failure dir, and the
 * dispatcher carries those files out beside `build.log`.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  QUARTO_FAILURE_FILES,
  QUARTO_FAILURE_STREAM_BYTES,
  getQuartoFailureDir,
  renderOneLinear,
  setQuartoFailureDir,
} from './incremental-qmd-build.mjs'
import { publishBuildDiagnostics } from './build-dispatch.mjs'
import { closeProjectStore, createProject, initProjectStore } from './project-store.mjs'

function fakeQuarto(dir, body) {
  const path = join(dir, 'quarto')
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

test('a failed render persists both streams with the failure named', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-quarto-failure-'))
  const failureDir = join(root, 'instance')
  const outDir = join(root, 'render')
  mkdirSync(failureDir, { recursive: true })
  mkdirSync(outDir, { recursive: true })
  setQuartoFailureDir(failureDir)
  t.after(() => {
    setQuartoFailureDir(null)
    rmSync(root, { recursive: true, force: true })
  })

  const quarto = fakeQuarto(root, [
    `console.log('QUARTO STDOUT MARKER')`,
    `console.error('QUARTO STDERR MARKER')`,
    `process.exit(1)`,
  ].join('\n'))
  const lines = []
  const ok = await renderOneLinear(quarto, outDir, 'decks/x-slides.qmd', line => lines.push(String(line)), { project: 'qmd' })
  assert.equal(ok, false)
  assert.equal(getQuartoFailureDir(), failureDir)
  assert.deepEqual(QUARTO_FAILURE_FILES, ['quarto-failure.stdout.log', 'quarto-failure.stderr.log'])
  for (const file of QUARTO_FAILURE_FILES) {
    assert.ok(existsSync(join(failureDir, file)), `${file} persisted`)
  }
  const stdout = readFileSync(join(failureDir, 'quarto-failure.stdout.log'), 'utf8')
  const stderr = readFileSync(join(failureDir, 'quarto-failure.stderr.log'), 'utf8')
  assert.match(stdout, /QUARTO STDOUT MARKER/)
  assert.match(stderr, /QUARTO STDERR MARKER/)
  assert.match(stdout, /decks\/x-slides\.qmd: exited with status 1/)
  assert.match(stderr, /decks\/x-slides\.qmd: exited with status 1/)
  assert.ok(lines.some(line => line.includes('quarto-failure.stdout.log')), 'the log points at the persisted files')
})

test('a stream past the bound keeps its tail and says so', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-quarto-failure-bound-'))
  mkdirSync(root, { recursive: true })
  setQuartoFailureDir(root)
  t.after(() => {
    setQuartoFailureDir(null)
    rmSync(root, { recursive: true, force: true })
  })

  const size = QUARTO_FAILURE_STREAM_BYTES + 1024
  // Synchronous write: process.exit after an async pipe write drops the tail.
  const quarto = fakeQuarto(root, `require('node:fs').writeSync(2, 'y'.repeat(${size})); process.exit(1)`)
  const ok = await renderOneLinear(quarto, root, 'decks/x-slides.qmd', () => {}, { project: 'qmd' })
  assert.equal(ok, false)
  const content = readFileSync(join(root, 'quarto-failure.stderr.log'), 'utf8')
  assert.ok(content.includes('…\n'), 'truncation is marked')
  assert.ok(content.endsWith(`${'y'.repeat(100)}\n`), 'the tail is what survives')
  assert.ok(Buffer.byteLength(content, 'utf8') < size, 'the bound held')
  const stdout = readFileSync(join(root, 'quarto-failure.stdout.log'), 'utf8')
  assert.match(stdout, /printed nothing on stdout/)
})

test('unset failure dir persists nothing and the failure contract is unchanged', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-quarto-failure-unset-'))
  try {
    setQuartoFailureDir(null)
    const quarto = fakeQuarto(root, `console.error('boom'); process.exit(1)`)
    const lines = []
    const ok = await renderOneLinear(quarto, root, 'decks/x-slides.qmd', line => lines.push(String(line)), { project: 'qmd' })
    assert.equal(ok, false)
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith('quarto-failure.')), [])
    assert.ok(!lines.some(line => line.includes('quarto-failure.')), 'no pointer line without persistence')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the dispatcher carries persisted quarto output out of the instance', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-quarto-failure-carry-'))
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'deck', mainFile: 'index.qmd', format: 'qmd' })

  const instance = join(root, 'private-instance', 'deck')
  mkdirSync(instance, { recursive: true })
  writeFileSync(join(instance, 'build.log'), '[qmd] rendering index.qmd\n')
  writeFileSync(join(instance, 'quarto-failure.stdout.log'), '# quarto render of index.qmd: exited with status 1\nout\n')
  writeFileSync(join(instance, 'quarto-failure.stderr.log'), '# quarto render of index.qmd: exited with status 1\nERROR: boom\n')

  const { copied } = publishBuildDiagnostics('deck', instance, 'quarto render failed for index.qmd: exited with status 1')
  assert.deepEqual(copied, ['build.log', 'quarto-failure.stdout.log', 'quarto-failure.stderr.log'])
  const carried = readFileSync(join(root, 'deck', 'quarto-failure.stderr.log'), 'utf8')
  assert.match(carried, /ERROR: boom/)
})
